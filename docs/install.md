# Install and connect

There are two ways. With [Docker](#with-docker), several agents and sessions use the store at the same time.
[Without Docker](#without-docker), one session at a time does, until you turn on the [Mac service](#several-sessions-on-a-mac).
The one prompt sets up the second way.

## With one prompt

Paste this into Claude Code, Codex, or any agent that can run commands on your machine:

```text
Install Mana Memory on this machine and connect yourself to it.
Mana Memory is a self-hosted memory for AI agents: https://github.com/scalarmind/mana-memory
1. Check that Node.js 26.15.1 or later is installed (node -v). If it is not, stop and tell me.
2. Clone the repository into ~/mana-memory. If the folder is there, stop and follow its docs/upgrade.md. Run npm ci --omit=dev in that folder.
3. Run: node ~/mana-memory/src/cli.ts init
   Then run: node ~/mana-memory/src/cli.ts meaning get. It fetches the search model one time (207 MB, from huggingface.co). If it fails, go on: search then finds words only.
4. Run: node ~/mana-memory/src/cli.ts agent add <name>, with a short lowercase name for yourself, such as claude-code or codex. When that agent exists, go on.
5. Add an MCP server named mana, at user scope, that runs: node ~/mana-memory/src/cli.ts mcp --agent <name>
   Claude Code: claude mcp add --scope user mana -- node ~/mana-memory/src/cli.ts mcp --agent <name>
   Codex: codex mcp add mana -- node ~/mana-memory/src/cli.ts mcp --agent <name>
6. Call mana_standing_instructions and follow what it returns. If you can use a new MCP server only after a restart, tell me to restart you and to say "continue the Mana Memory setup".
Then tell me what you changed.
```

At its first session, the agent asks before it writes the Mana Memory rules into its global instruction file (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`). With your yes, every later session uses the memory with no prompt.

## With Docker

The first start builds the image. It takes a few minutes, downloads about 430 MB, and needs 980 MB of disk.
If you had Mana Memory in Docker before, read [Upgrade](upgrade.md) first: a new clone opens the store that you had.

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

## Without Docker

You need Node.js 26.15.1 or later (`node -v` shows yours). Earlier versions of 26 have a [critical security fault](https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability), and Mana Memory does not start on them.

```sh
git clone https://github.com/scalarmind/mana-memory && cd mana-memory \
  && npm ci --omit=dev && node src/cli.ts init
```

Fetch the search model one time (207 MB, from huggingface.co). If this fails, go on: search then finds words only.

```sh
node src/cli.ts meaning get
```

Then connect your agent:

```sh
node src/cli.ts agent add claude-code \
  && claude mcp add --scope user mana -- node "$PWD/src/cli.ts" mcp --agent claude-code
```

Over stdio, the agent name selects the grant, and you need no token.

## First memory

Paste this into the agent that you connected:

```text
I have connected Mana Memory, my long-term memory, to this agent.
Call mana_standing_instructions and follow what it returns: it carries the rules for using it, and it says when to read it again.
```

Then ask your agent: *"Remember that our API uses snake_case field names."*
In a later session, ask it how the API names its fields.

## Several sessions on a Mac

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

### After you upgrade Node or Mana Memory

The service file names the exact Node.js program that installed it, and an upgrade with Homebrew or nvm can remove that program.
After an upgrade of Node.js or of Mana Memory, install the service again:

```sh
npm ci --omit=dev && node src/cli.ts service install
```

If you chose a `--port` or a `--state`, give it again. The agents and their tokens stay valid.

## Notes that you already have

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
- Without Docker, write `node src/cli.ts` in the place of `docker compose exec -T mana mana`. Run `node src/cli.ts meaning off` before the loop and `node src/cli.ts meaning on` after it. Else the model starts again for each note, and each one takes 5 seconds or more.
- A name with an accent or a sign gets a number at the end of its key. Two files with the same key, such as `Plan.md` and `plan.md`, make one memory with two versions.
- You can run it again: a file whose text did not change is not stored again.
