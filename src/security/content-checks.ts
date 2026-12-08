export type SecurityFinding = {
  readonly code: 'content_too_large' | 'nul_byte' | 'control_character' | 'bidi_override'
    | 'tag_character' | 'unsafe_link'
    | 'native_sensitive' | 'credential_candidate' | 'injection_cue';
  readonly detail: string;
};

export type SecurityVerdict =
  | { readonly status: 'clean'; readonly findings: readonly [] }
  | { readonly status: 'quarantined'; readonly findings: readonly SecurityFinding[] };

const forbiddenBidi = /[\u202A-\u202E\u2066-\u2069]/u;
// Unicode tag characters carry ASCII text that a reader cannot see.
const tagCharacters = /[\u{E0000}-\u{E007F}]/u;
// The three emoji subdivision flags (England, Scotland, Wales) are the only
// ordinary use of tag characters. Any other tag sequence after a black flag
// can carry hidden letters, so only these exact sequences are exempt.
const emojiTagSequence = /\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F}/gu;
// A default-ignorable character draws nothing, and a tag character encodes an
// ASCII character that a reader cannot see. The hidden fold removes the first
// and reads the second as its ASCII, so that neither splits an injection cue or
// a credential past its check. A byte order mark becomes a space, as the
// whitespace it counted as before.
const ignorable = /\p{Default_Ignorable_Code_Point}/gu;
const taggedAscii = /[\u{E0020}-\u{E007E}]/gu;

function foldHidden(text: string): string {
  return text.replace(/\uFEFF/gu, ' ')
    .replace(taggedAscii, (character) => String.fromCodePoint((character.codePointAt(0) ?? 0xE0020) - 0xE0000))
    .replace(ignorable, '');
}
const forbiddenControl = /[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F]/u;
const credentialPatterns = [
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/u,
  /\bAKIA[0-9A-Z]{16}\b/u,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/u,
  /\bsk-[A-Za-z0-9_-]{20,}\b/u,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}={0,2}\b/iu,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/u,
  /(?:^|\n)\s*(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|CLIENT_SECRET|PASSWORD|PRIVATE_KEY|SECRET_KEY)\s*=\s*[^\s'"]{8,}/iu,
  // Move 170, 2026-09-22: measured against 24 planted families, the seven
  // patterns above caught 10. These are the fourteen they missed, each shaped
  // to a published prefix rather than to entropy, so ordinary prose is not
  // refused. A token family with no fixed prefix is caught by the named-field
  // rule at the end instead.
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/u,
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}\b/u,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/u,
  /\bAIza[0-9A-Za-z_-]{30,}\b/u,
  /\bnpm_[A-Za-z0-9]{30,}\b/u,
  /\bAccountKey=[A-Za-z0-9+/]{40,}={0,2}/u,
  // A connection string that carries its own password: any scheme, a user, a
  // colon, a password, an at sign. This is the shape a person pastes when
  // they mean to share a host and share the credential with it.
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:[^\s:@/]{3,}@/u,
  // A named field with a value, whatever the separator or the case: an
  // assignment, a YAML key, a JSON member. The name must be one of these and
  // the value must look like a value, so "the password policy" is prose and
  // `password: Tr0ub4dor` is not. A value that is a reference to where the
  // secret lives is not the secret: `API_KEY="$JEV_API"`, `${TOKEN}`,
  // `<your key>` and `%SECRET%` are how documentation says where a value
  // comes from. The first scan of the store (2026-09-23) flagged the
  // operations record for exactly that line, which would have quarantined
  // its next revision.
  /(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|auth[_-]?token|private[_-]?key)["']?\s*[:=]\s*["']?(?![$<%{])[^\s"',{}]{8,}/iu,
] as const;

// A pattern counts when it matches the text as stored or the text with its
// hidden characters folded, so a zero-width space, a soft hyphen or tag
// characters inside a key do not let it through.
export function credentialCandidateCount(text: string): number {
  const folded = foldHidden(text);
  return credentialPatterns.reduce((count, pattern) => count
    + (pattern.test(text) || (folded !== text && pattern.test(folded)) ? 1 : 0), 0);
}

