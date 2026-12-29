// Mana Memory: the store commands of the command line. The command line runs
// a command here directly, or sends it over the admin socket to the running
// server, which runs it here too. The socket reaches only these commands with
// these fields, so it reaches no write that the command line cannot make
// directly. An unknown command or field is refused.
import {
  chooseMeaningMana, meaningMana,
  exportMemoriesMana, grantLocalAgentMana, listMemoriesMana, rememberInteractionMana, revokeLocalAgentMana, searchMana, verifyLedgerMana,
} from '../application.ts';
import { sha256Hex } from '../knowledge/artifact-identity.ts';
import { assertPrivateStateDirectory } from '../storage/state-directory.ts';
import type { SearchJudgment } from '../search/judged.ts';
import { exportFolderOf, readExportStatus, setExportFolder, treeShown, type ExportStatus } from './export-folder.ts';
import type { MeaningView } from './meaning.ts';
import type { ModelName } from './meaning-model.ts';
import { judgeView, judgmentLine, localJudge, switchJudge, testJudge, type JudgeView } from './judge.ts';
import { actingAgentOf, agentName, readAgents, tokenVariable, writeAgents } from './agents.ts';

export const MEMORY_TYPES = ['event', 'preference', 'entity_state', 'case'] as const;
export type MemoryType = typeof MEMORY_TYPES[number];

export type AdminRequest =
  | { readonly verb: 'agent-add'; readonly name: string; readonly tokenSha256: string }
  | { readonly verb: 'agent-remove'; readonly name: string }
  | { readonly verb: 'remember'; readonly memoryKey: string; readonly text: string; readonly memoryType: MemoryType; readonly title?: string }
  | { readonly verb: 'search'; readonly query: string }
  | { readonly verb: 'memory-list'; readonly prefix?: string }
  | { readonly verb: 'verify' }
  | { readonly verb: 'export-folder'; readonly path: string }
  | { readonly verb: 'export-off' }
  | { readonly verb: 'export-now' }
  | { readonly verb: 'export-status' }
  | { readonly verb: 'settings-link' }
  | { readonly verb: 'judge-status' }
  | { readonly verb: 'judge-on' }
  | { readonly verb: 'judge-off' }
  | { readonly verb: 'judge-test' }
  | { readonly verb: 'meaning-status' }
  | { readonly verb: 'meaning-on' }
  | { readonly verb: 'meaning-off' }
  | { readonly verb: 'meaning-use'; readonly model: string };

// The export folder with its last export, or null when none is set.
export type ExportView = { readonly folder: string; readonly status: ExportStatus | null } | null;

export type AdminResults = {
  readonly 'agent-add': { readonly name: string; readonly grantId: string };
  readonly 'agent-remove': { readonly name: string };
  readonly remember: { readonly artifactId: string; readonly outcome: string; readonly memoryKey: string };
  readonly search: {
    readonly results: readonly { readonly artifactId: string; readonly title: string | null; readonly excerpt: string }[];
    // Which order the results are in.
    readonly judgment: string;
    // Why the words decided alone, when the model was not ready in time.
    readonly late?: string;
  };
  readonly 'memory-list': readonly { readonly memoryKey: string | null; readonly title: string | null }[];
  readonly verify: { readonly ok: true; readonly events: number } | { readonly ok: false; readonly brokenAt: string; readonly rule: string };
  readonly 'export-folder': ExportView;
  readonly 'export-off': ExportView;
  readonly 'export-now': ExportView;
  readonly 'export-status': ExportView;
  readonly 'settings-link': { readonly url: string };
  readonly 'judge-status': JudgeView;
  readonly 'judge-on': JudgeView;
  readonly 'judge-off': JudgeView;
  readonly 'judge-test': { readonly works: boolean; readonly line: string };
  readonly 'meaning-status': MeaningView;
  readonly 'meaning-on': MeaningView;
  readonly 'meaning-off': MeaningView;
  readonly 'meaning-use': MeaningView;
};

