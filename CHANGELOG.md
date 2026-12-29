# Changelog

## 0.6.0 (December 2026)

If you come from 0.4.0, read the changes of 0.5.1 and 0.5.0 below too.

- A new store finds memories by meaning with the model of Google, EmbeddingGemma 2. In our measure the right memory is in the first five for 76 of 100 questions, and with Granite for 66. It is larger and slower: 207 MB against 87, and 0.43 seconds for one search at 10,000 memories against 0.15.
- A store that Granite has read stays on Granite. Nothing is fetched and nothing is read again before you ask for it.
- `mana meaning use google` and `mana meaning use granite` change the model. The old one goes on answering until the new one has read every memory. A restart goes on where it was, and a full disk leaves the search as it was.
- A machine with less than 1.8 GB of memory gets Granite and says so. The same when the first start of the model of Google fails or ends Mana Memory two times. A machine with less than 1.5 GB runs no model: before, the system could end Mana Memory there.
- `mana meaning get` names the size and the source before it starts, checks the free space first, and says what to do without internet.
- The Docker image holds both models and needs 980 MB.
- A search or a list gives your agent a short answer: ten results cost about a quarter of the tokens. `detail: "full"` gives the ids, the origin and the scores as before.
- An agent can read a memory by its key, not only by its id.
- An upgrade keeps a way back, also when you did not run `store copy`. The first start on the store of an earlier version copies the store before it changes it, and says where the copy is. With no room for the copy it does not start and changes nothing. Before, a new clone upgraded the store of the Docker volume with no copy.
- Without Docker, Node.js 26.15.1 or later is needed. Earlier versions of 26 have a critical security fault (CVE-2026-143945), and Mana Memory does not start on them. The Docker image has 26.15.1.
- The README is short now. The commands, the numbers and the details are in the guides in `docs/`.

## 0.5.1 (December 2026)

0.5.0 was not published. If you come from 0.4.0, read its changes below too.

- Search: while the model still reads your memories, after an import or an upgrade, the words decide alone. In 0.5.0 the memories that were read already could hide the one that holds your very words.
- A search that used words alone says so and says why, to the agent and on the command line: the model is not here, it has not read all memories yet, or it failed.
- A memory that the model cannot read no longer holds up the others. The model tries it four more times in about a day, also after a restart. Each search and `mana meaning` say how many such memories there are; `mana meaning on` tries them again. When the model comes back after a failure, the next search starts the reading again.
- A full disk is named. Before, the message said that the store was busy. Mana Memory now refuses writes when less than 64 MB are left, because a full disk could make the server stop answering. Search and reading go on, and writes work again when there is space.
- A batch stores its good notes when one note is empty or over 20,000 characters. Before, one such note refused the whole batch.
- `memory list` names every memory, not only the first 100.
- A store folder that you put back with other rights or another owner is refused with the command that repairs it.
- The rules for agents say that this store has one person, and that taking a memory back does not delete its text. Your agent asks to replace its block of rules one time.
- A memory that an agent stores with no title takes its title from the text.
- An agent can list what changed since a day.
- The address `http://127.0.0.1:8765/` says what runs there and how to open the settings page.
- `store backup <file>` writes the whole store as one file that only you can read. No other command can open the store until the file is written, and a backup that fails says so and leaves the earlier file.
- `store restore <file>` puts it back, with Docker or without. The store that you had moves aside, and only after the one of the file opened. A backup of a newer version, and a store or a file with a link in it, are refused. An agent that you removed after the backup comes back, and the restore names it with the command that removes it.
- README: backup and restore, an import of a folder of notes, the first memory, and questions and answers.
- 0.5.1 opens a store of 0.2.0 to 0.5.0 and changes it: an earlier version cannot open it again. Use `store copy` first, as the README shows.

## 0.5.0 (December 2026)

- Search finds a memory by its meaning too, with a small model that runs inside Mana Memory. No account, no other program, and no text leaves the machine. `mana meaning` shows its state; `mana meaning off` turns it off.
- The Docker image holds the model. Without Docker, `mana meaning get` fetches it (87 MB), and `agent add` says when it is not there. Ollama and LM Studio on the same machine work too.
- The model file is checked against its SHA-256 at each fetch and before its first use. A damaged file is named, and `mana meaning get` replaces it.
- A restricted memory is found by its words only, and a memory that you dismiss or correct leaves nothing for the search by meaning.
- The model starts when a session opens, so the first search does not wait for it.
- A search in a store of 10,000 memories uses about a quarter less processor time.
- A search returns only the current version of a skill, and an old title that fails the content check shows as withheld. This stays fast in a store with thousands of skills.
- A stdio session ends when its agent goes away, also after a crash. Before, it kept the store, and the next session was refused with "open in another session". A stop that is asked for twice still closes the store.
- Several first writes that arrive at once all succeed.
- A write that is refused leaves no file in the store folder.
- `bench/search.mjs` measures the search on your machine.
- 0.5.0 opens a store of 0.2.0 to 0.4.0 and changes it: an earlier version cannot open it again. `store copy` copies the store before you upgrade, and `store back` puts the copy back. Neither deletes a store. The README has the commands.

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
