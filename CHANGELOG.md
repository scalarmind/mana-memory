# Changelog

## 0.4.0 (December 2026)

- Export folder: `export folder <path>` keeps one Markdown file for each memory in a folder `Mana Memory` that it makes in the folder you name, and updates it after each change. It never changes a file that Mana Memory did not write.
- `settings` opens a settings page of the running server.
- Judged search: give your own TypeSafe token with `judge token` or on the settings page, and the jev model orders the first 20 results. It is off by default and shows what it sends. Confidential and restricted memories never leave.
- Better search with no model: a word finds its other forms, its translation between French and English, and the memory key, and a rare word weighs more than a common one (BM25). On a synthetic set of 2,000 memories in two languages, the right one is in the first five results for 43.9% of 212 questions, up from 26.9%.
- Docker: `docker compose up -d` makes the store, `docker compose exec mana mana <command>` runs a command, and `MANA_PORT` in `.env` changes the port. `agent add` prints commands that are ready to paste, for Codex too.
- A command on a store that is not there says to run `init`. `remember` on the command line with no `--title` takes the first line of the text as the title.
- A correction by an agent without a title keeps the title of its record. On the command line, `remember` with no `--title` takes the first line again.
- A container that was killed starts again on its store. Before, its own lock refused it with "open in another session (pid 1)". Two containers on one volume are still refused.
- On a Mac, Mana Memory starts again after a restart. Before, it refused with "open in another session" when another program had the process number of its old lock.
- A Mac and a container that share one store folder refuse each other. A container that starts just after the Mac closed the store waits up to a second.
- When several sessions start at once on a left lock, only one opens the store.
- Same store format as 0.3.0 and 0.2.0.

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
