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

function nearestListed(strikes: readonly number[], px: number): number | null {
  if (!strikes.length || !Number.isFinite(px)) return null;
  return strikes.reduce((best, s) => (Math.abs(s - px) < Math.abs(best - px) ? s : best));
}

/** Nearest listed strike to the synthetic future. Premiums are read at the seed, then again at the rounded strike. */
export function strikeFromSynthetic(opts: {
  seed: number;
  step: number;
  strikes?: readonly number[];
  quote: (strike: number) => { ce?: number | null; pe?: number | null } | null | undefined;
}): { strike: number; synth: number | null } {
  const step = Number(opts.step) > 0 ? Number(opts.step) : 50;
  const strikes = (opts.strikes ?? []).filter((n) => Number.isFinite(n) && n > 0);
  const snap = (px: number): number => {
    const rounded = Math.round(px / step) * step;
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
}
