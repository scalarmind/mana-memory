// The floor of the check of secrets. Each value of eight characters after a name
// of a secret is refused, and so is each long `Bearer` value, each `sk-` key and
// each password in an address. The one way out is a shape of ALLOWED, and each
// shape is a closed list of words of prose or code. A text that is in no list is
// refused. So a better rule for prose can only add a line here, and
// tests/credential-floor.test.ts compares the result with the check before it.

// `code` shapes count only outside quotes: a value in quotes is a text.
type Shape = { readonly what: string; readonly value: RegExp; readonly code?: 'call' | 'member'; readonly reference?: true; readonly prose?: true };

// A value ends at a space, at its closing quote, or with the closing marks of a sentence or of code.
const END = String.raw`(?:["'${'`'}](?!\w)|[.;:)\]},]*(?=\s|$))`;
const shape = (what: string, value: string, flags = 'u'): Shape => ({ what, value: new RegExp(`^(?:${value})${END}`, flags) });

const SECRET = '(?:key|token|secret|password|passwd|pass)';
const OWNER = '(?:api|access|auth|bot|client|database|db|github|jwt|openai|personal|private|secret|session|webhook)';
const CODE_ROOT = '(?:account|args|auth|body|client|config|context|credentials|ctx|data|env|form|input|issued|options|opts|page|params|process|props|provider|req|request|response|result|secrets|self|session|settings|state|this|token|user|var|vault)';
// `readToken(`, `form.get(`, `z.string(`, `os.environ[`: one word of the name is
// one of these, and the brackets close on the same line.
const CALLEE = /^(?=(?:[A-Za-z_$.]{0,60}[._])?(?:cookies|encode|env|environ|exit|get|getenv|hash|match|matchTo|prompt|read|readln|require|slice|string|token|use)(?![a-z])|[a-z.]{0,30}(?:randomBytes|Key|Password|Secret|Token)(?![a-z]))[A-Za-z_$]+(?:\.[A-Za-z_$]+)*(?:\([^\n]*\)|\[[^\n]*\])/u;

export const ALLOWED: readonly Shape[] = [
  { reference: true, prose: true, ...shape('a word that states a rule', 'required|optional|mandatory|unchanged|undefined|disabled', 'iu') },
  // "Token: authentication goes through Clerk." Only with a sentence behind it.
  { what: 'a first word of a sentence', value: /^(?:authentication|authorization|available|everything|generated|provided|required|rotation) (?=\p{Ll}+(?: [\p{L}\d]|\.))/u },
  { what: 'a place in a menu', value: /^Settings(?= >|, \p{Lu})/u },
  shape('a password manager', '1Password|LastPass|Bitwarden|Dashlane|KeePassXC'),
  shape('a mark in place of the value', String.raw`[*•]{3,}|x{8,}|X{8,}|\[REDACTED\]|\((?:hidden|redacted|removed)\)|\w{0,4}\.\.\.\w{0,4}`),
  shape('a placeholder', `your(?:[-_]${OWNER}){0,3}[-_]${SECRET}(?:[-_]here)?|(?:generate|replace)-with-(?:the-)?(?:openssl|(?:${OWNER}-){0,3}${SECRET})|(?:new|old|current)_password`),
  { reference: true, ...shape('the name of a variable', String.raw`(?:[A-Z]+_)+(?:KEY|TOKEN|SECRET|PASSWORD)|\$\{[A-Z_]+\}|\$[A-Z]+(?:_[A-Z]+)+|%[A-Z]+(?:_[A-Z]+)+%|<your[a-z _-]{1,30}>`) },
  { code: 'member', reference: true, ...shape('a member of an object', String.raw`(?:process|import\.meta)\.env\.[A-Z_]+!?|${CODE_ROOT}(?:\??\.[A-Za-z_]+)*\??\.[a-z]*_?${SECRET}|\*(?:flag|${OWNER})${SECRET}`, 'iu') },
  { code: 'call', reference: true, what: 'a call', value: CALLEE },
  { reference: true, ...shape('a type or a mode', '(?:string|number|boolean|unknown)(?:\\[\\])?|NonEmptyString|SecretStr(?:ing)?|SecureString|[Rr]ead-[Oo]nly') },
  shape('the name of a stored secret', String.raw`(?:[a-z]+-)+credentials|vault:[a-z/_-]+#[a-z_]+|op:\/\/[A-Za-z_/-]+|encrypted:[A-Za-z\d+/]{24,}={0,2}`),
  shape('a design token', 'color(?:-(?:accent|background|border|danger|muted|primary|secondary|strong|surface|text|weak))+'),
];

