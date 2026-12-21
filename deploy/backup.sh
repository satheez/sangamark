#!/usr/bin/env sh
# Saves the whole database to backups/sangamark-<date>.dump
# Run from the deploy folder: ./backup.sh
set -eu
cd "$(dirname "$0")"
mkdir -p backups
file="backups/sangamark-$(date +%Y%m%d-%H%M%S).dump"
docker compose exec -T postgres pg_dump -U sangamark -d sangamark --format=custom > "$file"
docker compose exec -T app tar -czf - -C /data/uploads . > "${file%.dump}-images.tar.gz"
echo "Backup written to $file and ${file%.dump}-images.tar.gz"
