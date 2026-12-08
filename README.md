# Mana Local

Mana Local is a memory store for your AI agents. It runs on your machine.
Your agents store records and find them again through MCP (Model Context Protocol).
Mana Local makes no network request of its own.

## Start with Docker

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

## Start without Docker

You need Node.js 22.18 or later.

```sh
npm ci --omit=dev
node src/cli.ts init
node src/cli.ts agent add claude-code
claude mcp add mana -- node "$PWD/src/cli.ts" mcp --agent claude-code
```

Over stdio, the agent name selects the grant, and no token is necessary.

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

The store is in `--state`, or in `MANA_STATE`, or in `~/.mana-local`.

To add or remove an agent while the container runs, stop it first.
One process at a time can open the store.

```sh
docker compose stop
docker compose run --rm mana agent add codex
docker compose up -d
```

## What Mana Local serves

- One person. Each agent of that person holds its own grant.
- Search in lexical order, with authorization in the candidate query.
- Records under stable keys, with their revisions and their provenance.
- Skills: the person can read and write them.

A tool that needs the hosted service answers with a typed gap: `mana_answer`, the session tools,
`mana_memory_propose`, and `mana_evidence_feedback`.
A typed gap is a machine-readable statement: `{"status":"edition_gap","tool":"...","edition":"cloud"}`.
A team of several people needs Mana Cloud.

## Your data

The store is a directory on your machine (the Docker volume `mana-data`).
Back it up as you back up any other directory.
Mana Local sends no telemetry.

## License

Mana Local is source-available under the Functional Source License, Version 1.1, ALv2 Future License
(FSL-1.1-ALv2). See `LICENSE.md`.
Two years after the release of a version, that version is also available under the Apache License 2.0.

This repository does not accept outside contributions.
