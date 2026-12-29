# Search

## Search by meaning

A search finds a memory by its words and by its meaning, in English, French and about 50 other languages. "Do we get time off for extra hours?" finds the note about overtime. It needs no account and no other program.

- A small model runs inside Mana Memory. No text leaves your machine. A new store has the model of Google. A machine with less than 1.8 GB of memory gets the smaller one, Granite, and `node src/cli.ts meaning` says so. With less than 1.5 GB it runs no model, and the words search alone.
- The Docker image holds both models, so it works with no network after the build. Without Docker, fetch one: `node src/cli.ts meaning get` (207 MB from huggingface.co). It names the size and the source before it starts. Without internet it says so and changes nothing: run it again later. Until the model is there, search finds words only, and `agent add` says so.
- The model reads your memories one time in the background, for example after an upgrade from 0.4.0. For 3,000 memories we count about 45 minutes on a busy M4 Mac, and with Granite about 15. Until then the words find them, and each search says that it used words alone.
- The model reads while the server or a session of an agent is open. `node src/cli.ts meaning` counts what it has read.
- If the model fails on a memory, it tries again after 1 minute, 10 minutes, 1 hour and 1 day, with your next search or note. Until it works, the words find that memory, and each search says so. `node src/cli.ts meaning on` starts the tries again.
- Mana Memory checks the model file against its known SHA-256 when it fetches it and before it uses it. If the file is damaged, the words find your memories and `node src/cli.ts meaning` says so. `node src/cli.ts meaning get` replaces it.
- A restricted memory is found by its words only. The model never reads it. What the model wrote about a memory is deleted when you dismiss or correct that memory.
- The model starts when a session of an agent opens. With the model of Google awake, the whole server takes about 1.2 GB of memory at 10,000 memories, and with Granite about 1 GB. After 10 minutes without a search it goes back to about 400 MB.
- `node src/cli.ts meaning` shows its state, and `meaning off` turns it off. With Docker: `docker compose exec mana mana meaning`.

Without Docker you can use the model of Ollama or LM Studio on the same machine instead: set `MANA_MODEL_PROVIDER=ollama` and `MANA_OLLAMA_EMBED_MODEL=embeddinggemma`, or `lmstudio` and `MANA_LM_STUDIO_EMBED_MODEL`. Another address is refused.

### Change the model

| | Google, for a new store | Granite |
| --- | --- | --- |
| Right memory in the first five, of 100 questions | 76 | 66 |
| One search at 10,000 memories | 0.43 seconds | 0.15 seconds |
| First reading of 3,000 memories, in the background | about 45 minutes | about 15 minutes |
| Download | 207 MB | 87 MB |
| Memory of the machine, or of its container | 1.8 GB | 1.5 GB |

Measured on 26 December 2026 on an M4 Mac, with 212 questions on 2,000 invented memories. The first reading is counted from 2,000 memories. In a container with 2 processors and 2 GB of memory, on a busy Mac, the model of Google started in about 12 seconds the first time and in 4 to 6 seconds later. There one search in a store of 3,000 memories took 0.7 to 0.9 seconds, and the first reading 1 to 2 seconds for each memory.

`node src/cli.ts meaning use google` or `meaning use granite` changes the model. With Docker: `docker compose exec mana mana meaning use google`.
The old model goes on answering until the new one has read every memory, also over a restart. When the disk is full, the change waits and the search stays as it was. While both run, the machine needs 2.4 GB of memory.

### The models and their licenses

