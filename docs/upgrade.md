# Upgrade

Close the sessions of your agents, then run the commands in the folder of your clone.
The records, the agents and their tokens stay. Version 0.6.0 opens a store of 0.2.0 or later and changes it: an earlier version cannot open it again. So `store copy` copies the store first, on the same disk.
If a command fails, run the same commands again.

With Docker:

```sh
git checkout main && git pull && docker compose build \
  && docker compose stop && docker compose run --rm mana store copy \
  && docker compose up -d --wait
```

Without Docker (if you run the Mac service, run `node src/cli.ts service uninstall` first, and [install it again](install.md#after-you-upgrade-node-or-mana-memory) at the end):

```sh
git checkout main && git pull && npm ci --omit=dev \
  && node src/cli.ts store copy && node src/cli.ts meaning get
```

If `store copy` says that the store is open in another session (pid 1234), a session of an agent still runs. A session of 0.4.0 can stay behind after you closed its window. Uninstall the Mac service first if you run it, because it starts again. Then end the session with `kill 1234`, with the number that you see, and run the commands again.

We tried it with 10,000 memories from 0.3.0 and from 0.4.0: no memory, version or file was lost, and the server answered again in about 10 seconds, plus the time to build the image. The model needs longer: see [how long the first reading takes](search.md#search-by-meaning).

A store of 0.5.0 or 0.5.1 keeps its model, Granite, and reads nothing again. [Change the model](search.md#change-the-model) when you want the better one.

## If you started the new version without a copy

The new version makes the copy itself, before it changes the store. With Docker this also happens when you deleted the folder and cloned it again: the store is not in the folder but in the Docker volume `mana-memory_mana-data`, and the new version finds it there. Docker takes that name from the folder. In a folder with another name you get a new, empty store, and the old one stays in its volume.

The log says "This version upgrades the store" and where the copy is. With Docker, look with `docker compose logs mana`.
The copy needs as much free space as the store, plus 256 MB. When there is less, or when the copy cannot be written, the server does not start, changes nothing in the store and says why in the log. Free some space and start it again.

## Go back to the earlier version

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
An agent that you removed after the upgrade has access again: `store back` names it, with the command that removes it. Run that command after the step that brings the earlier version back. The new version would upgrade the store again.

These commands never delete a store. The server never deletes a copy either. The copies are in `~/.mana-memory-copies`, or in `/data/store-copies` of the Docker volume. They hold your memories, so delete them when all is well: `rm -rf ~/.mana-memory-copies`, or `docker compose run --rm --entrypoint rm mana -rf /data/store-copies`.
