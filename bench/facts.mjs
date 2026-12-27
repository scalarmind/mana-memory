// The 24 facts that the questions ask for, and the other invented facts around
// them. Each row: the fact, a question that shares its words, and a question
// that shares no important word with it. The people, firms and numbers are invented.
const TARGETS = [
  ["Deployments to production are frozen every Friday after 3 pm.","When are production deployments frozen?","May I ship a release at the end of the week?"],
  ["Invoices from the printer company Lumora are paid within 45 days.","Within how many days are Lumora invoices paid?","How long can we wait before settling a supplier's bill?"],
  ["The office Wi-Fi password is changed on the first Monday of each quarter.","When is the office Wi-Fi password changed?","How often do we rotate the wireless network secret at work?"],
  ["Camille prefers meetings in the morning, never after lunch.","When does Camille prefer meetings?","What time of day is best to schedule a call with a colleague?"],
  ["The backup of the customer database runs at 02:30 every night.","At what time does the customer database backup run?","When do we copy client records for safekeeping?"],
  ["Error code E-4417 means that the licence key has expired.","What does error code E-4417 mean?","Why does the software say my subscription is no longer valid?"],
  ["The coffee machine on the second floor is descaled every six weeks.","How often is the coffee machine descaled?","What is the maintenance schedule for the espresso maker?"],
  ["New employees receive a laptop with 32 GB of memory.","How much memory does the laptop of new employees have?","What computer does somebody get who just started here?"],
  ["The API rejects more than 600 requests per minute from one client.","How many requests per minute does the API accept from one client?","What is the rate limit of our web service?"],
  ["Travel expenses above 200 euros need the approval of Nadia.","Who must approve travel expenses above 200 euros?","Whose permission do I ask for before I buy a costly plane ticket?"],
  ["The logo must never appear on a dark red background.","On which background must the logo never appear?","Are there colours to avoid behind our brand mark?"],
  ["Unit tests run in parallel with four workers because the runner has 8 GB.","With how many workers do the unit tests run in parallel?","What concurrency did we choose for the automated checks in CI?"],
  ["The warehouse in Lyon ships parcels only on Tuesday and Thursday.","On which days does the Lyon warehouse ship parcels?","When does merchandise leave the depot in France?"],
  ["User passwords are hashed with Argon2id, never with MD5.","With what are user passwords hashed?","Which algorithm protects stored login credentials?"],
  ["The mobile application supports iOS 16 and later.","Which iOS versions does the mobile application support?","What is the oldest iPhone software that we still handle?"],
  ["Customer support answers tickets in less than four hours on working days.","How fast does customer support answer tickets on working days?","How soon will the helpdesk reply to a complaint?"],
  ["The fire drill takes place in October, and everybody gathers at the car park.","When does the fire drill take place?","Where do staff assemble during the emergency evacuation exercise?"],
  ["Feature flags are removed two weeks after the full rollout.","When are feature flags removed?","How long do we keep a toggle in the code once everyone has the change?"],
  ["The newsletter is written by Oskar and goes out on the 5th of the month.","Who writes the newsletter?","Which colleague prepares the regular email to subscribers?"],
  ["The French translation uses the informal tu, not vous.","Does the French translation use tu or vous?","Should the localized text address people in a casual or a polite manner?"],
  ["Dogs are allowed in the building on Wednesday only.","On which day are dogs allowed in the building?","Can I bring my pet to work?"],
  ["Log files are deleted after 30 days to save disk space.","After how many days are log files deleted?","What is the retention period of server traces?"],
  ["The design uses a spacing grid of 8 pixels.","What spacing grid does the design use?","Which base unit separates the elements of a screen layout?"],
  ["The contract with the cleaning firm Brisa ends on 31 March.","When does the contract with Brisa end?","Until what date is the janitorial agreement valid?"],
];

