#!/usr/bin/env bash
# Step 1 of the owner cutover: dump, secrets, nothing destructive.
set -euo pipefail
C=shadhil-postgres-0bjahklz8gtdtr4do4r7ae6m
umask 077

TS=$(date -u +%Y%m%dT%H%M%SZ)
docker exec "$C" pg_dump -U shadhil -d shadhil_crm -Fc > "/root/shadhil-pre-cutover-$TS.dump"
ls -l "/root/shadhil-pre-cutover-$TS.dump"
# A dump that was never restored is not a backup: prove it lists.
docker run --rm -v "/root/shadhil-pre-cutover-$TS.dump:/tmp/d.dump:ro" postgres:16-alpine \
  pg_restore -l /tmp/d.dump | wc -l

if [ ! -s /root/.shadhil-owner-pw ]; then
  openssl rand -base64 24 | tr -d '/+=' | cut -c1-24 > /root/.shadhil-owner-pw
fi
if [ ! -s /root/.shadhil-seed-pw ]; then
  openssl rand -base64 24 | tr -d '/+=' | cut -c1-24 > /root/.shadhil-seed-pw
fi
wc -c /root/.shadhil-owner-pw /root/.shadhil-seed-pw
echo "dump and secrets ready"
