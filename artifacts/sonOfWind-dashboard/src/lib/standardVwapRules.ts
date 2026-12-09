/**
 * Nifty Standard VWAP.
 * The synthetic ATM is locked, then CE and PE are watched on their own OHLC4 session VWAP.
 * Nothing is sold at the clock. A side trades only after its premium crosses that VWAP once.
 * A cross above VWAP buys. A cross below VWAP sells. CE and PE do not have to trade together.
 * An open short that crosses above buys twice the short. An open long that crosses below sells twice the long.
 * There is no loss stop. Once combined MTM reaches the step, a lock floor is set and then trails at 80% of the peak.
 */

import { roundAtmStrike } from "./liveAtmStrike";
import {
  bookedLong,
  bookedShort,
  round2,
  splitFlipBuy,
  splitFlipSell,
} from "./flipRules";

export const VWAP = {
  lots: 1,
  lotsMin: 1,
  lotsMax: 50,
  stepPerLot: 1500,
  lockPerLot: 1200,
  trailPercent: 80,
  /** Strike is frozen this many seconds before the watch clock. 09:15:00 locks at 09:14:55. */
  lockLeadSec: 5,
  crossHoldMs: 500,
} as const;

export type VwapSide = "CE" | "PE";
export type VwapMode = "short" | "long";
export type VwapBand = "above" | "below";
export type VwapEntryMode = "timer" | "normal";
export type VwapAction = "open-long" | "open-short" | "flip-long" | "flip-short";

export type VwapLeg = {
  side: VwapSide;
  mode: VwapMode;
  qty: number;
  sellFill: number;
  buyAvg: number | null;
  /** Last VWAP side accepted for this position. A cross is a change from this. */
  armed: VwapBand | null;
};

export type VwapSettings = {
  stepPerLot: number;
  lockPerLot: number;
};

export function defaultVwapSettings(): VwapSettings {
  return { stepPerLot: VWAP.stepPerLot, lockPerLot: VWAP.lockPerLot };
}

/** HH:MM or HH:MM:SS, 24 hour. 09:15:00 is 33300 seconds. */
export function parseVwapClock(text: string): number | null {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = match[3] == null ? 0 : Number(match[3]);
  if (hour > 23 || minute > 59 || second > 59) return null;
  return hour * 3600 + minute * 60 + second;
}

/** 091500 and 09:15:00 both become 09:15:00. A short entry stays HH:MM until the seconds are typed. */
export function vwapClockDraft(text: string): string {
  const digits = text.replace(/[^\d]/g, "").slice(0, 6);
  if (digits.length <= 2) return digits;
  if (digits.length <= 4) return `${digits.slice(0, 2)}:${digits.slice(2)}`;
  return `${digits.slice(0, 2)}:${digits.slice(2, 4)}:${digits.slice(4)}`;
}