const LIST_PAGE = 100;
const FIELDS: Readonly<Record<AdminRequest['verb'], { readonly required: readonly string[]; readonly optional: readonly string[] }>> = {
  'agent-add': { required: ['name', 'tokenSha256'], optional: [] },
  'agent-remove': { required: ['name'], optional: [] },
  remember: { required: ['memoryKey', 'text', 'memoryType'], optional: ['title'] },
  search: { required: ['query'], optional: [] },
  'memory-list': { required: [], optional: ['prefix'] },
  verify: { required: [], optional: [] },
  'export-folder': { required: ['path'], optional: [] },
  'export-off': { required: [], optional: [] },
  'export-now': { required: [], optional: [] },
  'export-status': { required: [], optional: [] },
  'settings-link': { required: [], optional: [] },
  'judge-status': { required: [], optional: [] },
  'judge-on': { required: [], optional: [] },
  'judge-off': { required: [], optional: [] },
  'judge-test': { required: [], optional: [] },
  'meaning-status': { required: [], optional: [] },
  'meaning-on': { required: [], optional: [] },
  'meaning-off': { required: [], optional: [] },
  'meaning-use': { required: ['model'], optional: [] },
};

// The request a socket carries, checked field by field.
export function parseAdminRequest(value: unknown): AdminRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('The admin request is not an object.');
  const held = value as Record<string, unknown>;
  const verb = held['verb'];
  if (typeof verb !== 'string' || !Object.hasOwn(FIELDS, verb)) throw new Error('The admin request names no known command.');
  const fields = FIELDS[verb as AdminRequest['verb']];
  for (const key of Object.keys(held)) {
    if (key !== 'verb' && !fields.required.includes(key) && !fields.optional.includes(key)) {
      throw new Error(`The admin command ${verb} takes no field ${key}.`);
    }
    if (key !== 'verb' && (typeof held[key] !== 'string' || held[key] === '')) throw new Error(`The field ${key} is not a text.`);
  }
  for (const key of fields.required) if (!(key in held)) throw new Error(`The admin command ${verb} needs the field ${key}.`);
  if (verb === 'agent-add' && !/^[0-9a-f]{64}$/u.test(held['tokenSha256'] as string)) throw new Error('The token hash is not valid.');
  if (verb === 'remember' && !MEMORY_TYPES.includes(held['memoryType'] as MemoryType)) {
    throw new Error(`The memory type is one of ${MEMORY_TYPES.join(', ')}.`);
  }
  return held as AdminRequest;
}

export function modelNamed(value: string): ModelName {
  if (value !== 'google' && value !== 'granite') throw new Error('The model is google or granite.');
  return value;
}

async function exportView(stateRoot: string): Promise<ExportView> {
  const folder = await exportFolderOf(stateRoot);
  if (folder === null) return null;
  const status = await readExportStatus(stateRoot);
  const tree = treeShown(folder);
  return { folder: tree, status: status?.folder === tree ? status : null };
}

