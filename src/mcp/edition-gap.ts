// A typed gap (docs/LOCAL-EDITION.md): the machine-readable answer of a tool
// that a build of Mana does not serve. Mana Memory answers the hosted-only
// tools with it. It names the tool and the edition that serves it, and it
// makes no network request.
export type EditionGapResult = {
  readonly status: 'edition_gap';
  readonly tool: string;
  readonly edition: 'cloud';
  readonly next: string;
};

export const EDITION_GAP_NEXT = 'This tool needs Mana Cloud: https://mana.scalarmind.com';

export class EditionGap extends Error {
  readonly gap: EditionGapResult;

  constructor(tool: string) {
    super(`${tool} is not served by this build of Mana.`);
    this.name = 'EditionGap';
    this.gap = { status: 'edition_gap', tool, edition: 'cloud', next: EDITION_GAP_NEXT };
  }
}
