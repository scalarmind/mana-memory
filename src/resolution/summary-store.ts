// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
// Mana Memory writes no model summaries; the type describes stored ones.
import type { ProgressiveSummary, SummaryRejectionCode } from './summary.ts';

export type SummaryState =
  | { readonly status: 'ready'; readonly summary: ProgressiveSummary; readonly inputSha256: string }
  | {
      readonly status: 'legacy'; readonly summary: ProgressiveSummary; readonly inputSha256: string;
      readonly currentPromptVersion: string;
    }
  | {
      readonly status: 'rejected'; readonly artifactId: string; readonly model: string;
      readonly promptVersion: string; readonly generatedAt: string;
      readonly reasonCode: SummaryRejectionCode; readonly responseSha256: string;
    }
  | {
      readonly status: 'stale'; readonly artifactId: string; readonly model: string;
      readonly promptVersion: string; readonly generatedAt: string;
    };
