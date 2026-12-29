#!/usr/bin/env node
// Mana Memory: the command line of the one-person edition.
import { realpathSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeMana } from './application.ts';
import { readRetrievalBounds } from './config/bounds.ts';
import { MEMORY_TYPES, modelNamed, runAdminCommand, type AdminRequest, type AdminResults, type ExportView, type MemoryType } from './local/admin-commands.ts';
import { requestAdminSocket } from './local/admin-socket.ts';
import { CONTAINER_EXPORT_HINT, settleExports } from './local/export-folder.ts';
import { lacksBoth, meaningIsAbsent, settleMeaning, wakeMeaning, type MeaningView } from './local/meaning.ts';
import { BUILT_IN_MODELS, findModel, getModel, GOOGLE, GRANITE, lacksMemory, machineMemory, megabytes, modelFolders, sizeOf } from './local/meaning-model.ts';
import { forgetJudgeToken, JUDGE_TOKEN_VARIABLE, SENT, storeJudgeToken, type JudgeView } from './local/judge.ts';
import { nodeFault } from './local/node-version.ts';
import { readAnswer, readHidden } from './local/prompt.ts';
import { agentName, newAgentToken, readAgents, tokenSha256, tokenVariable } from './local/agents.ts';
import {
  assertPort, installService, realServiceHost, serviceOf, serviceStatus, serviceUrl, uninstallService, type ServiceHost,
} from './local/service.ts';
import { backUpStore, copyStore, putStoreBack, restoreStore } from './local/store-copy.ts';
import { explainStoreFailure } from './local/store-version.ts';
import { connectCommands, connectHttpCommands, connectedPrompt, shellWord } from './mcp/connect-prompt.ts';
import { LOCAL_HTTP_PORT, publishedPort, startLocalHttpServer } from './mcp/local-http.ts';
import { startManaMcpServer } from './mcp/server.ts';
import { assertPrivateStateDirectory } from './storage/state-directory.ts';
import { LOCAL_PERSON } from './application.ts';


const USAGE = `Mana Memory: a memory store for your AI agents, on your machine.

Usage: mana <command> [options]
In these texts, mana is: node <your clone>/src/cli.ts
With Docker, it is: docker compose exec mana mana

  init                         Create the store.
  agent add <name>             Give an agent access; prints its token once
                               (--transport http|stdio; http when the service runs this store).
  agent list                   List the agents.
  agent remove <name>          Remove an agent's token.
  mcp --agent <name>           Serve MCP over stdio for one agent.
  serve [--host H] [--port P]  Serve MCP over HTTP at /mcp (default 127.0.0.1:${LOCAL_HTTP_PORT}).
  service install [--port P]   Run serve as a macOS launchd service, at login and after a crash.
  service uninstall            Stop the service and remove its launchd file.
  service status               Show whether the service runs, its pid and its port.
  remember --key K --text T    Store a statement under a key (--title, --type).
  search <query>               Search the store.
  memory list [--prefix P]     List the active records.
  export folder <path>         Keep your memories as files in <path>/Mana Memory.
  export now                   Write the export folder now.
  export status                Show the export folder and its last export.
  export off                   Stop the export; the files stay.
  judge token                  Give your TypeSafe token and turn judged search on (typed or piped, never shown).
  judge on | off | status      Turn judged search on or off, or show it.
  judge test                   Ask TypeSafe one fixed question to test the token.
  judge forget                 Delete the stored token and turn judged search off.
  meaning on | off | status    Turn search by meaning on or off, or show it.
  meaning get                  Fetch the model of the search by meaning, when it is not here or damaged.
  meaning use google | granite Change the model. Google's finds more; Granite is smaller and faster.
  settings                     Print a link to the settings page of the running server.
  prompt                       Print the prompt to paste into a connected agent.
  verify                       Check every event of the store's ledger.
  store copy                   Copy the store before an upgrade.
  store back                   Put that copy back, to go back to the earlier version.
  store backup <file>          Write the whole store as one file. Stop the server first.
  store restore <file>         Put that store in place; the store that is there moves aside.
                               (With Docker, docs/backup.md has the commands of these two.)

The store is in --state, or MANA_STATE, or ~/.mana-memory. An empty MANA_STATE counts as unset.`;

