#!/usr/bin/env bash
# Build Book Buddy locally and deploy it to a remote Nginx host.
#
# Builds LOCALLY (so the gitignored, generated public/data — both the books and
# the CC-CEDICT dictionary — gets copied into dist/ by `vite build`) and rsyncs
# the static build to the server. The server needs no Node, no source, and no
# `npm run seed`: it only serves the files in dist/.
#
# Prereqs on this machine: `npm run seed` + any `npm run ingest` have been run,
# so public/data/{books,dict} exist.
# Usage: ./deploy.sh <ssh-host> [remote-path]
set -euo pipefail

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
	echo "Usage: $0 <ssh-host> [remote-path]" >&2
	exit 2
fi

HOST=$1
TARGET=${2:-/var/www/bookbuddy}

echo "==> Building (tsc --noEmit + vite build)…"
npm run build

# Sanity-check that the generated data actually made it into the build, so we
# don't ship an app with an empty library or no dictionary.
if [ ! -f dist/data/books/index.json ]; then
	echo "ERROR: dist/data/books/index.json missing — did you run 'npm run seed'/'npm run ingest'?" >&2
	exit 1
fi

echo "==> Syncing dist/ -> ${HOST}:${TARGET}"
# --delete prunes old content-hashed assets from previous deploys.
# --rsync-path lets rsync write under /var/www without the dir being user-owned.
rsync -avz --delete \
	--rsync-path="sudo rsync" \
	dist/ "${HOST}:${TARGET}/"

echo "==> Done: ${HOST}:${TARGET}"
