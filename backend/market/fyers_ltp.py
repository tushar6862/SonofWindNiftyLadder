"""
Fyers LTP for LIVE paint + TopBar (Spot / VIX / ATM CE·PE).
Syn. Fut. and ATM straddle are computed in the UI from those LTPs.
XTS remains orders / positions / margin / chain resolve.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import threading
import time
from pathlib import Path
from typing import Any, Callable

import requests

_CACHE = Path(__file__).resolve().parent.parent / "cache" / "fyers_tokens.json"
_MASTER_GLOB = "instruments_master_*.txt"
_QUOTES_URL = "https://api-t1.fyers.in/data/quotes"
_AUTH_URL = "https://api-t1.fyers.in/api/v3/validate-authcode"
# REST quotes are the free-plan budget. The socket is the live path.
_QUOTES_FALLBACK_SEC = max(10.0, float(os.environ.get("FYERS_QUOTES_FALLBACK_SEC", "30") or "30"))
# Standard data socket allows 100 symbols. Stay under it.
_WS_SYMBOL_CAP = max(4, int(os.environ.get("FYERS_WS_SYMBOL_CAP", "90") or "90"))
# Fyers access tokens are day-scoped; treat slightly early so UI prompts re-login.
_TOKEN_SKEW_SEC = 60

FYERS_INDEX_SYMBOL: dict[str, str] = {
    "NIFTY": "NSE:NIFTY50-INDEX",
    "BANKNIFTY": "NSE:NIFTYBANK-INDEX",
    "SENSEX": "BSE:SENSEX-INDEX",
}
FYERS_VIX_SYMBOL = "NSE:INDIAVIX-INDEX"

# Reject junk prints (0.05 option-tick) on index symbols. VIX stays in its own band.
_INDEX_PX_BOUNDS: dict[str, tuple[float, float]] = {
    "NSE:NIFTY50-INDEX": (12_000.0, 45_000.0),
    "NSE:NIFTYBANK-INDEX": (30_000.0, 90_000.0),
    "BSE:SENSEX-INDEX": (40_000.0, 150_000.0),
    "NSE:INDIAVIX-INDEX": (5.0, 90.0),
}

# Handler: (tid, seg, ltp, ltt, extras)
LtpHandler = Callable[[int, int, float, float, dict[str, float]], None]


def _env(key: str, default: str = "") -> str:
    return str(os.environ.get(key) or default).strip()


def _budget_snapshot() -> dict[str, Any]:
    try:
        from market.fyers_budget import snapshot

        return snapshot()
    except Exception:
        return {}


def fyers_enabled() -> bool:
    if _env("FYERS_LTP", "1").lower() in ("0", "false", "no", "off"):
        return False
    return bool(_env("FYERS_APP_ID") and _env("FYERS_SECRET_KEY"))


def _app_id() -> str:
    return _env("FYERS_APP_ID")


def _secret() -> str:
    return _env("FYERS_SECRET_KEY")


def _redirect() -> str:
    return _env("FYERS_REDIRECT_URI", "http://localhost:5174/fyers/callback")


def _app_id_hash() -> str:
    raw = f"{_app_id()}:{_secret()}".encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def _load_tokens() -> dict[str, Any]:
    try:
        if _CACHE.is_file():
            return json.loads(_CACHE.read_text(encoding="utf-8"))
    except Exception:
        pass
    return {}


def _save_tokens(data: dict[str, Any]) -> None:
    try:
        _CACHE.parent.mkdir(parents=True, exist_ok=True)
        _CACHE.write_text(json.dumps(data, indent=2), encoding="utf-8")
    except Exception:
        pass


def auth_login_url(state: str = "sonofwind") -> str:
    from urllib.parse import quote

    return (
        "https://api-t1.fyers.in/api/v3/generate-authcode"
        f"?client_id={quote(_app_id())}"
        f"&redirect_uri={quote(_redirect())}"
        f"&response_type=code"
        f"&state={quote(state)}"
    )


def exchange_auth_code(auth_code: str) -> dict[str, Any]:
    code = str(auth_code or "").strip()
    if not code:
        raise ValueError("auth_code required")
    r = requests.post(
        _AUTH_URL,
        json={
            "grant_type": "authorization_code",
            "appIdHash": _app_id_hash(),
            "code": code,
        },
        timeout=20,
    )
    data = r.json() if r.content else {}
    if not isinstance(data, dict) or not data.get("access_token"):
        raise RuntimeError(str((data or {}).get("message") or data or r.text))
    out = {
        "access_token": str(data["access_token"]).strip(),
        "refresh_token": str(data.get("refresh_token") or "").strip(),
        "saved_at": time.time(),
    }
    _save_tokens(out)
    return {"ok": True, "saved_at": out["saved_at"]}


def _jwt_exp(token: str) -> float | None:
    """Read JWT exp claim without verifying signature (local expiry gate only)."""
    try:
        parts = str(token or "").split(".")
        if len(parts) < 2:
            return None
        payload = parts[1]
        pad = "=" * ((4 - len(payload) % 4) % 4)
        raw = base64.urlsafe_b64decode(payload + pad)
        data = json.loads(raw.decode("utf-8"))
        exp = data.get("exp")
        return float(exp) if exp is not None else None
    except Exception:
        return None


def access_token_raw() -> str:
    return str(_load_tokens().get("access_token") or "").strip()


def token_expired(token: str | None = None) -> bool:
    tok = (token if token is not None else access_token_raw()).strip()
    if not tok:
        return True
    exp = _jwt_exp(tok)
    if exp is None:
        # No exp claim — keep previous behaviour (presence = usable).
        return False
    return time.time() >= (exp - _TOKEN_SKEW_SEC)


def has_access_token() -> bool:
    tok = access_token_raw()
    if not tok:
        return False
    return not token_expired(tok)


def access_token_header() -> str:
    tok = access_token_raw()
    if not tok or token_expired(tok):
        return ""
    return f"{_app_id()}:{tok}"


def _master_paths() -> list[Path]:
    cache = Path(__file__).resolve().parent.parent / "cache"
    if not cache.is_dir():
        return []
    return sorted(cache.glob(_MASTER_GLOB), key=lambda p: p.stat().st_mtime, reverse=True)


def _symbol_master_paths() -> list[Path]:
    """Newest NSE file plus the newest BSE file. One file is not both venues."""
    paths = _master_paths()
    picked: list[Path] = []
    for needle in ("NSEFO", "BSEFO"):
        found = next((path for path in paths if needle in path.name.upper()), None)
        if found is not None and found not in picked:
            picked.append(found)
    return picked or paths[:1]


_SYM_INDEX: dict[int, str] = {}
_SYM_INDEX_KEY = ""


def _symbol_from_master_parts(parts: list[str]) -> str | None:
    """Trading symbol from one instruments-master row. parts[1] is the XTS token."""
    for c in (parts[4].strip() if len(parts) > 4 else "", parts[-1].strip() if parts else ""):
        c = c.strip().upper().replace(" ", "")
        if (c.endswith("CE") or c.endswith("PE")) and any(ch.isdigit() for ch in c):
            if c.startswith("SENSEX"):
                return f"BSE:{c}"
            if c.startswith("NIFTY"):
                return f"NSE:{c}"
    try:
        name = parts[3].strip().upper()
        exp = parts[16].strip() if len(parts) > 16 else ""
        strike = parts[17].strip() if len(parts) > 17 else ""
        ot_raw = parts[18].strip().upper() if len(parts) > 18 else ""
    except Exception:
        return None
    if name != "NIFTY":
        return None
    ot = "CE" if ot_raw in ("3", "CE", "C", "CALL") else "PE" if ot_raw in ("4", "PE", "P", "PUT") else ""
    if not ot:
        return None
    m = re.match(r"^(\d{4})-(\d{2})-(\d{2})", exp)
    if not m:
        return None
    yy = m.group(1)[2:]
    mon = int(m.group(2))
    dd = m.group(3)
    try:
        strike_i = int(float(strike))
    except Exception:
        return None
    return f"NSE:NIFTY{yy}{mon}{dd}{strike_i}{ot}"


def _option_symbol_index() -> dict[int, str]:
    """token → Fyers option symbol. Match column 1 only — strike 26000 is not token 26000."""
    global _SYM_INDEX, _SYM_INDEX_KEY
    paths = _symbol_master_paths()
    if not paths:
        return {}
    try:
        key = "|".join(f"{path}|{path.stat().st_mtime_ns}" for path in paths)
    except Exception:
        key = "|".join(str(path) for path in paths)
    if key == _SYM_INDEX_KEY and _SYM_INDEX:
        return _SYM_INDEX
    index: dict[int, str] = {}
    for path in paths:
        try:
            text = path.read_text(encoding="utf-8", errors="ignore")
        except Exception:
            continue
        for line in text.splitlines():
            parts = line.split("|")
            if len(parts) < 5:
                continue
            try:
                tid = int(parts[1].strip())
            except Exception:
                continue
            if tid <= 0 or tid in index:
                continue
            sym = _symbol_from_master_parts(parts)
            if sym:
                index[tid] = sym
    _SYM_INDEX = index
    _SYM_INDEX_KEY = key
    return index


def fyers_symbol_for_iid(exchange_instrument_id: int) -> str | None:
    """Map XTS option token → NSE:NIFTY26…CE using instruments master."""
    tid = int(exchange_instrument_id or 0)
    if tid <= 0:
        return None
    return _option_symbol_index().get(tid)


_LAST_PX: dict[int, tuple[float, float]] = {}
_LAST_PX_LOCK = threading.Lock()
# Standard plan: at most 50 symbols on one Quotes call. Stay at 40 per request.
_QUOTES_PER_REQUEST = 50
_QUOTE_CHUNK = 40
_QUOTE_MAX_SYMBOLS = 80


def remember_ltp(exchange_instrument_id: int, ltp: float) -> None:
    """Remember the last price. A repeated print does not make a stuck number look fresh."""
    tid = int(exchange_instrument_id or 0)
    px = float(ltp or 0.0)
    if tid <= 0 or px <= 0:
        return
    with _LAST_PX_LOCK:
        prev = _LAST_PX.get(tid)
        if prev is not None and abs(prev[1] - px) < 0.01:
            return
        _LAST_PX[tid] = (time.monotonic(), px)


def cached_ltp(exchange_instrument_id: int, max_age: float) -> float:
    tid = int(exchange_instrument_id or 0)
    if tid <= 0:
        return 0.0
    with _LAST_PX_LOCK:
        row = _LAST_PX.get(tid)
    if not row:
        return 0.0
    seen, px = row
    if max_age > 0 and (time.monotonic() - seen) > max_age:
        return 0.0
    return px


def quote_iids(exchange_instrument_ids: list[int]) -> dict[str, float]:
    """LTP for XTS instrument ids. Socket cache first; one budgeted Quotes call for the rest."""
    if not has_access_token():
        raise RuntimeError("Fyers not connected")
    from market.fyers_budget import note_rate_limit, try_consume

    sym_to_tid: dict[str, int] = {}
    out: dict[str, float] = {}
    for raw in exchange_instrument_ids or []:
        try:
            tid = int(raw or 0)
        except Exception:
            continue
        if tid <= 0 or tid in sym_to_tid.values():
            continue
        fresh = cached_ltp(tid, 1.5)
        if fresh > 0:
            out[str(tid)] = fresh
            continue
        sym = fyers_symbol_for_iid(tid)
        if sym and sym not in sym_to_tid and len(sym_to_tid) < _QUOTE_MAX_SYMBOLS:
            sym_to_tid[sym] = tid
    if not sym_to_tid:
        return out
    hdr = access_token_header()
    if not hdr:
        raise RuntimeError("Fyers not connected")
    symbols = list(sym_to_tid.keys())
    for i in range(0, len(symbols), _QUOTE_CHUNK):
        chunk = symbols[i : i + _QUOTE_CHUNK][:_QUOTES_PER_REQUEST]
        if not try_consume("quotes"):
            break
        r = requests.get(
            _QUOTES_URL,
            params={"symbols": ",".join(chunk)},
            headers={"Authorization": hdr},
            timeout=4,
        )
        data = r.json() if r.content else {}
        if not isinstance(data, dict):
            continue
        if r.status_code == 429 or str(data.get("s") or "").lower() == "error":
            note_rate_limit(r.status_code, str(data.get("message") or data))
            break
        rows = data.get("d") or data.get("data") or []
        if not isinstance(rows, list):
            continue
        for row in rows:
            if not isinstance(row, dict):
                continue
            v = row.get("v") if isinstance(row.get("v"), dict) else row
            if not isinstance(v, dict):
                continue
            sym = str(row.get("n") or v.get("symbol") or v.get("n") or "").strip().upper()
            if sym and ":" not in sym:
                sym = f"NSE:{sym}"
            ltp = _px(v.get("lp") or v.get("ltp"))
            tid = sym_to_tid.get(sym)
            if tid is None and sym:
                bare = sym.replace("NSE:", "").replace("BSE:", "")
                for k, t in sym_to_tid.items():
                    if k.replace("NSE:", "").replace("BSE:", "") == bare:
                        tid = t
                        break
            if tid and ltp > 0:
                out[str(tid)] = ltp
                remember_ltp(tid, ltp)
    if len(out) < len(exchange_instrument_ids or []):
        for raw in exchange_instrument_ids or []:
            try:
                tid = int(raw or 0)
            except Exception:
                continue
            if tid <= 0 or str(tid) in out:
                continue
            stale = cached_ltp(tid, 6 * 3600)
            if stale > 0:
                out[str(tid)] = stale
    return out


def _exchange_symbol(sym: str) -> str:
    """Fyers prints sometimes omit the venue. Sensex contracts live on BSE."""
    raw = str(sym or "").strip().upper()
    if ":" in raw:
        return raw
    if "SENSEX" in raw:
        return f"BSE:{raw}"
    return f"NSE:{raw}"


def _px(v: Any) -> float:
    try:
        n = float(v or 0.0)
    except Exception:
        return 0.0
    return n if n > 0 else 0.0


def _index_bounds(sym: str) -> tuple[float, float] | None:
    return _INDEX_PX_BOUNDS.get(str(sym or "").strip().upper())


def _px_ok_for_symbol(sym: str, px: float) -> bool:
    if px <= 0:
        return False
    bounds = _index_bounds(sym)
    if bounds is None:
        return True
    lo, hi = bounds
    return lo <= px <= hi


def _sanitize_index_quote(sym: str, ltp: float, extras: dict[str, float]) -> tuple[float, dict[str, float]]:
    """Drop index LTP/OHLC outside a sane band. Fall back to prev close before the open."""
    clean: dict[str, float] = {}
    for key, val in extras.items():
        if key == "percentChange":
            clean[key] = val
            continue
        if _px_ok_for_symbol(sym, val):
            clean[key] = val
    px = ltp if _px_ok_for_symbol(sym, ltp) else 0.0
    if px <= 0 and _index_bounds(sym) is not None:
        for key in ("prevClose", "dayOpen", "dayHigh", "dayLow"):
            alt = float(clean.get(key) or 0.0)
            if alt > 0:
                px = alt
                break
    return px, clean


def _atp_is_today(ltt: float) -> bool:
    """Keep the average only after today's 09:15 trade. Yesterday's ATP must not open the desk."""
    from datetime import datetime
    from zoneinfo import ZoneInfo

    traded = float(ltt or 0.0)
    if traded > 1e12:
        traded = traded / 1000.0
    if traded <= 0:
        return False
    ist = datetime.now(ZoneInfo("Asia/Kolkata"))
    opened = ist.replace(hour=9, minute=15, second=0, microsecond=0)
    return traded >= opened.timestamp()


def _quote_extras(v: dict[str, Any]) -> dict[str, float]:
    out: dict[str, float] = {}
    mapping = {
        "prevClose": ("prev_close_price", "prev_close", "previous_close"),
        "atp": ("atp", "avg_price", "average_price"),
        "dayOpen": ("open_price", "open"),
        "dayHigh": ("high_price", "high"),
        "dayLow": ("low_price", "low"),
        "percentChange": ("chp", "percent_change"),
    }
    for key, names in mapping.items():
        for n in names:
            px = _px(v.get(n)) if key != "percentChange" else None
            if key == "percentChange":
                try:
                    chp = float(v.get(n))
                    if abs(chp) > 1e-12:
                        out[key] = chp
                        break
                except Exception:
                    continue
            elif px > 0:
                out[key] = px
                break
    return out


class FyersLtpFeed:
    """Fyers quotes/WS → SSE LTP for LIVE + TopBar tokens."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._ws = None
        self._want_live: dict[str, tuple[int, int]] = {}
        self._want_topbar: dict[str, tuple[int, int]] = {}
        self._want_pinned: dict[str, tuple[int, int]] = {}
        self._want: dict[str, tuple[int, int]] = {}
        self._on_ltp: LtpHandler | None = None
        self._started = False
        self._poll_stop: threading.Event | None = None
        self._last_err = ""
        self._rx = 0
        self._mode = ""
        self._last_ws_rx = 0.0
        self._last_sym_rx: dict[str, float] = {}
        self._last_px: dict[str, float] = {}
        self._last_px_change: dict[str, float] = {}
        self._last_top_poll = 0.0
        self._last_rest_poll = 0.0
        self._ws_dropped = 0
        self._last_emit_mono: dict[int, float] = {}

    def set_ltp_handler(self, fn: LtpHandler | None) -> None:
        self._on_ltp = fn

    def owns_token(self, exchange_instrument_id: int) -> bool:
        """True while this token is on the Fyers socket list.

        Subscribed spot, VIX and option prices stay on Fyers for the whole
        session. A quiet print must not hand the same token back to XTS.
        """
        tid = int(exchange_instrument_id or 0)
        if tid <= 0 or not fyers_enabled() or not has_access_token():
            return False
        with self._lock:
            return any(int(pair[0]) == tid for pair in self._want.values())

    def status(self) -> dict[str, Any]:
        tok = access_token_raw()
        expired = bool(tok) and token_expired(tok)
        authed = bool(tok) and not expired
        if expired and self._started:
            # Stop feeding stale quotes under an expired session.
            try:
                self._stop_feeds()
            except Exception:
                pass
            if not self._last_err:
                self._last_err = "Fyers access token expired — reconnect Fyers"
        return {
            "enabled": fyers_enabled(),
            "authed": authed,
            "expired": expired,
            "connected": bool(self._started) and authed,
            "mode": self._mode if authed else "",
            "symbols": sorted(self._want.keys()) if authed else [],
            "rx": int(self._rx),
            "wsCap": _WS_SYMBOL_CAP,
            "wsDropped": int(self._ws_dropped),
            "budget": _budget_snapshot(),
            "lastError": self._last_err
            or ("Fyers access token expired — reconnect Fyers" if expired else ""),
            "appId": (_app_id()[:6] + "…") if _app_id() else "",
        }

    def _rebuild_want(self) -> tuple[set[str], set[str]]:
        with self._lock:
            prev = set(self._want.keys())
            # TopBar index/VIX symbols win if a live option row collides on the same Fyers symbol.
            # Pinned contracts (the CD future) stay on the socket across hot-focus refreshes.
            top = dict(self._want_topbar)
            pinned = dict(self._want_pinned)
            reserved = {**pinned, **top}
            live = {k: v for k, v in self._want_live.items() if k not in reserved}
            room = max(0, _WS_SYMBOL_CAP - len(reserved))
            live_keys = list(live.keys())
            if len(live_keys) > room:
                self._ws_dropped = len(live_keys) - room
                live = {k: live[k] for k in live_keys[:room]}
            else:
                self._ws_dropped = 0
            # Anything past the Standard 100-symbol socket stays on the XTS feed.
            merged = {**live, **reserved}
            self._want = merged
            nxt = set(merged.keys())
        return nxt - prev, prev - nxt

    def pin_symbol(self, symbol: str, exchange_instrument_id: int, exchange_segment: int) -> None:
        """Keep one Fyers contract on the socket. A new pin replaces the previous one."""
        sym = _exchange_symbol(symbol)
        tid = int(exchange_instrument_id or 0)
        seg = int(exchange_segment or 0)
        if ":" not in sym or tid <= 0:
            return
        pair = (tid, seg if seg > 0 else 12)
        with self._lock:
            if self._want_pinned == {sym: pair} and sym in self._want:
                return
            self._want_pinned = {sym: pair}
        added, removed = self._rebuild_want()
        if has_access_token():
            self.ensure_socket()
            self._apply_subscriptions(added, removed)

    def set_hot_instruments(self, instruments: list[dict[str, Any]]) -> dict[str, Any]:
        """LIVE / hunt option tokens (does not clear TopBar Spot/VIX/ATM)."""
        if not fyers_enabled():
            return {"ok": False, "error": "fyers disabled"}
        next_want: dict[str, tuple[int, int]] = {}
        missing: list[int] = []
        with self._lock:
            pinned = {int(pair[0]) for pair in self._want_topbar.values()}
        for inst in instruments or []:
            try:
                tid = int(inst.get("exchangeInstrumentID") or 0)
                seg = int(inst.get("exchangeSegment") or 0)
            except Exception:
                continue
            if tid <= 0:
                continue
            # Spot / VIX are already pinned as index symbols. Do not remap them as options.
            if tid in pinned:
                continue
            sym = fyers_symbol_for_iid(tid)
            if not sym:
                missing.append(tid)
                continue
            next_want[sym] = (tid, seg if seg > 0 else 2)
        with self._lock:
            self._want_live = next_want
        added, removed = self._rebuild_want()
        if has_access_token():
            self.ensure_socket()
            self._apply_subscriptions(added, removed)
        return {
            "ok": True,
            "symbols": sorted(self._want.keys()),
            "missing": missing,
            "authed": has_access_token(),
            "mode": self._mode,
        }

    def set_topbar_instruments(
        self,
        *,
        index_key: str,
        spot: dict[str, Any] | None,
        vix: dict[str, Any] | None,
        options: list[dict[str, Any]] | None,
    ) -> dict[str, Any]:
        """Pin Spot + VIX + ATM CE/PE so TopBar Syn Fut / ATM use Fyers LTPs."""
        if not fyers_enabled():
            return {"ok": False, "error": "fyers disabled"}
        next_want: dict[str, tuple[int, int]] = {}
        idx = str(index_key or "NIFTY").strip().upper()
        spot_sym = FYERS_INDEX_SYMBOL.get(idx, FYERS_INDEX_SYMBOL["NIFTY"])
        missing: list[int] = []

        if isinstance(spot, dict):
            try:
                tid = int(spot.get("exchangeInstrumentID") or 0)
                seg = int(spot.get("exchangeSegment") or 0)
            except Exception:
                tid, seg = 0, 0
            if tid > 0:
                next_want[spot_sym] = (tid, seg if seg > 0 else 1)

        if isinstance(vix, dict):
            try:
                tid = int(vix.get("exchangeInstrumentID") or 0)
                seg = int(vix.get("exchangeSegment") or 0)
            except Exception:
                tid, seg = 0, 0
            if tid > 0:
                next_want[FYERS_VIX_SYMBOL] = (tid, seg if seg > 0 else 1)

        for inst in options or []:
            try:
                tid = int(inst.get("exchangeInstrumentID") or 0)
                seg = int(inst.get("exchangeSegment") or 0)
            except Exception:
                continue
            if tid <= 0:
                continue
            sym = fyers_symbol_for_iid(tid)
            if not sym:
                missing.append(tid)
                continue
            next_want[sym] = (tid, seg if seg > 0 else 2)

        with self._lock:
            self._want_topbar = next_want
        added, removed = self._rebuild_want()
        if has_access_token():
            self.ensure_socket()
            self._apply_subscriptions(added, removed)
        return {
            "ok": True,
            "symbols": sorted(self._want.keys()),
            "topbar": sorted(next_want.keys()),
            "missing": missing,
            "authed": has_access_token(),
            "mode": self._mode,
        }

    def ensure_socket(self) -> None:
        if not fyers_enabled() or not has_access_token():
            return
        with self._lock:
            if self._started:
                return
            self._started = True
        self._try_start_ws()
        # Quotes poll covers a quiet socket so LIVE does not sit on the last print.
        self._start_poll_loop()

    def on_auth_success(self) -> None:
        self._stop_feeds()
        self.ensure_socket()
        with self._lock:
            syms = list(self._want.keys())
        if syms:
            self._apply_subscriptions(set(syms), set())

    def _stop_feeds(self) -> None:
        stop = self._poll_stop
        if stop is not None:
            stop.set()
        self._poll_stop = None
        ws = self._ws
        self._ws = None
        if ws is not None:
            try:
                ws.close_connection()
            except Exception:
                pass
        with self._lock:
            self._started = False
            self._mode = ""

    def _apply_subscriptions(self, added: set[str], removed: set[str]) -> None:
        """Subscribe only the delta. A full re-subscribe drops Spot ticks for a few seconds."""
        ws = self._ws
        if ws is None or (not added and not removed):
            return

        def chunks(items: set[str], size: int = 40) -> list[list[str]]:
            rows = list(items)
            return [rows[i : i + size] for i in range(0, len(rows), size)]

        try:
            for part in chunks(removed):
                ws.unsubscribe(symbols=part, data_type="SymbolUpdate")
        except Exception:
            pass
        try:
            for part in chunks(added):
                ws.subscribe(symbols=part, data_type="SymbolUpdate")
        except Exception as e:
            self._last_err = str(e)

    def _try_start_ws(self) -> bool:
        try:
            from fyers_apiv3.FyersWebsocket import data_ws
        except Exception as e:
            self._last_err = f"fyers ws import: {e}"
            return False
        token = access_token_header()
        if not token:
            return False
        feed = self

        def onmessage(msg: Any) -> None:
            try:
                feed._on_ws_message(msg)
            except Exception as ex:
                feed._last_err = str(ex)

        def onerror(msg: Any) -> None:
            feed._last_err = str(msg)

        def onclose(_msg: Any) -> None:
            # Keep the socket object. Fyers reconnects it, and onopen must still subscribe.
            # Dropping _ws here left the tape on the last print.
            # A reconnect that sits on "1 of 5" must not freeze the last print, so quotes poll now.
            feed._mode = "reconnect"
            feed._last_err = "Fyers socket reconnecting"
            feed._last_ws_rx = 0.0
            feed._last_rest_poll = 0.0
            try:
                feed._start_poll_loop()
                feed._poll_quotes_once()
            except Exception:
                pass

        def onopen() -> None:
            with feed._lock:
                syms = list(feed._want.keys())
            if syms and feed._ws is not None:
                try:
                    feed._ws.subscribe(symbols=syms, data_type="SymbolUpdate")
                except Exception as ex:
                    feed._last_err = str(ex)

        try:
            ws = data_ws.FyersDataSocket(
                access_token=token,
                log_path="",
                litemode=False,
                write_to_file=False,
                reconnect=True,
                on_connect=onopen,
                on_close=onclose,
                on_error=onerror,
                on_message=onmessage,
            )
            # SDK 3.0.9 decodes the JWT by splitting the whole access token on ".".
            # "APPID:eyJ...." fails that decode, connect() never opens the socket,
            # and spot/ATM only jump when the slow quote poll lands.
            _bare = token.split(":", 1)[1] if ":" in token.split(".", 1)[0] else token
            _orig_decode = ws.access_token_to_hsmtoken
            _tok_attr = "_FyersDataSocket__access_token"

            def _decode_jwt() -> bool:
                saved = getattr(ws, _tok_attr)
                if _bare and _bare != saved:
                    setattr(ws, _tok_attr, _bare)
                try:
                    return bool(_orig_decode())
                finally:
                    setattr(ws, _tok_attr, saved)

            ws.access_token_to_hsmtoken = _decode_jwt
            self._ws = ws
            self._mode = "ws"
            with self._lock:
                self._started = True
            threading.Thread(target=ws.connect, name="fyers-ltp-ws", daemon=True).start()
            return True
        except Exception as e:
            self._last_err = str(e)
            self._ws = None
            return False

    def _start_poll_loop(self) -> None:
        if self._poll_stop is not None and not self._poll_stop.is_set():
            return
        stop = threading.Event()
        self._poll_stop = stop
        if self._ws is None:
            self._mode = "quotes"
        with self._lock:
            self._started = True

        def loop() -> None:
            while not stop.wait(2.0):
                try:
                    self._poll_quotes_once()
                except Exception as e:
                    self._last_err = str(e)

        threading.Thread(target=loop, name="fyers-ltp-poll", daemon=True).start()

    def _resolve_pair(self, sym: str) -> tuple[int, int] | None:
        with self._lock:
            want = dict(self._want)
        pair = want.get(sym)
        if pair is not None:
            return pair
        bare = sym.replace("NSE:", "").replace("BSE:", "")
        for k, p in want.items():
            if k.replace("NSE:", "").replace("BSE:", "") == bare:
                return p
        return None

    def _poll_quotes_once(self) -> None:
        """REST quotes only as a socket fallback. A live socket does not spend the free bucket."""
        from market.fyers_budget import try_consume

        now = time.monotonic()
        socket_alive = self._ws is not None and (now - self._last_ws_rx) < _QUOTES_FALLBACK_SEC
        # A socket that keeps echoing the same index print must not hide a live quote.
        stale_px = 12.0
        # CE/PE go quiet while the index socket stays up. Refresh those in 2s, not 12.
        option_stale = 2.0

        def _quiet_after(sym: str) -> float:
            bare = sym.split(":")[-1]
            if bare.endswith("CE") or bare.endswith("PE"):
                return option_stale
            return stale_px

        with self._lock:
            topbar = dict(self._want_topbar)
            pinned = dict(self._want_pinned)
            want = dict(self._want)
            live = {k: v for k, v in self._want_live.items() if k not in self._want_topbar and k not in self._want_pinned}
        anchors = {**topbar, **pinned}
        need: dict[str, tuple[int, int]] = {}
        if socket_alive:
            for sym, pair in anchors.items():
                changed = self._last_px_change.get(sym, 0.0)
                if changed <= 0 or now - changed >= _quiet_after(sym):
                    need[sym] = pair
            # Index ticks keep the socket "alive" while option symbols stop.
            # Refresh the quiet ones or Flip's CE/PE stay on the last print.
            quiet = []
            for sym, pair in live.items():
                if sym in need:
                    continue
                changed = self._last_px_change.get(sym, 0.0)
                if changed <= 0 or now - changed >= _quiet_after(sym):
                    quiet.append((changed, sym, pair))
            quiet.sort()
            for _changed, sym, pair in quiet:
                need[sym] = pair
                if len(need) >= 40:
                    break
            option_due = any(sym.split(":")[-1].endswith(("CE", "PE")) for sym in need)
            gap = option_stale if option_due else stale_px
            if not need or now - self._last_rest_poll < gap:
                return
        else:
            if now - self._last_rest_poll < _QUOTES_FALLBACK_SEC:
                return
            need.update(anchors)
            for sym, pair in live.items():
                if sym in need or sym not in want:
                    continue
                if len(need) >= 40:
                    break
                need[sym] = pair
        if not need or not try_consume("quotes"):
            return
        self._last_rest_poll = now
        self._fetch_quote_rows(need)

    def _fetch_quote_rows(self, want: dict[str, tuple[int, int]]) -> None:
        if not want:
            return
        hdr = access_token_header()
        if not hdr:
            return
        started = time.monotonic()
        symbols = list(want.keys())[:_QUOTES_PER_REQUEST]
        r = requests.get(
            _QUOTES_URL,
            params={"symbols": ",".join(symbols)},
            headers={"Authorization": hdr},
            timeout=1.5,
        )
        data = r.json() if r.content else {}
        if not isinstance(data, dict):
            return
        if str(data.get("s") or "").lower() not in ("ok", "") and data.get("code") not in (200, None, 0):
            msg = str(data.get("message") or data)
            self._last_err = msg
            try:
                from market.fyers_budget import note_rate_limit

                note_rate_limit(int(r.status_code or 0), msg)
            except Exception:
                pass
            # Token died mid-session — force UI back to Connect Fyers.
            code = data.get("code")
            low = msg.lower()
            if code in (401, 403, -16, -17) or "token" in low or "auth" in low or "login" in low:
                try:
                    self._stop_feeds()
                except Exception:
                    pass
            return
        rows = data.get("d") or data.get("data") or []
        if not isinstance(rows, list):
            return
        for row in rows:
            if not isinstance(row, dict):
                continue
            v = row.get("v") if isinstance(row.get("v"), dict) else row
            if not isinstance(v, dict):
                continue
            sym = str(row.get("n") or v.get("symbol") or v.get("n") or "").strip().upper()
            if not sym:
                continue
            if ":" not in sym:
                sym = _exchange_symbol(sym)
            ltp, extras = _sanitize_index_quote(sym, _px(v.get("lp") or v.get("ltp")), _quote_extras(v))
            if ltp <= 0:
                continue
            if not _atp_is_today(_px(v.get("tt") or v.get("last_traded_time"))):
                extras.pop("atp", None)
            pair = self._resolve_pair(sym)
            if pair is None:
                continue
            # A socket print that actually changed the price wins.
            # The same repeated print must not block a newer quote.
            changed = self._last_px_change.get(sym, 0.0)
            bare = sym.split(":")[-1]
            hold = 2.0 if bare.endswith("CE") or bare.endswith("PE") else 8.0
            if changed > 0 and time.monotonic() - changed < hold:
                continue
            tid, seg = pair
            now_px = time.monotonic()
            prev_px = self._last_px.get(sym)
            if prev_px is None or abs(prev_px - ltp) >= 0.01:
                self._last_px[sym] = ltp
                self._last_px_change[sym] = now_px
            self._emit(tid, seg, ltp, _px(v.get("tt")), extras, from_rest=True)

    def _on_ws_message(self, msg: Any) -> None:
        if isinstance(msg, list):
            for item in msg:
                self._on_ws_message(item)
            return
        if not isinstance(msg, dict):
            return
        nested = msg.get("d")
        if isinstance(nested, list) and not (msg.get("symbol") or msg.get("ltp") or msg.get("lp")):
            for item in nested:
                self._on_ws_message(item)
            return
        sym = str(msg.get("symbol") or msg.get("n") or "").strip().upper()
        if not sym:
            return
        if ":" not in sym:
            sym = _exchange_symbol(sym)
        px = 0.0
        for key in ("ltp", "lp", "index_val", "last_traded_price"):
            px = _px(msg.get(key))
            if px > 0:
                break
        ltp, extras = _sanitize_index_quote(sym, px, _quote_extras(msg))
        if ltp <= 0:
            return
        try:
            ltt = float(msg.get("last_traded_time") or msg.get("ltt") or msg.get("exch_feed_time") or msg.get("tt") or 0.0)
        except Exception:
            ltt = 0.0
        if ltt > 1e12:
            ltt = ltt / 1000.0
        if not _atp_is_today(ltt):
            extras.pop("atp", None)
        pair = self._resolve_pair(sym)
        if pair is None:
            return
        now_rx = time.monotonic()
        self._last_ws_rx = now_rx
        self._last_sym_rx[sym] = now_rx
        prev_px = self._last_px.get(sym)
        if prev_px is None or abs(prev_px - ltp) >= 0.01:
            self._last_px[sym] = ltp
            self._last_px_change[sym] = now_rx
        tid, seg = pair
        self._emit(tid, seg, ltp, ltt, extras)

    def _emit(
        self,
        tid: int,
        seg: int,
        ltp: float,
        ltt: float,
        extras: dict[str, float] | None = None,
        from_rest: bool = False,
    ) -> None:
        self._rx += 1
        # Only a socket print owns the token. A REST snapshot must not block the live tape.
        if not from_rest:
            self._last_emit_mono[int(tid)] = time.monotonic()
        remember_ltp(tid, ltp)
        fn = self._on_ltp
        if fn:
            payload = dict(extras or {})
            if from_rest:
                payload["fromRest"] = 1.0
            fn(int(tid), int(seg), float(ltp), float(ltt), payload)


_FEED: FyersLtpFeed | None = None
_FEED_LOCK = threading.Lock()


def get_fyers_ltp_feed() -> FyersLtpFeed:
    global _FEED
    with _FEED_LOCK:
        if _FEED is None:
            _FEED = FyersLtpFeed()
        return _FEED
