import type { ChainResolved } from "@/types/market";

/** Index last-price band. A 0.05 print is an option tick, not Nifty/BankNifty/Sensex. */
const SPOT_PX_BOUNDS: Record<string, readonly [number, number]> = {
  NIFTY: [12000, 45000],
  BANKNIFTY: [30000, 90000],
  SENSEX: [40000, 150000],
};

export function plausibleSpotPx(index: string | undefined, px: number | null | undefined): number | undefined {
  if (typeof px !== "number" || !Number.isFinite(px) || px <= 0) return undefined;
  const bounds = SPOT_PX_BOUNDS[String(index || "").trim().toUpperCase()];
  if (!bounds) return px;
  return px >= bounds[0] && px <= bounds[1] ? px : undefined;
}

export function spotPxFloor(index: string | undefined): number {
  const bounds = SPOT_PX_BOUNDS[String(index || "").trim().toUpperCase()];
  return bounds ? bounds[0] : 0;
}

/** ATM strike from live spot (same rounding as backend resolve); falls back to chain snapshot / nearest resolved strike. */
export function liveAtmStrikeForChain(chain: ChainResolved, spotPx: number | undefined): number {
  const step = Number(chain.step) || 50;
  const strikes = Object.keys(chain.instrumentMap || {})
    .map((k) => Number(k))
    .filter((n) => Number.isFinite(n));
  if (!strikes.length) return chain.atmStrike;

  const spot =
    typeof spotPx === "number" && Number.isFinite(spotPx) && spotPx > 0
      ? spotPx
      : typeof chain.spotLtp === "number" && Number.isFinite(chain.spotLtp) && chain.spotLtp > 0
        ? chain.spotLtp
        : null;
  if (spot == null) return chain.atmStrike;

  const rounded = Math.round(spot / step) * step;
  if (strikes.includes(rounded)) return rounded;
  return strikes.reduce((best, s) => (Math.abs(s - spot) < Math.abs(best - spot) ? s : best), strikes[0]!);
}

/**
 * Synthetic ATM band. 25975–26025 is 26000. 26026–26074 is 26050.
 * A price exactly halfway between two strikes goes to the multiple of 100.
 */
export function roundAtmStrike(px: number, step = 50): number | null {
  if (!Number.isFinite(px) || !(px > 0)) return null;
  const size = step > 0 ? step : 50;
  const units = px / size;
  const lower = Math.floor(units + 1e-9);
  const frac = units - lower;
  if (frac <= 1e-6) return lower * size;
  if (frac >= 1 - 1e-6) return (lower + 1) * size;
  if (Math.abs(frac - 0.5) <= 1e-6) {
    const evenUnits = lower % 2 === 0 ? lower : lower + 1;
    return evenUnits * size;
  }
  return (frac < 0.5 ? lower : lower + 1) * size;
}

function nearestListed(strikes: readonly number[], px: number): number | null {
  if (!strikes.length || !Number.isFinite(px)) return null;
  return strikes.reduce((best, s) => (Math.abs(s - px) < Math.abs(best - px) ? s : best));
}

/** Listed strike on the synthetic band. Premiums are read at the seed, then again at the rounded strike. */
export function strikeFromSynthetic(opts: {
  seed: number;
  step: number;
  strikes?: readonly number[];
  quote: (strike: number) => { ce?: number | null; pe?: number | null } | null | undefined;
}): { strike: number; synth: number | null } {
  const step = Number(opts.step) > 0 ? Number(opts.step) : 50;
  const strikes = (opts.strikes ?? []).filter((n) => Number.isFinite(n) && n > 0);
  const snap = (px: number): number => {
    const rounded = roundAtmStrike(px, step) ?? Math.round(px / step) * step;
    if (!strikes.length || strikes.includes(rounded)) return rounded;
    return nearestListed(strikes, px) ?? rounded;
  };
  if (!Number.isFinite(opts.seed) || !(opts.seed > 0)) return { strike: opts.seed, synth: null };
  let strike = snap(opts.seed);
  let synth: number | null = null;
  for (let i = 0; i < 4; i++) {
    const row = opts.quote(strike);
    const ce = row?.ce;
    const pe = row?.pe;
    if (typeof ce !== "number" || typeof pe !== "number" || !(ce > 0) || !(pe > 0)) return { strike, synth };
    synth = strike + ce - pe;
    const next = snap(synth);
    if (next === strike) return { strike, synth };
    const hop = opts.quote(next);
    const hopCe = hop?.ce;
    const hopPe = hop?.pe;
    if (typeof hopCe !== "number" || typeof hopPe !== "number" || !(hopCe > 0) || !(hopPe > 0)) {
      return { strike: next, synth };
    }
    strike = next;
  }
  return { strike, synth };
}

export function assertStrikeFromSynthetic(): void {
  const strikes = [24250, 24300, 24350, 24400, 24450];
  const moved = strikeFromSynthetic({
    seed: 24300,
    step: 50,
    strikes,
    quote: (strike) => {
      if (strike === 24300) return { ce: 160, pe: 100 };
      if (strike === 24350) return { ce: 130, pe: 120 };
      return null;
    },
  });
  if (moved.strike !== 24350 || moved.synth !== 24360) throw new Error("atm strike follows the synthetic");
  const held = strikeFromSynthetic({
    seed: 24300,
    step: 50,
    strikes,
    quote: () => ({ ce: 120.5, pe: 110.25 }),
  });
  if (held.strike !== 24300 || held.synth !== 24310.25) throw new Error("synthetic inside the half step stays");
  const bare = strikeFromSynthetic({ seed: 24300, step: 50, strikes, quote: () => null });
  if (bare.strike !== 24300 || bare.synth !== null) throw new Error("no premiums keeps the spot seed");
  if (roundAtmStrike(25975) !== 26000 || roundAtmStrike(26019.4) !== 26000 || roundAtmStrike(26025) !== 26000) {
    throw new Error("25975 to 26025 is 26000");
  }
  if (roundAtmStrike(26026) !== 26050 || roundAtmStrike(26066) !== 26050 || roundAtmStrike(26074) !== 26050) {
    throw new Error("26026 to 26074 is 26050");
  }
  if (roundAtmStrike(26075) !== 26100) throw new Error("26075 is 26100");
}