async function run(stateDirectory: string, request: AdminRequest): Promise<AdminResults[AdminRequest['verb']]> {
  switch (request.verb) {
    case 'agent-add': {
      const paths = await assertPrivateStateDirectory(stateDirectory);
      const agents = await readAgents(paths.root);
      const name = agentName(request.name);
      if (agents.some((agent) => agent.name === name)) throw new Error(`The agent ${name} exists. Remove it first to issue a new token.`);
      // A shared variable would let a second export replace the first agent's token.
      const clash = agents.find((agent) => tokenVariable(agent.name) === tokenVariable(name));
      if (clash !== undefined) throw new Error(`The agent ${clash.name} already uses the token variable ${tokenVariable(name)}. Choose another name.`);
      const actingAgent = actingAgentOf(name);
      const grant = await grantLocalAgentMana({ stateDirectory, actingAgent });
      await writeAgents(paths.root, [...agents, {
        name, actingAgent, grantId: grant.grantId, tokenSha256: request.tokenSha256, createdAt: new Date().toISOString(),
      }]);
      // The first session of a new store finds its model chosen. A store that cannot choose now does it later.
      await chooseMeaningMana(stateDirectory).catch(() => undefined);
      return { name, grantId: grant.grantId };
    }
    case 'agent-remove': {
      const paths = await assertPrivateStateDirectory(stateDirectory);
      const agents = await readAgents(paths.root);
      const removed = agents.find((agent) => agent.name === request.name);
      if (removed === undefined) throw new Error(`No agent is named ${request.name}.`);
      // The grant goes first: when the token write fails after it, the token
      // reaches a revoked grant and opens nothing.
      await revokeLocalAgentMana({ stateDirectory, grantId: removed.grantId });
      await writeAgents(paths.root, agents.filter((agent) => agent !== removed));
      return { name: removed.name };
    }
    case 'remember': {
      const { memoryKey, text, memoryType, title } = request;
      const stored = await rememberInteractionMana({
        stateDirectory, memoryType, text, memoryKey,
        interactionId: `cli-${sha256Hex(`${memoryKey}\n${text}`).slice(0, 24)}`,
        ...(title === undefined ? {} : { title }),
      });
      return { artifactId: stored.artifactId, outcome: stored.outcome, memoryKey };
    }
    case 'search': {
      let judgment: SearchJudgment | undefined;
      let late: string | undefined;
      const judge = await localJudge(stateDirectory);
      const found = await searchMana({ stateDirectory, query: request.query, judge, onJudgment: (held) => { judgment = held; }, onWordsAlone: (why) => { late = `searched by words alone: ${why}`; }, onUnread: (line) => { late = line; } });
      return {
        results: found.slice(0, 10).map((result) => ({ artifactId: result.artifactId, title: result.title, excerpt: result.excerpt })),
        judgment: judge === undefined ? judgmentLine(undefined) : found.length === 0 ? 'not judged: no result' : judgmentLine(judgment),
        ...(late === undefined ? {} : { late }),
      };
    }
    case 'judge-on':
    case 'judge-off':
      await switchJudge(stateDirectory, request.verb === 'judge-on');
      return judgeView(stateDirectory);
    case 'judge-status':
      return judgeView(stateDirectory);
    case 'judge-test':
      return testJudge(stateDirectory);
    case 'meaning-status':
      return meaningMana({ stateDirectory });
    case 'meaning-on':
    case 'meaning-off':
      return meaningMana({ stateDirectory, on: request.verb === 'meaning-on' });
    case 'meaning-use':
      return meaningMana({ stateDirectory, use: modelNamed(request.model) });
    case 'memory-list': {
      const prefix = request.prefix;
      const listed: { readonly memoryKey: string | null; readonly title: string | null }[] = [];
      let after: string | undefined;
      // One page holds 100. A list that ends there reads as lost memories.
      for (;;) {
        const page = await listMemoriesMana({
          stateDirectory, state: 'active', limit: LIST_PAGE,
          ...(prefix === undefined ? {} : { memoryKeyPrefix: prefix }), ...(after === undefined ? {} : { after }),
        });
        listed.push(...page.map((memory) => ({ memoryKey: memory.memoryKey ?? null, title: memory.title ?? null })));
        after = page.at(-1)?.artifactId;
        if (page.length < LIST_PAGE) return listed;
      }
    }
    case 'verify': {
      const walked = await verifyLedgerMana({ stateDirectory });
      return walked.ok ? { ok: true, events: walked.events } : { ok: false, brokenAt: walked.brokenAt.toString(), rule: walked.rule };
    }
    // The running server answers this one before it comes here.
    case 'settings-link':
      throw new Error('The settings page needs the running server. Run mana serve, or mana service install.');
    case 'export-folder':
    case 'export-off':
    case 'export-now':
    case 'export-status': {
      const { root } = await assertPrivateStateDirectory(stateDirectory);
      if (request.verb === 'export-folder') await setExportFolder(root, request.path);
      if (request.verb === 'export-off') await setExportFolder(root, null);
      if (request.verb === 'export-folder' || request.verb === 'export-now') await exportMemoriesMana({ stateDirectory });
      return exportView(root);
    }
  }
}

export async function runAdminCommand<R extends AdminRequest>(stateDirectory: string, request: R): Promise<AdminResults[R['verb']]> {
  return run(stateDirectory, request) as Promise<AdminResults[R['verb']]>;
}
