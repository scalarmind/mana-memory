// Mana Memory as a macOS service: a per-user launchd agent runs `serve` on a
// loopback address, so one process owns the store and every agent connects
// over HTTP. The files, the launchctl runner, the home folder and the clock
// are inputs, so a test runs with fakes. The service never listens on an
// address other than this machine's loopback.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const SERVICE_LABEL = 'com.scalarmind.mana-memory';
const MARKER = '<!-- Written by mana service install';
const LOOPBACK_HOSTS = ['127.0.0.1', '::1', 'localhost'];

export type LaunchctlResult = { readonly code: number; readonly stdout: string; readonly stderr: string };

export type ServiceHost = {
  readonly platform: string;
  readonly home: string;
  readonly uid: number;
  readonly node: string;
  readonly now: () => Date;
  // The text of a file, or undefined when no file is at the path.
  readonly read: (path: string) => Promise<string | undefined>;
  readonly exists: (path: string) => Promise<boolean>;
  readonly write: (path: string, text: string) => Promise<void>;
  readonly remove: (path: string) => Promise<void>;
  readonly launchctl: (args: readonly string[]) => Promise<LaunchctlResult>;
};

export type ServicePlan = {
  readonly cli: string;
  readonly stateDirectory: string;
  readonly host: string;
  readonly port: number;
};