- **Google:** [EmbeddingGemma 2](https://huggingface.co/google/embeddinggemma-2) of Google DeepMind (Apache 2.0). The files are the [4-bit ONNX form](https://huggingface.co/onnx-community/embeddinggemma-2-ONNX) (Apache 2.0) that the ONNX Community made, a group on Hugging Face. They are not files of Google. The page of the model says that deployments must adhere to the [Gemma Prohibited Use Policy](https://ai.google.dev/gemma/prohibited_use_policy). So read it before you use this model or pass it on.
- **Granite:** [Granite Embedding 97M Multilingual R2](https://huggingface.co/ibm-granite/granite-embedding-97m-multilingual-r2) of IBM (Apache 2.0), in the [4-bit ONNX form](https://huggingface.co/tooape/granite-embedding-97m-multilingual-r2-GBQ4-ONNX) (Apache 2.0) that one person made.

If you share an image that you built, you share these files too. The folder `licenses` in the image has the texts that must go with them.

The models run on [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) of Microsoft (MIT).

## Judged search

With a token of [TypeSafe](https://typesafe.ai), its jev model scores the first 20 results, and the most relevant one comes first.
It is optional and off by default.

```sh
node src/cli.ts judge token
```

It shows what is sent, then takes the token. `node src/cli.ts judge off` turns it off, and `judge on` turns it on again.

With Docker, the command is `docker compose exec mana mana judge token`. Or give the token on the settings page.

- What is sent: each search sends your query and, for up to 20 results, the title, key and an excerpt of at most 600 characters to TypeSafe (`api.typesafe.ai`). A confidential or restricted memory is never sent.
- Each `mana_search` answer says whether it was judged. When TypeSafe does not answer in 2 seconds, the results keep the order of the search. After three failures in a row, search does not wait for it for one minute.
- The token is in a file of the store that only you can read, or in `MANA_JUDGMENT_API_KEY` with `judge on`. No page, command or log shows it. `judge forget` deletes it.
- A copy or a backup of the store folder also holds the token file.
- `compose.yaml` does not pass `MANA_JUDGMENT_API_KEY` to the container. With Docker, use `judge token` or the settings page.
- `mana_retrieve` is not judged.
- TypeSafe has its own terms and prices for your token.

## How fast it is

Each cell with two times holds the middle call and the slow end: 95 of 100 calls are faster than the second number.

| Memories | Question | Search | Whole call of an agent | Right one first | In the first three |
| --- | --- | --- | --- | --- | --- |
| 256 | Same words as the memory | 65 / 78 ms | 71 / 86 ms | 24 of 24 | 24 of 24 |
| 256 | Other words | 67 / 82 ms | 74 / 90 ms | 20 of 24 | 24 of 24 |
| 10,000 | Same words as the memory | 172 / 203 ms | 190 / 225 ms | 24 of 24 | 24 of 24 |
| 10,000 | Other words | 172 / 200 ms | 189 / 216 ms | 17 of 24 | 23 of 24 |

- Measured with Granite: add `--model granite` to the commands below. With the model of Google one search at 10,000 memories takes about 0.43 seconds: see [the two models](#change-the-model).
- Measured on 25 December 2026 on an M4 Mac with 10 cores, in Docker with no network. The Mac was not quiet: other programs used about 6 to 9 of its 10 cores. Middle of three rounds of 96 calls.
- The memories and the questions are invented, in English, by one author, and each question has one clear answer. Your notes are harder: see [What it cannot do yet](../README.md#what-it-cannot-do-yet).
- The meaning costs time. Version 0.4.0, with words alone, needed 98 ms for a whole call at 10,000 memories on the same day, and found none of the 24 memories that were asked for in other words. `meaning off` gives you that search back.
- The first search of a session at 10,000 memories took 0.26 seconds, 3 seconds after the session opened. After 10 minutes without a search the model rests, and the next search waits 1 to 2 seconds for it.

To repeat it, run this in the folder of your clone. It makes a store of its own and deletes it.

```sh
node bench/search.mjs --facts 256
```

Or in Docker with 10,000. That takes about half an hour with Granite and more than two hours with the model of Google, most of it to read the meaning.

```sh
docker run --rm --network none -v "$PWD/bench:/app/bench:ro" --entrypoint node mana-memory:0.6.0 /app/bench/search.mjs --facts 10000
```
