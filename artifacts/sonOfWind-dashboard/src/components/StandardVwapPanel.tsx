import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { ChainResolved, ChainResolveResponse } from "@/types/market";
import {
  fyersOwnsLtp,
  fyersPrintAgeMs,
  peekFyersWsLtp,
  peekLiveAtp,
  peekLiveLtp,
  peekLiveTick,
  quoteSeenAgeMs,
  socketPrintAgeMs,
  subscribeLiveLtp,
} from "@/context/LiveLtpContext";
import { setHotFocus } from "@/lib/hotFocus";
import { fmtPnl, fmtPrice, fmtQty } from "@/lib/formatNumber";
import { apiFetch } from "@/lib/backend";
import { bumpPositionsRefresh, clearLocalPosition, setLocalLongPosition, setLocalShortPosition } from "@/lib/ixPortfolio";
import { subscribeMdTouchline } from "@/lib/mdRegistry";
import { plausibleSpotPx } from "@/lib/liveAtmStrike";
import { ixOrderRejectedMessage, xtsOwnOrderFill } from "@/lib/xtsOrder";
import { toast } from "@/hooks/use-toast";
import type { IndexName } from "@/pages/Dashboard";
import {
  FLIP,
  MARK_TICK_RUPEES,
  confirmMtm,
  confirmQuote,
  istNow,
  longMark,
  markJumpPoints,
  parseFlipLots,
  sellQuantity,
  shortMark,
  stageAtm,
  tradableQuote,
  type MtmHold,
  type QuoteHold,
} from "@/lib/flipRules";
import {
  VWAP,
  applyCover,
  applyFlipBuy,
  applyFlipSell,
  clockSecs,
  defaultVwapSettings,
  formatClock,
  holdBand,
  moneyDraft,
  msUntilSecs,
  parseVwapClock,
  perLotFromTotal,
  priceBand,
  scaleTotalBox,
  strikeLockSecs,
  totalBox,
  vwapAtmFromSynthetic,
  vwapClockDraft,
  vwapDecision,
  vwapEntryDue,
  vwapProfitTick,
  vwapStrikeLockDue,
  type BandHold,
  type VwapAction,
  type VwapEntryMode,
  type VwapLeg,
} from "@/lib/standardVwapRules";

const SESSION_KEY = "sow_std_vwap_v1";
const GUARD_MS = 200;
const CHAIN_MS = 20_000;
const VWAP_POLL_MS = 15_000;
const VWAP_STALE_MS = 90_000;
const ORDER_BACKOFF_MS = 2_000;
const MARK_HOLD_MS = 1_000;

type LogKind = "entry" | "exit" | "error" | "info";
type VwapLog = { id: number; ts: number; text: string; kind: LogKind };
type Venue = "demo" | "live";

type OpenLeg = VwapLeg & {
  strike: number;
  iid: number;
  segment: number;
  expiry: string;
};

type PairLock = {
  strike: number;
  segment: number;
  ceIid: number;
  peIid: number;
  expiry: string;
  lots: number;
};

type VwapPrint = { vwap: number | null; lastOhlc4: number | null; at: number };

type SessionStore = {
  sessionDate: string;
  lots: number;
  stepPerLot: number;
  lockPerLot: number;
  tradeLots: number;
  floor: number;
  peak: number | null;
  cycleBase: number;
  realized: number;
  legs: OpenLeg[];
  pairLock: PairLock | null;
  entryDone: boolean;
  started: boolean;
  venue: Venue;
  entryMode: VwapEntryMode;
  entryClock: string;
  logs: VwapLog[];
  logId: number;
};

type OrderSent = {
  filledQty: number;
  fillPx: number | null;
  rate: number | null;
  counted: boolean;
  error: string | null;
  leftWorking?: boolean;
};

const quoteHold = new Map<number, QuoteHold>();
const openQty = new Map<number, number>();
const bandHold = new Map<number, BandHold>();
let mtmHold: MtmHold | null = null;
let mtmBook = "";

function emptyStore(today: string): SessionStore {
  const settings = defaultVwapSettings();
  return {
    sessionDate: today,
    lots: VWAP.lots,
    stepPerLot: settings.stepPerLot,
    lockPerLot: settings.lockPerLot,
    tradeLots: 0,
    floor: 0,
    peak: null,
    cycleBase: 0,
    realized: 0,
    legs: [],
    pairLock: null,
    entryDone: false,
    started: false,
    venue: "demo",
    entryMode: "timer",
    entryClock: "09:15:00",
    logs: [],
    logId: 1,
  };
}

function fmtStrike(strike: number): string {
  return Math.round(strike).toLocaleString("en-IN");
}

function rememberQty(legs: readonly { iid: number; qty: number }[]): void {
  openQty.clear();
  for (const leg of legs) if (leg.iid > 0 && leg.qty > 0) openQty.set(leg.iid, leg.qty);
}

/** A premium that has not changed is still a price. Stuck means the feed has gone quiet. */
const FEED_STALE_MS = 15_000;

function quoteAgeMs(iid: number): number | null {
  const ages: number[] = [];
  const tick = peekLiveTick(iid);
  const now = performance.now();
  if (tick && tick.ltpAt > 0) ages.push(now - tick.ltpAt);
  if (tick && tick.bookAt > 0) ages.push(now - tick.bookAt);
  for (const age of [quoteSeenAgeMs(iid), fyersPrintAgeMs(iid), socketPrintAgeMs(iid)]) {
    if (age != null) ages.push(age);
  }
  if (!ages.length) return null;
  return Math.min(...ages);
}

function quotesAreLive(ids: number[]): boolean {
  return ids.every((id) => {
    const age = quoteAgeMs(id);
    return age == null || age <= FEED_STALE_MS;
  });
}

function rawQuote(iid: number): number | null {
  if (!(iid > 0)) return null;
  const live = peekLiveLtp(iid);
  if (fyersOwnsLtp(iid)) return tradableQuote(live, true);
  const ws = peekFyersWsLtp(iid);
  if (ws != null && ws > 0) {
    const px = tradableQuote(ws, true);
    if (px != null) return px;
  }
  return tradableQuote(live, true);
}

function decisionPx(iid: number): number | null {
  const age = quoteAgeMs(iid);
  if (age != null && age > FEED_STALE_MS) return null;
  const raw = rawQuote(iid);
  const qty = openQty.get(iid) ?? 0;
  const cap = qty > 0 ? markJumpPoints(qty) : Number.POSITIVE_INFINITY;
  const next = confirmQuote(quoteHold.get(iid) ?? null, raw, Date.now(), 10, qty > 0 ? MARK_HOLD_MS : 400, cap);
  if (next.held) quoteHold.set(iid, next.held);
  return next.px;
}

function displayPx(iid: number): number | null {
  const raw = rawQuote(iid);
  if (raw != null) return raw;
  const px = peekLiveLtp(iid);
  return typeof px === "number" && Number.isFinite(px) && px > 0 ? px : null;
}

function stableOpenMtm(bookKey: string, open: number | null): number | null {
  if (bookKey !== mtmBook) {
    mtmBook = bookKey;
    mtmHold = null;
  }
  const step = confirmMtm(mtmHold, open, Date.now(), MARK_TICK_RUPEES, MARK_HOLD_MS);
  mtmHold = step.held;
  return step.mtm;
}

function spotNow(chain: ChainResolved): number | null {
  const px = decisionPx(chain.spotToken);
  const ok = plausibleSpotPx(chain.index, px ?? undefined);
  return typeof ok === "number" ? ok : null;
}

function shownSpot(chain: ChainResolved): number | null {
  const live = spotNow(chain);
  if (live != null) return live;
  const snap = plausibleSpotPx(chain.index, chain.spotLtp);
  return typeof snap === "number" ? snap : null;
}

function rowAt(chain: ChainResolved, strike: number): { ce: number; pe: number } | null {
  const row = chain.instrumentMap?.[String(strike)];
  if (!row || !(row.ce > 0) || !(row.pe > 0)) return null;
  return row;
}

function chainStrikes(chain: ChainResolved): number[] {
  return Object.keys(chain.instrumentMap || {})
    .map((key) => Number(key))
    .filter((n) => Number.isFinite(n) && n > 0);
}