export function plistPath(home: string): string {
  return join(home, 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`);
}

export function assertLoopbackHost(host: string): string {
  if (!LOOPBACK_HOSTS.includes(host)) throw new Error(`The service listens on this machine only (127.0.0.1, ::1 or localhost), not on ${host}.`);
  return host;
}

export function assertPort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('The port must be a number from 1 to 65535.');
  return port;
}

export function serviceUrl(host: string, port: number): string {
  return `http://${host.includes(':') ? `[${host}]` : host}:${port}/mcp`;
}

function xml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

function unxml(value: string): string {
  return value.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&amp;', '&');
}

export function plistFor(plan: ServicePlan & { readonly node: string; readonly writtenAt: Date }): string {
  assertLoopbackHost(plan.host);
  assertPort(plan.port);
  const program = [plan.node, plan.cli, 'serve', '--state', plan.stateDirectory, '--host', plan.host, '--port', String(plan.port)];
  const log = join(plan.stateDirectory, 'serve.log');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    `${MARKER} at ${plan.writtenAt.toISOString()}. -->`,
    '<plist version="1.0">',
    '<dict>',
    `  <key>Label</key><string>${SERVICE_LABEL}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...program.map((arg) => `    <string>${xml(arg)}</string>`),
    '  </array>',
    '  <key>RunAtLoad</key><true/>',
    '  <key>KeepAlive</key><true/>',
    '  <key>ThrottleInterval</key><integer>10</integer>',
    `  <key>StandardOutPath</key><string>${xml(log)}</string>`,
    `  <key>StandardErrorPath</key><string>${xml(log)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

// Whether this command wrote the plist, by its label and by its marker or its
// command. A person can edit the values, and an editor can drop the comment,
// so nothing else decides: uninstall must stop an edited service too.
function isOurs(text: string): boolean {
  return new RegExp(`<key>Label</key>\\s*<string>${SERVICE_LABEL}</string>`, 'u').test(text)
    && (text.includes(MARKER) || /<string>serve<\/string>\s*<string>--state<\/string>/u.test(text));
}

function programOf(text: string): readonly string[] {
  const array = /<key>ProgramArguments<\/key>\s*<array>(.*?)<\/array>/su.exec(text)?.[1] ?? '';
  return [...array.matchAll(/<string>(.*?)<\/string>/gsu)].map((match) => unxml(match[1] as string));
}

type InstalledPlan = ServicePlan & { readonly node: string };

function portIn(text: string | undefined): number | undefined {
  return text !== undefined && /^[1-9]\d{0,4}$/u.test(text) && Number(text) <= 65_535 ? Number(text) : undefined;
}

// The plan of our plist. A value that install refuses fails here too, so no
// command prints or uses it.
function planOf(program: readonly string[]): InstalledPlan {
  const [node, cli, serve, state, stateDirectory, hostFlag, host, portFlag, port] = program;
  if (program.length !== 9 || serve !== 'serve' || state !== '--state' || hostFlag !== '--host' || portFlag !== '--port') {
    throw new Error('The command in the service file is not the one that mana service install writes.');
  }
  return {
    node: node as string, cli: cli as string, stateDirectory: stateDirectory as string,
    host: assertLoopbackHost(host as string), port: assertPort(portIn(port) ?? 0),
  };
}

// The options that make service install write this program again. A value
// that install refuses is left out, so its default replaces it.
function installOptions(program: readonly string[]): readonly string[] {
  const valueOf = (name: string): string | undefined => {
    const index = program.indexOf(name);
    return index === -1 ? undefined : program[index + 1];
  };
  const [state, host, port] = [valueOf('--state'), valueOf('--host'), portIn(valueOf('--port'))];
  return [
    ...(!state ? [] : ['--state', state]),
    ...(host === undefined || !LOOPBACK_HOSTS.includes(host) ? [] : ['--host', host]),
    ...(port === undefined ? [] : ['--port', String(port)]),
  ];
}

function target(host: ServiceHost): string {
  return `gui/${host.uid}/${SERVICE_LABEL}`;
}

function assertMac(host: ServiceHost): void {
  if (host.platform !== 'darwin') throw new Error('The service command runs launchd, which only macOS has. Run mana serve instead.');
}

// The text of our plist, or undefined when none is installed. A foreign file fails.
async function ours(host: ServiceHost): Promise<{ readonly path: string; readonly text: string | undefined }> {
  const path = plistPath(host.home);
  const text = await host.read(path);
  if (text !== undefined && !isOurs(text)) {
    throw new Error(`${path} exists and was not written by mana service install. Mana Memory leaves it as it is.`);
  }
  return { path, text };
}

export async function installService(host: ServiceHost, plan: ServicePlan): Promise<{ readonly path: string; readonly url: string }> {
  assertMac(host);
  const text = plistFor({ ...plan, node: host.node, writtenAt: host.now() });
  const { path } = await ours(host);
  await host.write(path, text);
  // A service of an earlier install stops first; bootstrap refuses a loaded label.
  await host.launchctl(['bootout', target(host)]);
  for (const args of [['bootstrap', `gui/${host.uid}`, path], ['kickstart', target(host)]]) {
    const ran = await host.launchctl(args);
    if (ran.code !== 0) throw new Error(`launchctl ${args[0]} failed (${ran.code}): ${ran.stderr.trim()}`);
  }
  return { path, url: serviceUrl(plan.host, plan.port) };
}

export async function uninstallService(host: ServiceHost): Promise<{ readonly removed: boolean }> {
  assertMac(host);
  const { path, text } = await ours(host);
  if (text === undefined) return { removed: false };
  const stopped = await host.launchctl(['bootout', target(host)]);
  if (stopped.code !== 0 && (await host.launchctl(['print', target(host)])).code === 0) {
    throw new Error(`launchctl bootout failed (${stopped.code}): ${stopped.stderr.trim()}`);
  }
  await host.remove(path);
  return { removed: true };
}

export type ServiceStatus = {
  readonly installed: boolean;
  readonly loaded: boolean;
  readonly running: boolean;
  readonly pid?: number;
  readonly plan?: ServicePlan;
  // What stops the service now or at its next start, and the options of the
  // service install that repairs it.
  readonly problem?: string;
  readonly repair?: readonly string[];
};

// The top-level `state` and `pid` lines of `launchctl print`.
export function parseLaunchctlPrint(text: string): { readonly running: boolean; readonly pid?: number } {
  const state = /^\tstate = (\S+)$/mu.exec(text)?.[1];
  const pid = /^\tpid = (\d+)$/mu.exec(text)?.[1];
  return { running: state === 'running', ...(pid === undefined ? {} : { pid: Number(pid) }) };
}

async function problemOf(host: ServiceHost, plan: InstalledPlan): Promise<string | undefined> {
  if (!await host.exists(plan.node)) return `The service starts with Node.js at ${plan.node}, which is no longer there. An upgrade of Node.js removes the old one.`;
  if (!await host.exists(plan.cli)) return `The service starts ${plan.cli}, which is no longer there.`;
  return undefined;
}

export async function serviceStatus(host: ServiceHost): Promise<ServiceStatus> {
  assertMac(host);
  const { path, text } = await ours(host);
  const printed = await host.launchctl(['print', target(host)]);
  const loaded = printed.code === 0;
  const seen = { installed: text !== undefined, loaded, ...(loaded ? parseLaunchctlPrint(printed.stdout) : { running: false }) };
  if (text === undefined) return seen;
  const program = programOf(text);
  let plan: InstalledPlan;
  try {
    plan = planOf(program);
  } catch (error) {
    return { ...seen, problem: `${path} was edited. ${(error as Error).message}`, repair: installOptions(program) };
  }
  const problem = await problemOf(host, plan);
  return { ...seen, plan, ...(problem === undefined ? {} : { problem, repair: installOptions(program) }) };
}

// The service of this store, when one is installed for it.
export async function serviceOf(host: ServiceHost, stateDirectory: string): Promise<ServicePlan | undefined> {
  if (host.platform !== 'darwin') return undefined;
  const text = await host.read(plistPath(host.home));
  if (text === undefined || !isOurs(text)) return undefined;
  let plan: InstalledPlan;
  try {
    plan = planOf(programOf(text));
  } catch (error) {
    throw new Error(`The service file was edited. ${(error as Error).message} Run service status for the command that repairs it.`);
  }
  return resolve(plan.stateDirectory) === resolve(stateDirectory) ? plan : undefined;
}

export function realServiceHost(): ServiceHost {
  return {
    platform: process.platform,
    home: homedir(),
    uid: process.getuid?.() ?? -1,
    node: process.execPath,
    now: () => new Date(),
    read: async (path) => {
      try {
        return await readFile(path, 'utf8');
      } catch (error) {
        if ((error as { code?: unknown }).code === 'ENOENT') return undefined;
        throw error;
      }
    },
    exists: (path) => access(path).then(() => true, () => false),
    // A new file beside the target, renamed over it: launchd reads a whole plist.
    write: async (path, text) => {
      await mkdir(dirname(path), { recursive: true });
      const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`;
      const handle = await open(temporary, 'wx', 0o644);
      try {
        await handle.writeFile(text, 'utf8');
      } finally {
        await handle.close();
      }
      await rename(temporary, path).catch(async (error: unknown) => {
        await unlink(temporary).catch(() => undefined);
        throw error;
      });
    },
    remove: (path) => unlink(path),
    launchctl: (args) => new Promise((done) => {
      execFile('/bin/launchctl', [...args], (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1;
        done({ code, stdout, stderr });
      });
    }),
  };
}
