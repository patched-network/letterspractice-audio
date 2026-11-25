#!/bin/bash
# Copy normalize-local.ts output into the shipped tree, dropping the
# ".normalized" suffix: <dir>/cat.normalized.mp3 -> voices/<voice>/words/cat.mp3
#
# Usage: tools/install-normalized.sh <normalized-dir> <voice> <words|arpa|phonemes>
#   voice: c (Colin), r (Rebecca), or any new voices/<name>/
set -euo pipefail

if [ $# -ne 3 ]; then
  echo "Usage: $0 <normalized-dir> <voice> <words|arpa|phonemes>" >&2
  exit 2
fi
SRC="$1"
VOICE="$2"
KIND="$3"
[[ "$VOICE" =~ ^[a-z0-9-]+$ ]] || { echo "voice must be a short lowercase name (c, r, ...)" >&2; exit 2; }
case "$KIND" in words|arpa|phonemes) ;; *) echo "target must be words, arpa or phonemes" >&2; exit 2 ;; esac
DEST="$(cd "$(dirname "$0")/.." && pwd)/voices/$VOICE/$KIND"
mkdir -p "$DEST"

shopt -s nullglob
files=("$SRC"/*.normalized.mp3)
if [ ${#files[@]} -eq 0 ]; then
  echo "No *.normalized.mp3 files in $SRC" >&2
  exit 1
fi
for f in "${files[@]}"; do
  name="$(basename "$f" .normalized.mp3).mp3"
  [ -e "$DEST/$name" ] && verb="replaced" || verb="added"
  cp -f "$f" "$DEST/$name"
  echo "$verb voices/$VOICE/$KIND/$name"
done
