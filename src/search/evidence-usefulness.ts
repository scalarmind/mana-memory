// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
// Mana Memory collects no evidence feedback, so no block is ever suppressed.
export type EvidenceUsefulness = {
  readonly usefulCount: number;
  readonly noValueCount: number;
  readonly observationCount: number;
  readonly score: number;
  readonly confidence: number;
  readonly reasons: Readonly<Record<string, number>>;
  readonly suppressFromAutomaticPack: boolean;
};

export function evidenceUsefulness(input: {
  readonly usefulCount: number; readonly noValueCount: number;
  readonly reasons?: Readonly<Record<string, number>>;
}): EvidenceUsefulness {
  const usefulCount = Math.max(0, Math.trunc(input.usefulCount));
  const noValueCount = Math.max(0, Math.trunc(input.noValueCount));
  return {
    usefulCount, noValueCount, observationCount: usefulCount + noValueCount,
    score: 0, confidence: 0, reasons: input.reasons ?? {}, suppressFromAutomaticPack: false,
  };
}
