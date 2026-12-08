// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
// Mana Memory writes no model summaries. The types describe a summary that an
// imported store may hold; the version name keeps stored rows comparable.
export const SUMMARY_PROMPT_VERSION = 'mana-summary-v6';

export type SummaryReference = {
  readonly evidenceBlockIds: readonly string[];
  readonly originalArtifactSha256: string | null;
};

export type IdeaAssessment = SummaryReference & {
  readonly text: string;
  readonly assessmentStatus: 'assessed' | 'insufficient_context';
  readonly novelty: number | null;
  readonly interest: number;
  readonly value: number;
  readonly reason: string;
  readonly confidence: 'low' | 'medium' | 'high';
  readonly comparisonArtifactIds: readonly string[];
};

export type ProgressiveSummary = {
  readonly kind: 'ai_generated_summary';
  readonly artifactId: string;
  readonly model: string;
  readonly provider: 'ollama' | 'lmstudio' | 'bedrock';
  readonly promptVersion: string;
  readonly generatedAt: string;
  readonly outputLanguage: 'en';
  readonly originalArtifact: {
    readonly sha256: string;
    readonly used: boolean;
    readonly truncated: boolean;
  };
  readonly oneLine: string;
  readonly brief: string;
  readonly keyElements: readonly (SummaryReference & { readonly text: string })[];
  readonly strongestIdea: IdeaAssessment;
  readonly detailed: string;
  readonly uncertainties: readonly string[];
};

export type SummaryRejectionCode = 'schema_invalid' | 'evidence_invalid' | 'size_invalid'
  | 'language_invalid' | 'model_unavailable';
