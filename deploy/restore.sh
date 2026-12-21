#!/usr/bin/env sh
# Replaces the database with a backup made by backup.sh
# Run from the deploy folder: ./restore.sh backups/sangamark-<date>.dump
set -eu
cd "$(dirname "$0")"
if [ $# -ne 1 ] || [ ! -f "$1" ]; then
  echo "Usage: ./restore.sh backups/sangamark-<date>.dump" >&2
  exit 1
fi
printf 'This replaces ALL current data with %s. Type "restore" to continue: ' "$1"
read -r answer
[ "$answer" = "restore" ] || { echo "Cancelled."; exit 1; }

docker compose stop app
docker compose exec -T postgres pg_restore -U sangamark -d sangamark --clean --if-exists --no-owner < "$1"
images="${1%.dump}-images.tar.gz"
if [ -f "$images" ]; then
  docker compose run --rm -T --no-deps --entrypoint sh app -c 'rm -rf /data/uploads/* && tar -xzf - -C /data/uploads' < "$images"
fi
docker compose start app
echo "Restored from $1"
