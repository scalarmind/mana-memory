// Mana Memory: the requests of the settings page. The caller has checked the
// Host and the Origin header. Each request but the page itself and the
// exchange of a ticket needs the session of the page. The changes are the
// admin commands of the command line, so the page can do nothing more. The
// page can give a token and never gets one back: an answer says only whether
// one is set.
import { isContainer } from './export-folder.ts';
import { runAdminCommand, type AdminRequest, type ExportView } from './admin-commands.ts';
import { forgetJudgeToken, storeJudgeToken } from './judge.ts';
import { SETTINGS_HEADERS, SETTINGS_HTML } from './settings-page.ts';
import type { SettingsSessions } from './settings-sessions.ts';

const MAXIMUM_BODY_CHARACTERS = 8_192;

function json(status: number, body: object): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  });
}

async function fields(request: Request): Promise<Readonly<Record<string, unknown>>> {
  const text = await request.text();
  if (text.length > MAXIMUM_BODY_CHARACTERS) throw new Error('The request is too large.');
  const value = JSON.parse(text) as unknown;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('The request is not an object.');
  return value as Record<string, unknown>;
}

export async function answerSettings(input: {
  readonly request: Request;
  readonly stateDirectory: string;
  readonly sessions: SettingsSessions;
}): Promise<Response> {
  const { request, sessions, stateDirectory } = input;
  const path = new URL(request.url).pathname;
  if (path === '/settings') {
    return request.method === 'GET' ? new Response(SETTINGS_HTML, { headers: SETTINGS_HEADERS }) : json(405, { error: 'Method not allowed.' });
  }
  const action = `${request.method} ${path.slice('/settings/api/'.length)}`;
  if (action === 'POST session') {
    const { ticket } = await fields(request).catch(() => ({ ticket: undefined }));
    const session = typeof ticket === 'string' ? sessions.redeem(ticket) : null;
    return session === null ? json(401, { error: 'The link is used or too old.' }) : json(200, { session });
  }
  const session = /^Bearer ([A-Za-z0-9_-]{43})$/u.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!sessions.holds(session)) return json(401, { error: 'Open a new link.' });
  // Each answer is the whole state, so the page always draws one moment.
  const state = async (extra: object = {}): Promise<Response> => {
    const view: ExportView = await runAdminCommand(stateDirectory, { verb: 'export-status' });
    return json(200, {
      export: { inContainer: isContainer(), folder: view?.folder ?? null, status: view?.status ?? null },
      judge: await runAdminCommand(stateDirectory, { verb: 'judge-status' }), ...extra,
    });
  };
  const command = async (admin: AdminRequest): Promise<Response> => {
    await runAdminCommand(stateDirectory, admin);
    return state();
  };
  try {
    switch (action) {
      case 'GET state': return await state();
      case 'POST export/now': return await command({ verb: 'export-now' });
      case 'POST export/off': return await command({ verb: 'export-off' });
      case 'POST export/folder': {
        const { folder } = await fields(request);
        if (typeof folder !== 'string' || folder === '') return json(400, { error: 'Name a folder.' });
        return await command({ verb: 'export-folder', path: folder });
      }
      case 'POST judge/token': {
        const { token } = await fields(request);
        if (typeof token !== 'string') return json(400, { error: 'Give a token.' });
        await storeJudgeToken(stateDirectory, token);
        return await state({ judgeTest: await runAdminCommand(stateDirectory, { verb: 'judge-test' }) });
      }
      case 'POST judge/forget':
        await forgetJudgeToken(stateDirectory);
        return await state();
      case 'POST judge/on': return await command({ verb: 'judge-on' });
      case 'POST judge/off': return await command({ verb: 'judge-off' });
      case 'POST judge/test': return await state({ judgeTest: await runAdminCommand(stateDirectory, { verb: 'judge-test' }) });
      default: return json(404, { error: 'Not found.' });
    }
  } catch (error) {
    return json(400, { error: error instanceof Error ? error.message : 'The request failed.' });
  }
}