// mulberry32: the same facts on every machine.
let state = 0;
const random = () => {
  state = (state + 0x6D2B79F5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const of = (list) => list[Math.floor(random() * list.length)];
const int = (low, high) => low + Math.floor(random() * (high - low + 1));
const SYLLABLES = ['ka', 'lo', 've', 'ri', 'mo', 'ta', 'ne', 'su', 'bi', 'do', 'fa', 'gel', 'hu', 'jor', 'pel', 'qui', 'sar', 'tho', 'wen', 'zu'];
const name = () => { const word = of(SYLLABLES) + of(SYLLABLES) + of(SYLLABLES); return word[0].toUpperCase() + word.slice(1); };
const PEOPLE = ['Amir', 'Beatriz', 'Chen', 'Dagny', 'Elif', 'Farid', 'Greta', 'Hugo', 'Ines', 'Jonas', 'Kemal', 'Lena', 'Marta', 'Nils', 'Olga', 'Pavel', 'Rosa', 'Sven', 'Tara', 'Yusuf'];
const CITIES = ['Porto', 'Turin', 'Gdansk', 'Oslo', 'Ghent', 'Seville', 'Graz', 'Cork', 'Malmo', 'Riga'];
const TOOLS = ['Redis', 'Kafka', 'SQLite', 'Terraform', 'Grafana', 'Playwright', 'Svelte', 'Postgres', 'NATS', 'Bazel'];
const TEAMS = ['billing', 'platform', 'sales', 'growth', 'hardware', 'legal'];
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
const THINGS = ['cart', 'calendar', 'report', 'address list', 'price table', 'photo album'];
const KINDS = [
  () => `The ${name()} project keeps its files in the ${of(CITIES)} region.`,
  () => `${of(PEOPLE)} owns the roadmap of the ${name()} project since ${int(2019, 2026)}.`,
  () => `The ${name()} service listens on port ${int(3000, 9999)}.`,
  () => `We chose ${of(TOOLS)} over ${of(TOOLS)} for ${name()} because it is simpler to run.`,
  () => `The board agreed to hire ${int(2, 19)} people in ${of(CITIES)} for ${name()}.`,
  () => `${of(PEOPLE)} speaks ${of(['Polish', 'Danish', 'Turkish', 'Portuguese', 'Greek'])} and joined the ${of(TEAMS)} team with ${name()} in ${int(2015, 2026)}.`,
  () => `The ${int(2024, 2027)} budget of the ${name()} project is ${int(11, 990)} thousand euros.`,
  () => `Version ${int(1, 9)}.${int(0, 30)} of ${name()} fixes a crash when the ${of(THINGS)} is empty.`,
  () => `The customer ${name()} from ${of(CITIES)} asked for an export of the ${of(THINGS)}.`,
  () => `The ${of(TEAMS)} team reviews ${name()} every ${of(DAYS)} at ${int(9, 17)}:${of(['00', '15', '30', '45'])}.`,
  () => `The dashboard of ${name()} is refreshed every ${int(2, 59)} minutes.`,
  () => `${name()} signed an order of ${int(20, 900)} ${of(['chairs', 'sensors', 'cables', 'badges', 'screens'])} in ${of(['spring', 'summer', 'autumn', 'winter'])} ${int(2023, 2026)}.`,
];

const keyOf = (index) => `fact/${String(index).padStart(5, '0')}`;

export function facts(count) {
  state = 20261225;
  const texts = TARGETS.map((row) => row[0]);
  const seen = new Set(texts);
  while (texts.length < count) {
    const text = KINDS[texts.length % KINDS.length]();
    if (!seen.has(text)) { seen.add(text); texts.push(text); }
  }
  return texts.slice(0, count).map((text, index) => ({ key: keyOf(index), title: `Note ${index}`, text }));
}

export const QUESTIONS = {
  same: TARGETS.map((row, index) => ({ question: row[1], key: keyOf(index) })),
  other: TARGETS.map((row, index) => ({ question: row[2], key: keyOf(index) })),
};
