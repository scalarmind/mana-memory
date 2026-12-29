// A password or a key that a text names: "my password is ...", "Passwort: ...",
// "api_key = ...". A name alone is prose, so the value decides. It must look like
// a value, not like a rule ("14 characters"), a place ("in 1Password"), a
// reference (`$TOKEN`) or code (`readToken(request)`). A value of eight characters
// right after `password=` or `token:` is not judged here: refused-values.ts
// refuses it. tests/credential-set.ts holds the texts that the two must refuse
// and the texts that must pass.

// Spanish, Dutch, Portuguese. These have no list of the words that a sentence
// uses, so one plain word is never a value there.
const LATIN_NAME = String.raw`contrase[ñn]a|wachtwoord|(?<!\p{L})senha(?!\p{L})`;
const PASSWORD_NAME = String.raw`(?<![1\p{L}])(?:pwd?|mdp)|(?<!1)(?:password|passwd|passcode|passphrase|passwort|kennwort)|mot de passe|(?<=[a-z\d]_)pass(?=["']?[^\S\n]{0,3}[:=])|${LATIN_NAME}`;
const KEY_NAME = String.raw`(?:api|access|private|secret)[ _-]?key|secret|token|jeton|api[ -]?schlüssel|clé (?:api|secrète|d['’]accès)`;
export const SECRET_NAMES = `${PASSWORD_NAME}|${KEY_NAME}`;

const GAP = String.raw`[^\S\n]{0,8}`;
// "for the staging server", "du wifi", "für den Drucker".
const WHOSE = String.raw`(?: (?:for|of|to|at|on|du|de|des|del|della|do|da|van|voor|para|pour|für|vom|von|zum) [^\n.;:=]{1,60}?| (?:wi-?fi|wlan|admin|root|actuel|temporaire|provisoire))?`;
// A whole word: "for the test shop" and "for this router" hold no verb.
const IS = String.raw`(?<!\p{L})(?:is|was|ist|war|lautet|est|es|è|é)(?: now| still| jetzt| noch| maintenant| toujours| ahora| adesso| nu| agora)?(?!\p{L})`;
const MARKS = '["\'`*_\\])]{0,3}';
const named = new RegExp(`(?:(?<password>${PASSWORD_NAME})|${KEY_NAME})(?:${[
  // An assignment, a YAML key, a JSON member, a table cell, a label.
  String.raw`(?<assigned>${MARKS}${GAP}(?::=|=>|[:=|](?!=))[*]{0,2}${GAP}\n?${GAP})`,
  `(?<said>${WHOSE}${GAP}(?:${IS}${GAP}:?|:)${GAP})`,
  // `--password value`, "changed the password to X", and "password Zebra!55".
  `(?<=--[a-z-]{0,20})(?<flag> )`,
  '(?<to> (?:to|auf|en) )',
  '(?<bare> )',
].join('|')})`, 'giu');