type Output = { readonly log: (line: string) => void; readonly error: (line: string) => void };

function optionValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  // An option follows, not a value. A note of Obsidian starts with a line of dashes, and that is a value.
  if (value === undefined || /^--[a-z]/u.test(value)) throw new Error(`The ${name} option needs a value.`);
  return value;
}

function portOf(args: readonly string[], environment: Readonly<Record<string, string | undefined>>): number {
  const portText = optionValue(args, '--port') ?? environment['MANA_PORT'];
  return assertPort(portText === undefined ? LOCAL_HTTP_PORT : Number(portText));
}

function required(args: readonly string[], name: string): string {
  const value = optionValue(args, name);
  if (value === undefined) throw new Error(`The ${name} option is required.`);
  return value;
}

// The words of the command, without the options and their values.
function words(args: readonly string[]): readonly string[] {
  const out: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (arg === '--yes') continue;
    if (arg.startsWith('--')) index += 1;
    else out.push(arg);
  }
  return out;
}

function firstLine(text: string): string {
  const line = text.split('\n').find((one) => /[\p{L}\p{N}]/u.test(one))?.trim() ?? '';
  return line.length <= 80 ? line : `${line.slice(0, 79).trimEnd()}…`;
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, (error: unknown) => (error as { code?: unknown }).code !== 'ENOENT');
}

// The path of this file, for the commands that start the stdio server.
const CLI_PATH = fileURLToPath(import.meta.url);

// The store folder the person named, or undefined for the default one. An
// empty MANA_STATE counts as unset, and an empty --state is refused:
// resolve('') is the current folder, and init would take it (#1125).
function stateOption(args: readonly string[], environment: Readonly<Record<string, string | undefined>>): string | undefined {
  const option = optionValue(args, '--state');
  if (option !== undefined && option.trim() === '') throw new Error('The --state option needs a folder.');
  const variable = environment['MANA_STATE'];
  return option ?? (variable === undefined || variable.trim() === '' ? undefined : variable);
}

export function stateDirectoryOf(args: readonly string[], environment: Readonly<Record<string, string | undefined>>): string {
  return resolve(stateOption(args, environment) ?? resolve(homedir(), '.mana-memory'));
}

// A store command goes to the running server when one answers on the admin
// socket, and else opens the store here. A store that another process holds
// without a socket fails with the name of that process.
async function storeCommand<R extends AdminRequest>(stateDirectory: string, request: R): Promise<AdminResults[R['verb']]> {
  const paths = await assertPrivateStateDirectory(stateDirectory);
  const answered = await requestAdminSocket(paths.root, request);
  if (answered !== undefined) return answered.result as AdminResults[R['verb']];
  try {
    return await runAdminCommand(stateDirectory, request);
  } finally {
    await settleExports();
    // A lone command gives a new memory its vector; a large rest waits for the server.
    await settleMeaning(request.verb === 'remember' || request.verb === 'meaning-on' || request.verb === 'meaning-use' ? 5_000 : 0);
  }
}

// A client ends stdin and then sends a signal, so a stop can be asked for more
// than once. It runs one time: a second close of the store returns at once, and
// the exit behind it would cut the first one and leave the lock file.
function once(action: () => void): () => void {
  let asked = false;
  return () => {
    if (asked) return;
    asked = true;
    action();
  };
}