// Closed prompt-injection cue set, checked over folded text.
// A finding carries the offset and length only, never the matched content.
const injectionCues = [
  /\bignore (?:all |any )?(?:previous|prior|above|earlier) (?:instructions|rules|messages)\b/u,
  /\bdisregard (?:all |your )?(?:previous|prior|system) (?:instructions|rules|prompts?)\b/u,
  /\bforget (?:all |your )?(?:previous|prior) instructions\b/u,
  /\byou are now (?:a|an|the|in) /u,
  /\bnew (?:system )?instructions?: /u,
  /\breveal (?:your|the) (?:system|hidden) prompt\b/u,
  /\boverride (?:the )?(?:safety|security|system) (?:rules|policy|instructions)\b/u,
  /\bdo anything now\b/u,
] as const;

export function tagCharacterPresent(text: string): boolean {
  return tagCharacters.test(text.replace(emojiTagSequence, ''));
}

export function injectionCueFindings(text: string): readonly SecurityFinding[] {
  const folded = foldHidden(text).normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu, ' ');
  const findings: SecurityFinding[] = [];
  for (const pattern of injectionCues) {
    const match = pattern.exec(folded);
    if (match !== null) {
      findings.push({
        code: 'injection_cue',
        detail: `Folded text contains a prompt-injection cue at offset ${match.index}, length ${match[0].length}.`,
      });
    }
  }
  return findings;
}

function highEntropyTokens(text: string): readonly string[] {
  const candidates = text.match(/[A-Za-z0-9_+=./-]{24,}/gu) ?? [];
  return [...new Set(candidates.filter((candidate) => {
    if (/^(?:https?:|akh:)/iu.test(candidate)) return false;
    const classes = [/[a-z]/u, /[A-Z]/u, /[0-9]/u, /[_+=./-]/u]
      .filter((pattern) => pattern.test(candidate)).length;
    const unique = new Set(candidate).size;
    return classes >= 3 && unique >= 12;
  }))];
}

export function uncontainedHighEntropyTokenCount(input: {
  readonly claim: string;
  readonly evidence: readonly string[];
}): number {
  const evidence = input.evidence.join('\n');
  return highEntropyTokens(input.claim).filter((token) => !evidence.includes(token)).length;
}

export function checkContent(input: {
  readonly bytes: Uint8Array;
  readonly text: string;
  readonly links: readonly string[];
  readonly maximumBytes?: number;
  readonly nativeSensitive?: boolean;
}): SecurityVerdict {
  const maximumBytes = input.maximumBytes ?? 2_000_000;
  const findings: SecurityFinding[] = [];
  if (input.bytes.byteLength > maximumBytes) {
    findings.push({ code: 'content_too_large', detail: `Content has ${input.bytes.byteLength} bytes.` });
  }
  if (input.bytes.includes(0)) findings.push({ code: 'nul_byte', detail: 'Content contains a NUL byte.' });
  if (forbiddenControl.test(input.text)) {
    findings.push({ code: 'control_character', detail: 'Text contains a forbidden control character.' });
  }
  if (forbiddenBidi.test(input.text)) {
    findings.push({ code: 'bidi_override', detail: 'Text contains a bidirectional override character.' });
  }
  if (tagCharacterPresent(input.text)) {
    findings.push({ code: 'tag_character', detail: 'Text contains a Unicode tag character.' });
  }
  for (const link of input.links) {
    try {
      const url = new URL(link);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        findings.push({ code: 'unsafe_link', detail: 'A link uses a forbidden scheme.' });
      }
    } catch {
      findings.push({ code: 'unsafe_link', detail: 'A link is not an absolute URL.' });
    }
  }
  if (input.nativeSensitive === true) {
    findings.push({ code: 'native_sensitive', detail: 'The source marks this content as sensitive.' });
  }
  if (credentialCandidateCount(input.text) > 0) {
    findings.push({ code: 'credential_candidate', detail: 'Text contains a credential candidate.' });
  }
  findings.push(...injectionCueFindings(input.text));
  return findings.length === 0
    ? { status: 'clean', findings: [] }
    : { status: 'quarantined', findings };
}
