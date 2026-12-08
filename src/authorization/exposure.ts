export type ExposureAccount = Readonly<Record<string, number>>;

export type ExposureDecision =
  | { readonly allowed: true; readonly next: ExposureAccount }
  | { readonly allowed: false; readonly reason: string };

export function chargeExposure(
  consumed: ExposureAccount,
  charge: ExposureAccount,
  budget: ExposureAccount,
): ExposureDecision {
  const next: Record<string, number> = { ...consumed };
  for (const [dimension, cost] of Object.entries(charge)) {
    const held = consumed[dimension];
    const limit = budget[dimension];
    if (held === undefined || limit === undefined
      || !Number.isFinite(cost) || cost < 0
      || !Number.isFinite(held) || held < 0
      || !Number.isFinite(limit) || limit < 0) {
      return { allowed: false, reason: `Exposure data is absent or invalid for ${dimension}.` };
    }
    const total = held + cost;
    if (total > limit) return { allowed: false, reason: `The exposure budget is exhausted for ${dimension}.` };
    next[dimension] = total;
  }
  return { allowed: true, next };
}
