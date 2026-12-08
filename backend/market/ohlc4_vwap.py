"""Session VWAP for one option, built from 1-minute OHLC4 typical price.

typical = (open + high + low + close) / 4
VWAP = sum(typical × volume) / sum(volume) from 09:15 IST.
A session with no volume falls back to the plain average of those typical prices.
"""

from __future__ import annotations

import math
import time
from datetime import datetime
from typing import Any
from zoneinfo import ZoneInfo

IST = ZoneInfo("Asia/Kolkata")
_CACHE: dict[int, tuple[float, dict[str, Any]]] = {}
_CACHE_SEC = 12.0


def ohlc4(open_: object, high: object, low: object, close: object) -> float | None:
    try:
        vals = [float(open_), float(high), float(low), float(close)]
    except (TypeError, ValueError):
        return None
    if any(not math.isfinite(v) or v <= 0 for v in vals):
        return None
    return (vals[0] + vals[1] + vals[2] + vals[3]) / 4.0


def session_open_epoch(now: float | None = None) -> int:
    """09:15:00 IST of the session that contains `now`."""
    ist = datetime.fromtimestamp(time.time() if now is None else float(now), IST)
    opened = ist.replace(hour=9, minute=15, second=0, microsecond=0)
    return int(opened.timestamp())


def vwap_from_bars(bars: list[dict[str, Any]], session_start: int) -> dict[str, Any]:
    """Volume-weighted OHLC4. Zero-volume bars are kept only for the no-volume average."""
    by_time: dict[int, dict[str, Any]] = {}
    for bar in bars:
        try:
            stamp = int(bar.get("time") or 0)
        except (TypeError, ValueError):
            continue
        if stamp < int(session_start):
            continue
        typical = ohlc4(bar.get("open"), bar.get("high"), bar.get("low"), bar.get("close"))
        if typical is None:
            continue
        try:
            volume = float(bar.get("volume") or 0)
        except (TypeError, ValueError):
            volume = 0.0
        if not math.isfinite(volume) or volume < 0:
            volume = 0.0
        by_time[stamp] = {"tp": typical, "volume": volume}

    sum_tp_vol = 0.0
    sum_vol = 0.0
    sum_tp = 0.0
    last_ohlc4: float | None = None
    for stamp in sorted(by_time):
        row = by_time[stamp]
        typical = float(row["tp"])
        volume = float(row["volume"])
        sum_tp += typical
        last_ohlc4 = typical
        if volume > 0:
            sum_tp_vol += typical * volume
            sum_vol += volume

    count = len(by_time)
    if sum_vol > 0:
        vwap = sum_tp_vol / sum_vol
    elif count > 0:
        vwap = sum_tp / count
    else:
        vwap = None
    return {
        "vwap": None if vwap is None else round(vwap, 4),
        "bars": count,
        "volume": round(sum_vol, 2),
        "sumTpVol": round(sum_tp_vol, 4),
        "sumVol": round(sum_vol, 4),
        "lastOhlc4": None if last_ohlc4 is None else round(last_ohlc4, 4),
    }


def _session_bars(symbol: str, session_start: int, now_epoch: int) -> list[dict[str, Any]]:
    """1-minute bars for this option. The shared quote budget does not block this read."""
    import requests

    from market.fyers_ltp import access_token_header, has_access_token

    if not has_access_token():
        return []
    header = access_token_header()
    if not header:
        return []
    try:
        response = requests.get(
            "https://api-t1.fyers.in/data/history",
            params={
                "symbol": symbol,
                "resolution": "1",
                "date_format": "1",
                "range_from": datetime.fromtimestamp(session_start, IST).strftime("%Y-%m-%d"),
                "range_to": datetime.fromtimestamp(now_epoch, IST).strftime("%Y-%m-%d"),
                "cont_flag": "1",
            },
            headers={"Authorization": header},
            timeout=12,
        )
        data = response.json() if response.content else {}
    except Exception:
        return []
    if not isinstance(data, dict) or data.get("s") != "ok":
        return []
    bars: list[dict[str, Any]] = []
    for candle in data.get("candles") or []:
        if isinstance(candle, (list, tuple)) and len(candle) >= 5:
            bars.append({
                "time": int(candle[0]),
                "open": float(candle[1]),
                "high": float(candle[2]),
                "low": float(candle[3]),
                "close": float(candle[4]),
                "volume": float(candle[5]) if len(candle) > 5 else 0.0,
            })
    return bars


def vwap_for_iids(instrument_ids: list[int], now: float | None = None) -> list[dict[str, Any]]:
    """Volume-weighted OHLC4 VWAP of each option from 09:15 IST."""
    from market.fyers_ltp import fyers_symbol_for_iid

    stamp = time.time() if now is None else float(now)
    start = session_open_epoch(stamp)
    rows: list[dict[str, Any]] = []
    seen: set[int] = set()
    for raw in instrument_ids:
        try:
            iid = int(raw)
        except (TypeError, ValueError):
            continue
        if iid <= 0 or iid in seen:
            continue
        seen.add(iid)
        cached = _CACHE.get(iid)
        if cached and stamp - cached[0] < _CACHE_SEC:
            rows.append(cached[1])
            continue
        symbol = fyers_symbol_for_iid(iid)
        if not symbol:
            row = {"iid": iid, "ok": False, "error": "No Fyers symbol for this option."}
            rows.append(row)
            continue
        stats = vwap_from_bars(_session_bars(symbol, start, int(stamp) + 5), start)
        row = {"iid": iid, "ok": stats["vwap"] is not None, "symbol": symbol, **stats}
        if not row["ok"]:
            row["error"] = "No 09:15 session candles yet."
        _CACHE[iid] = (stamp, row)
        rows.append(row)
    return rows


def assert_ohlc4() -> None:
    if ohlc4(10, 14, 8, 12) != 11:
        raise AssertionError("ohlc4")
    if ohlc4(0, 10, 10, 10) is not None:
        raise AssertionError("ohlc4 rejects a blank open")
    start = session_open_epoch(datetime(2026, 12, 8, 10, 0, tzinfo=IST).timestamp())
    early = start - 60
    bars = [
        {"time": early, "open": 100, "high": 100, "low": 100, "close": 100, "volume": 500},
        {"time": start, "open": 10, "high": 12, "low": 8, "close": 10, "volume": 100},
        {"time": start + 60, "open": 18, "high": 22, "low": 16, "close": 20, "volume": 100},
    ]
    # typical 10 and 19, equal volume → 14.5
    stats = vwap_from_bars(bars, start)
    if stats["bars"] != 2 or abs(float(stats["vwap"]) - 14.5) > 1e-9:
        raise AssertionError(f"weighted vwap {stats}")
    if stats["lastOhlc4"] != 19:
        raise AssertionError("last ohlc4")
    flat = vwap_from_bars(
        [
            {"time": start, "open": 10, "high": 10, "low": 10, "close": 10, "volume": 0},
            {"time": start + 60, "open": 20, "high": 20, "low": 20, "close": 20, "volume": 0},
        ],
        start,
    )
    if flat["vwap"] != 15:
        raise AssertionError("zero volume average")
    empty = vwap_from_bars([], start)
    if empty["vwap"] is not None or empty["bars"] != 0:
        raise AssertionError("empty session")
