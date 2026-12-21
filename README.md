<p align="center">
  <img src="assets/mana-mark.webp" width="96" height="96" alt="Mana">
</p>

<h1 align="center">Mana Memory</h1>

<p align="center">
  <strong>A self-hosted memory for your AI agents.</strong><br>
  Your agents remember what you told them. Your data stays on your machine.
</p>

<p align="center">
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
- **Private by design.** Mana Memory runs on your machine. It makes no network request of its own and sends no telemetry.
- **Small to run.** One Node.js process and one folder. You need no database server.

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
docker compose run --rm mana init
docker compose run --rm mana agent add claude-code
docker compose up -d
```

The second command shows the agent token one time. Keep it.

Connect Claude Code:

```sh
claude mcp add --transport http mana http://127.0.0.1:8765/mcp \
  --header "Authorization: Bearer <token>"
```

Any MCP client that sends a bearer token can connect to the same address.
The port is published on `127.0.0.1` only.

### Without Docker

You need Node.js 26 or later (26 is the current LTS line).

```sh
npm ci --omit=dev
node src/cli.ts init
node src/cli.ts agent add claude-code
claude mcp add mana -- node "$PWD/src/cli.ts" mcp --agent claude-code
```

Over stdio, the agent name selects the grant, and you need no token.

For an agent that you connected by hand, paste the prompt that `node src/cli.ts prompt` prints:

```text
I have connected Mana Memory, my long-term memory, to this agent.
Call mana_standing_instructions and follow what it returns: it carries the rules for using it, and it says when to read it again.
```

Then ask your agent: *"Remember that our API uses snake_case field names."*
In a later session, ask it how the API names its fields.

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
| `remember --key <key> --text <text>` | Stores a statement under a key. |
| `search <query>` | Searches the store. |
| `memory list` | Lists the active records. |
| `prompt` | Prints the prompt to paste into a connected agent. |

The store is in `--state`, or in `MANA_STATE`, or in `~/.mana-memory`.

One process at a time can open the store.
To add or remove an agent while the container runs, stop the container first:

```sh
docker compose stop
docker compose run --rm mana agent add codex
docker compose up -d
```

## Mana Memory and hosted Mana

Mana Memory is the self-hosted edition of [Mana](https://mana.scalarmind.com).
Use the hosted service when a team shares its memory, or when you want answers with citations.

| | Mana Memory | [Hosted Mana](https://mana.scalarmind.com) |
| --- | --- | --- |
| Where it runs | Your machine | `mana.scalarmind.com` |
| People | One person, many agents | A team: members, roles, private and shared records |
| Search | Lexical order | Ranked search |
| Answers with citations (`mana_answer`) | Not served | Served |
| Agent sessions and proposed memories | Not served | Served |
| Account | None | Sign-in |
| Price | Free | Free plan, then paid plans |

## Limits

This is version 0.3.0.

- **One person.** All agents belong to the one person who runs the store. A second person needs hosted Mana.
- **Lexical search.** Results come in lexical order. Local embeddings come in a later release.
- **Hosted-only tools.** `mana_answer`, the session tools, `mana_memory_propose`, and `mana_evidence_feedback` return a typed gap: `{"status":"edition_gap","tool":"...","edition":"cloud"}`. A typed gap is a machine-readable statement of what the edition does not serve.
- **One session at a time.** One agent session or command at a time can use a store today. A second one gets "The Mana Memory store is open in another session". Close the first session, or use it.
- **No dashboard.** You use the command line and your agents.
- **No built-in backup.** Back up the store folder.
- **Scale.** On an M4 Mac, with one session at a time, a search over MCP takes about 195 ms at 10,000 records. Write time grows with the number of records. A store of one million records is not measured.
- **Store format.** The store follows the PostgreSQL version of PGlite. Version 0.3.0 keeps the store format of 0.2.0 (PostgreSQL 19). Neither can open a store from Mana Local 0.1.0 (PostgreSQL 18). Create a new store for 0.3.0 if you come from 0.1.0.

## Your data

The store is a folder on your machine (the Docker volume `mana-data`).
Back it up as you back up any other folder.
Mana Memory sends no telemetry and does not check for updates.

## License

Mana Memory is source-available under the Functional Source License, Version 1.1, ALv2 Future License
(FSL-1.1-ALv2). See `LICENSE.md`.
Two years after the release of a version, that version is also available under the Apache License 2.0.

This repository does not accept outside contributions.
To report a security problem, see `SECURITY.md`. The changes of each version are in `CHANGELOG.md`.