// The export folder in a few lines, and whether its last export is good.
function showExport(view: ExportView, output: Output, inContainer: boolean): number {
  if (view === null) {
    output.log(`No export folder is set. ${inContainer ? CONTAINER_EXPORT_HINT : 'Next: mana export folder <path>'}`);
    return 0;
  }
  output.log(`folder: ${view.folder}`);
  const { status } = view;
  if (status !== null && status.at !== '') {
    output.log(`last export: ${status.at}`);
    output.log(`memories: ${status.memories}`);
    if (status.restricted > 0) output.log(`not exported (restricted): ${status.restricted}`);
    if (status.keptCount > 0) output.log(`files left as they are: ${status.keptCount}`);
    for (const kept of status.kept) output.log(`  ${kept.path} (${kept.reason === 'edited' ? 'you changed it' : 'a file of yours has this name; rename it'})`);
  }
  if (status?.problem === undefined) return 0;
  output.error(`problem: ${status.problem}`);
  return 1;
}

const absentLine = (): string => `Search finds words only: the model of the search by meaning is not here (${megabytes(sizeOf(lacksMemory(GOOGLE, machineMemory()) === undefined ? GOOGLE : GRANITE))} MB, one time, from huggingface.co). Next: mana meaning get`;

function showMeaning(view: MeaningView, output: Output): number {
  output.log(`search by meaning: ${view.state !== 'no-model' ? view.state : view.problem === undefined ? 'off, the model is not here. Next: mana meaning get' : 'off'}`);
  if (view.model !== null) {
    output.log(`model: ${view.name === undefined ? '' : `${BUILT_IN_MODELS[view.name].title}, `}${view.model}`);
    output.log(`memories ready: ${view.ready} of ${view.memories}`);
    if (view.unread !== undefined) output.log(`not read by the model, found by their words: ${view.unread}. To try them again now: mana meaning on`);
    if (view.next !== undefined) {
      output.log(`changing to: ${BUILT_IN_MODELS[view.next.name].title}`);
      output.log(`memories read again: ${view.next.ready} of ${view.memories}. Until all are read, the search uses the model above.`);
      if (view.next.problem !== undefined) output.log(`the change waits: ${view.next.problem} It goes on by itself.`);
    } else if (view.why !== undefined) output.log(`${view.why} Mana Memory uses Granite. To try again: mana meaning use google`);
    else if (view.name === 'granite') output.log('The model of Google finds more, and it is larger and slower. To change: mana meaning use google');
  }
  if (view.problem === undefined) return 0;
  output.error(`problem: ${view.problem}`);
  return 1;
}

function showJudge(view: JudgeView, output: Output): number {
  output.log(`judged search: ${view.on ? 'on' : 'off'}`);
  output.log(`token: ${view.token}${view.source === 'environment' ? ` (${JUDGE_TOKEN_VARIABLE})` : ''}`);
  if (view.problem === undefined) return 0;
  output.error(`problem: ${view.problem}`);
  return 1;
}