function strikeOnChain(chain: ChainResolved, seed: number, px: (iid: number) => number | null): { strike: number; synth: number | null } {
  return vwapAtmFromSynthetic({
    seed,
    step: Number(chain.step) || FLIP.strikeStep,
    strikes: chainStrikes(chain),
    quote: (strike) => {
      const row = rowAt(chain, strike);
      if (!row) return null;
      return { ce: px(row.ce), pe: px(row.pe) };
    },
  });
}

function readLeg(raw: unknown): OpenLeg | null {
  if (!raw || typeof raw !== "object") return null;
  const leg = raw as Partial<OpenLeg>;
  if (leg.side !== "CE" && leg.side !== "PE") return null;
  if (leg.mode !== "short" && leg.mode !== "long") return null;
  const strike = Number(leg.strike);
  const iid = Number(leg.iid);
  const segment = Number(leg.segment);
  const qty = Number(leg.qty);
  const sellFill = Number(leg.sellFill);
  const buyAvg = Number(leg.buyAvg);
  if (!(strike > 0) || !(iid > 0) || !(segment > 0) || !(qty > 0)) return null;
  if (leg.mode === "short" && !(sellFill > 0)) return null;
  if (leg.mode === "long" && !(buyAvg > 0)) return null;
  const armed = leg.armed === "above" || leg.armed === "below" ? leg.armed : null;
  return {
    side: leg.side,
    mode: leg.mode,
    qty,
    sellFill: sellFill > 0 ? sellFill : 0,
    buyAvg: buyAvg > 0 ? buyAvg : null,
    armed,
    strike,
    iid,
    segment,
    expiry: typeof leg.expiry === "string" ? leg.expiry : "",
  };
}

function readLock(raw: unknown): PairLock | null {
  if (!raw || typeof raw !== "object") return null;
  const lock = raw as Partial<PairLock>;
  const strike = Number(lock.strike);
  const segment = Number(lock.segment);
  const ceIid = Number(lock.ceIid);
  const peIid = Number(lock.peIid);
  const lots = Number(lock.lots);
  if (!(strike > 0) || !(segment > 0) || !(ceIid > 0) || !(peIid > 0) || !(lots > 0)) return null;
  return { strike, segment, ceIid, peIid, expiry: typeof lock.expiry === "string" ? lock.expiry : "", lots };
}

function loadStore(): SessionStore {
  const clock = istNow();
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return emptyStore(clock.date);
    const parsed = JSON.parse(raw) as Partial<SessionStore>;
    const lotsParsed = parseFlipLots(String(parsed.lots ?? VWAP.lots));
    const lots = lotsParsed.ok ? lotsParsed.lots : VWAP.lots;
    const stepPerLot = Number(parsed.stepPerLot) > 0 ? Number(parsed.stepPerLot) : VWAP.stepPerLot;
    const lockPerLot = Number(parsed.lockPerLot) > 0 ? Number(parsed.lockPerLot) : VWAP.lockPerLot;
    const entryMode: VwapEntryMode = parsed.entryMode === "normal" ? "normal" : "timer";
    const entryClock = parseVwapClock(String(parsed.entryClock ?? "09:15:00")) != null ? String(parsed.entryClock) : "09:15:00";
    const venue: Venue = parsed.venue === "live" ? "live" : "demo";
    if (parsed.sessionDate !== clock.date) {
      return { ...emptyStore(clock.date), lots, stepPerLot, lockPerLot, venue, entryMode, entryClock };
    }
    const legs = (Array.isArray(parsed.legs) ? parsed.legs : []).map(readLeg).filter((leg): leg is OpenLeg => leg != null).slice(0, 2);
    const logs = Array.isArray(parsed.logs)
      ? parsed.logs.filter(
          (row): row is VwapLog => !!row && typeof row === "object" && typeof row.id === "number" && typeof row.text === "string",
        )
      : [];
    return {
      sessionDate: clock.date,
      lots,
      stepPerLot,
      lockPerLot,
      tradeLots: Number(parsed.tradeLots) > 0 ? Number(parsed.tradeLots) : 0,
      floor: Number(parsed.floor) > 0 ? Number(parsed.floor) : 0,
      peak: typeof parsed.peak === "number" && Number.isFinite(parsed.peak) ? parsed.peak : null,
      cycleBase: Number(parsed.cycleBase) || 0,
      realized: Number(parsed.realized) || 0,
      legs,
      pairLock: readLock(parsed.pairLock),
      entryDone: Boolean(parsed.entryDone),
      started: Boolean(parsed.started),
      venue,
      entryMode,
      entryClock,
      logs: logs.slice(0, 80),
      logId: logs.reduce((max, row) => Math.max(max, row.id), 0) + 1,
    };
  } catch {
    return emptyStore(clock.date);
  }
}

function legMark(leg: OpenLeg, px: number | null): number | null {
  if (px == null) return null;
  return leg.mode === "short" ? shortMark(leg.sellFill, px, leg.qty) : longMark(leg.buyAvg ?? 0, px, leg.qty);
}

function freshVwap(row: VwapPrint | undefined): number | null {
  if (!row || row.vwap == null || !(row.vwap > 0)) return null;
  if (Date.now() - row.at > VWAP_STALE_MS) return null;
  return row.vwap;
}

/** Session VWAP is on the card before any order. A print from before 09:15 is ignored. */
function deskVwap(iid: number, row: VwapPrint | undefined): number | null {
  const now = clockSecs(istNow());
  const open = 9 * 3600 + 15 * 60;
  if (now < open) return null;
  const atp = peekLiveAtp(iid, Date.now() - (now - open) * 1000);
  if (atp != null && atp > 0) return atp;
  return freshVwap(row);
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="cd-field">
      <span className="cd-field__label">{label}</span>
      {children}
    </label>
  );
}

function LivePx({ iid }: { iid: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const paint = () => {
      const node = ref.current;
      if (!node) return;
      const px = displayPx(iid);
      node.textContent = px == null ? "—" : px.toFixed(2);
    };
    paint();
    const stop = subscribeLiveLtp(iid, paint);
    const id = window.setInterval(paint, 400);
    return () => {
      stop();
      window.clearInterval(id);
    };
  }, [iid]);
  return <span ref={ref} className="tabular-nums" />;
}

