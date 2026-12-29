#!/bin/bash
# try-image.sh <image>: the image holds both models and the licences of its parts, does not run as root,
# and finds a memory by its meaning. The workflow runs it before an image is sent.
set -euo pipefail
image=$1
name="mana-try-$$"
trap 'docker rm -f -v "$name" > /dev/null 2>&1 || true' EXIT
stop() { echo "STOP: $1"; docker logs --tail 20 "$name" 2>/dev/null || true; exit 1; }
inside() { docker run --rm --entrypoint sh "$image" -c "$1"; }

[ "$(inside 'id -u')" != 0 ] || stop "it runs as root."
inside 'test -s /app/LICENSE.md' || stop "its licence is not in it."
# Each package with compiled code of others has the list of their notices, for this very version.
for package in @electric-sql/pglite @electric-sql/pglite-pgvector onnxruntime-web; do
  version=$(inside "node -p \"require('/app/node_modules/$package/package.json').version\"")
  inside "test -s '/app/licenses/${package##*/}-$version-notices.txt'" || stop "the notices of $package $version are not in licenses/."
done
# The build goes on when the model does not load. A person would then have a search by words only.
# Two models: the one of Google, and Granite for a store that has it and for a small machine.
[ "$(inside 'find /app/models -type f -size +10M -exec dirname {} \; | cut -d/ -f1-4 | sort -u | wc -l')" -ge 2 ] || stop "one of the two models is not in it."

# No network: a published image needs none.
docker run -d --name "$name" --network none "$image" > /dev/null
for _ in $(seq 1 90); do
  [ "$(docker inspect -f '{{.State.Health.Status}}' "$name")" = healthy ] && break
  sleep 1
done
[ "$(docker inspect -f '{{.State.Health.Status}}' "$name")" = healthy ] || stop "it does not start."
docker exec "$name" mana remember --key note/office --title Office --text "The office opens at nine in the morning." > /dev/null || stop "it does not store a memory."
for _ in $(seq 1 30); do
  if docker exec "$name" mana search "When can people start their working day in the building?" 2> /dev/null | grep -q "opens at nine"; then echo "ok: $image"; exit 0; fi
  sleep 2
done
stop "it does not find a memory by its meaning."
