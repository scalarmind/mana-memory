<p align="center">
  <img src="assets/mana-mark.webp" width="72" height="72" alt="">
</p>

<h1 align="center">Mana Memory</h1>

<p align="center">
  <strong>One memory for your AI agents, on your own computer.</strong><br>
  What you tell Claude Code today, Codex can find tomorrow. Your data stays on your machine.
</p>

<p align="center">
  <a href="CHANGELOG.md">Version 0.6.0</a> ·
  <a href="#license">Free, FSL-1.1-ALv2</a> ·
  macOS or Linux, with Docker or Node.js 26.15.1
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/two-agents-dark.svg">
    <img src="assets/two-agents-light.svg" width="600" alt="A drawing of two agents. On Monday a person tells Claude Code that a wrong reading is marked, never deleted. On Thursday Codex finds that memory and marks the wrong rows.">
  </picture>
</p>

```sh
git clone https://github.com/scalarmind/mana-memory && cd mana-memory && docker compose up -d --wait \
  && docker compose exec mana mana agent add claude-code
```

No Docker? [Use Node.js](docs/install.md#without-docker), or [let your agent install it](docs/install.md#with-one-prompt).

## What you can do with it

**Tell it once.** Say "Remember that …" to an agent. Mana Memory keeps your exact words under a name such as `config/api/names`.
Your other connected agents can find them.

**Ask in other words.** "Do we get time off for extra hours?" finds the note about overtime.
A small model on your machine does this, in English, French and about 50 other languages. [How search works](docs/search.md)

**See what changed.** A correction makes a new version and keeps the old one. Each memory says when it was stored.

**Take it with you.** Mana Memory can keep each memory as a Markdown file in a folder that you choose. [Memories as files](docs/commands.md#your-memories-as-files)

## Quick start

1. Run the commands above. They build the image first: a few minutes, about 430 MB to download, 980 MB on the disk.
2. At the end you see an `export` line with the token of your agent. It shows one time only. Put that line in your shell profile and open a new shell.
3. There, run the `claude mcp add` line that it printed too.
4. Open Claude Code and paste this:

   ```text
   I have connected Mana Memory, my long-term memory, to this agent.
   Call mana_standing_instructions and follow what it returns: it carries the rules for using it, and it says when to read it again.
   ```

5. Say *"Remember that our API uses snake_case field names."* In a new session, ask how the API names its fields.

For the next agent, run `docker compose exec mana mana agent add codex` and connect it the same way.
With your yes, the agent writes short rules into its own instruction file. Later sessions then use the memory without a prompt.

## Works with

| Agent | How it connects |
| --- | --- |
| Claude Code | One command, which `agent add` prints |
| Codex | One command, which `agent add` prints |
| Another agent on your machine that speaks [MCP](https://modelcontextprotocol.io) | Its own settings: `http://127.0.0.1:8765/mcp` with the token, or a program over stdio |

MCP, the Model Context Protocol, is how agents use outside tools. An agent that runs on a website, such as claude.ai, cannot reach your machine.

## Privacy

Your memories are in a folder, or in a Docker volume, on your machine. There is no account and no telemetry, and Mana Memory does not look for updates.

| What leaves your machine | When | To |
| --- | --- | --- |
| Nothing of yours: a download of the program and its search model | When you install or upgrade | GitHub, Docker Hub, npm, Hugging Face |
| What an agent reads from the memory | When you use that agent | The company that runs its model |
| Your question and parts of up to 20 results | Only when you turn on [judged search](docs/search.md#judged-search), with your own token | TypeSafe |

- Each agent has its own token. When you remove the agent, its token opens nothing.
- The server listens on `127.0.0.1` only, so other computers cannot reach it.
- The files are not encrypted by Mana Memory. A program that runs under your user account can read them.

## How it works

```mermaid
flowchart LR
  A["Claude Code"] --> M["Mana Memory<br/>checks the token,<br/>then searches"]
  B["Codex"] --> M
  C["Another MCP agent"] --> M
  M --> S[("Folder on<br/>your disk")]
```

One Node.js process holds the store: a PostgreSQL database inside it ([PGlite](https://pglite.dev)) and a folder of files. You need no database server.

## What it cannot do yet

This is version 0.6.0.

- **One person.** All agents belong to the person who runs it. For a team there is [hosted Mana](https://mana.scalarmind.com), our service with accounts and paid plans.
- **Search misses some.** With 2,000 invented memories, the right one was in the first five results for 76 of 100 questions.
- **No delete for one memory.** You can take a memory out of search, but its text stays on your disk until you delete the store.
- **No backup by itself.** [One command](docs/backup.md) writes everything into one file.
- **No window.** You use your agents, the command line and one settings page.
- **One session at a time without Docker**, until you turn on the [Mac service](docs/install.md#several-sessions-on-a-mac).
- **Not measured above 10,000 memories.** There, one search took 0.43 seconds. [All numbers, and how to repeat them](docs/search.md#how-fast-it-is)
- **Not tried on Windows.** We test on macOS and Linux.
- **Two tools of hosted Mana do nothing here.** `mana_answer` and `mana_evidence_feedback` answer that they are not in this edition.

## Questions

**Why not a `CLAUDE.md` file?**

For one agent and a short list, such a file is enough. Mana Memory is for several agents and a list that grows: they search it, and each correction keeps the version before. We do not claim that your agent answers better with it.

**Can I bring the notes that I have?**

Yes. [A short loop](docs/install.md#notes-that-you-already-have) stores each Markdown file of a folder as one memory.

**How do I move it to another computer?**

[Back it up there and restore it here](docs/backup.md). Your agents keep their access. The backup file is not encrypted.

**How do I upgrade?**

[With one command](docs/upgrade.md). An earlier version cannot open the store after it, so a copy of the store is made first.

**How do I remove it?**

[Three steps](docs/commands.md#delete-everything) delete the store, the program and the entries in your agents.

## Guides

[Install and connect](docs/install.md) · [Search](docs/search.md) · [Commands](docs/commands.md) · [Back up and restore](docs/backup.md) · [Upgrade](docs/upgrade.md) · [Changes](CHANGELOG.md)

## Report a fault

[Open an issue](https://github.com/scalarmind/mana-memory/issues/new/choose). Everybody can read it, so do not paste a token or a private memory.
For a security problem, follow [SECURITY.md](SECURITY.md). For ideas and pull requests, read [CONTRIBUTING.md](CONTRIBUTING.md).

## License

You may use, change and share Mana Memory for free, at home and at work, but not in a commercial product or service that competes with ours.
Two years after we publish a version, you may also use that version under the Apache License 2.0.

The full text is the Functional Source License 1.1 (FSL-1.1-ALv2): [LICENSE.md](LICENSE.md). Everybody can read the code. By the usual definition it is "source-available", not "open source".
The search models and their runtime have licenses of their own: [EmbeddingGemma 2](licenses/embeddinggemma-2.txt), [Granite Embedding](licenses/granite-embedding-97m-multilingual-r2.txt) and [ONNX Runtime Web](licenses/onnxruntime-web.txt).
EmbeddingGemma 2 also has [rules of use](docs/search.md#the-models-and-their-licenses). Read them before you pass it on.