// Text on the same line that looks like a value of its own keeps the refusal:
// `required, now a9B8c7`, and the default of `env.TOKEN ?? 'value'` or `get('TOKEN', 'value')`.
const looksLikeValue = (word: string): boolean => /\d{6}/u.test(word)
  || (word.length >= 6 && /\p{L}/u.test(word) && /[\d!@#$%^*]/u.test(word) && !/^#[\dA-F]{6}$/u.test(word));
// A text in quotes inside a call: `get('session_token')`, and not `hash('BlueHorse')`.
const literal = /(["'`])(.*?)\1/gu;
const knownLiteral = new RegExp(`^(?:.{0,5}|[Aa]uthorization|base64(?:url)?|(?:${OWNER}[-_]?|new[-_])*${SECRET}|[A-Z]+(?:_[A-Z]+)+)$`, 'u');

// The secret can stand behind a reference: as a default, in a branch, a block, a
// second argument or on a later line, in each language. So behind a reference,
// the next AHEAD characters hold no text in quotes but a known one, and the line
// has no operator but for an empty default or one more reference. That also
// refuses some harmless code, as the check before this one did.
const knownDefault = new RegExp(String.raw`(?:\?\?|\|\||\bor\b)\s*(?:(["'\x60]).{0,5}\1|undefined|null|None|process\.env\.[A-Z_]+|[A-Z]+(?:_[A-Z]+)+)(?![\w.(\[])`, 'gu');
const operator = /\?\?|\|\||[\\&+*%=]|\?(?!\.)|\b(?:or|and|if|else)\b/u;
// Behind a word of prose, a text in quotes is a value only next to an operator.
const operatorInProse = /\?\?|\|\||\\\s*$|(?:[?:=+&|]|\b(?:or|and|else))\s*(?:["'`][^"'`]|$)|\([^)]*(?:,\s*["'`][^"'`]|$)/u;
// A password with signs, which the split into words cuts: `5%tR;pIh]D9C6/)A`. Two signs that a word of prose or code
// does not hold inside, or one beside a digit, or letters and digits with a bracket that has no other half.
const halfOpen = (text: string): boolean => ['()', '[]', '{}', '<>'].some(([one, other]) => text.split(one!).length !== text.split(other!).length);
const signed = (part: string): boolean => {
  const text = part.replace(/^[([{"'`]+|[)\]}"'`.,;:]+$/gu, '');
  if (text.length < 8 || !/\p{L}/u.test(text) || /^https?:/u.test(text)) return false;
  const signs = text.match(/[!@#$%^&*~|?;+\\{}=](?=.)/gu)?.length ?? 0;
  return signs > 1 || (/\d/u.test(text) && (/[!@#$%^&*~|?;+\\][^\s=&|]/u.test(text) || (/\p{Ll}/u.test(text) && /\p{Lu}/u.test(text) && halfOpen(text))));
};
// The next field of a list of settings: `- secret: STRIPE_KEY`, then `value: ...`. Each part reads the line once.
const valueField = /^\s*(?:- )?["']?(?:value|default|fallback)["']?\s*[:=]\s*["']?(?:[^\s"'.()]{8}|(?=\S*$)[\w"'.()]*[^\s"'\w.()]\S*\d)/mu;
const words = (text: string): readonly string[] => text.split(/[\s"'`,;()[\]{}<>]+/u);

const AHEAD = 240;

function allowed(after: string, quoted: boolean): boolean {
  const line = after.replace(/\n.*$/su, '');
  return ALLOWED.some(({ value, code, reference, prose }) => {
    const found = value.exec(line);
    if (found === null || found[0].length === AHEAD || (code !== undefined && quoted)) return false;
    const behind = line.slice(found[0].length);
    const near = code === 'call' ? after : after.slice(found[0].length);
    if (valueField.test(near) || words(near).some(looksLikeValue) || near.split(/\s+/u).some(signed)) return false;
    if (code === undefined && /\p{Ll}\p{Lu}/u.test(behind)) return false;
    if (!reference) return !operatorInProse.test(behind);
    return !/["'`]/u.test(near.replaceAll('```', '').replace(/(?<=\p{L})'(?=(?:t|s|re|ll|ve|d|m)\b)/gu, '').replace(literal, (whole: string, _: string, text: string) => (knownLiteral.test(text) ? '' : whole)))
      && !(prose ? operatorInProse : operator).test(behind.replace(knownDefault, '').replace(literal, '').replaceAll('=>', ''));
  });
}

const NAMED = [
  /(?:password|passwd|(?<other>passwort|kennwort|passcode|passphrase|mot de passe|(?<=(?:admin|auth|database|db|ftp|mail|root|smtp|user)_)pass)|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|auth[_-]?token|private[_-]?key)(?:["']\s*=>|["']?\s*[:=])\s*["']?(?=[^\s"',{}$<%][^\s"',{}]{7})/giu,
  // The line of an environment file may hold each character.
  /(?<!\S)(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|CLIENT_SECRET|PASSWORD|PRIVATE_KEY|SECRET_KEY)\s*=\s*(?=[^\s'"]{8})/giu,
];
// `?pageToken=` is the next page, and the address of a badge of Codecov is public.
const publicField = /(?:[?&]page|\bnextPage|\bnext_page_)$/u;
const publicBadge = /\bcodecov\.io\/[\w./-]{1,80}\.svg\?$/u;

const LONG = /\b(?:[Bb][Ee][Aa][Rr][Ee][Rr]\s+[A-Za-z0-9._~+/-]{20,}|sk-[A-Za-z0-9_-]{20,})/gu;
const longName = /^(?:[Bb]earer\s+(?:auth|authentication|authorization|token)-(?:handler|header|middleware|provider|scheme)(?:-[a-z]{2,14})*|sk-(?:learn|image)(?:-[a-z]{2,14})+(?:-v\d{1,2})?)$/u;

// A password in an address. The word "password" there, beside a word for the
// user, is how documentation writes it. One word for both on this machine is the
// default of a test database.
const ADDRESS = /(?<=[a-z\d+.-]):\/\/(?<user>[^\s:@/]*):(?<password>[^\s:@/]{3,})@(?<host>[\w.-]{0,20})/giu;
const exampleUser = /^(?:some|my|your|db)?(?:user|username)$|^(?:<user(?:name)?>|\$?\{user(?:name)?\}|\$USER)$/iu;
const examplePassword = /^(?:some|my|your)?(?:pass|password|passwd|pwd|secret)$|^(?:<pass(?:word)?>|\$?\{pass(?:word)?\}|\$PASS(?:WORD)?|\*{3,}|\.{3})$/iu;
const testAddress = /^(postgres|mysql|root|guest|test) \1 (?:localhost|127\.0\.0\.1)$/u;

export function refusedValuePresent(text: string): boolean {
  for (const named of NAMED) {
    for (const match of text.matchAll(named)) {
      const end = match.index + match[0].length;
      const before = text.slice(Math.max(0, match.index - 100), match.index);
      if (/^token=/iu.test(match[0]) && (publicField.test(before) || publicBadge.test(before))) continue;
      let after = text.slice(end, end + AHEAD);
      // The check before this one did not know these names, so one plain word is left to named-secrets.ts.
      if (match.groups?.['other'] !== undefined && /^\p{L}\p{Ll}+(?![^\s.,;)])/u.test(after)) continue;
      // In an address, the value ends where the next field starts.
      if (/[?&][\w.-]{0,30}$/u.test(before)) after = after.replace(/^[^\s"'`]+/u, (address) => address.replace(/&(?:amp;)?(?:[\w.-]+(?:=|$))?/gu, ' '));
      if (!allowed(after, /["']$/u.test(match[0]))) return true;
    }
  }
  for (const match of text.matchAll(LONG)) if (!longName.test(match[0])) return true;
  for (const match of text.matchAll(ADDRESS)) {
    const { user = '', password = '', host = '' } = match.groups!;
    if (!(exampleUser.test(user) && examplePassword.test(password)) && !testAddress.test(`${user} ${password} ${host}`)) return true;
  }
  return false;
}
