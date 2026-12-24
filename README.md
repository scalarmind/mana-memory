<p align="center">
  <img src="assets/mana-mark.webp" width="96" height="96" alt="Mana">
</p>

<h1 align="center">Mana Memory</h1>

<p align="center">
  <strong>A self-hosted memory for your AI agents.</strong><br>
  Your agents remember what you told them. Your data stays on your machine.
</p>

<p align="center">
  <a href="#new-in-040">New</a> ·
  <a href="#start-in-two-minutes">Start</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#mana-memory-and-hosted-mana">Compare</a> ·
  <a href="#limits">Limits</a> ·
  <a href="https://mana.scalarmind.com">Hosted Mana</a>
</p>

---

Each new agent session starts with no memory.
You explain the same decisions, conventions, and facts again and again.
Mana Memory gives Claude Code, Codex, and any other MCP client one durable memory that they share.

- **Remember once, use in every session.** A record that one agent stores, the next agent finds.
- **Records that you can trust.** Each record has a stable key, its revisions, and its provenance. A correction keeps the prior version.
- **Access for each agent.** Each agent holds its own grant and token. When you remove an agent, its token opens nothing.
- **Private by design.** Mana Memory runs on your machine and sends no telemetry. It makes no network request unless you turn on [judged search](#judged-search).
- **Small to run.** One Node.js process and one folder. You need no database server.

## New in 0.4.0

- **Your memories as files.** Name a folder, and each memory is a Markdown file there. [More](#your-memories-as-files)
- **A settings page.** `mana settings` prints a link. Choose the folder and give your token there.
- **Better search.** A question finds the other forms of a word, French and English, and the key; rare words count more. On our test set of 2,000 notes, the right one is in the first five for 44% of the questions, not 27%.
- **Judged search.** With your own TypeSafe token, the jev model puts the most relevant memory first. [More](#judged-search)
- **Install in two commands** with Docker, and it starts again after a crash or a restart. [More](#with-docker)

<p align="center">
  <img src="assets/new-in-0.4.0.webp" width="820" alt="The settings page with the export folder and judged search, beside a memory as a Markdown file">
</p>

## How it works

```mermaid
flowchart LR
  A["Claude Code"] -- "MCP over stdio" --> M
  B["Codex or any MCP client"] -- "MCP over HTTP, bearer token<br/>127.0.0.1:8765" --> M
  M["Mana Memory<br/>one grant for each agent<br/>authorization in each query"] --> S[("Store folder<br/>~/.mana-memory")]
```

Your agents call Mana Memory through MCP (Model Context Protocol).
Mana Memory applies the authorization of the agent in the search query itself, before it reads a record.
The store is an embedded PostgreSQL ([PGlite](https://pglite.dev)) and a folder of files on your disk.

## Start in two minutes

### With one prompt

Paste this into Claude Code, Codex, or any agent that can run commands on your machine:

```text
Install Mana Memory on this machine and connect yourself to it.
Mana Memory is a self-hosted memory for AI agents: https://github.com/mathieubrglt/mana-memory
1. Check that Node.js 26 or later is installed (node -v). If it is not, stop and tell me.
2. Clone the repository into ~/mana-memory, or pull it when it is there. Run npm ci --omit=dev in that folder.
3. Run: node ~/mana-memory/src/cli.ts init
4. Run: node ~/mana-memory/src/cli.ts agent add <name>, with a short lowercase name for yourself, such as claude-code or codex. When that agent exists, go on.
5. Add an MCP server named mana, at user scope, that runs: node ~/mana-memory/src/cli.ts mcp --agent <name>
   Claude Code: claude mcp add --scope user mana -- node ~/mana-memory/src/cli.ts mcp --agent <name>
   Codex: codex mcp add mana -- node ~/mana-memory/src/cli.ts mcp --agent <name>
6. Call mana_standing_instructions and follow what it returns. If you can use a new MCP server only after a restart, tell me to restart you and to say "continue the Mana Memory setup".
Then tell me what you changed.
```

At its first session, the agent asks before it writes the Mana Memory rules into its global instruction file (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`). With your yes, every later session uses the memory with no prompt.

### With Docker

```sh
git clone https://github.com/mathieubrglt/mana-memory && cd mana-memory && docker compose up -d --wait
docker compose exec mana mana agent add claude-code
```

The second command shows the agent token one time, as an `export` line, and the commands that connect Claude Code or Codex.
Put the `export` line in your shell profile, open a new shell, and run the command of your agent there.
Any other MCP client that sends a bearer token can connect to `http://127.0.0.1:8765/mcp`.

The port is published on `127.0.0.1` only. When 8765 is taken, choose another one in the folder, then run `docker compose up -d --wait` again:

```sh
echo 'MANA_PORT=8770' >> .env
```

### Without Docker

You need Node.js 26 or later (26 is the current LTS line).

```sh
git clone https://github.com/mathieubrglt/mana-memory && cd mana-memory
npm ci --omit=dev
node src/cli.ts init
node src/cli.ts agent add claude-code
claude mcp add --scope user mana -- node "$PWD/src/cli.ts" mcp --agent claude-code
```

Over stdio, the agent name selects the grant, and you need no token.

### Several sessions on a Mac

A stdio session holds the store alone.
To connect several agent sessions to one store, run the server as a launchd service and connect each agent over HTTP.

1. If you connected an agent over stdio (the steps above, or the one prompt), remove that connection first. Your records stay in the store.
   Close each session of the agent. Then run the commands for each such agent, with its name:

   ```sh
   claude mcp remove mana
   node src/cli.ts agent remove claude-code
   ```

   For Codex, the first command is `codex mcp remove mana`.
   If `claude mcp remove` finds no server, run it in the folder where you ran `claude mcp add`.

2. Start the service:

   ```sh
   node src/cli.ts service install
   ```

   The service runs `serve` on `127.0.0.1:8765`, starts at login, and starts again after a crash.

3. Add the agent again:

   ```sh
   node src/cli.ts agent add claude-code
   ```

   If the command says that the store is open in another session, the service is still starting. Run the command again.

4. The command shows the token one time, as an `export` line. Put that line in your shell profile and open a new shell.
5. In the new shell, run the `claude mcp add --transport http` line or the Codex line that the command printed.
   The Claude Code command stores the token in `~/.claude.json`. Codex reads it from the shell at each start.

`service status` shows the pid and the port, and names a problem with the command that repairs it.
`service uninstall` stops the service and removes its file.

#### After you upgrade Node or Mana Memory

The service file names the exact Node.js program that installed it, and an upgrade with Homebrew or nvm can remove that program.
After an upgrade of Node.js or of Mana Memory, install the service again:

```sh
npm ci --omit=dev
node src/cli.ts service install
```

If you chose a `--port` or a `--state`, give it again. The agents and their tokens stay valid.

For an agent that you connected by hand, paste the prompt that `node src/cli.ts prompt` prints:

```text
I have connected Mana Memory, my long-term memory, to this agent.
Call mana_standing_instructions and follow what it returns: it carries the rules for using it, and it says when to read it again.
```

Then ask your agent: *"Remember that our API uses snake_case field names."*
In a later session, ask it how the API names its fields.

### Upgrade

Close the sessions of your agents, then run the commands in the folder of your clone. The records, the agents and their tokens stay.

With Docker:

```sh
git pull && docker compose up -d --build --wait
```

Without Docker:

```sh
git pull && npm ci --omit=dev
```

If you run the launchd service, then [install it again](#after-you-upgrade-node-or-mana-memory).

### What your agent does with it

- It reads the Mana Memory rules at the start of each session.
- Before it answers a question about your projects, decisions, or preferences, it searches the store and names the records it used.
- It stores each decision, learning, fact, preference, and idea when it appears, under a stable key such as `learning/<slug>` or `config/<area>/<name>`.
- When you say *"remember …"*, it stores your exact words.
- A correction keeps the prior version.
- It never stores a secret, a password, or a key.

## Commands

| Command | What it does |
| --- | --- |
| `init` | Creates the store. |
| `agent add <name>` | Gives an agent access and shows its token one time. |
| `agent list` | Lists the agents. |
| `agent remove <name>` | Revokes the access of an agent and removes its token. |
| `mcp --agent <name>` | Serves MCP over stdio for one agent. |
| `serve` | Serves MCP over HTTP at `/mcp` (default `127.0.0.1:8765`). |
| `service install`, `service uninstall`, `service status` | Runs `serve` as a macOS launchd service on `127.0.0.1`. |
| `remember --key <key> --text <text>` | Stores a statement under a key. |
| `search <query>` | Searches the store. |
| `memory list` | Lists the active records. |
| `export folder <path>` | Keeps your memories as Markdown files in a folder. |
| `export now`, `export status`, `export off` | Writes the folder now, shows its last export, or stops it. |
| `judge token`, `judge on`, `judge off`, `judge status`, `judge test`, `judge forget` | Judged search with your own TypeSafe token. |
| `settings` | Prints a one-time link to the settings page of the running server. |
| `prompt` | Prints the prompt to paste into a connected agent. |

The store is in `--state`, or in `MANA_STATE`, or in `~/.mana-memory`.
An empty `MANA_STATE` counts as unset.

One process at a time opens the store.
While `mana serve` runs, it owns the store, and the commands above reach it over its admin socket, `admin.sock` in the store folder.
Only your own user can connect to that socket.
To add an agent while the container runs:

```sh
docker compose exec mana mana agent add codex
```

If `serve` cannot open its socket, for example on a volume that does not support Unix sockets, a command fails with "open in another session".
Then stop the container first (`docker compose stop`), run the command with `docker compose run --rm`, and start the container again.

Keep the store in a Docker volume or in a folder of this machine, not on a network share: two containers must see the same lock.
A container of version 0.3.0 or earlier that was killed can leave a lock that names pid 1. A later version then stops with "open in another session (pid 1)" and names the lock file.
Make sure that no other container uses the volume. Then delete the lock:

```sh
docker compose stop
docker compose run --rm --entrypoint rm mana /data/store/pglite.mana.lock
docker compose up -d
```

On a Mac, a lock of version 0.3.0 or earlier can name a process number that another program now has. The message then names the lock file.
Make sure that no session, service, or container uses the store. Then delete that file one time. Later versions do not need this step.
On Linux, a process of version 0.3.0 or earlier that was killed also leaves a lock that you delete by hand one time.
A Mac and a container cannot see each other's processes. When one was killed, the other one also asks you to delete the lock file.

## Mana Memory and hosted Mana

Mana Memory is the self-hosted edition of [Mana](https://mana.scalarmind.com).
Use the hosted service when a team shares its memory, or when you want answers with citations.

| | Mana Memory | [Hosted Mana](https://mana.scalarmind.com) |
| --- | --- | --- |
| Where it runs | Your machine | `mana.scalarmind.com` |
| People | One person, many agents | A team: members, roles, private and shared records |
| Search | By words, or judged with your own token | Ranked search |
| Answers with citations (`mana_answer`) | Not served | Served |
| Agent sessions and proposed memories | Not served | Served |
| Account | None | Sign-in |
| Price | Free | Free plan, then paid plans |

## Your memories as files

Name a folder. Mana Memory makes a folder `Mana Memory` in it, and keeps one Markdown file for each memory there:

```sh
node src/cli.ts export folder ~/Documents
```

While `serve` or the service runs, `node src/cli.ts settings` prints a link to a page with the same setting and an "Export now" button. With Docker: `docker compose exec mana mana settings`.

With Docker, name the folder in a file `.env` next to `compose.yaml`, then restart:

```sh
echo 'MANA_EXPORT_FOLDER=~/Documents' >> .env
docker compose up -d
```

- The file name is the memory key: `config/api/names` is `config/api/names.md`. The top of the file holds the key, the title, the version, the dates and the audience.
- The files follow each change. A dismissed memory loses its file.
- Mana Memory writes only in its own folder, and changes only files that it wrote. A file that you change or add stays as it is. `export status` lists a changed file only after its memory changes, and an added file only when a memory needs its name. Delete or rename a listed file to get the current text.
- It never follows a link, and it treats `Ideas.md` and `ideas.md` as one name.
- A restricted memory is never exported.
- Git, iCloud and backups keep old versions of the files, also of a memory that you dismiss later.

## Judged search

Search finds the memories that share words with the question: the same word, another form of it, or its translation between French and English. With a token of [TypeSafe](https://typesafe.ai), its jev model scores the first 20 results, and the most relevant one comes first.
It is optional and off by default.

```sh
node src/cli.ts judge token   # shows what is sent, then takes the token
node src/cli.ts judge off     # turns it off; `judge on` turns it on again
```

With Docker, run the same commands as `docker compose exec mana mana judge token`. Or give the token on the settings page.

- What is sent: each search sends your query and, for up to 20 results, the title, key and an excerpt of at most 600 characters to TypeSafe (`api.typesafe.ai`). A confidential or restricted memory is never sent.
- Each `mana_search` answer says whether it was judged. When TypeSafe does not answer in 2 seconds, the results keep the order of the search. After three failures in a row, search does not wait for it for one minute.
- The token is in a file of the store that only you can read, or in `MANA_JUDGMENT_API_KEY` with `judge on`. No page, command or log shows it. `judge forget` deletes it.
- A copy or a backup of the store folder also holds the token file.
- `compose.yaml` does not pass `MANA_JUDGMENT_API_KEY` to the container. With Docker, use `judge token` or the settings page.
- `mana_retrieve` is not judged.
- TypeSafe has its own terms and prices for your token.

## Limits

This is version 0.4.0.

- **One person.** All agents belong to the one person who runs the store. A second person needs hosted Mana.
- **Search by words.** A question that shares no word with a memory does not find it, and judged search cannot repair that: it orders what the words found. Local embeddings come in a later release.
- **Hosted-only tools.** `mana_answer`, the session tools, `mana_memory_propose`, and `mana_evidence_feedback` return a typed gap: `{"status":"edition_gap","tool":"...","edition":"cloud"}`. A typed gap is a machine-readable statement of what the edition does not serve.
- **One stdio session at a time.** A stdio session (`mana mcp`) holds the store alone. A second one gets "The Mana Memory store is open in another session". To connect several agents, run `mana service install` and connect them over HTTP.
- **No dashboard.** You use your agents, the command line and one settings page.
- **No built-in backup.** Back up the store folder. The export folder holds the current text of each memory, not its history.
- **Scale.** On an M4 Mac, with one session at a time, a search over MCP takes about 195 ms at 10,000 records. Write time grows with the number of records. A store of one million records is not measured.
- **Store format.** The store follows the PostgreSQL version of PGlite. Version 0.4.0 keeps the store format of 0.2.0 and 0.3.0 (PostgreSQL 19). It cannot open a store from Mana Local 0.1.0 (PostgreSQL 18). Create a new store if you come from 0.1.0.

## Your data

The store is a folder on your machine (the Docker volume `mana-data`).
Back it up as you back up any other folder.
Mana Memory sends no telemetry and does not check for updates.
Only judged search, when you turn it on, sends text to another service.

## License

Mana Memory is source-available under the Functional Source License, Version 1.1, ALv2 Future License
(FSL-1.1-ALv2). See `LICENSE.md`.
Two years after the release of a version, that version is also available under the Apache License 2.0.

This repository does not accept outside contributions.
To report a security problem, see `SECURITY.md`. The changes of each version are in `CHANGELOG.md`.