export default function StandardVwapPanel({ index, active }: { index: IndexName; active: boolean }) {
  const boot = useRef<SessionStore | null>(null);
  if (!boot.current) {
    boot.current = loadStore();
    rememberQty(boot.current.legs);
  }
  const initial = boot.current;

  const [lots, setLots] = useState(initial.lots);
  const [draftLots, setDraftLots] = useState(String(initial.lots));
  const [stepPerLot, setStepPerLot] = useState(initial.stepPerLot);
  const [lockPerLot, setLockPerLot] = useState(initial.lockPerLot);
  const [stepBox, setStepBox] = useState(totalBox(initial.stepPerLot, initial.lots));
  const [lockBox, setLockBox] = useState(totalBox(initial.lockPerLot, initial.lots));
  const [tradeLots, setTradeLots] = useState(initial.tradeLots);
  const [floor, setFloor] = useState(initial.floor);
  const [peak, setPeak] = useState<number | null>(initial.peak);
  const [cycleBase, setCycleBase] = useState(initial.cycleBase);
  const [realized, setRealized] = useState(initial.realized);
  const [legs, setLegs] = useState<OpenLeg[]>(initial.legs);
  const [pairLock, setPairLock] = useState<PairLock | null>(initial.pairLock);
  const [entryDone, setEntryDone] = useState(initial.entryDone);
  const [started, setStarted] = useState(initial.started);
  const [venue, setVenue] = useState<Venue>(initial.venue);
  const [entryMode, setEntryMode] = useState<VwapEntryMode>(initial.entryMode);
  const [entryClock, setEntryClock] = useState(initial.entryClock);
  const [logs, setLogs] = useState<VwapLog[]>(initial.logs);
  const [busy, setBusy] = useState(false);
  const [chain, setChain] = useState<ChainResolved | null>(null);
  const [expiryLabel, setExpiryLabel] = useState("");
  const [chainNote, setChainNote] = useState("");
  const [vwapMap, setVwapMap] = useState<Map<number, VwapPrint>>(new Map());
  const [markTick, setMarkTick] = useState(0);

  const lotsRef = useRef(lots);
  const stepRef = useRef(stepPerLot);
  const lockPerRef = useRef(lockPerLot);
  const tradeLotsRef = useRef(tradeLots);
  const floorRef = useRef(floor);
  const peakRef = useRef(peak);
  const cycleBaseRef = useRef(cycleBase);
  const realizedRef = useRef(realized);
  const legsRef = useRef(legs);
  const lockRef = useRef(pairLock);
  const entryDoneRef = useRef(entryDone);
  const startedRef = useRef(started);
  const venueRef = useRef(venue);
  const entryModeRef = useRef(entryMode);
  const entryClockRef = useRef(entryClock);
  const chainRef = useRef(chain);
  const vwapRef = useRef(vwapMap);
  const activeRef = useRef(active);
  const indexRef = useRef(index);
  const busyRef = useRef(false);
  const tickingRef = useRef(false);
  const backoffRef = useRef(0);
  const notedRef = useRef(new Map<string, string>());
  const logIdRef = useRef(initial.logId);
  const sessionDateRef = useRef(initial.sessionDate);
  const shownRef = useRef(0);
  const flatArmRef = useRef(new Map<"CE" | "PE", "above" | "below">());
  const watchIdsRef = useRef<{ iid: number; segment: number }[]>([]);

  lotsRef.current = lots;
  stepRef.current = stepPerLot;
  lockPerRef.current = lockPerLot;
  tradeLotsRef.current = tradeLots;
  floorRef.current = floor;
  peakRef.current = peak;
  cycleBaseRef.current = cycleBase;
  realizedRef.current = realized;
  legsRef.current = legs;
  lockRef.current = pairLock;
  entryDoneRef.current = entryDone;
  startedRef.current = started;
  venueRef.current = venue;
  entryModeRef.current = entryMode;
  entryClockRef.current = entryClock;
  chainRef.current = chain;
  vwapRef.current = vwapMap;
  activeRef.current = active;
  indexRef.current = index;

  const pushLog = useCallback((text: string, kind: LogKind) => {
    const row: VwapLog = { id: logIdRef.current++, ts: Date.now(), text, kind };
    setLogs((prev) => [row, ...prev].slice(0, 80));
  }, []);

  const note = useCallback(
    (key: string, text: string, kind: LogKind) => {
      if (notedRef.current.get(key) === text) return;
      notedRef.current.set(key, text);
      pushLog(text, kind);
    },
    [pushLog],
  );

  const commitLegs = useCallback((next: OpenLeg[]) => {
    legsRef.current = next;
    rememberQty(next);
    setLegs(next);
  }, []);

  const commitLock = useCallback((next: PairLock | null) => {
    lockRef.current = next;
    setPairLock(next);
  }, []);

  const commitProfit = useCallback((nextFloor: number, nextPeak: number | null) => {
    const rose = nextFloor > floorRef.current + 0.009;
    floorRef.current = nextFloor;
    peakRef.current = nextPeak;
    setFloor(nextFloor);
    setPeak(nextPeak);
    if (rose) {
      pushLog(
        `Profit floor ${fmtPrice(nextFloor)}${nextPeak != null ? `. Peak ${fmtPrice(nextPeak)}` : ""}. 80% trail.`,
        "info",
      );
    }
  }, [pushLog]);

  const addRealized = useCallback((pnl: number) => {
    const next = realizedRef.current + pnl;
    realizedRef.current = next;
    setRealized(next);
  }, []);

  const bookLocal = useCallback((leg: OpenLeg | null, iid: number, pnl?: number) => {
    if (venueRef.current !== "live") return;
    if (!leg) {
      clearLocalPosition(iid, pnl);
      return;
    }
    const symbol = `NIFTY ${Math.round(leg.strike)} ${leg.side} ${leg.expiry}`.trim();
    if (leg.mode === "short") {
      setLocalShortPosition({
        exchangeInstrumentID: leg.iid,
        exchangeSegment: leg.segment,
        qty: leg.qty,
        fillPx: leg.sellFill,
        tradingSymbol: symbol,
      });
    } else if (leg.buyAvg != null) {
      setLocalLongPosition({
        exchangeInstrumentID: leg.iid,
        exchangeSegment: leg.segment,
        qty: leg.qty,
        fillPx: leg.buyAvg,
        tradingSymbol: symbol,
      });
    }
  }, []);

  useEffect(() => {
    const store: SessionStore = {
      sessionDate: sessionDateRef.current,
      lots,
      stepPerLot,
      lockPerLot,
      tradeLots,
      floor,
      peak,
      cycleBase,
      realized,
      legs,
      pairLock,
      entryDone,
      started,
      venue,
      entryMode,
      entryClock,
      logs,
      logId: logIdRef.current,
    };
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(store));
    } catch {
      /* ignore quota */
    }
  }, [lots, stepPerLot, lockPerLot, tradeLots, floor, peak, cycleBase, realized, legs, pairLock, entryDone, started, venue, entryMode, entryClock, logs]);

  useEffect(() => {
    if (index !== "NIFTY" || (!active && !started && legs.length === 0 && !pairLock)) {
      setHotFocus("vwap", []);
      return;
    }
    let dead = false;
    const load = async () => {
      try {
        const res = (await apiFetch("/api/chain/resolve", {
          method: "POST",
          body: JSON.stringify({ index: "NIFTY", wings: 6, skipNotify: true, fast: true }),
        })) as ChainResolveResponse;
        if (dead) return;
        if (!res.ok) {
          setChainNote(res.error || "Chain not ready");
          return;
        }
        setChain(res);
        setExpiryLabel(res.expiryUi || res.expiryApi || "");
        setChainNote("");
        const pin: { exchangeSegment: number; exchangeInstrumentID: number }[] = [];
        if (res.spotSegment > 0 && res.spotToken > 0) {
          pin.push({ exchangeSegment: res.spotSegment, exchangeInstrumentID: res.spotToken });
        }
        const spot = plausibleSpotPx(res.index, res.spotLtp);
        const seed = spot != null ? stageAtm(spot) : res.atmStrike > 0 ? res.atmStrike : null;
        const strike = seed != null ? strikeOnChain(res, seed, displayPx).strike : res.atmStrike;
        const row = rowAt(res, strike);
        if (row && res.optionSegment > 0) {
          pin.push({ exchangeSegment: res.optionSegment, exchangeInstrumentID: row.ce });
          pin.push({ exchangeSegment: res.optionSegment, exchangeInstrumentID: row.pe });
        }
        const held = lockRef.current;
        if (held && res.optionSegment > 0 && held.strike !== strike) {
          const lockedRow = rowAt(res, held.strike);
          if (lockedRow) {
            pin.push({ exchangeSegment: res.optionSegment, exchangeInstrumentID: lockedRow.ce });
            pin.push({ exchangeSegment: res.optionSegment, exchangeInstrumentID: lockedRow.pe });
          }
        }
        for (const leg of legsRef.current) {
          pin.push({ exchangeSegment: leg.segment, exchangeInstrumentID: leg.iid });
        }
        const lock = lockRef.current;
        if (lock) {
          pin.push({ exchangeSegment: lock.segment, exchangeInstrumentID: lock.ceIid });
          pin.push({ exchangeSegment: lock.segment, exchangeInstrumentID: lock.peIid });
        }
        if (pin.length) {
          void subscribeMdTouchline(pin, () => dead);
          setHotFocus("vwap", pin);
        }
      } catch (err: unknown) {
        if (!dead) setChainNote(err instanceof Error ? err.message : "Chain not ready");
      }
    };
    void load();
    const id = window.setInterval(() => void load(), CHAIN_MS);
    return () => {
      dead = true;
      window.clearInterval(id);
    };
  }, [index, active, started, legs.length, pairLock]);

  const pullVwap = useCallback(async () => {
    const ids = watchIdsRef.current.filter((row) => row.iid > 0 && row.segment > 0);
    if (!ids.length) return;
    if (!activeRef.current && !startedRef.current && legsRef.current.length === 0) return;
    const next = new Map(vwapRef.current);
    const at = Date.now();
    try {
      const res = (await apiFetch("/api/vwap/ohlc4", {
        method: "POST",
        body: JSON.stringify({ instrumentIds: ids.map((inst) => inst.iid) }),
      })) as { ok?: boolean; rows?: { iid?: number; vwap?: number | null; lastOhlc4?: number | null; error?: string }[]; error?: string };
      const rows = Array.isArray(res?.rows) ? res.rows : [];
      if (!rows.length && res?.error) note("vwap-bars", `VWAP failed. ${res.error}`, "error");
      for (const row of rows) {
        const iid = Number(row.iid);
        if (!(iid > 0)) continue;
        const vwap = typeof row.vwap === "number" && row.vwap > 0 ? row.vwap : null;
        const lastOhlc4 = typeof row.lastOhlc4 === "number" && row.lastOhlc4 > 0 ? row.lastOhlc4 : null;
        next.set(iid, { vwap, lastOhlc4, at });
        if (vwap == null) note(`vwap-bars-${iid}`, row.error || "VWAP has no session bars yet.", "info");
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "VWAP bars failed";
      note("vwap-bars", `VWAP failed. ${message}`, "error");
    }
    vwapRef.current = next;
    setVwapMap(new Map(next));
  }, [note]);

  useEffect(() => {
    void pullVwap();
    const id = window.setInterval(() => void pullVwap(), VWAP_POLL_MS);
    return () => window.clearInterval(id);
  }, [pullVwap]);

  const sendOrder = useCallback(
    async (
      orderSide: "BUY" | "SELL",
      instrumentId: number,
      orderQuantity: number,
      segment: number,
      rush: boolean,
      fallbackRate?: number | null,
    ): Promise<OrderSent> => {
      const liveRate = decisionPx(instrumentId) ?? displayPx(instrumentId);
      const rate = liveRate ?? (fallbackRate != null && fallbackRate > 0 ? fallbackRate : null);
      const blank = (error: string): OrderSent => ({ filledQty: 0, fillPx: null, rate, counted: false, error });
      if (venueRef.current === "demo") {
        if (rate == null) return blank("No live quote. Demo order not booked.");
        return { filledQty: orderQuantity, fillPx: rate, rate, counted: true, error: null };
      }
      if (rate == null && !rush) return blank("No live quote. Order not sent.");
      let response: { ok?: boolean; error?: string; raw?: unknown } | null = null;
      const leftWorking = (message: string) => /rate-limited|left working/i.test(message);
      try {
        response = (await apiFetch("/api/ix/place_order", {
          method: "POST",
          body: JSON.stringify({
            orderType: "MARKET",
            productType: "NRML",
            timeInForce: "IOC",
            apiOrderSource: "WEBAPI",
            disclosedQuantity: 0,
            limitPrice: 0,
            stopPrice: 0,
            keepMarket: true,
            exchangeSegment: segment,
            exchangeInstrumentID: instrumentId,
            orderSide,
            orderQuantity,
            bookOnlyIfFilled: true,
          }),
        })) as { ok?: boolean; error?: string; raw?: unknown };
      } catch (err: unknown) {
        bumpPositionsRefresh();
        const message = err instanceof Error ? err.message : String(err);
        if (leftWorking(message)) return { filledQty: 0, fillPx: null, rate, counted: false, error: message, leftWorking: true };
        return blank(message);
      }
      bumpPositionsRefresh();
      const raw = response?.raw ?? response;
      const own = xtsOwnOrderFill(raw, instrumentId);
      const rejected = ixOrderRejectedMessage(raw) || ixOrderRejectedMessage(response) || response?.error || null;
      if (own) return { filledQty: own.qty, fillPx: own.px, rate, counted: true, error: null };
      return { filledQty: 0, fillPx: null, rate, counted: false, error: rejected || "Order not filled" };
    },
    [],
  );

  const replaceLeg = useCallback(
    (iid: number, next: OpenLeg | null) => {
      const rest = legsRef.current.filter((leg) => leg.iid !== iid);
      commitLegs(next ? [...rest, next] : rest);
      bookLocal(next, iid);
    },
    [bookLocal, commitLegs],
  );

  const flatten = useCallback(
    async (reason: string) => {
      flatArmRef.current.clear();
      let guard = 0;
      while (legsRef.current.length && guard < 4) {
        guard += 1;
        const batch = legsRef.current.slice();
        const before = batch.length;
        const sentRows = await Promise.all(
          batch.map(async (leg) => {
            const orderSide = leg.mode === "short" ? "BUY" : "SELL";
            const sent = await sendOrder(orderSide, leg.iid, leg.qty, leg.segment, true);
            return { leg, orderSide, sent };
          }),
        );
        for (const row of sentRows) {
          const live = legsRef.current.find((item) => item.iid === row.leg.iid);
          if (!live || !row.sent.counted || row.sent.fillPx == null || row.sent.filledQty <= 0) {
            pushLog(
              `Not booked. ${reason} ${row.orderSide} ${row.leg.side} ${fmtStrike(row.leg.strike)}. ${row.sent.error || ""}`.trim(),
              "error",
            );
            continue;
          }
          const closed = applyCover(live, row.sent.fillPx, row.sent.filledQty);
          addRealized(closed.booked);
          const next = closed.leg
            ? { ...live, ...closed.leg, strike: live.strike, iid: live.iid, segment: live.segment, expiry: live.expiry }
            : null;
          replaceLeg(live.iid, next);
          pushLog(
            `${reason} ${row.orderSide} ${live.side} ${fmtStrike(live.strike)} fill ${fmtPrice(row.sent.fillPx)} booked ${fmtPnl(closed.booked)}`,
            "exit",
          );
        }
        if (legsRef.current.length === before) {
          backoffRef.current = Date.now() + 250;
          return false;
        }
      }
      if (!legsRef.current.length) {
        commitLock(null);
        entryDoneRef.current = false;
        setEntryDone(false);
        bandHold.clear();
        flatArmRef.current.clear();
        pushLog(`${reason}. Card is flat.`, "info");
        return true;
      }
      return false;
    },
    [addRealized, commitLock, pushLog, replaceLeg, sendOrder],
  );

  const actOnLeg = useCallback(
    async (
      book: { side: "CE" | "PE"; iid: number; segment: number; strike: number; expiry: string },
      live: OpenLeg | null,
      action: VwapAction,
      vwap: number,
    ) => {
      const opening = action === "open-long" || action === "open-short";
      const orderSide = action === "open-short" || action === "flip-short" ? "SELL" : "BUY";
      const lotsNow = tradeLotsRef.current > 0 ? tradeLotsRef.current : lotsRef.current;
      const unit = sellQuantity("NIFTY", lotsNow);
      const qty = opening ? unit : (live?.qty ?? unit) * 2;
      if (!opening && !live) return;
      const sent = await sendOrder(orderSide, book.iid, qty, book.segment, false);
      if (!sent.counted || sent.fillPx == null || sent.filledQty <= 0) {
        pushLog(
          `Not booked. ${orderSide} ${book.side} ${fmtStrike(book.strike)} VWAP ${fmtPrice(vwap)}. ${sent.error || ""}`.trim(),
          "error",
        );
        backoffRef.current = Date.now() + ORDER_BACKOFF_MS;
        return;
      }
      if (opening) {
        const filled = Math.min(sent.filledQty, unit);
        const opened: OpenLeg = {
          side: book.side,
          mode: action === "open-long" ? "long" : "short",
          qty: filled,
          sellFill: action === "open-short" ? sent.fillPx : 0,
          buyAvg: action === "open-long" ? sent.fillPx : null,
          armed: action === "open-long" ? "above" : "below",
          strike: book.strike,
          iid: book.iid,
          segment: book.segment,
          expiry: book.expiry,
        };
        flatArmRef.current.delete(book.side);
        commitLegs([...legsRef.current.filter((item) => item.side !== book.side), opened]);
        bookLocal(opened, opened.iid);
        pushLog(
          `${orderSide} ${book.side} ${fmtStrike(book.strike)} ${action === "open-long" ? "above" : "below"} VWAP ${fmtPrice(vwap)}. Fill ${fmtPrice(sent.fillPx)} qty ${fmtQty(filled)}.`,
          "entry",
        );
        return;
      }
      const held = legsRef.current.find((item) => item.iid === book.iid) ?? live;
      if (!held) return;
      const applied = action === "flip-long" ? applyFlipBuy(held, sent.fillPx, sent.filledQty) : applyFlipSell(held, sent.fillPx, sent.filledQty);
      addRealized(applied.booked);
      if (applied.leg && applied.leg.mode === held.mode) {
        const retry: OpenLeg = { ...held, ...applied.leg, strike: held.strike, iid: held.iid, segment: held.segment, expiry: held.expiry };
        replaceLeg(held.iid, retry);
        pushLog(
          `${held.side} ${fmtStrike(held.strike)} partial ${orderSide} ${fmtQty(sent.filledQty)}. Still ${retry.mode} ${fmtQty(retry.qty)}.`,
          "info",
        );
        return;
      }
      if (!applied.leg) {
        replaceLeg(held.iid, null);
        const reopenSide = action === "flip-long" ? "BUY" : "SELL";
        const again = await sendOrder(reopenSide, held.iid, unit, held.segment, false, sent.fillPx);
        if (again.counted && again.fillPx != null && again.filledQty > 0) {
          const opened: OpenLeg = {
            ...held,
            mode: action === "flip-long" ? "long" : "short",
            qty: Math.min(again.filledQty, unit),
            sellFill: action === "flip-short" ? again.fillPx : held.sellFill,
            buyAvg: action === "flip-long" ? again.fillPx : null,
            armed: action === "flip-long" ? "above" : "below",
          };
          flatArmRef.current.delete(held.side);
          replaceLeg(held.iid, opened);
          pushLog(
            `FLIP ${held.side} ${fmtStrike(held.strike)} ${action === "flip-long" ? "above" : "below"} VWAP ${fmtPrice(vwap)}. ${reopenSide} ${fmtQty(opened.qty)} fill ${fmtPrice(again.fillPx)}. Booked ${fmtPnl(applied.booked)}.`,
            action === "flip-long" ? "entry" : "exit",
          );
          return;
        }
        flatArmRef.current.set(held.side, held.armed ?? (action === "flip-long" ? "below" : "above"));
        pushLog(
          `${held.side} ${fmtStrike(held.strike)} closed ${fmtPnl(applied.booked)}. The other side of the flip was not filled. ${again.error || ""}`.trim(),
          "error",
        );
        backoffRef.current = Date.now() + ORDER_BACKOFF_MS;
        return;
      }
      const next: OpenLeg = { ...held, ...applied.leg, strike: held.strike, iid: held.iid, segment: held.segment, expiry: held.expiry };
      flatArmRef.current.delete(held.side);
      replaceLeg(held.iid, next);
      pushLog(
        `FLIP ${held.side} ${fmtStrike(held.strike)} ${action === "flip-long" ? "above" : "below"} VWAP ${fmtPrice(vwap)}. ${orderSide} ${fmtQty(sent.filledQty)} fill ${fmtPrice(sent.fillPx)}. Now ${next.mode} ${fmtQty(next.qty)}. Booked ${fmtPnl(applied.booked)}.`,
        action === "flip-long" ? "entry" : "exit",
      );
    },
    [addRealized, bookLocal, commitLegs, pushLog, replaceLeg, sendOrder],
  );

  const engineRef = useRef<() => Promise<void>>(async () => {});

  const engine = useCallback(async () => {
    if (tickingRef.current) return;
    if (Date.now() < backoffRef.current && startedRef.current && !legsRef.current.length && !lockRef.current) return;
    tickingRef.current = true;
    busyRef.current = true;
    setBusy(true);
    try {
      if (!startedRef.current) {
        if (legsRef.current.length || lockRef.current) await flatten("STOP");
        return;
      }
      if (indexRef.current !== "NIFTY" && !legsRef.current.length && !lockRef.current) {
        note("index", "Nifty Standard VWAP trades NIFTY only.", "info");
        return;
      }

      const clock = istNow();
      const nowSecs = clockSecs(clock);
      const entrySecs = parseVwapClock(entryClockRef.current);
      const mode = entryModeRef.current;

      if (legsRef.current.length && quotesAreLive(legsRef.current.map((leg) => leg.iid))) {
        let open = 0;
        let ready = true;
        for (const leg of legsRef.current) {
          const mark = legMark(leg, decisionPx(leg.iid));
          if (mark == null) {
            ready = false;
            break;
          }
          open += mark;
        }
        const bookKey = legsRef.current.map((leg) => `${leg.iid}:${leg.mode}:${leg.qty}`).join("|");
        const stable = ready ? stableOpenMtm(bookKey, open) : null;
        const gross = stable == null ? null : stable + (realizedRef.current - cycleBaseRef.current);
        const lotsNow = tradeLotsRef.current > 0 ? tradeLotsRef.current : lotsRef.current;
        const profit = vwapProfitTick({
          mtm: gross,
          lots: lotsNow,
          floor: floorRef.current,
          peak: peakRef.current,
          stepPerLot: stepRef.current,
          lockPerLot: lockPerRef.current,
        });
        if (profit.floor !== floorRef.current || profit.peak !== peakRef.current) commitProfit(profit.floor, profit.peak);
        if (profit.square) {
          pushLog(`Trade MTM ${fmtPnl(gross)} touched floor ${fmtPrice(profit.floor)}. Closing the book.`, "exit");
          startedRef.current = false;
          setStarted(false);
          await flatten("LOCK");
          return;
        }
      }

      if (!lockRef.current && !legsRef.current.length) {
        if (!vwapStrikeLockDue(nowSecs, mode, entrySecs)) {
          const lockAt = entrySecs == null ? "—" : formatClock(strikeLockSecs(entrySecs));
          note("plan", `Timer ${entryClockRef.current}. Strike locks at ${lockAt}.`, "info");
          return;
        }
        const book = chainRef.current;
        if (!book) {
          note("chain", chainNote || "Expiry chain is not ready.", "info");
          return;
        }
        const spot = spotNow(book) ?? shownSpot(book);
        const seed = spot != null ? stageAtm(spot) : book.atmStrike > 0 ? book.atmStrike : null;
        if (seed == null) {
          note("spot", "No live spot. ATM not locked.", "info");
          return;
        }
        const picked = strikeOnChain(book, seed, displayPx);
        const row = rowAt(book, picked.strike);
        if (!row || !(book.optionSegment > 0)) {
          note("strike", `Strike ${fmtStrike(picked.strike)} is not on the chain.`, "info");
          return;
        }
        const lock: PairLock = {
          strike: picked.strike,
          segment: book.optionSegment,
          ceIid: row.ce,
          peIid: row.pe,
          expiry: expiryLabel || book.expiryUi || "",
          lots: lotsRef.current,
        };
        commitLock(lock);
        notedRef.current.delete("plan");
        pushLog(
          picked.synth != null
            ? `Strike locked ${fmtStrike(picked.strike)} from synthetic ${fmtPrice(picked.synth)}. Watch starts ${mode === "normal" ? "on this tick" : `at ${entryClockRef.current}`}.`
            : `Strike locked ${fmtStrike(picked.strike)} from spot ${fmtPrice(spot ?? 0)}. Watch starts ${mode === "normal" ? "on this tick" : `at ${entryClockRef.current}`}.`,
          "info",
        );
      }

      const watch = lockRef.current;
      if (watch && !entryDoneRef.current && vwapEntryDue(nowSecs, mode, entrySecs)) {
        if (Date.now() < backoffRef.current) return;
        entryDoneRef.current = true;
        setEntryDone(true);
        tradeLotsRef.current = watch.lots;
        setTradeLots(watch.lots);
        bandHold.clear();
        flatArmRef.current.clear();
        pushLog(
          `Watching ${fmtStrike(watch.strike)}. No straddle sell. CE and PE each trade after one cross of their own VWAP. Above buys. Below sells.`,
          "info",
        );
      }

      if (!entryDoneRef.current || Date.now() < backoffRef.current) return;
      const locked = lockRef.current;
      for (const side of ["CE", "PE"] as const) {
        const live = legsRef.current.find((leg) => leg.side === side) ?? null;
        const iid = live?.iid ?? (side === "CE" ? locked?.ceIid : locked?.peIid) ?? 0;
        const segment = live?.segment ?? locked?.segment ?? 0;
        const strike = live?.strike ?? locked?.strike ?? 0;
        const expiry = live?.expiry || locked?.expiry || "";
        if (!(iid > 0) || !(segment > 0) || !(strike > 0)) continue;
        const ltp = decisionPx(iid);
        const vwap = deskVwap(iid, vwapRef.current.get(iid));
        if (ltp == null) {
          note(`stuck-${side}`, `${side} quote is quiet. The locked strike stays. It trades when the price prints again.`, "info");
          continue;
        }
        if (vwap == null) {
          note(`vwap-${side}`, `${side} VWAP is not ready. No trade.`, "info");
          continue;
        }
        const prevHold = bandHold.get(iid) ?? null;
        const held = holdBand(prevHold, priceBand(ltp, vwap), Date.now());
        bandHold.set(iid, held);
        if (prevHold == null || prevHold.band == null) {
          const seen = held.band;
          if (live) {
            if (seen && seen !== live.armed) replaceLeg(live.iid, { ...live, armed: seen });
          } else if (seen) {
            flatArmRef.current.set(side, seen);
            pushLog(`${side} ${fmtStrike(strike)} is ${seen} VWAP ${fmtPrice(vwap)}. The next cross trades this strike.`, "info");
          }
          continue;
        }
        const armed = live?.armed ?? flatArmRef.current.get(side) ?? null;
        const decision = vwapDecision({ mode: live?.mode ?? "flat", armed }, held.band);
        if (!decision.action) {
          if (live) {
            if (decision.armed !== live.armed) replaceLeg(live.iid, { ...live, armed: decision.armed });
          } else if (decision.armed && decision.armed !== armed) {
            flatArmRef.current.set(side, decision.armed);
            if (armed == null) {
              pushLog(`${side} ${fmtStrike(strike)} is ${decision.armed} VWAP ${fmtPrice(vwap)}. The next cross trades this strike.`, "info");
            }
          }
          continue;
        }
        await actOnLeg(
          { side, iid, segment, strike, expiry },
          live,
          decision.action,
          vwap,
        );
      }
    } finally {
      tickingRef.current = false;
      busyRef.current = false;
      setBusy(false);
      const showing = activeRef.current || startedRef.current || legsRef.current.length > 0;
      if (showing && Date.now() - shownRef.current > 400) {
        shownRef.current = Date.now();
        setMarkTick((n) => (n + 1) % 1_000_000);
      }
    }
  }, [actOnLeg, chainNote, commitLock, commitProfit, expiryLabel, flatten, note, pushLog, replaceLeg]);

  engineRef.current = engine;

  useEffect(() => {
    const id = window.setInterval(() => void engineRef.current(), GUARD_MS);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    if (!started || entryMode !== "timer") return;
    let timer = 0;
    let dead = false;
    const fire = () => {
      if (dead) return;
      const clock = istNow();
      const entry = parseVwapClock(entryClockRef.current);
      if (entry == null) return;
      const now = clockSecs(clock);
      const lockAt = strikeLockSecs(entry);
      const next = now < lockAt ? lockAt : now < entry ? entry : 0;
      if (next > 0) {
        const wait = msUntilSecs(new Date(), next, clock);
        timer = window.setTimeout(fire, wait > 0 ? wait : 15);
        return;
      }
      if (tickingRef.current || busyRef.current) {
        timer = window.setTimeout(fire, 15);
        return;
      }
      void engineRef.current();
    };
    fire();
    return () => {
      dead = true;
      window.clearTimeout(timer);
    };
  }, [started, entryMode, entryClock]);

  const chooseEntry = (next: VwapEntryMode) => {
    if (next === entryModeRef.current) return;
    entryModeRef.current = next;
    setEntryMode(next);
    const entry = parseVwapClock(entryClockRef.current);
    pushLog(
      next === "normal"
        ? "Normal. START watches the ATM strike on the next tick. A cross of its own VWAP opens that side."
        : `Timer. Strike locks at ${entry == null ? "—" : formatClock(strikeLockSecs(entry))}. Watch starts at ${entryClockRef.current}.`,
      "info",
    );
  };

  const chooseVenue = (next: Venue) => {
    if (next === venueRef.current) return;
    if (startedRef.current || legsRef.current.length > 0 || lockRef.current) {
      toast({ title: "Nifty Standard VWAP", description: "Switch Live or Demo only when the card is flat and stopped.", variant: "destructive" });
      return;
    }
    venueRef.current = next;
    setVenue(next);
    pushLog(next === "demo" ? "Demo. Fills use the live quote. Nothing is sent to XTS." : "Live. Orders go to XTS.", "info");
  };

  const startDesk = () => {
    if (busyRef.current || tickingRef.current) return;
    if (indexRef.current !== "NIFTY") {
      pushLog("Nifty Standard VWAP trades NIFTY only.", "info");
      toast({ title: "Nifty Standard VWAP", description: "Select NIFTY.", variant: "destructive" });
      return;
    }
    if (legsRef.current.length || lockRef.current) {
      pushLog("An open watch blocks the next start.", "info");
      return;
    }
    if (startedRef.current) return;
    notedRef.current.clear();
    bandHold.clear();
    flatArmRef.current.clear();
    cycleBaseRef.current = realizedRef.current;
    setCycleBase(realizedRef.current);
    commitProfit(0, null);
    tradeLotsRef.current = 0;
    setTradeLots(0);
    entryDoneRef.current = false;
    setEntryDone(false);
    startedRef.current = true;
    setStarted(true);
    const entry = parseVwapClock(entryClockRef.current);
    pushLog(
      entryModeRef.current === "normal"
        ? "START. Normal. Watching the synthetic ATM. Each side trades on its own VWAP cross."
        : `START. Timer ${entryClockRef.current}. Strike locks at ${entry == null ? "—" : formatClock(strikeLockSecs(entry))}. No sell until a VWAP cross.`,
      "info",
    );
  };

  const stop = () => {
    startedRef.current = false;
    setStarted(false);
    if (!legsRef.current.length && !lockRef.current) {
      pushLog("STOP. No open position.", "info");
      return;
    }
    if (tickingRef.current || busyRef.current) {
      pushLog("STOP. Flattening when the current order finishes.", "info");
      return;
    }
    tickingRef.current = true;
    busyRef.current = true;
    setBusy(true);
    void flatten("STOP").finally(() => {
      tickingRef.current = false;
      busyRef.current = false;
      setBusy(false);
    });
  };

  const saveParameters = () => {
    const parsed = parseFlipLots(draftLots);
    if (!parsed.ok) {
      toast({ title: "Lots", description: parsed.error, variant: "destructive" });
      return;
    }
    const step = perLotFromTotal(stepBox, parsed.lots);
    const lock = perLotFromTotal(lockBox, parsed.lots);
    if (step == null || lock == null) {
      toast({ title: "Settings", description: "Step and lock must be rupees for the lots box.", variant: "destructive" });
      return;
    }
    setLots(parsed.lots);
    lotsRef.current = parsed.lots;
    setStepPerLot(step);
    stepRef.current = step;
    setLockPerLot(lock);
    lockPerRef.current = lock;
    pushLog(
      `Saved. ${parsed.lots} lot. Step ${fmtPrice(step * parsed.lots)} lock ${fmtPrice(lock * parsed.lots)}. Trail stays 80%.`,
      "info",
    );
  };

  const clock = istNow();
  const nowSecs = clockSecs(clock);
  const entrySecs = parseVwapClock(entryClock);
  const lockAtLabel = entrySecs == null ? "—" : formatClock(strikeLockSecs(entrySecs));
  void markTick;

  const ceLeg = legs.find((leg) => leg.side === "CE") ?? null;
  const peLeg = legs.find((leg) => leg.side === "PE") ?? null;
  const spotShown = chain ? shownSpot(chain) : null;
  const spotSeed = spotShown != null ? stageAtm(spotShown) : chain && chain.atmStrike > 0 ? chain.atmStrike : null;
  const marketAtm = chain != null && spotSeed != null ? strikeOnChain(chain, spotSeed, displayPx) : null;
  const heldStrike = ceLeg?.strike ?? peLeg?.strike ?? pairLock?.strike ?? null;
  const previewStrike = heldStrike ?? marketAtm?.strike ?? (chain && chain.atmStrike > 0 ? chain.atmStrike : null);
  const previewRow = chain && previewStrike != null ? rowAt(chain, previewStrike) : null;
  const ceIid = ceLeg?.iid ?? pairLock?.ceIid ?? previewRow?.ce ?? 0;
  const peIid = peLeg?.iid ?? pairLock?.peIid ?? previewRow?.pe ?? 0;
  const atmShow = heldStrike ?? marketAtm?.strike ?? previewStrike;
  const atmRow = chain && atmShow != null ? rowAt(chain, atmShow) : null;
  const atmCe = atmRow ? displayPx(atmRow.ce) : null;
  const atmPe = atmRow ? displayPx(atmRow.pe) : null;
  const synth = marketAtm?.synth ?? (atmShow != null && atmCe != null && atmPe != null ? atmShow + atmCe - atmPe : null);
  const ceVwap = vwapMap.get(ceIid);
  const peVwap = vwapMap.get(peIid);
  const ceVwapPx = deskVwap(ceIid, ceVwap);
  const peVwapPx = deskVwap(peIid, peVwap);
  const ceLive = ceIid > 0 ? displayPx(ceIid) : null;
  const peLive = peIid > 0 ? displayPx(peIid) : null;

  const optionSegment = ceLeg?.segment || peLeg?.segment || pairLock?.segment || chain?.optionSegment || 0;
  watchIdsRef.current = [ceIid, peIid]
    .filter((id, indexNo, all) => id > 0 && all.indexOf(id) === indexNo)
    .map((iid) => ({ iid, segment: optionSegment }));

  useEffect(() => {
    if (!active && !started && legs.length === 0) return;
    void pullVwap();
  }, [active, started, legs.length, ceIid, peIid, pullVwap]);

  const marks = legs.map((leg) => legMark(leg, displayPx(leg.iid)));
  const markReady = marks.every((n) => n != null);
  const live = markReady ? marks.reduce<number>((sum, n) => sum + (n ?? 0), 0) : null;
  const bookedThis = realized - cycleBase;
  const gross = legs.length && live != null ? live + bookedThis : !legs.length && (started || bookedThis !== 0 || floor > 0) ? bookedThis : null;
  const priceStuck = legs.length > 0 && !quotesAreLive(legs.map((leg) => leg.iid));
  const levelLots = tradeLots > 0 ? tradeLots : lots;
  const stepLevel = stepPerLot * levelLots;
  const lockLevel = lockPerLot * levelLots;
  const ceMark = ceLeg ? legMark(ceLeg, ceLive) : null;
  const peMark = peLeg ? legMark(peLeg, peLive) : null;

  const deskWord = !started && !legs.length
    ? "FLAT"
    : ceLeg && peLeg
      ? ceLeg.mode === peLeg.mode
        ? ceLeg.mode === "long"
          ? "LONG"
          : "SHORT"
        : "BOTH"
      : ceLeg
        ? ceLeg.mode === "long"
          ? "CE LONG"
          : "CE SHORT"
        : peLeg
          ? peLeg.mode === "long"
            ? "PE LONG"
            : "PE SHORT"
          : pairLock && !vwapEntryDue(nowSecs, entryMode, entrySecs)
            ? "ARMED"
            : started
              ? "WATCH"
              : "FLAT";
  const deskMeta = !started && !legs.length
    ? "No new trade"
    : pairLock && !legs.length && !vwapEntryDue(nowSecs, entryMode, entrySecs)
      ? `Watch at ${entryClock}`
      : !legs.length && entryDone
        ? "Waiting cross"
        : priceStuck
          ? "Quote quiet"
          : floor > 0
            ? `Floor ${fmtPrice(floor)}`
            : "VWAP";

  const draftDirty =
    draftLots !== String(lots) ||
    perLotFromTotal(stepBox, Number(draftLots) > 0 ? Number(draftLots) : lots) !== stepPerLot ||
    perLotFromTotal(lockBox, Number(draftLots) > 0 ? Number(draftLots) : lots) !== lockPerLot;

  const sideStatus = (leg: OpenLeg | null, side: "CE" | "PE") =>
    !leg
      ? `${side} stays flat until its premium crosses its own VWAP. Above buys. Below sells.`
      : leg.mode === "long"
        ? `${side} is long. A cross under its VWAP sells that long and opens the short.`
        : `${side} is short. A cross over its VWAP buys that short and opens the long.`;
  const status = index !== "NIFTY"
    ? "Select NIFTY. This desk does not trade another index."
    : !started && !legs.length
      ? "Stopped. START watches the synthetic ATM. A strike trades only after its own VWAP cross. STOP books an open position at market."
      : !entryDone && pairLock && !vwapEntryDue(nowSecs, entryMode, entrySecs)
        ? `Armed ${fmtStrike(pairLock.strike)}. Watch starts at ${entryClock}. No order until a VWAP cross.`
        : !entryDone
          ? entryMode === "normal"
            ? "Normal. Locking the synthetic ATM. CE and PE trade separately on their own VWAP."
            : `Timer ${entryClock}. Strike locks at ${lockAtLabel}.`
          : `${sideStatus(ceLeg, "CE")} ${sideStatus(peLeg, "PE")} Mark is the total of the strikes that are open.`;

  const clockLabel = `${String(clock.hour).padStart(2, "0")}:${String(clock.minute).padStart(2, "0")}:${String(clock.second).padStart(2, "0")}`;
  const qtyLabel = `${lots} × ${FLIP.lotSize.NIFTY} = ${fmtQty(sellQuantity("NIFTY", lots))}`;

  const cardLine = (leg: OpenLeg | null, iid: number, ltp: number | null, mark: number | null, print: VwapPrint | undefined) => {
    const shownVwap = deskVwap(iid, print);
    const band = ltp != null && shownVwap != null ? priceBand(ltp, shownVwap) : null;
    return (
      <>
        <div className={`text-[14px] font-extrabold tabular-nums ${leg?.side === "PE" ? "ramsetu-glass-table__strike--pe" : "text-cd-green"}`}>
          {leg ? `${fmtStrike(leg.strike)} ${leg.mode}` : previewStrike != null ? `${fmtStrike(previewStrike)} ${entryDone ? "flat" : "watch"}` : "—"}
        </div>
        <div className="text-[12px] tabular-nums text-muted-foreground">
          {"LTP "}
          {iid > 0 ? <LivePx iid={iid} /> : "—"}
          {mark != null ? ` · MTM ${fmtPnl(mark)}` : leg ? " · MTM —" : ""}
          {shownVwap != null ? ` · VWAP ${fmtPrice(shownVwap)}` : " · VWAP —"}
          {leg ? ` · qty ${fmtQty(leg.qty)}` : ""}
          {ltp != null && shownVwap != null ? (band === "above" ? " · above" : band === "below" ? " · below" : " · on vwap") : ""}
        </div>
      </>
    );
  };

  return (
    <div className="flex flex-1 min-h-0 min-w-0 flex-col overflow-hidden text-[13px] ramsetu-glass-panel">
      <div className="shrink-0 ramsetu-glass-toolbar">
        <div className="n930-tape">
          <div className="n930-cell">
            <div className="n930-kicker">Desk</div>
            <div className="n930-px">{deskWord}</div>
            <div className="n930-meta">{`${clockLabel} IST · ${deskMeta}`}</div>
          </div>
          <div className="n930-cell">
            <div className="n930-kicker">CE</div>
            <div className="n930-px n930-px--ce">{ceIid > 0 ? <LivePx iid={ceIid} /> : "—"}</div>
            <div className="n930-meta">
              {ceLeg ? `${fmtStrike(ceLeg.strike)} · ${ceLeg.mode}` : previewStrike != null ? `${fmtStrike(previewStrike)} · ${entryDone ? "flat" : "watch"}` : chainNote || "—"}
              {ceVwapPx != null ? ` · VWAP ${fmtPrice(ceVwapPx)}` : ""}
            </div>
          </div>
          <div className="n930-cell">
            <div className="n930-kicker">PE</div>
            <div className="n930-px n930-px--pe">{peIid > 0 ? <LivePx iid={peIid} /> : "—"}</div>
            <div className="n930-meta">
              {peLeg ? `${fmtStrike(peLeg.strike)} · ${peLeg.mode}` : previewStrike != null ? `${fmtStrike(previewStrike)} · ${entryDone ? "flat" : "watch"}` : chainNote || "—"}
              {peVwapPx != null ? ` · VWAP ${fmtPrice(peVwapPx)}` : ""}
            </div>
          </div>
          <div className="n930-cell">
            <div className="n930-kicker">Mark</div>
            <div className={`n930-px ${gross != null && gross > 0 ? "n930-px--up" : gross != null && gross < 0 ? "n930-px--down" : ""}`}>
              {fmtPnl(gross)}
            </div>
            <div className="n930-meta">
              {legs.length && live == null
                ? "mark incomplete"
                : `from start · open ${fmtPnl(live ?? 0)} · booked ${fmtPnl(bookedThis)}`}
              {` · step ${fmtPrice(stepLevel)} · lock ${fmtPrice(lockLevel)}`}
              {floor > 0 ? ` · floor ${fmtPrice(floor)}` : ""}
              {peak != null ? ` · peak ${fmtPrice(peak)}` : ""}
            </div>
          </div>
          <div className="n930-cell">
            <div className="n930-kicker">ATM</div>
            <div className="n930-px">{atmShow != null ? fmtStrike(atmShow) : "—"}</div>
            <div className="n930-meta">
              {synth != null ? `synth ${fmtPrice(synth)}` : "synth —"}
              {spotShown != null ? ` · spot ${fmtPrice(spotShown)}` : ""}
              {atmCe != null ? ` · CE ${fmtPrice(atmCe)}` : ""}
              {atmPe != null ? ` · PE ${fmtPrice(atmPe)}` : ""}
              {pairLock ? ` · locked ${fmtStrike(pairLock.strike)}` : ""}
            </div>
          </div>
          <div className="n930-cell">
            <div className="n930-kicker">NIFTY</div>
            <div className="n930-px">{expiryLabel || (index === "NIFTY" ? "…" : "—")}</div>
            <div className="n930-meta">
              {qtyLabel}
              {` · lock ${lockAtLabel}`}
              {venue === "demo" ? " · Demo" : " · XTS"}
              {chainNote ? ` · ${chainNote}` : ""}
            </div>
          </div>
        </div>

        <div className="cd-trade">
          <p className="cd-trade__status">{status}</p>
          <div className="cd-trade__actions">
            <div className="nl-toggle" role="group" aria-label="Timer or Normal">
              <button type="button" className={`nl-toggle__btn${entryMode === "timer" ? " nl-toggle__btn--on" : ""}`} aria-pressed={entryMode === "timer"} onClick={() => chooseEntry("timer")}>
                Timer
              </button>
              <button type="button" className={`nl-toggle__btn${entryMode === "normal" ? " nl-toggle__btn--on" : ""}`} aria-pressed={entryMode === "normal"} onClick={() => chooseEntry("normal")}>
                Normal
              </button>
            </div>
            {entryMode === "timer" ? (
              <label className="cd-field" style={{ width: 108 }}>
                <span className="cd-field__label">Time</span>
                <input
                  aria-label="Watch time"
                  inputMode="numeric"
                  placeholder="09:15:00"
                  maxLength={8}
                  value={entryClock}
                  onChange={(e) => {
                    const next = vwapClockDraft(e.target.value);
                    setEntryClock(next);
                    if (parseVwapClock(next) != null) entryClockRef.current = next;
                  }}
                  onBlur={() => {
                    if (parseVwapClock(entryClock) != null) return;
                    setEntryClock(entryClockRef.current);
                  }}
                  className="ramsetu-glass-select cd-field__control"
                />
              </label>
            ) : null}
            <div className="nl-toggle" role="group" aria-label="Live or Demo">
              <button type="button" className={`nl-toggle__btn nl-toggle__btn--demo${venue === "demo" ? " nl-toggle__btn--on" : ""}`} aria-pressed={venue === "demo"} onClick={() => chooseVenue("demo")}>
                Demo
              </button>
              <button type="button" className={`nl-toggle__btn nl-toggle__btn--pe${venue === "live" ? " nl-toggle__btn--on" : ""}`} aria-pressed={venue === "live"} onClick={() => chooseVenue("live")}>
                Live
              </button>
            </div>
            <label className="cd-field" style={{ width: 88 }}>
              <span className="cd-field__label">Lots</span>
              <input
                aria-label="Lots"
                inputMode="numeric"
                value={draftLots}
                onChange={(e) => {
                  const next = e.target.value.replace(/[^\d]/g, "").slice(0, 2);
                  const prevN = Number(draftLots) > 0 ? Number(draftLots) : lots;
                  const nextN = Number(next);
                  setDraftLots(next);
                  if (!(nextN > 0) || prevN === nextN) return;
                  setStepBox((box) => scaleTotalBox(box, prevN, nextN));
                  setLockBox((box) => scaleTotalBox(box, prevN, nextN));
                }}
                className="ramsetu-glass-select cd-field__control"
              />
            </label>
            <button type="button" disabled={busy} onClick={startDesk} className="ramsetu-glass-exec" aria-pressed={started}>
              START
            </button>
            <button type="button" disabled={busy} onClick={stop} className="ramsetu-glass-stop nv-stop">
              STOP
            </button>
          </div>
        </div>

        <div className="cd-params">
          <div className="cd-params__bar">
            <span className="cd-params__note">
              {draftDirty
                ? "Not saved. START and the open trade still use the last Save."
                : `Step ${fmtPrice(stepLevel)} arms lock ${fmtPrice(lockLevel)} for ${levelLots} lot. From the step, the floor trails 80% of the peak. No loss stop.`}
            </span>
            <button type="button" onClick={saveParameters} className="ramsetu-glass-exec">
              Save
            </button>
          </div>
          <div className="cd-params__grid cd-params__grid--vwap">
            <Field label="Step 1 ₹">
              <input
                aria-label="Step 1"
                inputMode="decimal"
                value={stepBox}
                onChange={(e) => setStepBox(moneyDraft(e.target.value))}
                className="ramsetu-glass-select cd-field__control"
              />
            </Field>
            <Field label="Lock ₹">
              <input
                aria-label="Lock"
                inputMode="decimal"
                value={lockBox}
                onChange={(e) => setLockBox(moneyDraft(e.target.value))}
                className="ramsetu-glass-select cd-field__control"
              />
            </Field>
          </div>
        </div>
      </div>

      <div className="ramsetu-glass-table-wrap flex min-h-0 flex-1 flex-col gap-3">
        <div className="ramsetu-glass-card">
          <div className="ramsetu-glass-card__badge">Live card</div>
          <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-2">
            <div>
              <div className="ramsetu-glass-toolbar__label">CE</div>
              {cardLine(ceLeg, ceIid, ceLive, ceMark, ceVwap)}
            </div>
            <div>
              <div className="ramsetu-glass-toolbar__label">PE</div>
              {cardLine(peLeg, peIid, peLive, peMark, peVwap)}
            </div>
          </div>
          <p className="mt-3 text-[12px] font-semibold text-muted-foreground">
            {`Trade MTM ${fmtPnl(gross)} is the total of the strikes that are open. One strike can be open alone. Step ${fmtPrice(stepLevel)}. Lock ${fmtPrice(lockLevel)}.`}
            {floor > 0 ? ` Floor ${fmtPrice(floor)}.` : " Floor is not set."}
            {peak != null ? ` Peak ${fmtPrice(peak)}.` : ""}
            {priceStuck ? " Quote quiet. The floor waits for a live print." : ""}
          </p>
        </div>

        <div className="flex min-h-0 flex-1 flex-col">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="ramsetu-glass-toolbar__label">Log</span>
            <button type="button" onClick={() => setLogs([])} className="nl-btn-reset">
              Clear
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-auto">
            {!logs.length ? (
              <p className="text-[14px] font-semibold leading-snug text-foreground/80">
                NIFTY only. ATM follows the synthetic band: 25975 to 26025 locks 26000, and 26026 to 26074 locks 26050. Timer START before 09:15 locks that strike at 09:14:55. At 09:15:00 the desk only watches CE and PE. It does not sell the straddle. Normal START watches the current synthetic ATM on the next tick. STOP books whatever is open at market.
                Each strike needs one cross of its own exchange VWAP before it trades. That is the same average price Angel One shows from 09:15. A cross above buys that strike. A cross below sells it. CE and PE do not have to trade together. If only one crosses, only that strike stays open. After the position is open, an opposite cross flips it: the order is twice the open quantity, the old side books, and the same lot stays on the new side.
                There is no loss stop. Mark is the total MTM of the open strikes. Step 1,500 on 1 lot sets a 1,200 lock. Above that step the lock trails at 80% of the peak. The open strikes close when trade MTM comes back to the last lock. Typing in the boxes does nothing until Save.
              </p>
            ) : (
              <ul className="space-y-1.5">
                {logs.map((row) => (
                  <li
                    key={row.id}
                    className={`font-mono text-[12px] leading-snug ${
                      row.kind === "entry" ? "text-cd-green" : row.kind === "exit" ? "text-cd-red" : row.kind === "error" ? "text-amber-500" : "text-muted-foreground"
                    }`}
                  >
                    {new Date(row.ts).toLocaleTimeString("en-IN", { hour12: false })} · {row.text}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
