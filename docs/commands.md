# Commands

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
| `meaning use google`, `meaning use granite` | Changes the model of the search by meaning. |
| `verify` | Checks that the history of the store is intact. |
| `store copy`, `store back` | Copies the store before an [upgrade](upgrade.md), or puts that copy back. A new version that finds no such copy makes it at its first start. Stop the server and the sessions first. |
| `store backup <file>`, `store restore <file>` | Writes the whole store as [one file](backup.md), or puts it back. Stop the server and the sessions first. With Docker, use the commands of that page. |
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
  <img src="../assets/settings-and-file.webp" width="820" alt="The settings page with the export folder and judged search, beside a memory as a Markdown file">
</p>

## Delete everything

The files of an export folder stay.

- With Docker: `MANA_EXPORT_FOLDER= docker compose down --volumes --rmi local` in the folder of your clone. The empty value at the start also removes a volume that is left when you set an export folder later.
- Without Docker: run `node src/cli.ts service uninstall` if you use the Mac service. Then delete `~/.mana-memory`, and `~/.mana-memory-copies` if it is there.
- In each agent: `claude mcp remove --scope user mana` or `codex mcp remove mana`, and delete the block from `<!-- mana-memory:begin -->` to `<!-- mana-memory:end -->` in `~/.claude/CLAUDE.md` or `~/.codex/AGENTS.md`.
