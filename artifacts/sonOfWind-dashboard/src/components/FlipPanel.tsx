import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { ChainResolved, ChainResolveResponse } from "@/types/market";
import { fyersOwnsLtp, fyersPrintAgeMs, peekFyersWsLtp, peekLiveLtp, peekLiveTick, seedRestLtp, socketPrintAgeMs, subscribeLiveLtp } from "@/context/LiveLtpContext";
import { setHotFocus } from "@/lib/hotFocus";
import { fmtPnl, fmtPrice, fmtQty } from "@/lib/formatNumber";
import { apiFetch } from "@/lib/backend";
import { bumpPositionsRefresh, clearLocalPosition, setLocalLongPosition, setLocalShortPosition } from "@/lib/ixPortfolio";
import { subscribeMdTouchline } from "@/lib/mdRegistry";
import { plausibleSpotPx, strikeFromSynthetic } from "@/lib/liveAtmStrike";
import { ixOrderRejectedMessage, xtsOwnOrderFill } from "@/lib/xtsOrder";
import { toast } from "@/hooks/use-toast";
import type { IndexName } from "@/pages/Dashboard";
import {
  atmBracket,
  bookedLong,
  bookedShort,
  bothQuoted,
  clockPhase,
  confirmMtm,
  confirmQuote,
  cycleStrike,
  markJumpPoints,
  defaultFlipLock,
  defaultSlMtm,
  draftFromLock,
  entryClockDraft,
  entryDue,
  msUntilEntry,
  nextStreak,
  FLIP,
  MARK_TICK_RUPEES,
  flipBuyQuantity,
  flipIndex,
  flipStateName,
  istNow,
  liveLockLevels,
  longExitPx,
  longMark,
  nextLongTrail,
  nextTrail,
  parseFlipLock,
  parseEntryClock,
  parseFlipLots,
  parseFlipReversal,
  parseFlipTrigger,
  parseSlMtm,
  profitLockTick,
  readFlipLock,
  reversalTrigger,
  sellQuantity,
  shortMark,
  shouldBookLong,
  slMtmHit,
  shouldFlip,
  shouldReverse,
  splitFlipBuy,
  splitFlipSell,
  stageAtm,
  syntheticFuture,
  tradableQuote,
  triggerPx,
  type DayHalt,
  type MtmHold,
  type QuoteHold,
  type FlipEntryMode,
  type FlipLockDraft,
  type FlipLockParams,
  type ExpiryPick,
  type FlipClock,
  type FlipIndex,
  type FlipMode,
  type FlipPhase,
  type FlipSide,
} from "@/lib/flipRules";

const SESSION_KEY = "sow_flip_v1";
const GUARD_MS = 200;
const CHAIN_MS = 5000;
const CHAIN_REFRESH_MS = 20_000;
const ORDER_BACKOFF_MS = 2_000;
const ARM_MS = 500;
const MARK_HOLD_MS = 1_000;
const FAST_WINGS = 1;
const WINGS = 12;

type LogKind = "entry" | "exit" | "error" | "info";
type FlipLog = { id: number; ts: number; text: string; kind: LogKind };

type OpenLeg = {
  index: FlipIndex;
  side: FlipSide;
  strike: number;
  iid: number;
  segment: number;
  expiry: string;
  mode: FlipMode;
  qty: number;
  sellFill: number;
  trailLow: number;
  trigger: number;
  buyAvg: number | null;
  /** Long only. Empty until the premium is 15% above the buy. */
  trailHigh: number | null;
  /** Long stop, the saved reversal percent under the buy. Zero while the leg is short. */
  reversal: number;
};

/** After a long books, sell that same strike again until it fills. */
type Rebalance = {
  index: FlipIndex;
  side: FlipSide;
  qty: number;
  segment: number;
  expiry: string;
  anchor: number;
  restoreStrike?: number;
};

type PairLock = {
  index: FlipIndex;
  strike: number;
  segment: number;
  ceIid: number;
  peIid: number;
  expiry: string;
  lots: number;
};

type Loaded = {
  at: number;
  date: string;
  index: FlipIndex;
  expiry: ExpiryPick;
  chain: ChainResolved;
};

type FlipVenue = "live" | "demo";

type OrderSent = {
  filledQty: number;
  fillPx: number | null;
  rate: number | null;
  counted: boolean;
  error: string | null;
  /** The broker accepted the order, but GET /orders was rate-limited. Do not send it again. */
  leftWorking?: boolean;
};

type SessionStore = {
  sessionDate: string;
  triggerPct: number;
  reversalPct: number;
  lots: number;
  lock: FlipLockParams;
  lockFloor: number;
  lockPeak: number | null;
  cycleBase: number;
  legs: OpenLeg[];
  pairLock: PairLock | null;
  stagedAtm: number | null;
  stagedSpot: number | null;
  realized: number;
  started: boolean;
  dayClosed: boolean;
  halt: DayHalt | null;
  rebalance: Rebalance | null;
  venue: FlipVenue;
  entryMode: FlipEntryMode;
  entryClock: string;
  /** Positive rupees for the whole book: the SL per lot times the lots box. */
  slMtm: number;
  /** The SL box is rupees per lot. The book uses this times the lots box. */
  slPerLot: number;
  logs: FlipLog[];
  logId: number;
};

function emptyStore(
  today: string,
  triggerPct: number = FLIP.triggerDefault,
  lock: FlipLockParams = defaultFlipLock(),
  lots: number = FLIP.lots,
  venue: FlipVenue = "demo",
  entryMode: FlipEntryMode = "timer",
  entryClock = "09:15",
  slMtm: number = defaultSlMtm(lots),
  slPerLot: number = FLIP.slPerLot,
  reversalPct: number = FLIP.reversalPct,
): SessionStore {
  return {
    sessionDate: today,
    triggerPct,
    reversalPct,
    lots,
    lock,
    lockFloor: 0,
    lockPeak: null,
    cycleBase: 0,
    legs: [],
    pairLock: null,
    stagedAtm: null,
    stagedSpot: null,
    realized: 0,
    started: false,
    dayClosed: false,
    halt: null,
    rebalance: null,
    venue,
    entryMode,
    entryClock,
    slMtm: parseSlMtm(String(slMtm)) ?? defaultSlMtm(lots),
    slPerLot,
    logs: [],
    logId: 1,
  };
}

function fmtStrike(strike: number): string {
  return Math.round(strike).toLocaleString("en-IN");
}

function symbolOf(leg: Pick<OpenLeg, "index" | "strike" | "side" | "expiry">): string {
  return `${leg.index} ${Math.round(leg.strike)} ${leg.side} ${leg.expiry}`.trim();
}

/** One short may flip. If both crossed, the larger rebound goes first. */
function hotterFlip(legs: readonly OpenLeg[]): OpenLeg | null {
  let best: OpenLeg | null = null;
  let over = 0;
  for (const leg of legs) {
    if (leg.mode !== "short" || !(leg.trigger > 0)) continue;
    const ltp = decisionPx(leg.iid);
    if (!shouldFlip("short", ltp, leg.trigger) || ltp == null) continue;
    const ratio = ltp / leg.trigger;
    if (!best || ratio > over) {
      best = leg;
      over = ratio;
    }
  }
  return best;
}

function legTape(leg: OpenLeg, reversalPct: number): string {
  if (leg.mode === "short") {
    return `${fmtStrike(leg.strike)} · short · low ${fmtPrice(leg.trailLow)} · trigger ${fmtPrice(leg.trigger)}`;
  }
  const stop = leg.buyAvg != null ? reversalTrigger(leg.buyAvg, reversalPct) : 0;
  const exit = longExitPx(leg.trailHigh);
  const trail =
    exit != null && leg.trailHigh != null ? `high ${fmtPrice(leg.trailHigh)} · exit ${fmtPrice(exit)}` : "trail arms +15%";
  return `${fmtStrike(leg.strike)} · long · stop ${fmtPrice(stop)} · ${trail}`;
}

const quoteHold = new Map<number, QuoteHold>();
const openQty = new Map<number, number>();
const crossAt = new Map<string, number>();
let mtmHold: MtmHold | null = null;
let mtmBook = "";
let quotePullAt = 0;

function rememberQty(legs: readonly { iid: number; qty: number }[]): void {
  openQty.clear();
  for (const leg of legs) if (leg.iid > 0 && leg.qty > 0) openQty.set(leg.iid, leg.qty);
}

/** A cross has to stay true for holdMs. One tick cannot flip, reverse, or book a leg. */
function heldCross(key: string, hot: boolean, holdMs = ARM_MS): boolean {
  if (!hot) {
    crossAt.delete(key);
    return false;
  }
  const now = Date.now();
  const at = crossAt.get(key);
  if (at == null) {
    crossAt.set(key, now);
    return false;
  }
  return now - at >= holdMs;
}

function quoteAgeMs(iid: number): number | null {
  const tick = peekLiveTick(iid);
  if (tick && tick.ltpAt > 0) return performance.now() - tick.ltpAt;
  const ages = [fyersPrintAgeMs(iid), socketPrintAgeMs(iid)].filter((age): age is number => age != null);
  if (!ages.length) return null;
  return Math.min(...ages);
}

/** A price that has not printed for 3 seconds is stuck. It cannot flip, set a target, or book the trade. */
function quotesAreLive(ids: number[]): boolean {
  return ids.every((id) => {
    const age = quoteAgeMs(id);
    return age == null || age <= 3_000;
  });
}

