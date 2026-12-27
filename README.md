<p align="center">
  <img src="assets/mana-mark.webp" width="96" height="96" alt="Mana">
</p>

<h1 align="center">Mana Memory</h1>

<p align="center">
  <strong>A self-hosted memory for your AI agents.</strong><br>
  Your agents remember what you told them. Your data stays on your machine.
</p>

<p align="center">
  <a href="#new-in-05">New</a> ·
  <a href="#start-in-two-minutes">Start</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#mana-memory-and-hosted-mana">Compare</a> ·
  <a href="#questions">Questions</a> ·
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
- **Private by design.** Mana Memory runs on your machine and sends no telemetry. It opens no connection to another machine unless you turn on [judged search](#judged-search) or fetch the [model](#search-by-meaning) without Docker.
- **Small to run.** One Node.js process and one folder. You need no database server.

## New in 0.5

- **Search by meaning.** Ask in other words, in English, French and about 50 other languages. A small model inside Mana Memory finds the note. No account, and no text leaves your machine. [More](#search-by-meaning)
- **Numbers that you can repeat.** One command measures the search on your machine. [How fast it is](#how-fast-it-is)
- **Ready when you are.** The model starts when a session opens, so the first search does not wait for it.
- **No store that stays locked.** When a stdio session loses its agent, it now closes the store. Before, the next session could not open it.
- **It says why.** A search that used words alone, a full disk and a store folder with the wrong rights now name the reason and the next step.

The changes of each version are in [CHANGELOG.md](CHANGELOG.md).
If you come from an earlier version, read [Upgrade](#upgrade) first: it starts with a copy of your store.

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

There are two ways. With [Docker](#with-docker), several agents and sessions use the store at the same time. Without it, one session at a time does, until you turn on the [Mac service](#several-sessions-on-a-mac). The one prompt sets up the second way.

### With one prompt

Paste this into Claude Code, Codex, or any agent that can run commands on your machine:

```text
Install Mana Memory on this machine and connect yourself to it.
Mana Memory is a self-hosted memory for AI agents: https://github.com/scalarmind/mana-memory
1. Check that Node.js 26 or later is installed (node -v). If it is not, stop and tell me.
2. Clone the repository into ~/mana-memory. If the folder is there, stop and follow "Upgrade" in its README. Run npm ci --omit=dev in that folder.
3. Run: node ~/mana-memory/src/cli.ts init
   Then run: node ~/mana-memory/src/cli.ts meaning get. It fetches the search model one time (87 MB, from huggingface.co). If it fails, go on: search then finds words only.
4. Run: node ~/mana-memory/src/cli.ts agent add <name>, with a short lowercase name for yourself, such as claude-code or codex. When that agent exists, go on.
5. Add an MCP server named mana, at user scope, that runs: node ~/mana-memory/src/cli.ts mcp --agent <name>
   Claude Code: claude mcp add --scope user mana -- node ~/mana-memory/src/cli.ts mcp --agent <name>
   Codex: codex mcp add mana -- node ~/mana-memory/src/cli.ts mcp --agent <name>
6. Call mana_standing_instructions and follow what it returns. If you can use a new MCP server only after a restart, tell me to restart you and to say "continue the Mana Memory setup".
Then tell me what you changed.
```

At its first session, the agent asks before it writes the Mana Memory rules into its global instruction file (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`). With your yes, every later session uses the memory with no prompt.

### With Docker

The first start builds the image. It takes about a minute, downloads about 220 MB, and needs 620 MB of disk.

```sh
git clone https://github.com/scalarmind/mana-memory && cd mana-memory && docker compose up -d --wait \
  && docker compose exec mana mana agent add claude-code
```

The last command shows the agent token one time, as an `export` line, and the commands that connect Claude Code or Codex.
Put the `export` line in your shell profile, open a new shell, and run the command of your agent there. For a second agent, run the last command again with its name, such as `codex`.
Any other MCP client that sends a bearer token can connect to `http://127.0.0.1:8765/mcp`.

The port is published on `127.0.0.1` only. When 8765 is taken, choose another one in the folder, then run `docker compose up -d --wait` again:

```sh
echo 'MANA_PORT=8770' >> .env
```

### Without Docker

You need Node.js 26 or later (`node -v` shows yours; 26 is the current LTS line).

```sh
git clone https://github.com/scalarmind/mana-memory && cd mana-memory \
  && npm ci --omit=dev && node src/cli.ts init
```

Fetch the search model one time (87 MB, from huggingface.co). If this fails, go on: search then finds words only.

```sh
node src/cli.ts meaning get
```

Then connect your agent:

```sh
node src/cli.ts agent add claude-code \
  && claude mcp add --scope user mana -- node "$PWD/src/cli.ts" mcp --agent claude-code
```

Over stdio, the agent name selects the grant, and you need no token.

### First memory

Paste this into the agent that you connected:

```text
I have connected Mana Memory, my long-term memory, to this agent.
Call mana_standing_instructions and follow what it returns: it carries the rules for using it, and it says when to read it again.
```

Then ask your agent: *"Remember that our API uses snake_case field names."*
In a later session, ask it how the API names its fields.

### Notes that you already have

There is no import command. This loop stores each Markdown file of one folder as one memory, with its file name as the title and the key.
A file over 20,000 characters, an empty file, or a file that holds a key or a password is refused and named:

```sh
for f in ~/notes/*.md; do
  name=$(basename "$f" .md)
  key=$(printf %s "$name" | tr 'A-Z ' 'a-z-' | tr -cd 'a-z0-9._-')
  [ ${#key} = ${#name} ] || key=$key-$(printf %s "$name" | cksum | cut -d' ' -f1)
  docker compose exec -T mana mana remember --key "note/$key" --title "$name" --text "$(cat "$f")" > /dev/null < /dev/null || echo "not stored: $f"
done
```

- Run it in the folder of your clone. With Docker, 200 short notes take about a minute.
- Without Docker, write `node src/cli.ts` in the place of `docker compose exec -T mana mana`. Run `node src/cli.ts meaning off` before the loop and `node src/cli.ts meaning on` after it. Else the model starts again for each note, and each one takes about 5 seconds.
- A name with an accent or a sign gets a number at the end of its key. Two files with the same key, such as `Plan.md` and `plan.md`, make one memory with two versions.
- You can run it again: a file whose text did not change is not stored again.

### Several sessions on a Mac

A stdio session holds the store alone.
To connect several agent sessions to one store, run the server as a launchd service and connect each agent over HTTP.

1. If you connected an agent over stdio (the steps above, or the one prompt), remove that connection first. Your records stay in the store.
   Close each session of the agent. Then run the commands for each such agent, with its name:

   ```sh
   claude mcp remove mana && node src/cli.ts agent remove claude-code
   ```

   For Codex, the first command is `codex mcp remove mana`.
   If `claude mcp remove` finds no server, run it in the folder where you ran `claude mcp add`. Then run the second command here.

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
npm ci --omit=dev && node src/cli.ts service install
```

If you chose a `--port` or a `--state`, give it again. The agents and their tokens stay valid.

### Upgrade

Close the sessions of your agents, then run the commands in the folder of your clone.
The records, the agents and their tokens stay. Version 0.5.1 opens a store of 0.2.0 or later and changes it: an earlier version cannot open it again. So `store copy` copies the store first.
If a command fails, run the same commands again.

With Docker:

```sh
git checkout main && git pull && docker compose build \
  && docker compose stop && docker compose run --rm mana store copy \
  && docker compose up -d --wait
```

Without Docker (if you run the Mac service, run `node src/cli.ts service uninstall` first, and [install it again](#after-you-upgrade-node-or-mana-memory) at the end):

```sh
git checkout main && git pull && npm ci --omit=dev \
  && node src/cli.ts store copy && node src/cli.ts meaning get
```

If `store copy` says that the store is open in another session (pid 1234), a session of an agent still runs. A session of 0.4.0 can stay behind after you closed its window. Uninstall the Mac service first if you run it, because it starts again. Then end the session with `kill 1234`, with the number that you see, and run the commands again.

We tried it with 10,000 memories from 0.3.0 and from 0.4.0: no memory, version or file was lost, and the server answered again in about 10 seconds, plus the time to build the image. The search by meaning was complete 15 minutes later.

#### Go back to the earlier version

First put the copy back. With Docker:

```sh
docker compose stop && docker compose run --rm mana store back
```

Without Docker, close the sessions, uninstall the Mac service if you run it, then:

```sh
node src/cli.ts store back
```

If it says that there is no copy, stop here: nothing was moved, and an earlier version cannot open the store. Else start the version that you had, such as 0.4.0. With Docker:

```sh
git checkout v0.4.0 && docker compose up -d --build --wait
```

Without Docker:

```sh
git checkout v0.4.0 && npm ci --omit=dev
```

What you stored after the upgrade is not in the copy. `store back` keeps that store too, and says where.

These commands never delete a store. The copies are in `~/.mana-memory-copies`, or in `/data/store-copies` of the Docker volume. They hold your memories, so delete them when all is well: `rm -rf ~/.mana-memory-copies`, or `docker compose run --rm --entrypoint rm mana -rf /data/store-copies`.

### Back up and restore

`store copy` is for an upgrade only, and it stays on the same disk. A backup is one file that you keep somewhere else. It holds all your memories in plain text, so keep it private. While it is written, no other command can open the store.

#### With Docker

In the folder of your clone. Back up:

```sh
docker compose stop && rm -f ~/mana-backup.new \
  && (umask 077 && docker compose run --rm -T mana store backup > ~/mana-backup.new) \
  && tar -tzf ~/mana-backup.new > /dev/null && mv ~/mana-backup.new ~/mana-backup.tgz \
  && echo "The backup is complete: ~/mana-backup.tgz" && docker compose up -d --wait
```

Put it back:

```sh
docker compose stop \
  && docker compose run --rm -T mana store restore < ~/mana-backup.tgz \
  && docker compose up -d --wait
```

Each block stops at the first step that fails, and the last lines say why. A backup or a restore that fails leaves the earlier `mana-backup.tgz` and your store as they were. Then start the server again with `docker compose up -d --wait`.

#### Without Docker

Close the sessions, and uninstall the Mac service if you run it. Back up:

```sh
node src/cli.ts store backup ~/mana-backup.tgz
```

Put it back:

```sh
node src/cli.ts store restore ~/mana-backup.tgz
```

`store backup` says "The backup is complete" with the path, or "No backup was made" and why. Only a complete backup replaces an earlier one.

#### What a restore does

`store restore` opens the store of the file first. Then it moves the store that you had aside and says where: nothing is deleted. That is in `~/.mana-memory-copies`, or in `/data/store-copies` of the Docker volume.
A backup made without Docker can be put back in Docker, and the other way round.
It refuses a backup of a newer version: install that version first.
Both commands refuse a link in the store or in the file, and name it, because a backup holds a link without the files behind it.

If you put a store back in another way, such as `cp -R` or `docker compose cp`, its files can have the wrong owner or rights. The server then refuses it and names the command that repairs it. With Docker, `docker compose logs mana` shows that line.

The agents and their tokens are in the backup, so they work again after it. `verify` checks the history of the store.

### What your agent does with it

- It reads the Mana Memory rules at the start of each session.
- Before it answers a question about your projects, decisions, or preferences, it searches the store and names the records it used.
- It stores each decision, learning, fact, preference, and idea when it appears, under a stable key such as `learning/<slug>` or `config/<area>/<name>`.
- When you say *"remember …"*, it stores your exact words.
- A correction keeps the prior version.
- It never stores a secret, a password, or a key.

## Commands

In the messages of Mana Memory and in this table, `mana` stands for `node src/cli.ts` in the folder of your clone. With Docker, it stands for `docker compose exec mana mana`.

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
| `meaning`, `meaning on`, `meaning off`, `meaning get` | Shows the search by meaning, turns it on or off, or fetches its model. |
| `verify` | Checks that the history of the store is intact. |
| `store copy`, `store back` | Copies the store before an [upgrade](#upgrade), or puts that copy back. Stop the server and the sessions first. |
| `store backup <file>`, `store restore <file>` | Writes the whole store as [one file](#back-up-and-restore), or puts it back. Stop the server and the sessions first. With Docker, use the commands of that section. |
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
docker compose stop \
  && docker compose run --rm --entrypoint rm mana -f /data/store/pglite.mana.lock \
  && docker compose up -d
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
| Search | By words and meaning, or judged with your own token | Ranked search |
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
echo 'MANA_EXPORT_FOLDER=~/Documents' >> .env && docker compose up -d
```

- The file name is the memory key: `config/api/names` is `config/api/names.md`. The top of the file holds the key, the title, the version, the dates and the audience.
- The files follow each change. A dismissed memory loses its file.
- Mana Memory writes only in its own folder, and changes only files that it wrote. A file that you change or add stays as it is. `export status` lists a changed file only after its memory changes, and an added file only when a memory needs its name. Delete or rename a listed file to get the current text.
- It never follows a link, and it treats `Ideas.md` and `ideas.md` as one name.
- A restricted memory is never exported.
- Git, iCloud and backups keep old versions of the files, also of a memory that you dismiss later.

<p align="center">
  <img src="assets/settings-and-file.webp" width="820" alt="The settings page with the export folder and judged search, beside a memory as a Markdown file">
</p>

## Search by meaning

A search finds a memory by its words and by its meaning, in English, French and about 50 other languages. "Do we get time off for extra hours?" finds the note about overtime. It needs no account and no other program.

- A small model runs inside Mana Memory. No text leaves your machine.
- The Docker image holds the model, so it works with no network after the build. Without Docker, fetch it one time: `node src/cli.ts meaning get` (87 MB from huggingface.co). Without the model, search finds words only, and `agent add` says so.
- After an upgrade, the model reads your memories one time in the background. For 10,000 memories that took 15 minutes on an M4 Mac that did other work too. Until then the words find them, and each search says that it used words alone.
- The model reads while the server or a session of an agent is open. `node src/cli.ts meaning` counts what it has read.
- If the model fails on a memory, it tries again after 1 minute, 10 minutes, 1 hour and 1 day, with your next search or note. Until it works, the words find that memory, and each search says so. `node src/cli.ts meaning on` starts the tries again.
- Mana Memory checks the model file against its known SHA-256 when it fetches it and before it uses it. If the file is damaged, the words find your memories and `node src/cli.ts meaning` says so. `node src/cli.ts meaning get` replaces it.
- A restricted memory is found by its words only. The model never reads it. What the model wrote about a memory is deleted when you dismiss or correct that memory.
- The model starts when a session of an agent opens. With the model awake, the whole server takes about 900 MB of memory. After 10 minutes without a search it goes back to about 400 MB.
- `node src/cli.ts meaning` shows its state, and `meaning off` turns it off. With Docker: `docker compose exec mana mana meaning`.

Without Docker you can use the model of Ollama or LM Studio on the same machine instead: set `MANA_MODEL_PROVIDER=ollama` and `MANA_OLLAMA_EMBED_MODEL=embeddinggemma`, or `lmstudio` and `MANA_LM_STUDIO_EMBED_MODEL`. Another address is refused.

The model is [Granite Embedding 97M Multilingual R2](https://huggingface.co/ibm-granite/granite-embedding-97m-multilingual-r2) of IBM (Apache 2.0), in the [4-bit ONNX form](https://huggingface.co/tooape/granite-embedding-97m-multilingual-r2-GBQ4-ONNX) (Apache 2.0). It runs on [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) of Microsoft (MIT).

## Judged search

With a token of [TypeSafe](https://typesafe.ai), its jev model scores the first 20 results, and the most relevant one comes first.
It is optional and off by default.

```sh
node src/cli.ts judge token
```

It shows what is sent, then takes the token. `node src/cli.ts judge off` turns it off, and `judge on` turns it on again.

With Docker, the command is `docker compose exec mana mana judge token`. Or give the token on the settings page.

- What is sent: each search sends your query and, for up to 20 results, the title, key and an excerpt of at most 600 characters to TypeSafe (`api.typesafe.ai`). A confidential or restricted memory is never sent.
- Each `mana_search` answer says whether it was judged. When TypeSafe does not answer in 2 seconds, the results keep the order of the search. After three failures in a row, search does not wait for it for one minute.
- The token is in a file of the store that only you can read, or in `MANA_JUDGMENT_API_KEY` with `judge on`. No page, command or log shows it. `judge forget` deletes it.
- A copy or a backup of the store folder also holds the token file.
- `compose.yaml` does not pass `MANA_JUDGMENT_API_KEY` to the container. With Docker, use `judge token` or the settings page.
- `mana_retrieve` is not judged.
- TypeSafe has its own terms and prices for your token.

## How fast it is

Each cell with two times holds the middle call and the slow end: 95 of 100 calls are faster than the second number.

| Memories | Question | Search | Whole call of an agent | Right one first | In the first three |
| --- | --- | --- | --- | --- | --- |
| 256 | Same words as the memory | 65 / 78 ms | 71 / 86 ms | 24 of 24 | 24 of 24 |
| 256 | Other words | 67 / 82 ms | 74 / 90 ms | 20 of 24 | 24 of 24 |
| 10,000 | Same words as the memory | 172 / 203 ms | 190 / 225 ms | 24 of 24 | 24 of 24 |
| 10,000 | Other words | 172 / 200 ms | 189 / 216 ms | 17 of 24 | 23 of 24 |

- Measured on 25 December 2026 on an M4 Mac with 10 cores, in Docker with no network. The Mac was not quiet: other programs used about 6 to 9 of its 10 cores. Middle of three rounds of 96 calls.
- The memories and the questions are invented, in English, by one author, and each question has one clear answer. Your notes are harder: see [Limits](#limits).
- The meaning costs time. Version 0.4.0, with words alone, needed 98 ms for a whole call at 10,000 memories on the same day, and found none of the 24 memories that were asked for in other words. `meaning off` gives you that search back.
- The first search of a session at 10,000 memories took 0.26 seconds, 3 seconds after the session opened. After 10 minutes without a search the model rests, and the next search waits 1 to 2 seconds for it.

To repeat it, run this in the folder of your clone. It makes a store of its own and deletes it.

```sh
node bench/search.mjs --facts 256
```

Or in Docker with 10,000. That takes about half an hour, most of it to write the memories and to read their meaning.

```sh
docker run --rm --network none -v "$PWD/bench:/app/bench:ro" --entrypoint node mana-memory:0.5.1 /app/bench/search.mjs --facts 10000
```

## Questions

**How is this different from the memory of Claude or ChatGPT?**
It is one memory for all your agents, in a folder on your computer. Each memory has a key, its earlier versions and its origin. Nothing goes to us.

**How do I bring my notes, for example from Obsidian?**
With the loop under [Notes that you already have](#notes-that-you-already-have). Each file becomes one memory of up to 20,000 characters. The loop reads one folder, not the folders in it.

**How do I back it up or move it to another computer?**
[One command](#back-up-and-restore) writes one file, and another one puts it back. Your agents keep their access. The file is not encrypted.

**Can I delete one memory for good?**
Not yet. When you take a memory back, it leaves search and the export folder, but its text stays in the store on your disk until you delete the store.

**Is it open source, and what does it cost?**
It is free, also at work. You can read, change and use the code, but you may not offer it as a competing product. Two years after its release, each version is also under Apache 2.0. The correct name for this is source-available.

## Limits

This is version 0.5.1.

- **One person.** All agents belong to the one person who runs the store. A second person needs hosted Mana.
- **Search by meaning is not perfect.** In our measure with 2,000 invented memories the right one is in the first five results for about two questions of three. Before 0.5.0 it was 44 percent.
- **Hosted-only tools.** `mana_answer`, the session tools, `mana_memory_propose`, and `mana_evidence_feedback` return a typed gap: `{"status":"edition_gap","tool":"...","edition":"cloud"}`. A typed gap is a machine-readable statement of what the edition does not serve.
- **One stdio session at a time.** A stdio session (`mana mcp`) holds the store alone. A second one gets "The Mana Memory store is open in another session". To connect several agents, run `mana service install` and connect them over HTTP.
- **No dashboard.** You use your agents, the command line and one settings page.
- **No command that deletes one memory.** When you take a memory back, it leaves search and the export folder, but its text stays in the store on your disk, as an earlier version does. To remove a text for good, delete the whole store.
- **No automatic backup.** You run [one command](#back-up-and-restore) for each backup. The export folder holds the current text of each memory, not its history.
- **A full disk.** When less than 64 MB are left, Mana Memory refuses to write and says so. Search goes on, and writes work again when there is space. If another program fills the last space at once, the server can stop answering: free some space and restart it. In our tests no stored memory was lost.
- **Scale.** Search time and write time grow with the number of records. [How fast it is](#how-fast-it-is) stops at 10,000. A larger store is not measured.
- **Store format.** The store follows the PostgreSQL version of PGlite. Version 0.5.1 opens a store of 0.2.0 to 0.5.0 (PostgreSQL 19), and those versions cannot open it again. It cannot open a store from Mana Local 0.1.0 (PostgreSQL 18). Create a new store if you come from 0.1.0.

## Your data

The store is a folder on your machine (the Docker volume `mana-data`).
See [Back up and restore](#back-up-and-restore).
Mana Memory sends no telemetry and does not check for updates.
Only judged search, when you turn it on, sends text to another service.

To delete everything (the files of an export folder stay):

- With Docker: `MANA_EXPORT_FOLDER= docker compose down --volumes --rmi local` in the folder of your clone. The empty value at the start also removes a volume that is left when you set an export folder later.
- Without Docker: run `node src/cli.ts service uninstall` if you use the Mac service. Then delete `~/.mana-memory`, and `~/.mana-memory-copies` if it is there.
- In each agent: `claude mcp remove --scope user mana` or `codex mcp remove mana`, and delete the block from `<!-- mana-memory:begin -->` to `<!-- mana-memory:end -->` in `~/.claude/CLAUDE.md` or `~/.codex/AGENTS.md`.

## License

Mana Memory is source-available under the Functional Source License, Version 1.1, ALv2 Future License
(FSL-1.1-ALv2). See `LICENSE.md`.
Two years after the release of a version, that version is also available under the Apache License 2.0.
The model and the runtime of the search by meaning have their own licenses. Their texts are in `licenses/`: Apache License 2.0 for [Granite Embedding](licenses/granite-embedding-97m-multilingual-r2.txt) and MIT for [ONNX Runtime Web](licenses/onnxruntime-web.txt).

This repository does not accept outside contributions.
To report a security problem, see `SECURITY.md`. The changes of each version are in `CHANGELOG.md`.
