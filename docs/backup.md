# Back up and restore

`store copy` is for an upgrade only, and it stays on the same disk. A backup is one file that you keep somewhere else. It holds all your memories in plain text, so keep it private. While it is written, no other command can open the store.

## With Docker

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

## Without Docker

Close the sessions, and uninstall the Mac service if you run it. Back up:

```sh
node src/cli.ts store backup ~/mana-backup.tgz
```

Put it back:

```sh
node src/cli.ts store restore ~/mana-backup.tgz
```

`store backup` says "The backup is complete" with the path, or "No backup was made" and why. Only a complete backup replaces an earlier one.

## What a restore does

`store restore` opens the store of the file first. Then it moves the store that you had aside and says where: nothing is deleted. That is in `~/.mana-memory-copies`, or in `/data/store-copies` of the Docker volume.
A backup made without Docker can be put back in Docker, and the other way round.
It refuses a backup of a newer version: install that version first.
Both commands refuse a link in the store or in the file, and name it, because a backup holds a link without the files behind it.

If you put a store back in another way, such as `cp -R` or `docker compose cp`, its files can have the wrong owner or rights. The server then refuses it and names the command that repairs it. With Docker, `docker compose logs mana` shows that line.

The agents and their tokens are in the backup, so they work again after it. That includes an agent that you removed after the backup. `store restore` names each agent of the backup that the store moved aside did not have, with the command that removes it. When it cannot compare, for example on a new machine, it names all of them.

`verify` checks the history of the store.