// A field that has the name and holds no secret: the next page, a price per token, the digest of a token.
const otherField = /(?:page|next|prev|sync|continuation|csrf|cursor|design|per|max)[ _-]?$/iu;
const digestOf = /(?:sha-?\d{1,3}|hash|digest|fingerprint|checksum) (?:of|for) [^.\n]{0,20}$/iu;
const inAddress = /[?&][\w.-]{0,30}$/u;
const placeholder = /^(?:[$<%{[]|\*[A-Za-z_]+$|encrypted:|(.)\1+$|![a-z]+$|(?:your|ihr|votre|insert|replace|generate)[-_ ]|change[-_]?(?:me|it)$|example(?:[-_. ]|$)|placeholder|redacted)|\.\.\.|…/iu;
const place = /^(?:[~.]{0,2}\/|[a-z]{2,10}:\/\/|id_(?:rsa|dsa|ecdsa|ed25519)$|[\w./-]+\.(?:key|pem|crt|cer|pub|p12|pfx|ppk)$)/iu;
const mail = /^[^\s@]+@[a-z\d-]+(?:\.[a-z\d-]+)*\.[a-z]{2,10}$/u;
// A key in base64 can start with a slash.
const slashedKey = /^\/[A-Za-z0-9+/]{19,}={0,2}$/u;
const nameItself = new RegExp(SECRET_NAMES, 'iu');
// 1Password, SHA-256, base64-encoded, 90-day, 24h, Alt+Shift+1.
const technical = /^(?:(?:ctrl|alt|shift|cmd|option|control|command)[-+].*|1password(?:[-_/.]\p{L}.*)?|(?:sha|md|base|rs|hs|es|aes|rsa|pbkdf|argon|oauth|utf|ed|ec|auth|tls|k)-?\d{1,5}(?:id|s|sum)?(?:-[a-z]+)?|\d+(?:-(?:days?|hours?|minutes?|char(?:acter)?s?|digits?|words?|bits?|factor|step)|h|d|s|ms|min))$/iu;
const ticket = /^[A-Z]{1,6}-\d{1,5}$/u;
// Words, never a random run: `config.apiKey`, and `color-accent-500` or `vault/prod/db-01`.
const member = /^[A-Za-z_$][\w$]{0,30}(?:(?:\?\.|\.|->|::)[A-Za-z_$][\w$]{0,30})+$/u;
const wordChain = /^\p{L}{2,}(?:[-_./]\p{L}+)*(?:[-.]v?\d{1,4})?$/u;
// What a sentence says about a password in one last word: "is expired", "ist abgelaufen", "est perdu".
const about = /(?:ed|ing|ion|al|ive|ble|ic|ry|ous|ique|ée?s?|iert|oire|aire|bar|lich|isch|ig|en)$|^(?:string|text|number|boolean|null|none|nil|undefined|true|false|empty|blank|random|unique|wrong|right|weak|strong|secure|safe|short|long|old|new|same|reset|gone|lost|there|here|fine|bitwarden|keychain|keepass|dashlane|vault|doppler|clerk|okta|falsch|sicher|neu|alt|leer|kurz|lang|weg|gleich|keine?s?|perdue?|requise?|personnel(?:le)?|faux|sûre?|vide|aucune?|ici|strict)$/iu;

// The rest of a line that ends here, or goes on with a comment.
const lineEnds = /^[.,;:!?)]*(?:[^\S\n]*(?:\n|$)|[^\S\n]+(?:#|\/\/)[^\S\n])/u;
const latin = /^(?:contrase[ñn]a|wachtwoord|senha)$/iu;
const service = /(?:smtp|mail|imap|db|database|pg|postgres|mysql|mongo|redis|ftp|ssh|ldap|vpn|wifi|user|admin|root|auth|basic|http|proxy|app)_$/iu;

const mixed = (value: string): boolean => /\p{L}/u.test(value) && /\d/u.test(value);
const caseChanges = (value: string): number => (value.match(/\p{Ll}\p{Lu}/gu) ?? []).length;
// `aXbQwErTyU` and `l4.KIJSxyShuC7`: too few letters between the capitals for words.
function scrambled(value: string): boolean {
  if (!/^(?=.*\p{Lu})(?=.*\p{Ll})\S{8,}$/u.test(value)) return false;
  const parts = value.match(/\p{Lu}+\p{Ll}*|\p{Ll}+/gu) ?? [''];
  return parts.length >= 3 && parts.join('').length / parts.length <= 3;
}

function holdsSecret(name: string, groups: Readonly<Record<string, string | undefined>>, before: string, after: string): boolean {
  const password = groups['password'];
  const assigned = groups['assigned'] ?? '';
  if (digestOf.test(before) || (password === undefined && otherField.test(before))) return false;
  // `"$TOKEN" | sha256sum` is a command, not a table.
  if (assigned.includes('|') && /\$\{?\w{0,30}$/u.test(before)) return false;
  // The value between its quotes. A quote with no end is a character in front of it.
  const quoted = /^(["'`])(.*?)\1/su.exec(after)?.[2];
  // Between `password:` and the next code word there is a sentence.
  if (/^`\s/u.test(after)) return false;
  if (quoted === undefined) after = after.replace(/^["'`]/u, '');
  const read = quoted ?? /^[^\s"'`,;{}<>()[\]|]*/u.exec(after)![0];
  const address = inAddress.test(before);
  const value = (address ? read.replace(/&.*$/u, '') : read).replace(/[.:!?*_]+$/u, '');
  if (value === '') return false;
  const rest = after.slice(quoted === undefined ? read.length : read.length + 2);
  if (placeholder.test(value) || (place.test(value) && !(slashedKey.test(value) && mixed(value) && caseChanges(value) >= 3)) || mail.test(value) || technical.test(value) || ticket.test(value)) return false;
  if (quoted === undefined && /^[([]/u.test(rest)) return false;
  const last = quoted !== undefined || lineEnds.test(read.slice(value.length) + rest);
  if (quoted === undefined && member.test(value) && value.split(/\W+/u).every((part) => part.replace(/\D/gu, '').length <= 2)) return false;
  if (groups['bare'] !== undefined) return password !== undefined && mixed(value) && /[!@#$%^&*+]/u.test(read);
  if (groups['to'] !== undefined) return password !== undefined && value.length >= 4 && mixed(value);
  if (password === undefined) {
    // An address with a short or readable `?token=` is a link that people share.
    if (address) return mixed(value) && /^[\w-]+$/u.test(value) && value.length >= (/^token/iu.test(name) && !/access_$/iu.test(before) ? 16 : 8);
    return value.length >= 8 && !/\s/u.test(value) && ((mixed(value) && !wordChain.test(value)) || caseChanges(value) >= 5 || scrambled(value));
  }
  // `SMTP_PASS=value`. `tests_pass: 14of20` and `low_pass = 440Hz` are other things.
  if (/^pass$/iu.test(password) && !service.test(before) && !(/^PASS=/u.test(name) && mixed(value))) return false;
  if (value.length < 4) return false;
  const strong = mixed(value) || (/\p{L}/u.test(value) && /[!@#$%^&*+]/u.test(value));
  if (latin.test(password) || / (?:es|è|é) /u.test(groups['said'] ?? '')) return strong && !/\s/u.test(value);
  if (quoted === undefined || !/\s/u.test(value)) {
    if (strong) return true;
  }
  if (nameItself.test(value)) return false;
  if (about.test(value)) return false;
  // One word, or digits. It is the value when nothing follows it, and a sentence when words do.
  if (quoted !== undefined) return value.split(/\s+/u).length <= 6;
  if (/passphrase$/iu.test(password) && /^(?:[a-z]{4,12} ){3,7}[a-z]{4,12}\.?(?:\n|$)/u.test(after)) return true;
  if (/^=$/u.test(assigned)) return caseChanges(value) === 0;
  return last && !/=|\n/u.test(assigned) && caseChanges(value) === 0 && /^(?:\p{L}+|\d+)$/u.test(value);
}

// The code of a bank card or a phone: four digits or more, and no year.
const pin = /\b(?:PIN|(?:[Mm]y|[Mm]eine|[Mm]on code) pin)(?:[- ]?[Cc]ode)?[^\S\n]{0,3}(?::|=|is|ist|lautet|est| (?!(?:19|20)\d\d\b))[^\S\n]{0,3}\d{4,8}(?![-\w])/gu;

// The postal code of India is called PIN too: six digits, beside a place.
const postal = /^PIN(?:[- ]?[Cc]ode)?[^\S\n]{0,3}[:=]?[^\S\n]{0,3}[1-9]\d{5}$/u;
const besidePlace = /\p{L}{3,}[^\S\n]{0,2}[,–-][^\S\n]{0,2}$/u;
const placeFollows = /^[^\S\n]{0,2}[,(–-]?[^\S\n]{0,2}\p{Lu}\p{Ll}{2,}/u;
const ownsPin = /\b(?:my|your|bank|card|sim|phone|alarm|door|safe|app|login|user|account|visa|mastercard|amex|iphone|ipad|gate|garage|karte|konto|handy|carte|compte|banque|coffre)\b/iu;

function pinPresent(text: string): boolean {
  for (const match of text.matchAll(pin)) {
    const before = text.slice(Math.max(0, match.index - 80), match.index).replace(/^.*\n/su, '');
    if (/gpio[^\S\n]{0,2}$/iu.test(before)) continue;
    const after = text.slice(match.index + match[0].length, match.index + match[0].length + 40);
    if (postal.test(match[0]) && !ownsPin.test(before) && (besidePlace.test(before) || placeFollows.test(after))) continue;
    return true;
  }
  return false;
}

export function namedSecretPresent(text: string): boolean {
  const held = text.normalize('NFC');
  if (pinPresent(held)) return true;
  for (const match of held.matchAll(named)) {
    const end = match.index + match[0].length;
    if (holdsSecret(match[0], match.groups!, held.slice(Math.max(0, match.index - 32), match.index), held.slice(end, end + 240))) return true;
  }
  return false;
}