function decisionPx(iid: number): number | null {
  const age = quoteAgeMs(iid);
  if (age != null && age > 3_000) return null;
  return livePrint(iid);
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

function livePrint(iid: number): number | null {
  const raw = rawQuote(iid);
  const qty = openQty.get(iid) ?? 0;
  const cap = qty > 0 ? markJumpPoints(qty) : Number.POSITIVE_INFINITY;
  const next = confirmQuote(quoteHold.get(iid) ?? null, raw, Date.now(), 10, qty > 0 ? MARK_HOLD_MS : 400, cap);
  if (next.held) quoteHold.set(iid, next.held);
  return next.px;
}

/** Open mark used on the card and by the profit lock. A one-tick +2000 stays on the last mark. */
function stableOpenMtm(bookKey: string, open: number | null): number | null {
  if (bookKey !== mtmBook) {
    mtmBook = bookKey;
    mtmHold = null;
  }
  const step = confirmMtm(mtmHold, open, Date.now(), MARK_TICK_RUPEES, MARK_HOLD_MS);
  mtmHold = step.held;
  return step.mtm;
}

/** The card shows the latest print. The order engine still uses the held price. */
function displayPx(iid: number): number | null {
  const raw = rawQuote(iid);
  if (raw != null) return raw;
  const px = peekLiveLtp(iid);
  return typeof px === "number" && Number.isFinite(px) && px > 0 ? px : null;
}

function spotNow(chain: ChainResolved): number | null {
  const px = livePrint(chain.spotToken);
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

/** ATM strike is the synthetic future rounded onto the chain. Spot is only the seed. */
function strikeOnChain(chain: ChainResolved, seed: number, px: (iid: number) => number | null): { strike: number; synth: number | null } {
  return strikeFromSynthetic({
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

function around(atm: number): number[] {
  const step = FLIP.strikeStep;
  return [atm - 3 * step, atm - 2 * step, atm - step, atm, atm + step, atm + 2 * step, atm + 3 * step];
}

function readLeg(raw: unknown): OpenLeg | null {
  if (!raw || typeof raw !== "object") return null;
  const leg = raw as Partial<OpenLeg>;
  const index = flipIndex(leg.index);
  if (!index || (leg.side !== "CE" && leg.side !== "PE")) return null;
  if (leg.mode !== "short" && leg.mode !== "long") return null;
  const strike = Number(leg.strike);
  const iid = Number(leg.iid);
  const segment = Number(leg.segment);
  const qty = Number(leg.qty);
  const sellFill = Number(leg.sellFill);
  const trailLow = Number(leg.trailLow);
  const buyAvg = Number(leg.buyAvg);
  if (!(strike > 0) || !(iid > 0) || !(segment > 0) || !(qty > 0)) return null;
  if (leg.mode === "short" && !(sellFill > 0)) return null;
  if (leg.mode === "long" && !(buyAvg > 0)) return null;
  const low = trailLow > 0 ? trailLow : sellFill > 0 ? sellFill : buyAvg;
  const high = Number(leg.trailHigh);
  const avg = buyAvg > 0 ? buyAvg : null;
  return {
    index,
    side: leg.side,
    strike,
    iid,
    segment,
    expiry: typeof leg.expiry === "string" ? leg.expiry : "",
    mode: leg.mode,
    qty: Math.floor(qty),
    sellFill: sellFill > 0 ? sellFill : 0,
    trailLow: low,
    trigger: leg.mode === "short" ? triggerPx(low, FLIP.triggerDefault) : 0,
    buyAvg: avg,
    trailHigh: leg.mode === "long" && high > 0 ? high : null,
    reversal: leg.mode === "long" && avg != null ? reversalTrigger(avg) : 0,
  };
}

function readRebalance(raw: unknown): Rebalance | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Partial<Rebalance>;
  const index = flipIndex(row.index);
  if (!index || (row.side !== "CE" && row.side !== "PE")) return null;
  const qty = Number(row.qty);
  const segment = Number(row.segment);
  const anchor = Number(row.anchor);
  if (!(qty > 0) || !(segment > 0) || !(anchor > 0)) return null;
  const restore = Number(row.restoreStrike);
  return {
    index,
    side: row.side,
    qty: Math.floor(qty),
    segment,
    expiry: typeof row.expiry === "string" ? row.expiry : "",
    anchor,
    restoreStrike: restore > 0 ? restore : undefined,
  };
}

function restoreJob(leg: Pick<OpenLeg, "index" | "side" | "qty" | "segment" | "expiry" | "strike">, qty: number): Rebalance {
  return {
    index: leg.index,
    side: leg.side,
    qty,
    segment: leg.segment,
    expiry: leg.expiry,
    anchor: leg.strike,
    restoreStrike: leg.strike,
  };
}

function shortFromFill(base: Omit<OpenLeg, "mode" | "qty" | "sellFill" | "trailLow" | "trigger" | "buyAvg" | "trailHigh" | "reversal">, fill: number, qty: number, triggerPct: number): OpenLeg {
  return {
    ...base,
    mode: "short",
    qty,
    sellFill: fill,
    trailLow: fill,
    trigger: triggerPx(fill, triggerPct),
    buyAvg: null,
    trailHigh: null,
    reversal: 0,
  };
}

function readLock(raw: unknown): PairLock | null {
  if (!raw || typeof raw !== "object") return null;
  const lock = raw as Partial<PairLock>;
  const index = flipIndex(lock.index);
  const strike = Number(lock.strike);
  const segment = Number(lock.segment);
  const ceIid = Number(lock.ceIid);
  const peIid = Number(lock.peIid);
  if (!index || !(strike > 0) || !(segment > 0) || !(ceIid > 0) || !(peIid > 0)) return null;
  const lots = parseFlipLots(String(lock.lots ?? FLIP.lots));
  return {
    index,
    strike,
    segment,
    ceIid,
    peIid,
    expiry: typeof lock.expiry === "string" ? lock.expiry : "",
    lots: lots.ok ? lots.lots : FLIP.lots,
  };
}

function readVenue(raw: unknown, openBook: boolean): FlipVenue {
  if (raw === "live" || raw === "demo") return raw;
  return openBook ? "live" : "demo";
}

function loadStore(): SessionStore {
  const clock = istNow();
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return emptyStore(clock.date);
    const parsed = JSON.parse(raw) as Partial<SessionStore>;
    const saved = parseFlipTrigger(String(parsed.triggerPct ?? FLIP.triggerDefault));
    const triggerPct = saved.ok ? saved.trigger : FLIP.triggerDefault;
    const savedReversal = parseFlipReversal(String(parsed.reversalPct ?? FLIP.reversalPct));
    const reversalPct = savedReversal.ok ? savedReversal.reversal : FLIP.reversalPct;
    const lock = readFlipLock(parsed.lock);
    const lotsParsed = parseFlipLots(String(parsed.lots ?? FLIP.lots));
    const lots = lotsParsed.ok ? lotsParsed.lots : FLIP.lots;
    const entryMode: FlipEntryMode = parsed.entryMode === "normal" ? "normal" : "timer";
    const entryClock = parseEntryClock(String(parsed.entryClock ?? "09:15")) != null ? String(parsed.entryClock) : "09:15";
    const savedSl = parseSlMtm(String(parsed.slMtm ?? ""));
    const savedPer = parseSlMtm(String(parsed.slPerLot ?? ""));
    const slPerLot =
      savedPer ??
      (savedSl != null && Math.abs(savedSl - defaultSlMtm(lots)) < 0.01 ? FLIP.slPerLot : savedSl) ??
      FLIP.slPerLot;
    const slMtm = Number(totalBox(slPerLot, lots));
    if (parsed.sessionDate !== clock.date) {
      return emptyStore(clock.date, triggerPct, lock, lots, readVenue(parsed.venue, false), entryMode, entryClock, slMtm, slPerLot, reversalPct);
    }
    const legs = (Array.isArray(parsed.legs) ? parsed.legs : [])
      .map((row) => {
        const leg = readLeg(row);
        if (!leg) return leg;
        if (leg.mode === "short") return { ...leg, trigger: triggerPx(leg.trailLow, triggerPct) };
        if (leg.mode === "long" && leg.buyAvg != null) return { ...leg, reversal: reversalTrigger(leg.buyAvg, reversalPct) };
        return leg;
      })
      .filter((leg): leg is OpenLeg => leg != null)
      .slice(0, 2);
    const logs = Array.isArray(parsed.logs)
      ? parsed.logs.filter(
          (row): row is FlipLog =>
            !!row && typeof row === "object" && typeof row.id === "number" && typeof row.text === "string",
        )
      : [];
    const realized = Number(parsed.realized) || 0;
    const peak = typeof parsed.lockPeak === "number" && Number.isFinite(parsed.lockPeak) ? parsed.lockPeak : null;
    return {
      sessionDate: clock.date,
      triggerPct,
      reversalPct,
      lots,
      lock,
      lockFloor: Number(parsed.lockFloor) > 0 ? Number(parsed.lockFloor) : 0,
      lockPeak: peak,
      cycleBase: typeof parsed.cycleBase === "number" && Number.isFinite(parsed.cycleBase) ? parsed.cycleBase : realized,
      legs,
      pairLock: readLock(parsed.pairLock),
      stagedAtm: Number(parsed.stagedAtm) > 0 ? Number(parsed.stagedAtm) : null,
      stagedSpot: Number(parsed.stagedSpot) > 0 ? Number(parsed.stagedSpot) : null,
      realized,
      started: parsed.started === true,
      dayClosed: false,
      halt: null,
      rebalance: readRebalance(parsed.rebalance),
      venue: readVenue(parsed.venue, legs.length > 0 || parsed.pairLock != null),
      entryMode,
    entryClock,
    slMtm,
    slPerLot,
    logs: logs.slice(0, 80),
      logId: logs.reduce((max, row) => Math.max(max, row.id), 0) + 1,
    };
  } catch {
    return emptyStore(clock.date);
  }
}

function moneyDraft(text: string): string {
  const cleaned = text.replace(/[^\d.]/g, "");
  const parts = cleaned.split(".");
  const whole = (parts[0] ?? "").slice(0, 7);
  if (parts.length === 1) return whole;
  return `${whole}.${parts.slice(1).join("").slice(0, 2)}`;
}

/** The three rupee boxes show the 1-lot amount times the lots box. */
function totalBox(perLot: number, lots: number): string {
  const n = lots > 0 ? lots : 1;
  const v = Math.round(perLot * n * 100) / 100;
  if (!Number.isFinite(v) || v <= 0) return "";
  return Number.isInteger(v) ? String(v) : v.toFixed(2);
}

/** A box total divided back to one lot. The book stores the 1-lot rate. */
function perLotBox(totalText: string, lots: number): string {
  const raw = totalText.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) return raw;
  const n = Number(raw);
  const d = lots > 0 ? lots : 1;
  const v = Math.round((n / d) * 100) / 100;
  if (!Number.isFinite(v) || v <= 0) return raw;
  return Number.isInteger(v) ? String(v) : v.toFixed(2);
}

/** Lots changed. Step, lock, trail, and SL scale. Trail % does not. */
function scaleBox(text: string, fromLots: number, toLots: number): string {
  if (!(fromLots > 0) || !(toLots > 0) || fromLots === toLots) return text;
  const per = Number(perLotBox(text, fromLots));
  if (!Number.isFinite(per) || per <= 0) return text;
  return totalBox(per, toLots);
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="cd-field">
      <span className="cd-field__label">{label}</span>
      {children}
    </label>
  );
}

function FlipPx({ iid }: { iid: number }) {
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

function remember(leg: OpenLeg): void {
  const tradingSymbol = symbolOf(leg);
  if (leg.mode === "long" && leg.buyAvg != null) {
    setLocalLongPosition({
      exchangeInstrumentID: leg.iid,
      exchangeSegment: leg.segment,
      qty: leg.qty,
      fillPx: leg.buyAvg,
      tradingSymbol,
    });
    return;
  }
  setLocalShortPosition({
    exchangeInstrumentID: leg.iid,
    exchangeSegment: leg.segment,
    qty: leg.qty,
    fillPx: leg.sellFill,
    tradingSymbol,
  });
}

function legQuoteMark(leg: OpenLeg): number | null {
  const ltp = livePrint(leg.iid);
  if (ltp == null) return null;
  if (leg.mode === "short") return shortMark(leg.sellFill, ltp, leg.qty);
  if (leg.buyAvg == null) return null;
  return longMark(leg.buyAvg, ltp, leg.qty);
}

/** Broker print with no hold. The profit lock uses this so a frozen quote cannot book a loss. */
function rawLegMark(leg: OpenLeg): number | null {
  const ltp = rawQuote(leg.iid);
  if (ltp == null) return null;
  if (leg.mode === "short") return shortMark(leg.sellFill, ltp, leg.qty);
  if (leg.buyAvg == null) return null;
  return longMark(leg.buyAvg, ltp, leg.qty);
}

/** Screen mark follows the last print. Orders still require a live print. */
function screenMark(leg: OpenLeg): number | null {
  const ltp = displayPx(leg.iid);
  if (ltp == null) return null;
  if (leg.mode === "short") return shortMark(leg.sellFill, ltp, leg.qty);
  if (leg.buyAvg == null) return null;
  return longMark(leg.buyAvg, ltp, leg.qty);
}

export default function FlipPanel({ index, active }: { index: IndexName; active: boolean }) {
  const boot = useRef<SessionStore | null>(null);
  if (!boot.current) {
    boot.current = loadStore();
    rememberQty(boot.current.legs);
  }
  const initial = boot.current;

  const [triggerPct, setTriggerPct] = useState(initial.triggerPct);
  const [draftTrigger, setDraftTrigger] = useState(String(initial.triggerPct));
  const [reversalPct, setReversalPct] = useState(initial.reversalPct);
  const [draftReversal, setDraftReversal] = useState(String(initial.reversalPct));
  const [lots, setLots] = useState(initial.lots);
  const [draftLots, setDraftLots] = useState(String(initial.lots));
  const [lockParams, setLockParams] = useState<FlipLockParams>(initial.lock);
  const [lockDraft, setLockDraft] = useState<FlipLockDraft>(() => draftFromLock(initial.lock));
  const [moneyBoxes, setMoneyBoxes] = useState(() => ({
    step1PerLot: totalBox(initial.lock.step1PerLot, initial.lots),
    lockPerLot: totalBox(initial.lock.lockPerLot, initial.lots),
    trailPerLot: totalBox(initial.lock.trailPerLot, initial.lots),
  }));
  const [lockFloor, setLockFloor] = useState(initial.lockFloor);
  const [lockPeak, setLockPeak] = useState<number | null>(initial.lockPeak);
  const [cycleBase, setCycleBase] = useState(initial.cycleBase);
  const [legs, setLegs] = useState<OpenLeg[]>(initial.legs);
  const [pairLock, setPairLock] = useState<PairLock | null>(initial.pairLock);
  const [stagedAtm, setStagedAtm] = useState<number | null>(initial.stagedAtm);
  const [stagedSpot, setStagedSpot] = useState<number | null>(initial.stagedSpot);
  const [realized, setRealized] = useState(initial.realized);
  const [started, setStarted] = useState(initial.started);
  const [dayClosed, setDayClosed] = useState(initial.dayClosed);
  const [halt, setHalt] = useState<DayHalt | null>(initial.halt);
  const [rebalance, setRebalance] = useState<Rebalance | null>(initial.rebalance);
  const [venue, setVenue] = useState<FlipVenue>(initial.venue);
  const [entryMode, setEntryMode] = useState<FlipEntryMode>(initial.entryMode);
  const [entryClock, setEntryClock] = useState(initial.entryClock);
  const [slMtm, setSlMtm] = useState(initial.slMtm);
  const [slPerLot, setSlPerLot] = useState(initial.slPerLot > 0 ? initial.slPerLot : FLIP.slPerLot);
  const [draftSl, setDraftSl] = useState(
    totalBox(initial.slPerLot > 0 ? initial.slPerLot : FLIP.slPerLot, initial.lots),
  );
  const [logs, setLogs] = useState<FlipLog[]>(initial.logs);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [chainNote, setChainNote] = useState("");
  const [markTick, setMarkTick] = useState(0);

  const triggerRef = useRef(triggerPct);
  const reversalRef = useRef(reversalPct);
  const lotsRef = useRef(lots);
  const lockParamsRef = useRef(lockParams);
  const floorRef = useRef(lockFloor);
  const floorUndoRef = useRef<{ at: number; high: number; floor: number; peak: number | null } | null>(null);
  const exitLeftRef = useRef<string | null>(null);
  const strikeFreezeRef = useRef(false);
  const dayStreakRef = useRef(0);
  const slStreakRef = useRef(0);
  const peakRef = useRef(lockPeak);
  const cycleBaseRef = useRef(cycleBase);
  const legsRef = useRef(legs);
  const lockRef = useRef(pairLock);
  const stagedAtmRef = useRef(stagedAtm);
  const stagedSpotRef = useRef(stagedSpot);
  const realizedRef = useRef(realized);
  const startedRef = useRef(started);
  const dayClosedRef = useRef(dayClosed);
  const haltRef = useRef(halt);
  const rebalanceRef = useRef(rebalance);
  const haltPendingRef = useRef<DayHalt | null>(null);
  const venueRef = useRef(venue);
  const entryModeRef = useRef(entryMode);
  const entryClockRef = useRef(entryClock);
  const slMtmRef = useRef(slMtm);
  const slPerLotRef = useRef(slPerLot);
  /** A short that crossed together with the leg we just flipped. It must cool off before it can flip. */
  const flipHoldRef = useRef<FlipSide | null>(null);
  /** Sides already sent while the order book was rate-limited. A second sell would double the leg. */
  const heldSidesRef = useRef<Set<FlipSide>>(new Set());
  const loadedRef = useRef(loaded);
  const indexRef = useRef(index);
  const activeRef = useRef(active);
  const busyRef = useRef(false);
  const tickingRef = useRef(false);
  const backoffRef = useRef(0);
  const notedRef = useRef(new Map<string, string>());
  const logIdRef = useRef(initial.logId);
  const sessionDateRef = useRef(initial.sessionDate);
  const shownRef = useRef(0);
  triggerRef.current = triggerPct;
  reversalRef.current = reversalPct;
  lotsRef.current = lots;
  lockParamsRef.current = lockParams;
  floorRef.current = lockFloor;
  peakRef.current = lockPeak;
  cycleBaseRef.current = cycleBase;
  legsRef.current = legs;
  lockRef.current = pairLock;
  stagedAtmRef.current = stagedAtm;
  stagedSpotRef.current = stagedSpot;
  realizedRef.current = realized;
  startedRef.current = started;
  dayClosedRef.current = dayClosed;
  haltRef.current = halt;
  rebalanceRef.current = rebalance;
  venueRef.current = venue;
  entryModeRef.current = entryMode;
  entryClockRef.current = entryClock;
  slMtmRef.current = slMtm;
  slPerLotRef.current = slPerLot;
  loadedRef.current = loaded;
  indexRef.current = index;
  activeRef.current = active;

  const pushLog = useCallback((text: string, kind: LogKind) => {
    const row: FlipLog = { id: logIdRef.current++, ts: Date.now(), text, kind };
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

  const commitStage = useCallback((atm: number | null, spot: number | null) => {
    stagedAtmRef.current = atm;
    stagedSpotRef.current = spot;
    setStagedAtm(atm);
    setStagedSpot(spot);
  }, []);

  const commitHalt = useCallback((next: DayHalt | null) => {
    haltRef.current = next;
    setHalt(next);
  }, []);

  const commitRebalance = useCallback((next: Rebalance | null) => {
    rebalanceRef.current = next;
    setRebalance(next);
  }, []);

  const addRealized = useCallback((pnl: number) => {
    const next = realizedRef.current + pnl;
    realizedRef.current = next;
    setRealized(next);
  }, []);

  const bookLeg = useCallback((leg: OpenLeg) => {
    if (venueRef.current === "demo") return;
    remember(leg);
  }, []);

  const dropLeg = useCallback((iid: number, pnl?: number) => {
    if (venueRef.current === "demo") return;
    clearLocalPosition(iid, pnl);
  }, []);

  const commitProfit = useCallback((floor: number, peak: number | null) => {
    floorRef.current = floor;
    peakRef.current = peak;
    setLockFloor(floor);
    setLockPeak(peak);
  }, []);

  useEffect(() => {
    const store: SessionStore = {
      sessionDate: sessionDateRef.current,
      triggerPct,
      reversalPct,
      lots,
      lock: lockParams,
      lockFloor,
      lockPeak,
      cycleBase,
      legs,
      pairLock,
      stagedAtm,
      stagedSpot,
      realized,
      started,
      dayClosed,
      halt,
      rebalance,
      venue,
      entryMode,
      entryClock,
      slMtm,
      slPerLot,
      logs,
      logId: logIdRef.current,
    };
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(store));
    } catch {
      /* ignore quota */
    }
  }, [triggerPct, reversalPct, lots, lockParams, lockFloor, lockPeak, cycleBase, legs, pairLock, stagedAtm, stagedSpot, realized, started, dayClosed, halt, rebalance, venue, entryMode, entryClock, slMtm, slPerLot, logs]);

  useEffect(() => {
    const name = flipIndex(index);
    if (!name) return;
    let cancelled = false;
    const publish = (clock: FlipClock, chain: ChainResolved) => {
      const label = chain.expiryUi || "";
      const api = chain.expiryApi || label;
      if (!label || !api) return;
      const next: Loaded = {
        at: Date.now(),
        date: clock.date,
        index: name,
        expiry: { label, api },
        chain,
      };
      loadedRef.current = next;
      setLoaded(next);
      setChainNote("");
      notedRef.current.delete("chain");
      const atm = chain.atmStrike > 0 ? rowAt(chain, chain.atmStrike) : null;
      const pin: { exchangeSegment: number; exchangeInstrumentID: number }[] = [];
      if (chain.spotSegment > 0 && chain.spotToken > 0) {
        pin.push({ exchangeSegment: chain.spotSegment, exchangeInstrumentID: chain.spotToken });
      }
      if (atm && chain.optionSegment > 0) {
        pin.push({ exchangeSegment: chain.optionSegment, exchangeInstrumentID: atm.ce });
        pin.push({ exchangeSegment: chain.optionSegment, exchangeInstrumentID: atm.pe });
      }
      if (pin.length) {
        void subscribeMdTouchline(pin, () => cancelled);
        setHotFocus("flip", pin);
      }
    };
    const resolveChain = async (wings: number, fast: boolean, expiryApi: string) => {
      const body: { index: FlipIndex; wings: number; skipNotify: boolean; fast: boolean; expiry?: string } = {
        index: name,
        wings,
        skipNotify: true,
        fast,
      };
      if (expiryApi) body.expiry = expiryApi;
      return (await apiFetch("/api/chain/resolve", {
        method: "POST",
        body: JSON.stringify(body),
      })) as ChainResolveResponse;
    };
    const load = async () => {
      const clock = istNow();
      const open = legsRef.current.length > 0 || lockRef.current != null;
      const watching = activeRef.current || startedRef.current || open;
      if (!watching) return;
      const have = loadedRef.current;
      const stale = !have || have.date !== clock.date || have.index !== name;
      const refresh = startedRef.current && legsRef.current.length === 0 && lockRef.current == null && !!have && Date.now() - have.at > CHAIN_REFRESH_MS;
      if (have && !stale && !refresh) return;
      try {
        const expiryApi = !stale && have ? have.expiry.api : "";
        const first = await resolveChain(stale ? FAST_WINGS : WINGS, stale, expiryApi);
        if (cancelled || flipIndex(indexRef.current) !== name) return;
        if (!first.ok) {
          setChainNote(first.error || "Expiry chain failed.");
          return;
        }
        publish(clock, first);
        if (!stale) return;
        const wide = await resolveChain(WINGS, false, first.expiryUi || first.expiryApi || "");
        if (cancelled || flipIndex(indexRef.current) !== name || !wide.ok) return;
        publish(clock, {
          ...wide,
          instrumentMap: { ...(first.instrumentMap || {}), ...(wide.instrumentMap || {}) },
        });
      } catch (err: unknown) {
        if (!cancelled) setChainNote(err instanceof Error ? err.message : String(err));
      }
    };
    void load();
    const id = window.setInterval(() => void load(), CHAIN_MS);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [index, active]);

  const quoteKey = [
    index,
    active ? 1 : 0,
    started ? 1 : 0,
    loaded?.chain.spotToken ?? 0,
    loaded?.chain.optionSegment ?? 0,
    stagedAtm ?? 0,
    pairLock ? `${pairLock.ceIid}:${pairLock.peIid}:${pairLock.strike}` : "",
    rebalance ? `${rebalance.side}:${rebalance.anchor}` : "",
    legs.map((leg) => `${leg.segment}:${leg.iid}`).join(","),
  ].join("|");

  useEffect(() => {
    const instruments: { exchangeSegment: number; exchangeInstrumentID: number }[] = [];
    const seen = new Set<number>();
    const add = (segment: number, iid: number) => {
      if (!(segment > 0) || !(iid > 0) || seen.has(iid)) return;
      seen.add(iid);
      instruments.push({ exchangeSegment: segment, exchangeInstrumentID: iid });
    };
    const chain = loaded?.chain;
    const keep = active || started || legs.length > 0 || pairLock != null || rebalance != null;
    if (chain && keep && flipIndex(index)) {
      add(chain.spotSegment, chain.spotToken);
      if (rebalance) {
        for (const row of Object.values(chain.instrumentMap ?? {})) {
          if (!row) continue;
          add(chain.optionSegment, row.ce);
          add(chain.optionSegment, row.pe);
        }
      } else {
        const live = shownSpot(chain);
        const seed = live != null ? stageAtm(live) : chain.atmStrike > 0 ? chain.atmStrike : null;
        const synthStrike = seed != null ? strikeOnChain(chain, seed, rawQuote).strike : 0;
        const centers = [chain.atmStrike, synthStrike, stagedAtm, pairLock?.strike].filter((n): n is number => typeof n === "number" && n > 0);
        for (const center of centers) {
          for (const strike of around(center)) {
            const row = rowAt(chain, strike);
            if (!row) continue;
            add(chain.optionSegment, row.ce);
            add(chain.optionSegment, row.pe);
          }
        }
      }
    }
    for (const leg of legs) add(leg.segment, leg.iid);
    if (pairLock) {
      add(pairLock.segment, pairLock.ceIid);
      add(pairLock.segment, pairLock.peIid);
    }
    let cancelled = false;
    if (instruments.length) void subscribeMdTouchline(instruments, () => cancelled);
    setHotFocus("flip", instruments);
    return () => {
      cancelled = true;
    };
  }, [quoteKey]);

  const sendOrder = useCallback(
    async (
      orderSide: "BUY" | "SELL",
      instrumentId: number,
      orderQuantity: number,
      segment: number,
      exit: boolean,
      fallbackRate?: number | null,
      _trustFill = false,
    ): Promise<OrderSent> => {
      const liveRate = livePrint(instrumentId);
      const rate = liveRate ?? (fallbackRate != null && fallbackRate > 0 ? fallbackRate : null);
      const blank = (error: string): OrderSent => ({
        filledQty: 0,
        fillPx: null,
        rate,
        counted: false,
        error,
      });
      if (venueRef.current === "demo") {
        if (rate == null) return blank("No live quote. Demo order not booked.");
        return { filledQty: orderQuantity, fillPx: rate, rate, counted: true, error: null };
      }
      if (rate == null && !exit) return blank("No live quote. Order not sent.");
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
        if (leftWorking(message)) {
          return { filledQty: 0, fillPx: null, rate, counted: false, error: message, leftWorking: true };
        }
        return blank(message);
      }
      bumpPositionsRefresh();
      const raw = response?.raw ?? response;
      const own = xtsOwnOrderFill(raw, instrumentId);
      const rejectedText = ixOrderRejectedMessage(raw) || ixOrderRejectedMessage(response) || response?.error || null;
      // This order's own fill is the book. A quote 25% away must not drop a buy that already traded.
      if (own) {
        return { filledQty: own.qty, fillPx: own.px, rate, counted: true, error: null };
      }
      return {
        filledQty: 0,
        fillPx: own?.px ?? null,
        rate,
        counted: false,
        error: rejectedText || "Order not filled",
      };
    },
    [],
  );

  const clearBook = useCallback(() => {
    commitLegs([]);
    commitLock(null);
    commitStage(null, null);
    commitRebalance(null);
    flipHoldRef.current = null;
    heldSidesRef.current.clear();
  }, [commitLegs, commitLock, commitRebalance, commitStage]);

  const flatten = useCallback(
    async (reason: string) => {
      commitLock(null);
      commitRebalance(null);
      let guard = 0;
      while (legsRef.current.length && guard < 3) {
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
          if (!live) continue;
          const { sent, orderSide } = row;
          if (!sent.counted || sent.fillPx == null || sent.filledQty <= 0) {
            pushLog(
              `Not booked. ${reason} ${orderSide} ${live.side} ${fmtStrike(live.strike)} rate ${sent.rate == null ? "—" : fmtPrice(sent.rate)}. ${sent.error || ""}`.trim(),
              "error",
            );
            continue;
          }
          const used = Math.min(sent.filledQty, live.qty);
          const booked =
            live.mode === "short"
              ? bookedShort(live.sellFill, sent.fillPx, used)
              : bookedLong(sent.fillPx, live.buyAvg ?? sent.fillPx, used);
          addRealized(booked);
          const left = live.qty - used;
          if (left <= 0) {
            dropLeg(live.iid, booked);
            commitLegs(legsRef.current.filter((item) => item.iid !== live.iid));
          } else {
            const nextLeg = { ...live, qty: left };
            commitLegs(legsRef.current.map((item) => (item.iid === live.iid ? nextLeg : item)));
            bookLeg(nextLeg);
          }
          pushLog(
            `${reason} ${orderSide} ${live.side} ${fmtStrike(live.strike)} fill ${fmtPrice(sent.fillPx)} booked ${fmtPnl(booked)}`,
            "exit",
          );
        }
        if (legsRef.current.length === before) {
          backoffRef.current = Date.now() + 250;
          return false;
        }
      }
      if (!legsRef.current.length) {
        commitStage(null, null);
        commitProfit(0, null);
        pushLog(`${reason}. Card is flat.`, "info");
        return true;
      }
      backoffRef.current = Date.now() + 250;
      return false;
    },
    [addRealized, bookLeg, commitLegs, commitLock, commitProfit, commitRebalance, commitStage, dropLeg, pushLog, sendOrder],
  );

  const sellLocked = useCallback(async (rush = false) => {
    const lock = lockRef.current;
    if (!lock || !entryDue(istNow(), entryModeRef.current, entryClockRef.current)) return;
    const missing = (["CE", "PE"] as const).filter((side) => !legsRef.current.some((row) => row.side === side));
    if (!missing.length) {
      heldSidesRef.current.clear();
      commitLock(null);
      return;
    }
    const pending = missing.filter((side) => !heldSidesRef.current.has(side));
    if (!pending.length) return;
    for (const side of pending) heldSidesRef.current.add(side);
    const sentRows = await Promise.all(
      pending.map(async (side) => {
        const iid = side === "CE" ? lock.ceIid : lock.peIid;
        const live = livePrint(iid);
        const shown = rush ? displayPx(iid) : null;
        const rate = live ?? shown;
        if (!entryDue(istNow(), entryModeRef.current, entryClockRef.current)) {
          heldSidesRef.current.delete(side);
          return { side, iid, rate, sent: null as OrderSent | null };
        }
        const blind = rush && venueRef.current === "live" && !(rate != null && rate > 0);
        if (!(rate != null && rate > 0) && !blind) {
          heldSidesRef.current.delete(side);
          note(`quote-${side}`, `${side} has no live quote. Sell waits.`, "info");
          return { side, iid, rate, sent: null as OrderSent | null };
        }
        const sent = await sendOrder("SELL", iid, sellQuantity(lock.index, lock.lots), lock.segment, blind, rate, rush);
        return { side, iid, rate, sent };
      }),
    );
    let next = legsRef.current.slice();
    let changed = false;
    for (const row of sentRows) {
      if (!row.sent) continue;
      if (row.sent.leftWorking) {
        heldSidesRef.current.add(row.side);
        pushLog(
          `SELL ${row.side} ${fmtStrike(lock.strike)} was sent. Order book is rate-limited, so this side is not sold again.`,
          "error",
        );
        continue;
      }
      if (!row.sent.counted || row.sent.fillPx == null || row.sent.filledQty <= 0) {
        heldSidesRef.current.delete(row.side);
        pushLog(
          `Not booked. SELL ${row.side} ${fmtStrike(lock.strike)} rate ${row.rate == null ? "—" : fmtPrice(row.rate)}. ${row.sent.error || ""}`.trim(),
          "error",
        );
        backoffRef.current = Date.now() + (rush ? 250 : ORDER_BACKOFF_MS);
        continue;
      }
      heldSidesRef.current.delete(row.side);
      const qty = Math.min(row.sent.filledQty, sellQuantity(lock.index, lock.lots));
      const leg = shortFromFill(
        {
          index: lock.index,
          side: row.side,
          strike: lock.strike,
          iid: row.iid,
          segment: lock.segment,
          expiry: lock.expiry,
        },
        row.sent.fillPx,
        qty,
        triggerRef.current,
      );
      next = [...next.filter((item) => item.side !== row.side), leg];
      changed = true;
      bookLeg(leg);
      pushLog(`SELL ${row.side} ${fmtStrike(lock.strike)} fill ${fmtPrice(row.sent.fillPx)} qty ${fmtQty(qty)}`, "entry");
    }
    if (changed) commitLegs(next);
    const ce = next.find((row) => row.side === "CE");
    const pe = next.find((row) => row.side === "PE");
    if (ce && pe) {
      commitLock(null);
      const state = flipStateName(ce.mode, pe.mode);
      if (state) pushLog(`${state}.`, "info");
      if (ce.mode === "short" && pe.mode === "short") {
        toast({ title: "Flip sold", description: `${lock.index} ${fmtStrike(lock.strike)} CE and PE` });
      }
    }
  }, [commitLegs, commitLock, note, pushLog, sendOrder]);

  const logState = useCallback(() => {
    const ce = legsRef.current.find((row) => row.side === "CE") ?? null;
    const pe = legsRef.current.find((row) => row.side === "PE") ?? null;
    const text = flipStateName(ce?.mode ?? null, pe?.mode ?? null);
    if (text) note("state", `${text}.`, "info");
  }, [note]);

  /** Sell the long quantity only. A partial fill stays long and the caller does not continue. */
  const closeLong = useCallback(
    async (leg: OpenLeg, reason: string): Promise<boolean> => {
      const live = legsRef.current.find((row) => row.iid === leg.iid && row.mode === "long");
      if (!live || live.buyAvg == null) return false;
      const sent = await sendOrder("SELL", live.iid, live.qty, live.segment, false);
      if (!sent.counted || sent.fillPx == null || sent.filledQty <= 0) {
        pushLog(
          `Not booked. ${reason} SELL ${live.side} ${fmtStrike(live.strike)} rate ${sent.rate == null ? "—" : fmtPrice(sent.rate)}. ${sent.error || ""}`.trim(),
          "error",
        );
        backoffRef.current = Date.now() + ORDER_BACKOFF_MS;
        return false;
      }
      const used = Math.min(sent.filledQty, live.qty);
      const booked = bookedLong(sent.fillPx, live.buyAvg, used);
      addRealized(booked);
      const left = live.qty - used;
      if (left > 0) {
        const nextLeg = { ...live, qty: left };
        commitLegs(legsRef.current.map((row) => (row.iid === live.iid ? nextLeg : row)));
        bookLeg(nextLeg);
        pushLog(
          `${reason} SELL ${live.side} ${fmtStrike(live.strike)} fill ${fmtPrice(sent.fillPx)} booked ${fmtPnl(booked)}. Long left ${fmtQty(left)}.`,
          "exit",
        );
        return false;
      }
      dropLeg(live.iid, booked);
      commitLegs(legsRef.current.filter((row) => row.iid !== live.iid));
      pushLog(`${reason} SELL ${live.side} ${fmtStrike(live.strike)} fill ${fmtPrice(sent.fillPx)} booked ${fmtPnl(booked)}.`, "exit");
      logState();
      return true;
    },
    [addRealized, commitLegs, logState, pushLog, sendOrder],
  );

  /** Sell twice the long. The first half closes it. The rest is a new short, trailed from this fill. */
  const reverseLong = useCallback(
    async (leg: OpenLeg) => {
      const live = legsRef.current.find((row) => row.iid === leg.iid && row.mode === "long");
      if (!live || live.buyAvg == null) return;
      const sent = await sendOrder("SELL", live.iid, flipBuyQuantity(live.qty), live.segment, false);
      if (!sent.counted || sent.fillPx == null || sent.filledQty <= 0) {
        pushLog(
          `Not booked. REVERSAL SELL ${live.side} ${fmtStrike(live.strike)} rate ${sent.rate == null ? "—" : fmtPrice(sent.rate)}. ${sent.error || ""}`.trim(),
          "error",
        );
        backoffRef.current = Date.now() + ORDER_BACKOFF_MS;
        return;
      }
      const split = splitFlipSell(live.qty, sent.filledQty);
      if (split.cover > 0) addRealized(bookedLong(sent.fillPx, live.buyAvg, split.cover));
      if (split.longLeft > 0) {
        const nextLeg = { ...live, qty: split.longLeft };
        commitLegs(legsRef.current.map((row) => (row.iid === live.iid ? nextLeg : row)));
        bookLeg(nextLeg);
        pushLog(
          `REVERSAL SELL ${live.side} ${fmtStrike(live.strike)} fill ${fmtPrice(sent.fillPx)} covered ${fmtQty(split.cover)}. Long left ${fmtQty(split.longLeft)}.`,
          "exit",
        );
        return;
      }
      dropLeg(live.iid, bookedLong(sent.fillPx, live.buyAvg, split.cover));
      let shortQty = split.shortQty;
      let fill = sent.fillPx;
      if (shortQty <= 0) {
        const again = await sendOrder("SELL", live.iid, live.qty, live.segment, false);
        if (!again.counted || again.fillPx == null || again.filledQty <= 0) {
          commitLegs(legsRef.current.filter((row) => row.iid !== live.iid));
          commitRebalance(restoreJob(live, live.qty));
          pushLog(`REVERSAL closed ${live.side} ${fmtStrike(live.strike)}. Selling that short again so CE and PE stay paired.`, "exit");
          logState();
          return;
        }
        shortQty = Math.min(again.filledQty, live.qty);
        fill = again.fillPx;
      }
      const nextLeg = shortFromFill(live, fill, shortQty, triggerRef.current);
      commitLegs(legsRef.current.map((row) => (row.iid === live.iid ? nextLeg : row)));
      bookLeg(nextLeg);
      pushLog(
        `REVERSAL ${live.side} ${fmtStrike(live.strike)} sell ${fmtPrice(fill)} qty ${fmtQty(flipBuyQuantity(live.qty))}. New short ${fmtQty(shortQty)}. Trail ${fmtPrice(fill)}.`,
        "entry",
      );
      logState();
    },
    [addRealized, commitLegs, commitRebalance, logState, pushLog, sendOrder],
  );

  const flipShort = useCallback(
    async (leg: OpenLeg) => {
      const live = legsRef.current.find((row) => row.iid === leg.iid && row.mode === "short");
      if (!live) return;
      const ltp = livePrint(live.iid);
      if (!shouldFlip(live.mode, ltp, live.trigger)) return;
      const sent = await sendOrder("BUY", live.iid, flipBuyQuantity(live.qty), live.segment, false);
      if (!sent.counted || sent.fillPx == null || sent.filledQty <= 0) {
        pushLog(
          `Not booked. FLIP BUY ${live.side} ${fmtStrike(live.strike)} rate ${sent.rate == null ? "—" : fmtPrice(sent.rate)}. ${sent.error || ""}`.trim(),
          "error",
        );
        backoffRef.current = Date.now() + ORDER_BACKOFF_MS;
        return;
      }
      const split = splitFlipBuy(live.qty, sent.filledQty);
      if (split.cover > 0) addRealized(bookedShort(live.sellFill, sent.fillPx, split.cover));
      if (split.shortLeft > 0) {
        const nextLeg = { ...live, qty: split.shortLeft };
        commitLegs(legsRef.current.map((row) => (row.iid === live.iid ? nextLeg : row)));
        bookLeg(nextLeg);
        pushLog(
          `FLIP BUY ${live.side} ${fmtStrike(live.strike)} fill ${fmtPrice(sent.fillPx)} covered ${fmtQty(split.cover)}. Short left ${fmtQty(split.shortLeft)}.`,
          "exit",
        );
        return;
      }
      if (split.longQty > 0) {
        const nextLeg: OpenLeg = {
          ...live,
          mode: "long",
          qty: split.longQty,
          buyAvg: sent.fillPx,
          trigger: 0,
          trailHigh: null,
          reversal: reversalTrigger(sent.fillPx, reversalRef.current),
        };
        commitLegs(legsRef.current.map((row) => (row.iid === live.iid ? nextLeg : row)));
        bookLeg(nextLeg);
        const booked = bookedShort(live.sellFill, sent.fillPx, split.cover);
        pushLog(
          `FLIP ${live.side} ${fmtStrike(live.strike)} buy ${fmtPrice(sent.fillPx)} qty ${fmtQty(sent.filledQty)}. Short booked ${fmtPnl(booked)}. Long avg ${fmtPrice(sent.fillPx)}. Stop ${fmtPrice(nextLeg.reversal)}.`,
          "entry",
        );
        toast({ title: `${live.side} flipped`, description: `${live.index} ${fmtStrike(live.strike)} long ${fmtQty(split.longQty)}` });
        logState();
        return;
      }
      dropLeg(live.iid, bookedShort(live.sellFill, sent.fillPx, split.cover));
      commitLegs(legsRef.current.filter((row) => row.iid !== live.iid));
      commitRebalance(restoreJob(live, live.qty));
      pushLog(`FLIP BUY ${live.side} ${fmtStrike(live.strike)} closed the short. Selling it again so the other leg is not left alone.`, "exit");
      logState();
    },
    [addRealized, commitLegs, commitRebalance, logState, pushLog, sendOrder],
  );

  /** Sell the strike that was just booked, and trail that new short. */
  const sellOtm = useCallback(async () => {
    const job = rebalanceRef.current;
    if (!job) return;
    if (legsRef.current.some((row) => row.side === job.side)) {
      commitRebalance(null);
      return;
    }
    const book = loadedRef.current;
    if (!book || book.index !== job.index) {
      note("otm", "Chain is not ready. The same-strike sell waits.", "info");
      return;
    }
    const strike = job.restoreStrike != null && job.restoreStrike > 0 ? job.restoreStrike : job.anchor;
    if (!(strike > 0)) return;
    const row = rowAt(book.chain, strike);
    if (!row) return;
    const iid = job.side === "CE" ? row.ce : row.pe;
    const rate = livePrint(iid) ?? displayPx(iid);
    const blind = venueRef.current === "live" && !(rate != null && rate > 0);
    const sent = await sendOrder("SELL", iid, job.qty, job.segment, blind, rate, true);
    if (!sent.counted || sent.fillPx == null || sent.filledQty <= 0) {
      pushLog(
        `Not booked. SELL ${job.side} ${fmtStrike(strike)} again. Rate ${sent.rate == null ? "—" : fmtPrice(sent.rate)}. ${sent.error || ""}`.trim(),
        "error",
      );
      backoffRef.current = Date.now() + 250;
      return;
    }
    const qty = Math.min(sent.filledQty, job.qty);
    const leg = shortFromFill(
      { index: job.index, side: job.side, strike, iid, segment: job.segment, expiry: job.expiry || book.chain.expiryUi || book.expiry.label },
      sent.fillPx,
      qty,
      triggerRef.current,
    );
    commitRebalance(null);
    commitLegs([...legsRef.current.filter((item) => item.side !== job.side), leg]);
    bookLeg(leg);
    notedRef.current.delete("otm");
    pushLog(
      `SELL ${job.side} ${fmtStrike(strike)} again. Fill ${fmtPrice(sent.fillPx)} qty ${fmtQty(qty)}.`,
      "entry",
    );
    logState();
  }, [commitLegs, commitRebalance, logState, note, pushLog, sendOrder]);

  async function refreshQuietLegs(): Promise<void> {
    const ids = legsRef.current
      .map((leg) => leg.iid)
      .filter((id) => {
        if (!(id > 0)) return false;
        const age = quoteAgeMs(id);
        return age == null || age >= 2_000;
      });
    const need = [...new Set(ids)];
    if (!need.length) return;
    const now = Date.now();
    if (now - quotePullAt < 2_000) return;
    quotePullAt = now;
    try {
      const res = (await apiFetch("/api/fyers/quotes", {
        method: "POST",
        body: JSON.stringify({ instrumentIds: need }),
      })) as { ltpMap?: Record<string, number> };
      const map = res?.ltpMap ?? {};
      for (const id of need) {
        const px = Number(map[String(id)]);
        if (px > 0) seedRestLtp(id, px);
      }
    } catch {
      /* a quiet Fyers quote keeps the last print, and a stuck print does not book */
    }
  }

  async function pullOpeningQuotes(ids: number[], force = false): Promise<void> {
    const need = [...new Set(ids.filter((id) => id > 0 && rawQuote(id) == null))];
    if (!need.length) return;
    const now = Date.now();
    if (!force && now - quotePullAt < 800) return;
    quotePullAt = now;
    try {
      const res = (await apiFetch("/api/fyers/quotes", {
        method: "POST",
        body: JSON.stringify({ instrumentIds: need }),
      })) as { ltpMap?: Record<string, number> };
      const map = res?.ltpMap ?? {};
      for (const id of need) {
        const px = Number(map[String(id)]);
        if (px > 0) seedRestLtp(id, px);
      }
    } catch {
      /* the opening sell does not wait on a quote miss */
    }
  }

  const engineRef = useRef<() => Promise<void>>(async () => {});
  engineRef.current = async () => {
    if (tickingRef.current || busyRef.current) return;
    const clock: FlipClock = istNow();
    if (sessionDateRef.current !== clock.date) {
      sessionDateRef.current = clock.date;
      startedRef.current = false;
      dayClosedRef.current = false;
      realizedRef.current = 0;
      cycleBaseRef.current = 0;
      setStarted(false);
      setDayClosed(false);
      setRealized(0);
      setCycleBase(0);
      commitHalt(null);
      commitRebalance(null);
      haltPendingRef.current = null;
      commitProfit(0, null);
      clearBook();
      loadedRef.current = null;
      setLoaded(null);
      notedRef.current.clear();
      strikeFreezeRef.current = false;
      dayStreakRef.current = 0;
      slStreakRef.current = 0;
      pushLog("New session. Card cleared.", "info");
      return;
    }

    tickingRef.current = true;
    try {
      if (!startedRef.current) {
        exitLeftRef.current = null;
        if (legsRef.current.length || lockRef.current || rebalanceRef.current) await flatten("STOP");
        return;
      }

      const ordersOk = Date.now() >= backoffRef.current;
      if (exitLeftRef.current) {
        if (!legsRef.current.length) {
          exitLeftRef.current = null;
          startedRef.current = false;
          setStarted(false);
          return;
        }
        if (ordersOk) {
          busyRef.current = true;
          setBusy(true);
          const closed = await flatten(exitLeftRef.current);
          if (closed) {
            exitLeftRef.current = null;
            startedRef.current = false;
            setStarted(false);
          }
        }
        return;
      }
      const pct = triggerRef.current;
      if (legsRef.current.length) void refreshQuietLegs();
      let trailed = legsRef.current.slice();
      let trailChanged = false;
      for (const leg of trailed) {
        const ltp = decisionPx(leg.iid) ?? 0;
        if (leg.mode === "short") {
          const moved = nextTrail(leg.trailLow, ltp, pct);
          if (moved.trailLow !== leg.trailLow || moved.trigger !== leg.trigger) {
            trailChanged = true;
            trailed = trailed.map((row) => (row.iid === leg.iid ? { ...row, trailLow: moved.trailLow, trigger: moved.trigger } : row));
          }
          continue;
        }
        if (leg.mode !== "long" || leg.buyAvg == null) continue;
        const high = nextLongTrail(leg.buyAvg, leg.trailHigh, ltp, pct);
        const reversal = reversalTrigger(leg.buyAvg, reversalRef.current);
        if (high !== leg.trailHigh || reversal !== leg.reversal) {
          trailChanged = true;
          trailed = trailed.map((row) => (row.iid === leg.iid ? { ...row, trailHigh: high, reversal } : row));
        }
      }
      if (trailChanged) commitLegs(trailed);

      let openMtm: number | null = legsRef.current.length ? 0 : null;
      if (legsRef.current.length) {
        for (const leg of legsRef.current) {
          const mark = legQuoteMark(leg);
          if (mark == null) {
            openMtm = null;
            break;
          }
          openMtm += mark;
        }
      }
      const bookKey = legsRef.current.map((leg) => `${leg.iid}:${leg.mode}:${leg.qty}`).join("|");
      if (!legsRef.current.length && (floorRef.current !== 0 || peakRef.current != null)) commitProfit(0, null);
      const bookedNow = realizedRef.current - cycleBaseRef.current;
      const combined = openMtm == null ? null : openMtm + bookedNow;
      const tradeMtm = legsRef.current.length ? stableOpenMtm(bookKey, combined) : null;
      const pricesLive = quotesAreLive(legsRef.current.map((leg) => leg.iid));

      if (legsRef.current.length && tradeMtm != null && pricesLive) {
        const bookLots = lotsRef.current;
        let rawOpen: number | null = 0;
        for (const leg of legsRef.current) {
          const mark = rawLegMark(leg);
          if (mark == null) {
            rawOpen = null;
            break;
          }
          rawOpen += mark;
        }
        const rawTrade = rawOpen == null ? null : rawOpen + bookedNow;
        const step = profitLockTick({
          mtm: tradeMtm,
          lots: bookLots,
          floor: floorRef.current,
          peak: peakRef.current,
          params: lockParamsRef.current,
        });
        const raiseOk = step.floor <= floorRef.current || (rawTrade != null && rawTrade >= step.floor);
        const floorNow = raiseOk ? step.floor : floorRef.current;
        const peakNow = raiseOk ? step.peak : peakRef.current;
        if (raiseOk && (floorNow !== floorRef.current || peakNow !== peakRef.current)) {
          const raised = floorNow > floorRef.current;
          if (raised) {
            floorUndoRef.current = {
              at: Date.now(),
              high: rawTrade ?? tradeMtm,
              floor: floorRef.current,
              peak: peakRef.current,
            };
          }
          commitProfit(floorNow, peakNow);
          if (raised) {
            pushLog(
              `Profit lock floor ${fmtPrice(floorNow)}${peakNow != null ? ` · peak ${fmtPrice(peakNow)}` : ""}.`,
              "info",
            );
          }
        }
        const undo = floorUndoRef.current;
        if (undo && Date.now() - undo.at >= 2_000) floorUndoRef.current = null;
        const fresh = floorUndoRef.current;
        const square = floorNow > 0 && tradeMtm <= floorNow && rawTrade != null && rawTrade <= floorNow;
        if (fresh && (rawTrade ?? tradeMtm) < fresh.high - MARK_TICK_RUPEES) {
          floorUndoRef.current = null;
          commitProfit(fresh.floor, fresh.peak);
          pushLog("Profit lock put back. That mark did not hold.", "info");
        } else if (square) {
          pushLog(`Profit lock. Trade ${fmtPnl(rawTrade ?? tradeMtm)} at floor ${fmtPrice(floorNow)}. Flattening.`, "info");
          busyRef.current = true;
          setBusy(true);
          const closed = await flatten("Lock");
          if (closed) {
            exitLeftRef.current = null;
            startedRef.current = false;
            setStarted(false);
          } else exitLeftRef.current = "Lock";
          return;
        }
      }

      const sl = slMtmRef.current;
      let rawOpenSl: number | null = legsRef.current.length ? 0 : null;
      if (rawOpenSl != null) {
        for (const leg of legsRef.current) {
          const mark = rawLegMark(leg);
          if (mark == null) {
            rawOpenSl = null;
            break;
          }
          rawOpenSl += mark;
        }
      }
      const rawSl = rawOpenSl == null ? null : rawOpenSl + (realizedRef.current - cycleBaseRef.current);
      slStreakRef.current = nextStreak(slStreakRef.current, pricesLive && rawSl != null && slMtmHit(rawSl, sl));
      if (legsRef.current.length && slStreakRef.current >= 5 && rawSl != null && slMtmHit(rawSl, sl)) {
        pushLog(`SL MTM. Trade ${fmtPnl(rawSl)} at loss ${fmtPrice(sl)}. Flattening.`, "info");
        busyRef.current = true;
        setBusy(true);
        const closed = await flatten("SL");
        if (closed) {
          exitLeftRef.current = null;
          startedRef.current = false;
          setStarted(false);
        } else exitLeftRef.current = "SL";
        slStreakRef.current = 0;
        return;
      }

      if (startedRef.current && ordersOk) {
        const rows = legsRef.current;
        const longs = rows.filter((row) => row.mode === "long" && row.buyAvg != null);
        const run = async (work: () => Promise<unknown>) => {
          busyRef.current = true;
          setBusy(true);
          await work();
        };
        if (longs.length > 1) {
          const first = longs[0];
          if (first) await run(() => closeLong(first, "One long"));
          return;
        }
        const reversing = longs.find((leg) => {
          if (leg.trailHigh != null) {
            heldCross(`rev:${leg.iid}`, false);
            return false;
          }
          const hot = shouldReverse("long", decisionPx(leg.iid), reversalTrigger(leg.buyAvg ?? 0, reversalRef.current));
          if (!hot) heldCross(`rev:${leg.iid}`, false);
          return heldCross(`rev:${leg.iid}`, hot);
        });
        if (reversing) {
          await run(() => reverseLong(reversing));
          return;
        }
        if (rebalanceRef.current) {
          await run(() => sellOtm());
          return;
        }
        const booking = longs.find((leg) => {
          const ltp = decisionPx(leg.iid);
          const stop = reversalTrigger(leg.buyAvg ?? 0, reversalRef.current);
          const crash = leg.trailHigh != null && shouldReverse("long", ltp, stop);
          const hot = (ltp != null && ltp > stop && shouldBookLong(ltp, longExitPx(leg.trailHigh))) || crash;
          if (!hot) heldCross(`book:${leg.iid}`, false);
          return heldCross(`book:${leg.iid}`, hot);
        });
        if (booking) {
          await run(async () => {
            const job = restoreJob(booking, booking.qty);
            const closed = await closeLong(booking, "Long exit");
            if (!closed) return;
            commitRebalance(job);
            await sellOtm();
          });
          return;
        }
        if (flipHoldRef.current) {
          const held = rows.find((row) => row.side === flipHoldRef.current);
          const heldLtp = held ? decisionPx(held.iid) : null;
          if (!held || held.mode !== "short" || !shouldFlip("short", heldLtp, held.trigger)) flipHoldRef.current = null;
        }
        for (const leg of rows) {
          if (leg.mode !== "short") continue;
          const ltp = decisionPx(leg.iid);
          const hot = leg.side !== flipHoldRef.current && shouldFlip("short", ltp, leg.trigger);
          if (!hot) heldCross(`flip:${leg.iid}`, false);
        }
        const hit = hotterFlip(rows.filter((row) => row.side !== flipHoldRef.current));
        if (hit && heldCross(`flip:${hit.iid}`, true)) {
          const alreadyLong = legsRef.current.find((row) => row.side !== hit.side && row.mode === "long");
          await run(async () => {
            if (alreadyLong) {
              const closed = await closeLong(alreadyLong, "One long");
              if (!closed) return;
            }
            const otherShort = legsRef.current.find((row) => row.side !== hit.side && row.mode === "short");
            const otherLtp = otherShort ? decisionPx(otherShort.iid) : null;
            const otherHot = !!otherShort && shouldFlip("short", otherLtp, otherShort.trigger);
            const still = legsRef.current.find((row) => row.iid === hit.iid && row.mode === "short");
            if (!still) {
              if (alreadyLong) commitRebalance(restoreJob(alreadyLong, alreadyLong.qty));
              return;
            }
            await flipShort(still);
            const flipped = legsRef.current.some((row) => row.side === still.side && row.mode === "long");
            if (!flipped && alreadyLong && !legsRef.current.some((row) => row.side === alreadyLong.side)) {
              commitRebalance(restoreJob(alreadyLong, alreadyLong.qty));
              return;
            }
            if (otherHot && otherShort) {
              flipHoldRef.current = otherShort.side;
              note(
                "hold",
                `${otherShort.side} also crossed. It stays short until it trades back under its trigger. Only one leg is long.`,
                "info",
              );
            }
          });
          return;
        }
        if (rows.length === 1 && !rebalanceRef.current && !lockRef.current) {
          const have = rows[0];
          const book = loadedRef.current;
          const same = book && have ? rowAt(book.chain, have.strike) : null;
          if (have && book && book.index === have.index && same) {
            commitLock({
              index: have.index,
              strike: have.strike,
              segment: have.segment,
              ceIid: same.ce,
              peIid: same.pe,
              expiry: have.expiry,
              lots: lotsRef.current,
            });
            await run(() => sellLocked(false));
            return;
          }
        }
      }

      if (!startedRef.current) {
        if (legsRef.current.length || lockRef.current || rebalanceRef.current) await flatten("STOP");
        return;
      }

      const name = flipIndex(indexRef.current);
      const flat = legsRef.current.length === 0 && lockRef.current == null && rebalanceRef.current == null;
      if (!name && flat) note("index", "Flip trades NIFTY or SENSEX only. No order.", "info");

      const due = entryDue(clock, entryModeRef.current, entryClockRef.current);
      const opening = entryModeRef.current === "timer";
      const waitMs = opening ? msUntilEntry(new Date(), entryClockRef.current) : null;
      const arming = opening && waitMs != null && waitMs > 0 && waitMs <= 20_000;
      if (lockRef.current && ordersOk && due) {
        busyRef.current = true;
        setBusy(true);
        await sellLocked(opening);
        return;
      }

      if (!flat && !(arming && !legsRef.current.length && rebalanceRef.current == null)) return;
      if (!name) return;
      if (!due && !arming && !ordersOk) {
        note("plan", `Timer ${entryClockRef.current}. Sell at ${entryClockRef.current}.`, "info");
        return;
      }
      const book = loadedRef.current;
      if (!book || book.index !== name || book.date !== clock.date) {
        if (due || arming) note("chain", chainNote || "Expiry chain is not ready.", "info");
        return;
      }
      if (stagedAtmRef.current == null) {
        const spot = spotNow(book.chain) ?? shownSpot(book.chain);
        const atm = spot == null ? null : stageAtm(spot);
        if (spot == null || atm == null) {
          note("spot", "No live spot. ATM not staged.", "info");
          return;
        }
        const picked = strikeOnChain(book.chain, atm, rawQuote);
        const stagedStrike = picked.synth != null ? picked.strike : atm;
        commitStage(stagedStrike, spot);
        notedRef.current.delete("spot");
        const stagedBracket = atmBracket(stagedStrike);
        pushLog(
          picked.synth != null
            ? `Staged ATM ${fmtStrike(stagedStrike)} from synthetic ${fmtPrice(picked.synth)}. Quotes ${stagedBracket.map((n) => fmtStrike(n)).join(", ")}.`
            : `Staged ATM ${fmtStrike(stagedStrike)} from spot ${fmtPrice(spot)}. Quotes ${stagedBracket.map((n) => fmtStrike(n)).join(", ")}.`,
          "info",
        );
        if (!due && !arming) {
          note("plan", `ATM ${fmtStrike(stagedStrike)} staged. Sell at ${entryClockRef.current}.`, "info");
          return;
        }
      }
      if (!due && !arming) {
        note("plan", `ATM ${fmtStrike(stagedAtmRef.current ?? 0)} staged. Sell at ${entryClockRef.current}.`, "info");
        return;
      }
      const spot = spotNow(book.chain) ?? shownSpot(book.chain);
      const staged = stagedAtmRef.current;
      if (staged == null || spot == null) {
        if (due) note("spot", "No live spot. Sell waits.", "info");
        return;
      }
      const stagedRow = rowAt(book.chain, staged);
      const stagedCe = stagedRow ? rawQuote(stagedRow.ce) : null;
      const stagedPe = stagedRow ? rawQuote(stagedRow.pe) : null;
      const picked = strikeOnChain(book.chain, staged, rawQuote);
      const strike = picked.synth != null ? picked.strike : cycleStrike(staged, spot, stagedCe, stagedPe);
      const row = rowAt(book.chain, strike);
      if (!row) {
        if (due) note("strike", `${fmtStrike(strike)} is not on the ${book.expiry.label} chain.`, "info");
        return;
      }
      if (opening) {
        if (!strikeFreezeRef.current && waitMs != null && waitMs <= 5_000) {
          const quoteRow = stagedRow ?? row;
          if (!due) {
            await Promise.race([
              pullOpeningQuotes([quoteRow.ce, quoteRow.pe, book.chain.spotToken], true),
              new Promise((resolve) => window.setTimeout(resolve, 1200)),
            ]);
          }
          const cePx = rawQuote(quoteRow.ce);
          const pePx = rawQuote(quoteRow.pe);
          const frozenSpot = spotNow(book.chain) ?? shownSpot(book.chain) ?? spot;
          if (!due && !(cePx != null && cePx > 0) && !(pePx != null && pePx > 0)) return;
          const frozenPick = strikeOnChain(book.chain, staged, rawQuote);
          const frozenStrike = frozenPick.synth != null ? frozenPick.strike : cycleStrike(staged, frozenSpot, cePx, pePx);
          const frozenRow = rowAt(book.chain, frozenStrike) ?? row;
          const lock: PairLock = {
            index: name,
            strike: frozenStrike,
            segment: book.chain.optionSegment,
            ceIid: frozenRow.ce,
            peIid: frozenRow.pe,
            expiry: book.chain.expiryUi || book.expiry.label,
            lots: lotsRef.current,
          };
          commitLock(lock);
          strikeFreezeRef.current = true;
          pushLog(
            `Strike ${fmtStrike(frozenStrike)} locked. CE ${cePx == null ? "—" : fmtPrice(cePx)} PE ${pePx == null ? "—" : fmtPrice(pePx)}. Sell at ${entryClockRef.current}:00 market.`,
            "info",
          );
          if (!due) return;
        }
        if (strikeFreezeRef.current && lockRef.current && !due) return;
        const lockedNow = lockRef.current;
        const useStrike = lockedNow?.strike ?? strike;
        const useRow = rowAt(book.chain, useStrike) ?? row;
        const prev = lockRef.current;
        const changed = !prev || prev.strike !== useStrike || prev.ceIid !== useRow.ce || prev.peIid !== useRow.pe || prev.lots !== lotsRef.current;
        const lock: PairLock = {
          index: name,
          strike: useStrike,
          segment: book.chain.optionSegment,
          ceIid: useRow.ce,
          peIid: useRow.pe,
          expiry: book.chain.expiryUi || book.expiry.label,
          lots: lotsRef.current,
        };
        if (changed) commitLock(lock);
        if (!due) {
          if (waitMs != null && waitMs <= 5_000) void pullOpeningQuotes([useRow.ce, useRow.pe, book.chain.spotToken]);
          if (changed && !strikeFreezeRef.current) {
            pushLog(`Armed ${fmtStrike(useStrike)} from spot ${fmtPrice(spot)}. Sell at ${entryClockRef.current}.`, "info");
          }
          return;
        }
        if (!ordersOk) return;
        notedRef.current.delete("quote");
        notedRef.current.delete("strike");
        pushLog(
          `Entry ${fmtStrike(useStrike)}. Spot ${fmtPrice(spot)}. Staged ATM ${fmtStrike(staged)}. Market sell. ${lotsRef.current} lots.`,
          "info",
        );
        busyRef.current = true;
        setBusy(true);
        await sellLocked(true);
        return;
      }
      if (!ordersOk) return;
      const ceLtp = livePrint(row.ce);
      const peLtp = livePrint(row.pe);
      if (!bothQuoted(ceLtp, peLtp)) {
        note("quote", "Sell waits until CE and PE both have a live quote.", "info");
        return;
      }
      const lock: PairLock = {
        index: name,
        strike,
        segment: book.chain.optionSegment,
        ceIid: row.ce,
        peIid: row.pe,
        expiry: book.chain.expiryUi || book.expiry.label,
        lots: lotsRef.current,
      };
      commitLock(lock);
      notedRef.current.delete("quote");
      notedRef.current.delete("strike");
      pushLog(
        `Entry ${fmtStrike(strike)}. Spot ${fmtPrice(spot)}. Staged ATM ${fmtStrike(staged)}. Strike stays for this sell. ${lotsRef.current} lots.`,
        "info",
      );
      busyRef.current = true;
      setBusy(true);
      await sellLocked(false);
    } finally {
      tickingRef.current = false;
      busyRef.current = false;
      setBusy(false);
      const now = Date.now();
      const showing = activeRef.current || startedRef.current || legsRef.current.length > 0;
      if (showing && now - shownRef.current > 400) {
        shownRef.current = now;
        setMarkTick((n) => (n + 1) % 1_000_000);
      }
    }
  };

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
      const wait = msUntilEntry(new Date(), entryClockRef.current);
      if (wait == null) return;
      if (wait > 0) {
        timer = window.setTimeout(fire, wait);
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

  useEffect(() => {
    const id = window.setInterval(() => {
      if (!activeRef.current && !startedRef.current && legsRef.current.length === 0) return;
      setMarkTick((n) => (n + 1) % 1_000_000);
    }, 400);
    return () => window.clearInterval(id);
  }, []);

  const saveParameters = () => {
    const parsedLots = parseFlipLots(draftLots);
    if (!parsedLots.ok) {
      toast({ title: "Flip settings", description: parsedLots.error, variant: "destructive" });
      return;
    }
    const parsed = parseFlipTrigger(draftTrigger);
    if (!parsed.ok) {
      toast({ title: "Flip settings", description: parsed.error, variant: "destructive" });
      return;
    }
    const parsedReversal = parseFlipReversal(draftReversal);
    if (!parsedReversal.ok) {
      toast({ title: "Flip settings", description: parsedReversal.error, variant: "destructive" });
      return;
    }
    const locked = parseFlipLock({
      step1PerLot: perLotBox(moneyBoxes.step1PerLot, parsedLots.lots),
      lockPerLot: perLotBox(moneyBoxes.lockPerLot, parsedLots.lots),
      trailPerLot: perLotBox(moneyBoxes.trailPerLot, parsedLots.lots),
      trailPercent: lockDraft.trailPercent,
    });
    if (!locked.ok) {
      toast({ title: "Flip settings", description: locked.error, variant: "destructive" });
      return;
    }
    const slTotal = parseSlMtm(draftSl);
    const slPer = slTotal == null ? null : Number(perLotBox(String(slTotal), parsedLots.lots));
    if (slTotal == null || slPer == null || !(slPer > 0)) {
      toast({ title: "Flip settings", description: "SL MTM must be the loss for these lots.", variant: "destructive" });
      return;
    }
    triggerRef.current = parsed.trigger;
    reversalRef.current = parsedReversal.reversal;
    lotsRef.current = parsedLots.lots;
    lockParamsRef.current = locked.params;
    slPerLotRef.current = slPer;
    slMtmRef.current = slTotal;
    setTriggerPct(parsed.trigger);
    setReversalPct(parsedReversal.reversal);
    setLots(parsedLots.lots);
    setLockParams(locked.params);
    setSlPerLot(slPer);
    setSlMtm(slTotal);
    setLockDraft(draftFromLock(locked.params));
    setDraftSl(totalBox(slPer, parsedLots.lots));
    setMoneyBoxes({
      step1PerLot: totalBox(locked.params.step1PerLot, parsedLots.lots),
      lockPerLot: totalBox(locked.params.lockPerLot, parsedLots.lots),
      trailPerLot: totalBox(locked.params.trailPerLot, parsedLots.lots),
    });
    const next = legsRef.current.map((leg) => {
      if (leg.mode === "short") return { ...leg, trigger: triggerPx(leg.trailLow, parsed.trigger) };
      if (leg.mode === "long" && leg.buyAvg != null) return { ...leg, reversal: reversalTrigger(leg.buyAvg, parsedReversal.reversal) };
      return leg;
    });
    commitLegs(next);
    const levels = liveLockLevels(locked.params, parsedLots.lots);
    pushLog(
      `Settings saved. ${parsedLots.lots} lots. Flip ${parsed.trigger}%. Reversal ${parsedReversal.reversal}%. Step ${fmtPrice(levels.step1)}, lock ${fmtPrice(levels.lock)}, trail ${fmtPrice(levels.trail)} at ${locked.params.trailPercent}%. SL ${fmtPrice(slTotal)} for both legs.`,
      "info",
    );
    toast({ title: "Flip settings", description: "Saved. The boxes are the total for these lots." });
  };

  const chooseEntry = (next: FlipEntryMode) => {
    if (next === entryModeRef.current) return;
    entryModeRef.current = next;
    setEntryMode(next);
    pushLog(
      next === "normal" ? "Normal. START sells on the next tick." : `Timer. START waits until ${entryClockRef.current}.`,
      "info",
    );
  };

  const chooseVenue = (next: FlipVenue) => {
    if (next === venueRef.current) return;
    if (startedRef.current || legsRef.current.length > 0 || lockRef.current != null || rebalanceRef.current != null) {
      toast({
        title: "Flip",
        description: "Switch Live or Demo only when the card is flat and stopped.",
        variant: "destructive",
      });
      return;
    }
    venueRef.current = next;
    setVenue(next);
    pushLog(next === "demo" ? "Demo. Fills use the live quote. Nothing is sent to XTS." : "Live. Orders go to XTS.", "info");
  };

  const startDesk = () => {
    if (busyRef.current || tickingRef.current) return;
    if (!flipIndex(indexRef.current)) {
      pushLog("Flip trades NIFTY or SENSEX only. No order.", "info");
      toast({ title: "Flip", description: "Select NIFTY or SENSEX.", variant: "destructive" });
      return;
    }
    if (legsRef.current.length || lockRef.current || rebalanceRef.current) {
      pushLog("An open short or an open long blocks the next sell.", "info");
      return;
    }
    if (startedRef.current) return;
    notedRef.current.clear();
    flipHoldRef.current = null;
    strikeFreezeRef.current = false;
    dayStreakRef.current = 0;
    slStreakRef.current = 0;
    haltPendingRef.current = null;
    commitHalt(null);
    cycleBaseRef.current = realizedRef.current;
    setCycleBase(realizedRef.current);
    commitProfit(0, null);
    commitStage(null, null);
    startedRef.current = true;
    setStarted(true);
    pushLog(
      entryModeRef.current === "normal"
        ? "START. Normal. Selling on the next tick."
        : `START. Timer ${entryClockRef.current}. Sell at ${entryClockRef.current}.`,
      "info",
    );
  };

  const writeMoneyBox = (field: "step1PerLot" | "lockPerLot" | "trailPerLot", raw: string) => {
    const shown = moneyDraft(raw);
    const n = Number(draftLots);
    setMoneyBoxes((row) => ({ ...row, [field]: shown }));
    setLockDraft((row) => ({ ...row, [field]: perLotBox(shown, n > 0 ? n : lots) }));
  };

  const stop = () => {
    if (tickingRef.current || busyRef.current) {
      startedRef.current = false;
      setStarted(false);
      pushLog("STOP. Flattening when the current order finishes.", "info");
      return;
    }
    startedRef.current = false;
    setStarted(false);
    if (!legsRef.current.length && !lockRef.current && !rebalanceRef.current) {
      commitStage(null, null);
      commitLock(null);
      pushLog("STOP. No new sell.", "info");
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

  const name = flipIndex(index);
  const clock = istNow();
  const phase: FlipPhase = clockPhase(clock);
  void markTick;
  const ceLeg = legs.find((leg) => leg.side === "CE") ?? null;
  const peLeg = legs.find((leg) => leg.side === "PE") ?? null;
  const chainNow = loaded?.chain ?? null;
  const spotShown = chainNow ? shownSpot(chainNow) : null;
  const liveSpot = chainNow ? spotNow(chainNow) : null;
  const spotSeed = spotShown != null ? stageAtm(spotShown) : chainNow && chainNow.atmStrike > 0 ? chainNow.atmStrike : null;
  const marketAtm = chainNow != null && spotSeed != null ? strikeOnChain(chainNow, spotSeed, displayPx) : null;
  const roundedAtm = marketAtm?.strike ?? spotSeed;
  const stagedAtmPick = chainNow != null && stagedAtm != null ? strikeOnChain(chainNow, stagedAtm, displayPx) : null;
  const entryPreview =
    stagedAtm != null
      ? stagedAtmPick != null && stagedAtmPick.synth != null
        ? stagedAtmPick.strike
        : cycleStrike(stagedAtm, liveSpot, null, null)
      : stagedAtm;
  const legsDiffer = ceLeg != null && peLeg != null && ceLeg.strike !== peLeg.strike;
  const previewStrike = legsDiffer
    ? (entryPreview ?? pairLock?.strike ?? roundedAtm ?? (chainNow && chainNow.atmStrike > 0 ? chainNow.atmStrike : null))
    : (ceLeg?.strike ??
      peLeg?.strike ??
      pairLock?.strike ??
      entryPreview ??
      roundedAtm ??
      (chainNow && chainNow.atmStrike > 0 ? chainNow.atmStrike : null));
  const previewRow = chainNow && previewStrike != null ? rowAt(chainNow, previewStrike) : null;
  const ceWatch = ceLeg ? displayPx(ceLeg.iid) : previewRow ? displayPx(previewRow.ce) : null;
  const peWatch = peLeg ? displayPx(peLeg.iid) : previewRow ? displayPx(previewRow.pe) : null;
  const liveAtm = roundedAtm;
  const atmShow = liveAtm ?? previewStrike;
  const atmRow = chainNow && atmShow != null ? rowAt(chainNow, atmShow) : null;
  const atmCe = atmRow ? displayPx(atmRow.ce) : null;
  const atmPe = atmRow ? displayPx(atmRow.pe) : null;
  const synth =
    atmShow != null && atmCe != null && atmPe != null ? syntheticFuture(atmShow, atmCe, atmPe) : (marketAtm?.synth ?? null);
  const bracket = atmShow != null ? atmBracket(atmShow) : null;
  const marks = legs.map((leg) => screenMark(leg));
  const markReady = marks.every((n) => n != null);
  const rawLive = markReady ? marks.reduce<number>((sum, n) => sum + (n ?? 0), 0) : null;
  const live = rawLive;
  const bookedThis = realized - cycleBase;
  const gross = legs.length && live != null ? live + bookedThis : null;
  const priceStuck = legs.length > 0 && !quotesAreLive(legs.map((leg) => leg.iid));
  const stateName = flipStateName(ceLeg?.mode ?? null, peLeg?.mode ?? null);
  const bothShort = stateName === "STATE_A_SIDEWAYS";
  const deskWord = halt === "loss"
    ? "LOSS"
    : stateName === "STATE_A_SIDEWAYS"
        ? "SIDEWAYS"
        : stateName === "STATE_B_BULLISH"
          ? "BULLISH"
          : stateName === "STATE_C_BEARISH"
            ? "BEARISH"
            : ceLeg?.mode === "long" || peLeg?.mode === "long"
              ? "LONG"
              : ceLeg || peLeg
                ? "SHORT"
                : !started
                  ? "FLAT"
                  : phase === "open"
                    ? "SELL"
                    : "WAIT";
  const deskMeta = stateName
    ? stateName
    : !started
      ? halt === "loss"
        ? "Daily loss closed"
        : "No new sell"
      : entryMode === "timer" && !entryDue(clock, entryMode, entryClock)
        ? `Sells at ${entryClock}`
        : "Next tick";
  const qtyLabel = name ? `${lots} × ${FLIP.lotSize[name]} = ${fmtQty(sellQuantity(name, lots))}` : `${lots} lots`;
  const savedLock = draftFromLock(lockParams);
  const draftDirty =
    draftLots !== String(lots) ||
    draftTrigger !== String(triggerPct) ||
    draftReversal !== String(reversalPct) ||
    lockDraft.step1PerLot !== savedLock.step1PerLot ||
    lockDraft.lockPerLot !== savedLock.lockPerLot ||
    lockDraft.trailPerLot !== savedLock.trailPerLot ||
    lockDraft.trailPercent !== savedLock.trailPercent ||
    perLotBox(draftSl, Number(draftLots) > 0 ? Number(draftLots) : lots) !== String(slPerLot);
  const levelLots = Number(draftLots) > 0 ? Number(draftLots) : lots;
  const status = !name
    ? "Select NIFTY or SENSEX. This desk sends no order for another index."
    : !started
            ? "Stopped. The next START sells a new straddle only when the card is flat."
            : bothShort
              ? "STATE_A_SIDEWAYS. Each short trails down. A 15% rebound buys twice that short and leaves it long."
              : stateName === "STATE_B_BULLISH"
                ? `STATE_B_BULLISH. CE long stops ${reversalPct}% under its buy. PE stays short. Both cannot be long.`
                : stateName === "STATE_C_BEARISH"
                  ? `STATE_C_BEARISH. PE long stops ${reversalPct}% under its buy. CE stays short. Both cannot be long.`
                  : ceLeg?.mode === "long" || peLeg?.mode === "long"
                    ? `One leg is long. Its stop is ${reversalPct}% under the buy. After it books, that same strike is sold again.`
                    : pairLock && !legs.length
                      ? `Armed ${fmtStrike(pairLock.strike)}. Sell at ${entryClock}.`
                      : legs.length || rebalance
                    ? rebalance
                      ? `Selling ${rebalance.side} ${fmtStrike(rebalance.restoreStrike ?? rebalance.anchor)} again.`
                      : "One leg is open. The other sell is still working. A new straddle waits until the card is flat."
                    : entryMode === "normal"
                      ? "Normal. Flat card. Selling on the next tick."
                      : entryDue(clock, entryMode, entryClock)
                        ? "Timer time has passed. Selling on the next tick."
                        : stagedAtm
                          ? `Timer ${entryClock}. ATM ${fmtStrike(stagedAtm)} is staged. Sell at ${entryClock}.`
                          : `Timer ${entryClock}. START is on. Sell at ${entryClock}.`;

  const clockLabel = `${String(clock.hour).padStart(2, "0")}:${String(clock.minute).padStart(2, "0")}:${String(clock.second).padStart(2, "0")}`;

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
            <div className="n930-px n930-px--ce">
              {ceLeg ? <FlipPx iid={ceLeg.iid} /> : previewRow ? <FlipPx iid={previewRow.ce} /> : "—"}
            </div>
            <div className="n930-meta">
              {ceLeg
                ? legTape(ceLeg, reversalPct)
                : previewStrike
                  ? `${fmtStrike(previewStrike)} · watch`
                  : chainNote || "—"}
            </div>
          </div>
          <div className="n930-cell">
            <div className="n930-kicker">PE</div>
            <div className="n930-px n930-px--pe">
              {peLeg ? <FlipPx iid={peLeg.iid} /> : previewRow ? <FlipPx iid={previewRow.pe} /> : "—"}
            </div>
            <div className="n930-meta">
              {peLeg
                ? legTape(peLeg, reversalPct)
                : previewStrike
                  ? `${fmtStrike(previewStrike)} · watch`
                  : chainNote || "—"}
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
                : priceStuck
                  ? `trade ${fmtPnl(gross ?? 0)} · price stuck · open ${fmtPnl(live ?? 0)} · booked ${fmtPnl(bookedThis)}`
                  : `from start · open ${fmtPnl(live ?? 0)} · booked ${fmtPnl(bookedThis)}`}
              {lockFloor > 0 ? ` · floor ${fmtPrice(lockFloor)}` : ""}
            </div>
          </div>
          <div className="n930-cell">
            <div className="n930-kicker">ATM</div>
            <div className="n930-px">{atmShow != null ? fmtStrike(atmShow) : "—"}</div>
            <div className="n930-meta">
              {synth != null ? `synth ${fmtPrice(synth)}` : chainNow ? "synth —" : "—"}
              {spotShown != null ? ` · spot ${fmtPrice(spotShown)}` : ""}
              {ceLeg && atmShow != null && ceLeg.strike !== atmShow ? ` · pos ${fmtStrike(ceLeg.strike)}` : ""}
              {atmCe != null ? ` · CE ${fmtPrice(atmCe)}` : ""}
              {atmPe != null ? ` · PE ${fmtPrice(atmPe)}` : ""}
              {bracket ? ` · ${bracket.map((n) => fmtStrike(n)).join(" · ")}` : ""}
            </div>
          </div>
          <div className="n930-cell">
            <div className="n930-kicker">{name ?? "Index"}</div>
            <div className="n930-px">{loaded?.expiry.label ?? (name ? "…" : "—")}</div>
            <div className="n930-meta">
              {qtyLabel}
              {` · trigger ${triggerPct}% · reversal ${reversalPct}%`}
              {venue === "demo" ? " · Demo" : " · XTS"}
              {chainNote ? ` · ${chainNote}` : ""}
            </div>
          </div>
        </div>

        <div className="cd-trade">
          <p className="cd-trade__status">{status}</p>
          <div className="cd-trade__actions">
            <div className="nl-toggle" role="group" aria-label="Timer or Normal">
              <button
                type="button"
                className={`nl-toggle__btn${entryMode === "timer" ? " nl-toggle__btn--on" : ""}`}
                aria-pressed={entryMode === "timer"}
                onClick={() => chooseEntry("timer")}
              >
                Timer
              </button>
              <button
                type="button"
                className={`nl-toggle__btn${entryMode === "normal" ? " nl-toggle__btn--on" : ""}`}
                aria-pressed={entryMode === "normal"}
                onClick={() => chooseEntry("normal")}
              >
                Normal
              </button>
            </div>
            {entryMode === "timer" ? (
              <label className="cd-field" style={{ width: 92 }}>
                <span className="cd-field__label">Time</span>
                <input
                  aria-label="Sell time"
                  inputMode="numeric"
                  placeholder="09:15"
                  maxLength={5}
                  value={entryClock}
                  onChange={(e) => {
                    const next = entryClockDraft(e.target.value);
                    setEntryClock(next);
                    if (parseEntryClock(next) != null) entryClockRef.current = next;
                  }}
                  onBlur={() => {
                    if (parseEntryClock(entryClock) != null) return;
                    setEntryClock(entryClockRef.current);
                  }}
                  className="ramsetu-glass-select cd-field__control"
                />
              </label>
            ) : null}
            <div className="nl-toggle" role="group" aria-label="Live or Demo">
              <button
                type="button"
                className={`nl-toggle__btn nl-toggle__btn--demo${venue === "demo" ? " nl-toggle__btn--on" : ""}`}
                aria-pressed={venue === "demo"}
                onClick={() => chooseVenue("demo")}
              >
                Demo
              </button>
              <button
                type="button"
                className={`nl-toggle__btn nl-toggle__btn--pe${venue === "live" ? " nl-toggle__btn--on" : ""}`}
                aria-pressed={venue === "live"}
                onClick={() => chooseVenue("live")}
              >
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
                  setMoneyBoxes((row) => ({
                    step1PerLot: scaleBox(row.step1PerLot, prevN, nextN),
                    lockPerLot: scaleBox(row.lockPerLot, prevN, nextN),
                    trailPerLot: scaleBox(row.trailPerLot, prevN, nextN),
                  }));
                  setDraftSl((sl) => scaleBox(sl, prevN, nextN));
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
          <div className="cd-params__grid">
            <Field label="Flip trigger %">
              <input
                aria-label="Flip trigger percent"
                inputMode="numeric"
                value={draftTrigger}
                onChange={(e) => setDraftTrigger(e.target.value.replace(/[^\d]/g, "").slice(0, 2))}
                className="ramsetu-glass-select cd-field__control"
              />
            </Field>
            <Field label="Reversal %">
              <input
                aria-label="Reversal percent"
                inputMode="numeric"
                value={draftReversal}
                onChange={(e) => setDraftReversal(e.target.value.replace(/[^\d]/g, "").slice(0, 2))}
                className="ramsetu-glass-select cd-field__control"
              />
            </Field>
            <Field label="Step 1 ₹">
              <input
                aria-label="Step 1 trigger"
                inputMode="decimal"
                value={moneyBoxes.step1PerLot}
                onChange={(e) => writeMoneyBox("step1PerLot", e.target.value)}
                className="ramsetu-glass-select cd-field__control"
              />
            </Field>
            <Field label="Lock ₹">
              <input
                aria-label="Step 1 lock"
                inputMode="decimal"
                value={moneyBoxes.lockPerLot}
                onChange={(e) => writeMoneyBox("lockPerLot", e.target.value)}
                className="ramsetu-glass-select cd-field__control"
              />
            </Field>
            <Field label="Trail ₹">
              <input
                aria-label="Trail trigger"
                inputMode="decimal"
                value={moneyBoxes.trailPerLot}
                onChange={(e) => writeMoneyBox("trailPerLot", e.target.value)}
                className="ramsetu-glass-select cd-field__control"
              />
            </Field>
            <Field label="Trail %">
              <input
                aria-label="Trail percent"
                inputMode="decimal"
                value={lockDraft.trailPercent}
                onChange={(e) => setLockDraft((row) => ({ ...row, trailPercent: moneyDraft(e.target.value) }))}
                className="ramsetu-glass-select cd-field__control"
              />
            </Field>
            <Field label="SL MTM">
              <input
                aria-label="SL MTM"
                inputMode="decimal"
                value={draftSl}
                onChange={(e) => setDraftSl(moneyDraft(e.target.value))}
                className="ramsetu-glass-select cd-field__control"
              />
            </Field>
          </div>
          <div className="cd-params__bar">
            <span className="cd-params__qty">
              {levelLots} lots · step {fmtPrice(Number(moneyBoxes.step1PerLot) || 0)} · lock {fmtPrice(Number(moneyBoxes.lockPerLot) || 0)} · trail {fmtPrice(Number(moneyBoxes.trailPerLot) || 0)} · {lockDraft.trailPercent}% · SL −{fmtPrice(Number(draftSl) || 0)}
            </span>
            <span className="cd-params__note">
              {draftDirty
                ? "Not saved. The open trade still uses the last Save."
                : "Boxes are the total for the lots. Trail % is not multiplied. Reversal % is the long stop under the buy. SL closes when both legs together reach that loss."}
            </span>
            <button type="button" onClick={saveParameters} className="ramsetu-glass-exec">
              Save
            </button>
          </div>
        </div>
      </div>

      <div className="ramsetu-glass-table-wrap flex min-h-0 flex-1 flex-col gap-3">
        <div className="ramsetu-glass-card">
          <div className="ramsetu-glass-card__badge">Live card</div>
          <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-2">
            {(["CE", "PE"] as const).map((side) => {
              const leg = side === "CE" ? ceLeg : peLeg;
              const watch = side === "CE" ? ceWatch : peWatch;
              const mark = leg ? screenMark(leg) : null;
              return (
                <div key={side}>
                  <div className="ramsetu-glass-toolbar__label">{side}</div>
                  <div className={`text-[14px] font-extrabold tabular-nums ${side === "PE" ? "ramsetu-glass-table__strike--pe" : "text-cd-green"}`}>
                    {leg ? fmtStrike(leg.strike) : previewStrike != null ? fmtStrike(previewStrike) : "—"}
                    {leg ? ` ${leg.mode}` : previewStrike != null ? " watch" : ""}
                  </div>
                  <div className="text-[12px] tabular-nums text-muted-foreground">
                    LTP {leg ? <FlipPx iid={leg.iid} /> : watch != null ? fmtPrice(watch) : "—"}
                    {leg?.mode === "short" ? ` · sold ${fmtPrice(leg.sellFill)} · low ${fmtPrice(leg.trailLow)} · trigger ${fmtPrice(leg.trigger)} · qty ${fmtQty(leg.qty)}` : ""}
                    {leg?.mode === "long" && leg.buyAvg != null
                      ? ` · avg ${fmtPrice(leg.buyAvg)} · stop ${fmtPrice(reversalTrigger(leg.buyAvg, reversalPct))} · ${leg.trailHigh != null && longExitPx(leg.trailHigh) != null ? `high ${fmtPrice(leg.trailHigh)} · exit ${fmtPrice(longExitPx(leg.trailHigh) ?? 0)}` : `trail arms +${triggerPct}%`} · qty ${fmtQty(leg.qty)}`
                      : ""}
                    {mark != null ? ` · mark ${fmtPnl(mark)}` : ""}
                  </div>
                </div>
              );
            })}
          </div>
          <p className="mt-3 text-[12px] font-semibold text-muted-foreground">
            Slippage model {fmtPrice(FLIP.slipLow)} to {fmtPrice(FLIP.slipHigh)} points per leg. The price on this card is the broker fill.
            {lockFloor > 0 ? ` Profit floor ${fmtPrice(lockFloor)}.` : " Profit floor is not set."}
            {lockPeak != null ? ` Peak ${fmtPrice(lockPeak)}.` : ""}
            {priceStuck
              ? " Price stuck. Target and flip wait for a new Fyers print."
              : gross == null
                ? " Trade MTM waits for a live price."
                : ` Trade MTM ${fmtPnl(gross)} from this START.`}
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
                NIFTY or SENSEX only. Nearest weekday expiry, strike step 50, 2 lots. NIFTY sells 130 and flips with a buy of 260. SENSEX sells 40 and flips with a buy of 80.
                The session opens at 09:15 IST and is not closed at 15:15. START before the clock stages the ATM and sells on that second, including 09:15:00, without waiting for the first print. After the clock a flat card sells on the next tick.
                The ATM strike follows the synthetic band: 25975 to 26025 is 26000, and 26026 to 26074 is 26050. Spot is used only when CE and PE are not both quoted, and then the staged strike stays while spot is within 60 points. A blank or zero is not a quote. The timer sell still goes out on the set second.
                Each short trails down. The trigger is the trailing low times one plus the saved percent, default 15, save 1 to 15. When that leg prints at the trigger, the buy is twice the short.
                Half closes the short and half opens a long. That long stops the saved Reversal % under the buy, default 5, save 1 to 15. Buy 100 at 5% stops at 95: a sell of twice the long closes it and opens a new short. After the long is the flip-trigger percent in profit, a 5% pullback from the high books it and sells that same strike again.
                CE and PE are never long together. If the other short flips while one leg is long, that long is sold first and the short flips only after the fill. A loss does not block the next START. A profit does not close the card. Timer waits until the set clock. Normal sells on the next tick after START. STOP still flattens. The card price is the broker fill. Slippage of 0.20 to 0.40 is not added again.
                Step, lock, and trail boxes show the total for the lots box. 1 lot is step ₹1,500, lock ₹1,000, trail ₹1,700. 3 lots rewrites those boxes to ₹4,500, ₹3,000, and ₹5,100. Trail % is not multiplied. A flip's booked profit or loss stays in the mark until this START is flat. The floor only rises, and the next START begins it again. A missing or stuck price does not flip or square. SL MTM books the card only in loss. The default is ₹2,500 times the lots box, so 1 lot books at −₹2,500 and 2 lots at −₹5,000. Changing lots rewrites that box and the step, lock, and trail. A number typed in the SL box is the loss that books. A loss before the first lock stays open until that SL. The next START begins a new cycle.
              </p>
            ) : (
              <ul className="space-y-1.5">
                {logs.map((row) => (
                  <li
                    key={row.id}
                    className={`font-mono text-[12px] leading-snug ${
                      row.kind === "entry"
                        ? "text-cd-green"
                        : row.kind === "exit"
                          ? "text-cd-red"
                          : row.kind === "error"
                            ? "text-amber-500"
                            : "text-muted-foreground"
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
