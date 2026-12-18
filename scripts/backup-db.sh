#!/bin/sh
# Daily Postgres backup for mywallet (run on the host, e.g. from a systemd timer).
# Keeps the last 30 dumps in $BACKUP_DIR. Data inside is the same client-side encrypted payloads the apps write.
set -eu
BACKUP_DIR="${BACKUP_DIR:-/root/backups/mywallet-db}"
KEEP="${KEEP:-30}"
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
out="$BACKUP_DIR/mywallet-$(date -u +%Y%m%d-%H%M%S).sql.gz"
docker exec mywallet-db pg_dump -U mywallet -d mywallet --no-owner | gzip -9 > "$out.tmp"
mv "$out.tmp" "$out"
chmod 600 "$out"
ls -1t "$BACKUP_DIR"/mywallet-*.sql.gz | tail -n +$((KEEP + 1)) | xargs -r rm -f
echo "backup ok: $out ($(du -h "$out" | cut -f1))"
