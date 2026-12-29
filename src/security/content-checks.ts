import { namedSecretPresent, SECRET_NAMES } from './named-secrets.ts';
import { refusedValuePresent } from './refused-values.ts';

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
const BYTES_32 = '[A-Za-z0-9+/]{43}=(?![\\w=])';
const SHARED_KEY = '(?:pre-?shared[ _-]?key|clé (?:pré-?)?partagée|\\bPSK\\b)';
const OTHER_KEY = '(?:publi[cq]|pubkey|sha-?\\d|hash|hachage|checksum|somme de contrôle|digest|condensat|fingerprint|empreinte)';
const RECOVERY_WORDS = String.raw`(?:(?:seed|recovery|mnemonic|backup) (?:words|phrase)|phrase (?:secrète )?de (?:secours|récupération)|mots de (?:secours|récupération))`;
// The words that a sentence uses and that are in no list of BIP-39.
const WORD = String.raw`(?!(?:the|and|for|with|are|not|from|your|les|des|une|pour|dans|avec|sur|est|qui|que) )\p{L}{3,8}`;
const credentialPatterns = [
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/u,
  /-----BEGIN PGP PRIVATE KEY BLOCK-----/u,
  /\bA(?:KIA|SIA)[0-9A-Z]{16}\b/u,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/u,
  /\bsk-(?:ant|proj|or|svcacct|admin|lf)-[A-Za-z0-9_-]{16,}/u,
  /\bAuthorization["']?\s{0,4}[:=]\s{0,4}["']?Basic\s+[A-Za-z0-9+/]{8,}/iu,
  // The first part holds no second start of a token, so a long text of starts costs one pass.
  /\beyJ(?:(?!\beyJ[A-Za-z0-9_-]{8})[A-Za-z0-9_-]){8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/u,
  // Move 170, 2026-09-22: one pattern for each published prefix, never for
  // entropy, so ordinary prose is not refused. A token family with no fixed
  // prefix is caught where the text names it (named-secrets.ts), and a value
  // after a name, a bearer token or an address in refused-values.ts.
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/u,
  /\bgl(?:pat|rt|dt|cbt|ptt|soat)-[A-Za-z0-9_-]{16,}/u,
  /\bhf_[A-Za-z0-9]{24,}\b/u,
  /\bgsk_[A-Za-z0-9]{30,}\b/u,
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}\b/u,
  /\bwhsec_[A-Za-z0-9+/]{24,}/u,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/u,
  /\bhooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]{16,}/u,
  /\bAIza[0-9A-Za-z_-]{30,}\b/u,
  /\bnpm_[A-Za-z0-9]{30,}\b/u,
  /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{30,}/u,
  /\bdo[opr]_v1_[a-f0-9]{40,}\b/u,
  /\bshp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}\b/u,
  // Notion, Linear, PyPI and Databricks.
  /\bntn_[A-Za-z0-9]{30,}\b/u,
  /\blin_(?:api|oauth)_[A-Za-z0-9]{30,}\b/u,
  /\bpypi-[A-Za-z0-9_-]{85,}/u,
  /\bdapi[a-f0-9]{32}\b/u,
  // Discord: a webhook, and a bot token. Its first part is a number in base64,
  // so each group of four characters starts with M, N or O.
  /\bdiscord(?:app)?\.com\/api\/(?:v\d{1,2}\/)?webhooks\/\d{17,20}\/[A-Za-z0-9_-]{60,}/u,
  /\b(?:[MNO][A-Za-z0-9]{3}){5}[A-Za-z0-9]{3,8}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}/u,
  // The signature of an Azure SAS address: 32 bytes in base64.
  /[?&;]sig=(?:[A-Za-z0-9+/]|%2[BF]){43}(?:=|%3D)/iu,
  /\bAccountKey=[A-Za-z0-9+/]{40,}={0,2}/u,
  /\bcurl\b[^\n]{0,200}\s(?:-u|--user)[ =]?["']?[^\s:"'$<]{1,80}:[^\s"'$<]{4,}/u,
  /\bsshpass\s+-p\s?["']?[^\s"'$<]{4,}/u,
  // 26 December 2026: values with a documented form and no published prefix. Where the form alone could be a
  // hash or an id, the name of the thing beside it is part of the pattern. In the order of the lines:
  // Telegram bot (core.telegram.org/bots/features), Azure app secret (gitleaks azure-ad-client-secret),
  // Mapbox secret and temporary token (docs.mapbox.com/accounts/guides/tokens; `pk.` is public and passes),
  // OpenWeather key in an address (openweathermap.org/appid).
  /(?<![\w.:-])(?:bot)?\d{6,12}:A[A-Za-z0-9_-]{34}(?![\w-])/u,
  /(?<![\w.~-])[A-Za-z0-9_~.]{3}\dQ~[A-Za-z0-9_~.-]{31,34}(?![\w~-])/u,
  /\b[st]k\.eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{22}(?![\w-])/u,
  /[?&;]appid=[a-f0-9]{32}(?![\w-])/iu,
  // The shared key of a WireGuard tunnel: 32 bytes in base64, behind its name or "in the field PresharedKey"
  // (man 8 wg). A public key and a checksum have the same form, so a line that names one
  // before the value passes, and so does `wg set wg0 peer <public key> preshared-key /path`.
  new RegExp(`${SHARED_KEY}(?:(?!${OTHER_KEY})[^\\n;]){0,60}?(?<![\\w+/-])${BYTES_32}`, 'iu'),
  new RegExp(`(?<![\\w+/=-])${BYTES_32}(?<!(?:${OTHER_KEY}|peer|\\bpair)[^\\n]{0,60}[^\\w+/].{44})[ \\p{L}]{1,40}?${SHARED_KEY}`, 'iu'),
  // A header that signs in, in a curl command (gitleaks curl-auth-header; here 32 characters or more).
  // The name of an id or of a digest, such as `CF-Access-Client-Id`, does not count.
  /\bcurl\b(?:[^\n]|\\\n){0,200}?\s(?:-H|--header)[ =]?["'](?![\w-]{0,60}(?:id|digest|hash|checksum|signature|nonce):)(?:[\w-]{0,40}-)?(?:acc[eè]s|access|auth|authorization)(?:-[\w-]{0,40})?:\s?(?:token )?(?=[a-z]{0,40}\d)(?=\d{0,40}[a-z])[a-z0-9]{32,}["']/iu,
  // The recovery words of a wallet: 12, 15, 18, 21 or 24 words of 3 to 8 letters, and nothing behind them (BIP-39).
  new RegExp(String.raw`${RECOVERY_WORDS}[^\n.:]{0,60}[:\n]\s{0,4}(?:${WORD} ${WORD} ${WORD} ){3,7}${WORD} ${WORD} ${WORD}[.\x60"']{0,2}[^\S\n]*(?:\n|$)`, 'iu'),
] as const;

function patternMatches(text: string): number {
  return credentialPatterns.filter((pattern) => pattern.test(text)).length
    + (refusedValuePresent(text) || namedSecretPresent(text) ? 1 : 0);
}

// A pattern counts when it matches the text as stored or the text with its
// hidden characters folded, so a zero-width space, a soft hyphen or tag
// characters inside a key do not let it through.
export function credentialCandidateCount(text: string): number {
  const folded = foldHidden(text);
  return Math.max(patternMatches(text), folded === text ? 0 : patternMatches(folded));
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

// Marks that a reader cannot see and that change or hide what the text says.
export function holdsHiddenText(text: string): boolean {
  return forbiddenBidi.test(text) || tagCharacterPresent(text);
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

// The checks that read a text only. A title takes the same ones as the text
// under it: an agent reads the title first, in every list and result.
function textFindings(text: string): readonly SecurityFinding[] {
  const findings: SecurityFinding[] = [];
  if (forbiddenControl.test(text)) {
    findings.push({ code: 'control_character', detail: 'Text contains a forbidden control character.' });
  }
  if (forbiddenBidi.test(text)) {
    findings.push({ code: 'bidi_override', detail: 'Text contains a bidirectional override character.' });
  }
  if (tagCharacterPresent(text)) {
    findings.push({ code: 'tag_character', detail: 'Text contains a Unicode tag character.' });
  }
  return findings;
}

function cueFindings(text: string): readonly SecurityFinding[] {
  return [
    ...(credentialCandidateCount(text) > 0
      ? [{ code: 'credential_candidate' as const, detail: 'Text contains a credential candidate.' }] : []),
    ...injectionCueFindings(text),
  ];
}

// The longest title, in code points. A memory title was already bounded; an
// imported title was not, and its source bytes keep the whole of it.
export const TITLE_MAXIMUM_CHARACTERS = 200;
export const WITHHELD_TITLE = 'Title withheld: it failed a content check';
// The refusals of a text that holds a password or a key. Each says what to do and names no part of the text. A batch
// cuts a reason at 160 characters. The Mac app finds "credential candidate" in them.
export const MEMORY_CREDENTIAL_REFUSAL = 'The memory text contains a credential candidate, so it was not stored. Write it again without the value, and name the place that keeps the value.';
export const reasonCredentialRefusal = (field: string): string => `The ${field} contains a credential candidate, so nothing was stored. Write it again without the value.`;
export const TITLE_REFUSAL = 'The title failed the content security check. Name it again in one plain line.';

// An invisible character with no use in a title. The bidirectional overrides
// and the tag characters stay, because the check above refuses them. The
// joiners, the direction marks and the emoji selectors stay, because scripts
// and emoji need them, but three or more in a row carry only hidden data.
const hiddenInTitle = /(?![\u200C-\u200F\u202A-\u202E\u2066-\u2069\uFE0E\uFE0F\u{E0000}-\u{E007F}])\p{Default_Ignorable_Code_Point}/gu;
const hiddenRun = /[\u200C-\u200F\uFE0E\uFE0F]{3,}/gu;

// The one stored form of a title: one line, no hidden text, a bounded length.
// `cut` is false where a longer title is refused and not cut.
export function cleanTitle(title: string, cut = true): string {
  const line = title.normalize('NFC').replace(/[\s\u0080-\u009F]+/gu, ' ')
    .replace(hiddenInTitle, '').replace(hiddenRun, '').replace(/ {2,}/gu, ' ').trim();
  return cut ? Array.from(line).slice(0, TITLE_MAXIMUM_CHARACTERS).join('').trimEnd() : line;
}

// A title often names a subject and then speaks of it: "Refresh token: rotation
// and reuse". In a title, a colon, a space and one plain word (letters only, in
// one case or capitalized) are prose. French writes a space before the colon. An
// assignment, a value with a digit or a symbol, and each published key prefix
// stay a credential.
const fieldThenWord = new RegExp(`((?:${SECRET_NAMES})["']?)(?:(?<=mot de passe|mdp|jeton|clé .{3,8})\\s)?:(?=\\s+([^\\s,]+))`, 'giu');
const plainWord = /^(?:\p{Lu}?[\p{Ll}\p{Lo}\p{M}'\u2019-]+|\p{Lu}+)[.;:!?)]*$/u;

export function titleFindings(title: string): readonly SecurityFinding[] {
  const prose = foldHidden(title).replace(fieldThenWord,
    (match, field: string, word: string) => plainWord.test(word) ? field : match);
  return [
    ...textFindings(title),
    ...cueFindings(title).filter((finding) => finding.code !== 'credential_candidate' || credentialCandidateCount(prose) > 0),
  ];
}

// A tag that a model host uses for its own voice, such as <system>.
const hostTag = /[<\uFF1C\uFE64]\s*\/?\s*\|?\s*(?:system|assistant|user|human|developer|instructions?|tool|function|im_)/iu;

// A stored title as a correction keeps it: cleaned, and withheld when the check
// refuses it.
export function keptTitle(title: string): string {
  const clean = cleanTitle(title);
  return titleFindings(clean).length > 0 ? WITHHELD_TITLE : clean;
}

// A stored title as a reader gets it. A record from before the title check
// needs no migration: its title is checked here. A host tag keeps its words
// and loses its brackets.
export function shownTitle(title: string): string {
  const clean = keptTitle(title);
  return hostTag.test(clean)
    ? clean.replace(/[<\uFF1C\uFE64]/gu, '(').replace(/[>\uFF1E\uFE65]/gu, ')') : clean;
}

export function checkContent(input: {
  readonly bytes: Uint8Array;
  readonly text: string;
  // The title as it is stored. A finding in it holds the whole content.
  readonly title?: string;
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
  findings.push(...textFindings(input.text));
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
  findings.push(...cueFindings(input.text));
  if (input.title !== undefined) {
    const held = new Set(findings.map((finding) => finding.code));
    findings.push(...titleFindings(input.title).filter((finding) => !held.has(finding.code)));
  }
  return findings.length === 0
    ? { status: 'clean', findings: [] }
    : { status: 'quarantined', findings };
}