export function formatClock(secs: number): string {
  const day = ((Math.floor(secs) % 86400) + 86400) % 86400;
  const hour = Math.floor(day / 3600);
  const minute = Math.floor((day % 3600) / 60);
  const second = day % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(hour)}:${pad(minute)}:${pad(second)}`;
}

export function clockSecs(clock: { hour: number; minute: number; second: number }): number {
  return clock.hour * 3600 + clock.minute * 60 + clock.second;
}

/** Milliseconds until an IST second-of-day. 0 once that second has started. */
export function msUntilSecs(now: Date, targetSecs: number, clock: { hour: number; minute: number; second: number }): number {
  const remain = targetSecs - clockSecs(clock);
  if (remain <= 0) return 0;
  return remain * 1000 - now.getMilliseconds();
}

export function strikeLockSecs(entrySecs: number, lead = VWAP.lockLeadSec): number {
  return Math.max(0, entrySecs - lead);
}

/** Normal starts the watch immediately. Timer starts it at the clock, including that exact second. */
export function vwapEntryDue(nowSecs: number, mode: VwapEntryMode, entrySecs: number | null): boolean {
  if (mode === "normal") return true;
  if (entrySecs == null) return false;
  return nowSecs >= entrySecs;
}

function listedRound(strikes: readonly number[], px: number, step: number): number {
  const rounded = roundAtmStrike(px, step) ?? px;
  if (!strikes.length || strikes.includes(rounded)) return rounded;
  return strikes.reduce((best, strike) => (Math.abs(strike - px) < Math.abs(best - px) ? strike : best));
}

/** Premiums are read at the seed, then again at the rounded-up strike. */
export function vwapAtmFromSynthetic(opts: {
  seed: number;
  step: number;
  strikes?: readonly number[];
  quote: (strike: number) => { ce?: number | null; pe?: number | null } | null | undefined;
}): { strike: number; synth: number | null } {
  const step = Number(opts.step) > 0 ? Number(opts.step) : 50;
  const strikes = (opts.strikes ?? []).filter((n) => Number.isFinite(n) && n > 0);
  if (!Number.isFinite(opts.seed) || !(opts.seed > 0)) return { strike: opts.seed, synth: null };
  let strike = listedRound(strikes, opts.seed, step);
  let synth: number | null = null;
  const seen = new Set<number>();
  for (let i = 0; i < 4; i++) {
    if (seen.has(strike)) break;
    seen.add(strike);
    const row = opts.quote(strike);
    const ce = row?.ce;
    const pe = row?.pe;
    if (typeof ce !== "number" || typeof pe !== "number" || !(ce > 0) || !(pe > 0)) return { strike, synth };
    synth = strike + ce - pe;
    const next = listedRound(strikes, synth, step);
    if (next === strike) return { strike, synth };
    const hop = opts.quote(next);
    const hopCe = hop?.ce;
    const hopPe = hop?.pe;
    if (typeof hopCe !== "number" || typeof hopPe !== "number" || !(hopCe > 0) || !(hopPe > 0)) {
      return { strike: next, synth };
    }
    if (seen.has(next)) return { strike: Math.max(strike, next), synth };
    strike = next;
  }
  return { strike, synth };
}

/** Timer freezes the synthetic ATM this many seconds before the watch, so both strikes are already addressed. */
export function vwapStrikeLockDue(nowSecs: number, mode: VwapEntryMode, entrySecs: number | null): boolean {
  if (mode === "normal") return true;
  if (entrySecs == null) return false;
  return nowSecs >= strikeLockSecs(entrySecs);
}

/** Session VWAP from 1-minute bars. Typical price is OHLC4. Volume weights it when the bar has volume. */
export function ohlc4SessionVwap(
  bars: readonly { o?: number; h?: number; l?: number; c?: number; volume?: number }[],
): { vwap: number | null; lastOhlc4: number | null; bars: number } {
  let sumTp = 0;
  let sumTpVol = 0;
  let sumVol = 0;
  let count = 0;
  let last: number | null = null;
  for (const bar of bars) {
    const open = Number(bar.o);
    const high = Number(bar.h);
    const low = Number(bar.l);
    const close = Number(bar.c);
    if (!(open > 0 && high > 0 && low > 0 && close > 0)) continue;
    const typical = (open + high + low + close) / 4;
    const volume = Number(bar.volume);
    count += 1;
    sumTp += typical;
    last = typical;
    if (volume > 0) {
      sumTpVol += typical * volume;
      sumVol += volume;
    }
  }
  if (!count || last == null) return { vwap: null, lastOhlc4: null, bars: 0 };
  const raw = sumVol > 0 ? sumTpVol / sumVol : sumTp / count;
  return {
    vwap: Math.round(raw * 100) / 100,
    lastOhlc4: Math.round(last * 100) / 100,
    bars: count,
  };
}

/** Above means the premium is over VWAP. Below means it is under VWAP. Equal keeps the last side. */
export function priceBand(ltp: number | null, vwap: number | null): VwapBand | null {
  if (ltp == null || vwap == null || !(ltp > 0) || !(vwap > 0)) return null;
  if (ltp > vwap) return "above";
  if (ltp < vwap) return "below";
  return null;
}

export type BandHold = { band: VwapBand | null; pending: VwapBand | null; pendingAt: number };

/**
 * The first print only arms the side. A change has to hold, so one tick on the line cannot flip.
 * A print equal to VWAP keeps the last side.
 */
export function holdBand(held: BandHold | null, band: VwapBand | null, now: number, holdMs = VWAP.crossHoldMs): BandHold {
  const prev = held ?? { band: null, pending: null, pendingAt: 0 };
  if (band == null) return prev;
  if (prev.band == null) return { band, pending: null, pendingAt: 0 };
  if (band === prev.band) return { band, pending: null, pendingAt: 0 };
  if (prev.pending === band && now - prev.pendingAt >= holdMs) return { band, pending: null, pendingAt: 0 };
  if (prev.pending === band) return prev;
  return { band: prev.band, pending: band, pendingAt: now };
}

/**
 * The first print only arms. The next confirmed cross is the trade, for CE and for PE.
 * Flat and above → buy the lot. Flat and below → sell the lot.
 * Short and above → buy twice the short. Long and below → sell twice the long.
 * A short that is already below, or a long that is already above, does not add another order.
 * The armed side stays put until the order fills, so a rejected order crosses again.
 */
export function vwapDecision(leg: { mode: VwapMode | "flat"; armed: VwapBand | null }, market: VwapBand | null): {
  action: VwapAction | null;
  armed: VwapBand | null;
} {
  if (market == null) return { action: null, armed: leg.armed };
  if (leg.armed == null) return { action: null, armed: market };
  if (leg.armed === market) return { action: null, armed: leg.armed };
  if (leg.mode === "flat" && market === "above") return { action: "open-long", armed: leg.armed };
  if (leg.mode === "flat" && market === "below") return { action: "open-short", armed: leg.armed };
  if (leg.mode === "short" && market === "above") return { action: "flip-long", armed: leg.armed };
  if (leg.mode === "long" && market === "below") return { action: "flip-short", armed: leg.armed };
  return { action: null, armed: market };
}

export function applyFlipBuy(leg: VwapLeg, fillPx: number, filledQty: number): { leg: VwapLeg | null; booked: number } {
  const split = splitFlipBuy(leg.qty, filledQty);
  const booked = split.cover > 0 ? bookedShort(leg.sellFill, fillPx, split.cover) : 0;
  if (split.longQty > 0) {
    return {
      leg: { ...leg, mode: "long", qty: split.longQty, buyAvg: fillPx, armed: "above" },
      booked,
    };
  }
  if (split.shortLeft > 0) return { leg: { ...leg, qty: split.shortLeft }, booked };
  return { leg: null, booked };
}

export function applyFlipSell(leg: VwapLeg, fillPx: number, filledQty: number): { leg: VwapLeg | null; booked: number } {
  const split = splitFlipSell(leg.qty, filledQty);
  const booked = split.cover > 0 ? bookedLong(fillPx, leg.buyAvg ?? fillPx, split.cover) : 0;
  if (split.shortQty > 0) {
    return {
      leg: { ...leg, mode: "short", qty: split.shortQty, sellFill: fillPx, buyAvg: null, armed: "below" },
      booked,
    };
  }
  if (split.longLeft > 0) return { leg: { ...leg, qty: split.longLeft }, booked };
  return { leg: null, booked };
}

export function applyCover(leg: VwapLeg, fillPx: number, filledQty: number): { leg: VwapLeg | null; booked: number } {
  const used = Math.min(Math.max(0, Math.floor(filledQty)), leg.qty);
  const booked =
    leg.mode === "short" ? bookedShort(leg.sellFill, fillPx, used) : bookedLong(fillPx, leg.buyAvg ?? fillPx, used);
  const left = leg.qty - used;
  if (left <= 0) return { leg: null, booked };
  return { leg: { ...leg, qty: left }, booked };
}

export type ProfitStep = { floor: number; peak: number | null; square: boolean };

/**
 * Combined trade MTM. Null MTM does not move the floor and does not square.
 * Step arms the lock. From the step upward the floor is 80% of the peak, and never below the lock.
 * The floor only rises. Touching it squares the whole book. A loss never squares.
 */
export function vwapProfitTick(args: {
  mtm: number | null;
  lots: number;
  floor: number;
  peak: number | null;
  stepPerLot: number;
  lockPerLot: number;
  trailPercent?: number;
}): ProfitStep {
  const floorNow = Number.isFinite(args.floor) && args.floor > 0 ? args.floor : 0;
  const peakNow = args.peak != null && Number.isFinite(args.peak) ? args.peak : null;
  if (args.mtm == null || !(args.lots > 0)) return { floor: floorNow, peak: peakNow, square: false };
  const step = args.stepPerLot * args.lots;
  const lock = args.lockPerLot * args.lots;
  const pct = args.trailPercent ?? VWAP.trailPercent;
  let floor = floorNow;
  let peak = peakNow;
  if (args.mtm >= step) {
    floor = Math.max(floor, lock);
    peak = peak == null ? args.mtm : Math.max(peak, args.mtm);
    floor = Math.max(floor, round2((peak * pct) / 100));
  }
  return { floor, peak, square: floor > 0 && args.mtm <= floor };
}

export function totalBox(perLot: number, lots: number): string {
  const n = lots > 0 ? lots : 1;
  const value = Math.round(perLot * n * 100) / 100;
  if (!Number.isFinite(value) || value <= 0) return "";
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

export function perLotFromTotal(totalText: string, lots: number): number | null {
  const raw = totalText.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) return null;
  const total = Number(raw);
  const size = lots > 0 ? lots : 1;
  const value = Math.round((total / size) * 100) / 100;
  if (!Number.isFinite(value) || value <= 0 || value > 1_000_000) return null;
  return value;
}

export function scaleTotalBox(text: string, fromLots: number, toLots: number): string {
  if (!(fromLots > 0) || !(toLots > 0) || fromLots === toLots) return text;
  const per = perLotFromTotal(text, fromLots);
  if (per == null) return text;
  return totalBox(per, toLots);
}

export function moneyDraft(text: string): string {
  const cleaned = text.replace(/[^\d.]/g, "");
  const parts = cleaned.split(".");
  const whole = (parts[0] ?? "").slice(0, 7);
  if (parts.length === 1) return whole;
  return `${whole}.${parts.slice(1).join("").slice(0, 2)}`;
}

export function assertStandardVwapRules(): void {
  if (parseVwapClock("09:15:00") !== 9 * 3600 + 15 * 60) throw new Error("clock");
  if (parseVwapClock("09:15") !== 9 * 3600 + 15 * 60) throw new Error("clock without seconds");
  if (strikeLockSecs(parseVwapClock("09:15:00") ?? 0) !== 9 * 3600 + 14 * 60 + 55) throw new Error("lock 09:14:55");
  if (formatClock(9 * 3600 + 14 * 60 + 55) !== "09:14:55") throw new Error("format lock");
  if (vwapClockDraft("091500") !== "09:15:00") throw new Error("draft");
  const stayed = vwapAtmFromSynthetic({
    seed: 26050,
    step: 50,
    strikes: [26000, 26050, 26100],
    quote: (strike) => (strike === 26050 ? { ce: 80, pe: 64 } : null),
  });
  if (stayed.strike !== 26050 || stayed.synth !== 26066) throw new Error("26066 stays 26050");
  const pulled = vwapAtmFromSynthetic({
    seed: 26050,
    step: 50,
    strikes: [26000, 26050, 26100],
    quote: (strike) => {
      if (strike === 26050) return { ce: 30, pe: 60.6 };
      if (strike === 26000) return { ce: 90, pe: 70.6 };
      return null;
    },
  });
  if (pulled.strike !== 26000 || pulled.synth == null || Math.abs(pulled.synth - 26019.4) > 0.001) {
    throw new Error("synthetic 26019 locks 26000");
  }
  if (!vwapStrikeLockDue(9 * 3600 + 14 * 60 + 55, "timer", parseVwapClock("09:15:00"))) throw new Error("lock due");
  if (vwapStrikeLockDue(9 * 3600 + 14 * 60 + 54, "timer", parseVwapClock("09:15:00"))) throw new Error("lock early");
  if (vwapEntryDue(9 * 3600 + 14 * 60 + 59, "timer", parseVwapClock("09:15:00"))) throw new Error("watch early");
  if (!vwapEntryDue(9 * 3600 + 15 * 60, "timer", parseVwapClock("09:15:00"))) throw new Error("watch at 09:15:00");
  if (!vwapEntryDue(9 * 3600, "normal", parseVwapClock("09:15:00"))) throw new Error("normal watches now");
  if (priceBand(10, 10) !== null || priceBand(10.01, 10) !== "above" || priceBand(9.99, 10) !== "below") {
    throw new Error("band");
  }
  const session = ohlc4SessionVwap([
    { o: 10, h: 12, l: 8, c: 10, volume: 100 },
    { o: 18, h: 22, l: 16, c: 20, volume: 100 },
  ]);
  if (session.vwap !== 14.5 || session.lastOhlc4 !== 19 || session.bars !== 2) throw new Error("ohlc4 session vwap");
  const plain = ohlc4SessionVwap([
    { o: 10, h: 10, l: 10, c: 10 },
    { o: 20, h: 20, l: 20, c: 20 },
  ]);
  if (plain.vwap !== 15) throw new Error("ohlc4 average without volume");

  const armed = holdBand(null, "below", 0);
  if (armed.band !== "below") throw new Error("first print arms");
  const pending = holdBand(armed, "above", 1_000);
  if (pending.band !== "below" || pending.pending !== "above") throw new Error("cross waits");
  const early = holdBand(pending, "above", 1_000 + VWAP.crossHoldMs - 1);
  if (early.band !== "below") throw new Error("cross hold");
  const crossed = holdBand(pending, "above", 1_000 + VWAP.crossHoldMs);
  if (crossed.band !== "above") throw new Error("cross confirms");

  const ceFlat = vwapDecision({ mode: "flat", armed: null }, "above");
  if (ceFlat.action !== null || ceFlat.armed !== "above") throw new Error("first sight does not trade");
  const ceBuy = vwapDecision({ mode: "flat", armed: "below" }, "above");
  if (ceBuy.action !== "open-long" || ceBuy.armed !== "below") throw new Error("ce up cross buys");
  const ceSell = vwapDecision({ mode: "flat", armed: "above" }, "below");
  if (ceSell.action !== "open-short" || ceSell.armed !== "above") throw new Error("ce down cross sells");
  if (vwapDecision({ mode: "flat", armed: "above" }, "above").action !== null) throw new Error("same side is not a cross");

  const ceShort: VwapLeg = { side: "CE", mode: "short", qty: 65, sellFill: 40, buyAvg: null, armed: "above" };
  const ceStay = vwapDecision(ceShort, "below");
  if (ceStay.action !== null || ceStay.armed !== "below") throw new Error("short below does not sell again");
  const up = vwapDecision({ ...ceShort, armed: "below" }, "above");
  if (up.action !== "flip-long" || up.armed !== "below") throw new Error("ce up keeps the old arm until the fill");
  const bought = applyFlipBuy(ceShort, 42, 130);
  if (!bought.leg || bought.leg.mode !== "long" || bought.leg.qty !== 65 || bought.leg.buyAvg !== 42) throw new Error("flip long");
  if (bought.booked !== (40 - 42) * 65) throw new Error("short booked on the flip");
  const down = vwapDecision(bought.leg, "below");
  if (down.action !== "flip-short") throw new Error("ce down");
  const resold = applyFlipSell(bought.leg, 38, 130);
  if (!resold.leg || resold.leg.mode !== "short" || resold.leg.qty !== 65 || resold.leg.sellFill !== 38) {
    throw new Error("flip short");
  }
  if (resold.booked !== (38 - 42) * 65) throw new Error("long booked");
  const ceLongStay = vwapDecision({ mode: "long", armed: "below" }, "above");
  if (ceLongStay.action !== null || ceLongStay.armed !== "above") throw new Error("long above does not buy again");

  const peBuy = vwapDecision({ mode: "flat", armed: "below" }, "above");
  if (peBuy.action !== "open-long") throw new Error("pe up cross buys");
  const peSell = vwapDecision({ mode: "flat", armed: "above" }, "below");
  if (peSell.action !== "open-short") throw new Error("pe down cross sells");
  const pe: VwapLeg = { side: "PE", mode: "short", qty: 65, sellFill: 20, buyAvg: null, armed: "below" };
  if (vwapDecision(pe, "above").action !== "flip-long") throw new Error("pe short flips long");
  if (vwapDecision({ ...pe, armed: "above" }, "below").action !== null) throw new Error("pe short below does not exit");
  const covered = applyCover(pe, 16, 65);
  if (covered.leg !== null || covered.booked !== (20 - 16) * 65) throw new Error("flatten books the short");
  const partial = applyCover(pe, 16, 25);
  if (!partial.leg || partial.leg.qty !== 40 || partial.leg.mode !== "short") throw new Error("partial flatten");

  const quiet = vwapProfitTick({ mtm: 1499, lots: 1, floor: 0, peak: null, stepPerLot: 1500, lockPerLot: 1200 });
  if (quiet.floor !== 0 || quiet.square) throw new Error("under the step");
  const armedLock = vwapProfitTick({ mtm: 1500, lots: 1, floor: 0, peak: null, stepPerLot: 1500, lockPerLot: 1200 });
  if (armedLock.floor !== 1200 || armedLock.square || armedLock.peak !== 1500) throw new Error("step sets 1200");
  const trailed = vwapProfitTick({ mtm: 2000, lots: 1, floor: 1200, peak: 1500, stepPerLot: 1500, lockPerLot: 1200 });
  if (trailed.floor !== 1600 || trailed.peak !== 2000 || trailed.square) throw new Error("80 percent of the peak");
  const touch = vwapProfitTick({ mtm: 1600, lots: 1, floor: 1600, peak: 2000, stepPerLot: 1500, lockPerLot: 1200 });
  if (!touch.square || touch.floor !== 1600) throw new Error("touch the last lock");
  const loss = vwapProfitTick({ mtm: -8000, lots: 1, floor: 0, peak: null, stepPerLot: 1500, lockPerLot: 1200 });
  if (loss.square || loss.floor !== 0) throw new Error("no loss stop");
  const missing = vwapProfitTick({ mtm: null, lots: 1, floor: 1600, peak: 2000, stepPerLot: 1500, lockPerLot: 1200 });
  if (missing.square || missing.floor !== 1600) throw new Error("missing price holds the floor");
  const two = vwapProfitTick({ mtm: 3000, lots: 2, floor: 0, peak: null, stepPerLot: 1500, lockPerLot: 1200 });
  if (two.floor !== 2400 || two.square) throw new Error("two lots");
  if (totalBox(1500, 1) !== "1500" || totalBox(1500, 2) !== "3000") throw new Error("box scale");
  if (perLotFromTotal("2400", 2) !== 1200) throw new Error("per lot");
}
