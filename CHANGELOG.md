# Changelog

## 0.3.0 (December 2026)

- One-prompt install: paste one prompt into Claude Code, Codex, or another agent, and it installs Mana Memory and connects itself.
- New `prompt` command: it prints the prompt for an agent that you connected by hand.
- Standing instructions read every `config/` record, not only the newest ones.
- Standing instructions quote each stored line and title, so a stored record cannot pose as an instruction.
- A memory write checks that the agent may read the record under the key before it answers about that key.
- The duplicate check of a memory write reads only the 200 newest records of the writer, so a write stays faster in a large store. A store from 0.2.0 gets one new index when it opens.
- Organization skills are read through the same read check as the hosted service.
- The authorization predicate and grant tests of the core run on this edition.
- README states the measured scale limit.
- New `SECURITY.md`, issue and pull request templates, and this changelog.
- Continuous integration on Linux and macOS with Node.js 26.
- Same store format as 0.2.0.

## 0.2.0 (8 December 2026)

- New name: Mana Memory (was Mana Local).
- Requires Node.js 26 or later.
- Current dependencies: PGlite 0.6.2 (PostgreSQL 19), MCP server 2.4.0, zod 4.6.7, TypeScript 7.0.2.
- A store from 0.1.0 (PostgreSQL 18) gets a clear refusal. Create a new store.
- README with a diagram and an icon.

## 0.1.0 (December 2026)

- First release, as Mana Local: a self-hosted memory for one person and many agents.
- MCP over stdio and over HTTP on `127.0.0.1`, with one grant and one token for each agent.
- Commands to create the store, add, list, and remove agents, remember, search, and list memories.
- Removing an agent revokes its grant; its token opens nothing.
- Docker image and `compose.yaml`.