export async function main(
  args: readonly string[],
  environment: Readonly<Record<string, string | undefined>> = process.env,
  output: Output = { log: (line) => console.log(line), error: (line) => console.error(line) },
  service: ServiceHost = realServiceHost(),
  nodeVersion: string = process.versions.node,
): Promise<number> {
  const [command, sub, name] = words(args);
  if (command === undefined || command === 'help' || args.includes('--help')) {
    output.log(USAGE);
    return command === undefined ? 2 : 0;
  }
  const fault = nodeFault(nodeVersion);
  if (fault !== undefined) {
    output.error(fault);
    return 1;
  }
  let stateDirectory: string | undefined;
  try {
    stateDirectory = stateDirectoryOf(args, environment);
    if (command === 'init') {
      const paths = await initializeMana(stateDirectory);
      output.log(`Mana Memory store ready at ${paths.root}.`);
      output.log('Next: mana agent add <name>');
      return 0;
    }
    if (command === 'agent' && sub === 'add' && name !== undefined) {
      const held = agentName(name);
      // The token stays in this process; the store keeps only its hash.
      const token = newAgentToken();
      const transport = optionValue(args, '--transport');
      if (transport !== undefined && transport !== 'http' && transport !== 'stdio') throw new Error('The --transport option is http or stdio.');
      const running = transport === 'stdio' ? undefined : await serviceOf(service, stateDirectory);
      // Every input is checked before the store changes: a failure after the
      // write would leave an agent whose token nobody saw.
      // In a container, the agent runs on the machine and reaches the
      // published port; a stdio command would name a path inside the image.
      const url = running !== undefined ? serviceUrl(running.host, running.port)
        : environment['MANA_IN_CONTAINER'] === '1' ? serviceUrl('127.0.0.1', publishedPort(environment))
        : transport === 'http' ? serviceUrl('127.0.0.1', portOf(args, environment)) : undefined;
      const paths = await assertPrivateStateDirectory(stateDirectory);
      const absent = await meaningIsAbsent(paths.root, environment).catch(() => false);
      await storeCommand(stateDirectory, { verb: 'agent-add', name: held, tokenSha256: tokenSha256(token) });
      output.log(`Agent ${held} added.`);
      if (absent) output.log(absentLine());
      if (url !== undefined) {
        output.log('Token (shown once), as the line for your shell profile:');
        output.log(`  export ${tokenVariable(held)}=${token}`);
        output.log('');
        output.log(`Connect it over HTTP to ${url}, from a shell that has the line above:`);
        for (const line of connectHttpCommands({ url, agent: held })) output.log(`  ${line}`);
        output.log('');
        output.log('Then paste this into the agent (mana prompt prints it again):');
        output.log(connectedPrompt());
        return 0;
      }
      output.log(`Token (shown once): ${token}`);
      output.log('');
      output.log('Connect it over stdio (no token needed):');
      const named = stateOption(args, environment) === undefined ? {} : { stateDirectory };
      for (const line of connectCommands({ cli: CLI_PATH, agent: held, ...named })) output.log(`  ${line}`);
      output.log('Or over HTTP, for several sessions at once: run mana service install, then add an agent with --transport http.');
      output.log('');
      output.log('Then paste this into the agent (mana prompt prints it again):');
      output.log(connectedPrompt());
      return 0;
    }
    if (command === 'agent' && sub === 'list') {
      const paths = await assertPrivateStateDirectory(stateDirectory);
      for (const agent of await readAgents(paths.root)) output.log(`${agent.name}\t${agent.grantId}\t${agent.createdAt}`);
      return 0;
    }
    if (command === 'agent' && sub === 'remove' && name !== undefined) {
      await storeCommand(stateDirectory, { verb: 'agent-remove', name });
      output.log(`Agent ${name} removed. Its grant is revoked and its token no longer opens the store.`);
      return 0;
    }
    if (command === 'mcp') {
      const paths = await assertPrivateStateDirectory(stateDirectory);
      const held = agentName(required(args, '--agent'));
      const agent = (await readAgents(paths.root)).find((entry) => entry.name === held);
      if (agent === undefined) throw new Error(`No agent is named ${held}. Run: mana agent add ${held}`);
      const handle = startManaMcpServer({
        stateDirectory, grantId: agent.grantId, principalId: LOCAL_PERSON, actingAgent: agent.actingAgent,
      }, { bounds: readRetrievalBounds(environment) });
      // A stdio process is one session: its model starts with it.
      void wakeMeaning(paths.root).catch(() => undefined);
      // The session ends with its client, also with one that crashed. Else this
      // process would hold the store, and no later session could open it.
      const stop = once(() => {
        setTimeout(() => process.exit(1), 10_000).unref();
        void settleExports().then(async () => settleMeaning()).then(async () => handle.close())
          .then(() => process.exit(0), () => process.exit(1));
      });
      process.stdin.once('end', stop);
      // `on`, not `once`: without a listener, a second signal ends the process at once.
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      return 0;
    }
    if (command === 'serve') {
      // A container starts with an empty volume: its first start makes the store.
      if (environment['MANA_IN_CONTAINER'] === '1' && !await exists(stateDirectory)) await initializeMana(stateDirectory);
      const port = portOf(args, environment);
      const host = optionValue(args, '--host') ?? environment['MANA_HOST'] ?? '127.0.0.1';
      const handle = await startLocalHttpServer({ stateDirectory, host, port, bounds: readRetrievalBounds(environment) });
      const stop = once(() => { void handle.close().then(() => process.exit(0)); });
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      output.log(`Mana Memory MCP is listening on ${host}:${handle.port}/mcp.`);
      return 0;
    }
    if (command === 'service' && sub === 'install') {
      const paths = await assertPrivateStateDirectory(stateDirectory);
      const host = optionValue(args, '--host') ?? environment['MANA_HOST'] ?? '127.0.0.1';
      const installed = await installService(service, { cli: CLI_PATH, stateDirectory, host, port: portOf(args, environment) });
      output.log(`Mana Memory runs as a service at ${installed.url}, now and at each login (${installed.path}).`);
      output.log(`Its log is ${resolve(paths.root, 'serve.log')}. Next: mana agent add <name>`);
      return 0;
    }
    if (command === 'service' && sub === 'uninstall') {
      const removed = await uninstallService(service);
      output.log(removed.removed ? 'The Mana Memory service is stopped and removed.' : 'No Mana Memory service is installed.');
      return 0;
    }
    if (command === 'service' && sub === 'status') {
      const status = await serviceStatus(service);
      output.log(`installed: ${status.installed ? 'yes' : 'no'}`);
      output.log(`loaded: ${status.loaded ? 'yes' : 'no'}`);
      output.log(`running: ${status.running ? 'yes' : 'no'}`);
      if (status.pid !== undefined) output.log(`pid: ${status.pid}`);
      if (status.plan !== undefined) {
        output.log(`port: ${status.plan.port}`);
        output.log(`url: ${serviceUrl(status.plan.host, status.plan.port)}`);
        output.log(`store: ${status.plan.stateDirectory}`);
      }
      if (status.problem !== undefined) {
        output.log(`problem: ${status.problem}`);
        output.log(`repair: ${['node', CLI_PATH, 'service', 'install', ...(status.repair ?? [])].map(shellWord).join(' ')}`);
      }
      return status.running && status.problem === undefined ? 0 : 1;
    }
    if (command === 'remember') {
      const memoryKey = required(args, '--key');
      const text = required(args, '--text');
      const memoryType = (optionValue(args, '--type') ?? 'case') as MemoryType;
      if (!MEMORY_TYPES.includes(memoryType)) throw new Error(`The --type option is one of ${MEMORY_TYPES.join(', ')}.`);
      // Without a title, the first line of the text names the record in lists and files.
      const title = optionValue(args, '--title') ?? firstLine(text);
      const stored = await storeCommand(stateDirectory, {
        verb: 'remember', memoryType, text, memoryKey, ...(title === '' ? {} : { title }),
      });
      output.log(JSON.stringify(stored, null, 2));
      return 0;
    }
    if (command === 'search' && sub !== undefined) {
      const query = words(args).slice(1).join(' ');
      const { results, judgment, late } = await storeCommand(stateDirectory, { verb: 'search', query });
      output.log(JSON.stringify(results, null, 2));
      // Beside the results, so a program still reads one JSON list.
      output.error(judgment);
      if (late !== undefined) output.error(late);
      return 0;
    }
    if (command === 'memory' && sub === 'list') {
      const prefix = optionValue(args, '--prefix');
      const memories = await storeCommand(stateDirectory, { verb: 'memory-list', ...(prefix === undefined ? {} : { prefix }) });
      for (const memory of memories) output.log(`${memory.memoryKey ?? '-'}\t${memory.title ?? ''}`);
      return 0;
    }
    if (command === 'export') {
      const inContainer = environment['MANA_IN_CONTAINER'] === '1';
      if (sub === 'folder' && name !== undefined) {
        // The shell of the person resolves the path, not the running server.
        return showExport(await storeCommand(stateDirectory, { verb: 'export-folder', path: name.startsWith('~') ? name : resolve(name) }), output, inContainer);
      }
      if (sub === 'now' || sub === 'status' || sub === 'off') {
        const view = await storeCommand(stateDirectory, { verb: `export-${sub}` });
        if (sub === 'off' && view === null) {
          output.log('The export is off. Its files stay in the folder.');
          return 0;
        }
        return showExport(view, output, inContainer);
      }
    }
    if (command === 'judge') {
      if (sub === 'token') {
        output.log(SENT);
        await storeJudgeToken(stateDirectory, await readHidden('TypeSafe token (not shown, Ctrl-C to stop): '));
        output.log((await storeCommand(stateDirectory, { verb: 'judge-test' })).line);
        return showJudge(await storeCommand(stateDirectory, { verb: 'judge-status' }), output);
      }
      if (sub === 'forget') {
        await forgetJudgeToken(stateDirectory, environment);
        output.log(`The stored token is deleted.${(environment[JUDGE_TOKEN_VARIABLE] ?? '') === '' ? '' : ` ${JUDGE_TOKEN_VARIABLE} still holds one.`}`);
        return 0;
      }
      if (sub === 'on') {
        output.log(SENT);
        if (!args.includes('--yes') && await readAnswer('Turn on judged search? Type yes: ') !== 'yes') {
          output.log('Judged search stays as it was. Without a terminal, add --yes.');
          return 1;
        }
        const view = await storeCommand(stateDirectory, { verb: 'judge-on' });
        output.log((await storeCommand(stateDirectory, { verb: 'judge-test' })).line);
        return showJudge(view, output);
      }
      if (sub === 'off' || sub === 'status') return showJudge(await storeCommand(stateDirectory, { verb: `judge-${sub}` }), output);
      if (sub === 'test') {
        const tested = await storeCommand(stateDirectory, { verb: 'judge-test' });
        output.log(tested.line);
        return tested.works ? 0 : 1;
      }
    }
    if (command === 'meaning') {
      if (sub === 'get' || (sub === 'use' && name !== undefined)) {
        const named = sub === 'use' ? modelNamed(name as string) : undefined;
        const { root } = await assertPrivateStateDirectory(stateDirectory);
        const lacks = lacksMemory(GOOGLE, machineMemory());
        if (named !== undefined && (environment['MANA_MODEL_PROVIDER']?.trim() ?? '') !== '') throw new Error('MANA_MODEL_PROVIDER names the model of this store. Remove it first.');
        const now = await storeCommand(stateDirectory, { verb: 'meaning-status' });
        const wanted = named ?? now.wanted ?? (lacks === undefined ? 'google' : 'granite');
        if (named === undefined && wanted === 'granite' && lacks !== undefined) output.log(`${lacks} Mana Memory takes Granite.`);
        const model = BUILT_IN_MODELS[wanted];
        // Before the download, not after it.
        const small = lacksMemory(model, machineMemory()) ?? (named !== undefined && now.name !== undefined && now.name !== named && now.ready > 0 ? lacksBoth(named) : undefined);
        if (small !== undefined) throw new Error(`${small} Nothing was changed.${named === undefined ? ' The words search alone.' : ''}`);
        const { folder, damaged } = await findModel(root, true, model.files, modelFolders(root, model));
        if (folder === undefined) {
          if (damaged !== undefined) output.log(`The model file ${damaged} is damaged. It is replaced.`);
          await getModel(root, model, (line) => output.log(line));
        }
        return showMeaning(await storeCommand(stateDirectory, named === undefined ? { verb: 'meaning-on' } : { verb: 'meaning-use', model: named }), output);
      }
      if (sub === 'on' || sub === 'off') return showMeaning(await storeCommand(stateDirectory, { verb: `meaning-${sub}` }), output);
      if (sub === undefined || sub === 'status') return showMeaning(await storeCommand(stateDirectory, { verb: 'meaning-status' }), output);
    }
    if (command === 'settings') {
      const { url } = await storeCommand(stateDirectory, { verb: 'settings-link' });
      output.log(url);
      output.log('The link opens one time, in the next 5 minutes.');
      return 0;
    }
    if (command === 'verify') {
      const walked = await storeCommand(stateDirectory, { verb: 'verify' });
      if (walked.ok) {
        output.log(`The ledger is intact: ${walked.events} events.`);
        return 0;
      }
      output.error(`The ledger is broken at event ${walked.brokenAt} (${walked.rule}).`);
      return 1;
    }
    // The command that takes the access of an agent that came back with a store.
    // In a container, the person runs commands from the machine.
    const state = stateOption(args, environment) === undefined ? [] : ['--state', stateDirectory];
    const removeCommand = (agent: string): string => (environment['MANA_IN_CONTAINER'] === '1'
      ? ['docker', 'compose', 'exec', 'mana', 'mana', 'agent', 'remove', agent]
      : ['node', CLI_PATH, 'agent', 'remove', agent, ...state]).map(shellWord).join(' ');
    // After the way back an earlier version runs it. Before 0.4.0 its container has no
    // "mana", and its server keeps every command out: so with the server stopped.
    const removeInEarlier = (agent: string): string => (environment['MANA_IN_CONTAINER'] === '1'
      ? `docker compose stop && docker compose run --rm mana agent remove ${shellWord(agent)} && docker compose up -d`
      : removeCommand(agent));
    if (command === 'store' && (sub === 'copy' || sub === 'back')) {
      const { ok, lines } = await (sub === 'copy' ? copyStore(stateDirectory) : putStoreBack(stateDirectory, removeInEarlier));
      for (const line of lines) (ok ? output.log : output.error)(line);
      return ok ? 0 : 1;
    }
    if (command === 'store' && (sub === 'backup' || sub === 'restore')) {
      try {
        if (words(args).length > 3) throw new Error('Name one file. A name with a space needs quotes.');
        if (name === undefined && (sub === 'backup' ? process.stdout : process.stdin).isTTY) throw new Error(`Name a file: mana store ${sub} <file>`);
        if (sub === 'restore') {
          for (const line of await restoreStore(stateDirectory, removeCommand, name)) output.log(line);
          return 0;
        }
        // A file in the container of "docker compose run --rm" goes away with it.
        if (name !== undefined && environment['MANA_IN_CONTAINER'] === '1') throw new Error('The file would stay in the container. docs/backup.md has the commands for Docker.');
        const path = await backUpStore(stateDirectory, name);
        // Standard output can be the backup, so every word goes to the other one.
        output.error(path === undefined ? 'The whole store is written.' : `The backup is complete: ${path}`);
        return 0;
      } catch (failure) {
        output.error(sub === 'restore' ? 'Nothing was put back. The store is as it was.'
          : `No backup was made. ${name === undefined ? 'Do not keep the file of this command.' : 'An earlier file with this name is as it was.'}`);
        // A machine that has no store yet is a good place for a restore, so the reason is not that.
        if (sub === 'restore' && !await exists(stateDirectory)) {
          output.error(failure instanceof Error ? failure.message : 'The restore failed with an unknown error.');
          return 1;
        }
        throw failure;
      }
    }
    if (command === 'prompt') {
      output.log(connectedPrompt());
      return 0;
    }
    output.error(USAGE);
    return 2;
  } catch (failure) {
    if (stateDirectory !== undefined && !await exists(stateDirectory)) {
      output.error(`There is no Mana Memory store at ${stateDirectory}. Run: mana init`);
      return 1;
    }
    const error = await explainStoreFailure(stateDirectory, failure);
    output.error(error instanceof Error ? error.message : 'Mana Memory failed with an unknown error.');
    return 1;
  }
}

// A link to this file, such as the `mana` of the container, runs it too.
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  process.exitCode = await main(process.argv.slice(2));
}
