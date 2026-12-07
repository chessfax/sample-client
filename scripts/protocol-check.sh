#!/usr/bin/env bash
# Fails unless protocol/ is chessfax/protocol at the tag and commit in PROTOCOL_VERSION ("<tag> <commit>"),
# without that repository's .github/ and scripts/. The same check as chessfax/relay's.
#   scripts/protocol-check.sh          compare with chessfax/protocol on GitHub
#   scripts/protocol-check.sh <dir>    compare with a local clone of chessfax/protocol
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
read -r tag commit < PROTOCOL_VERSION
[ -n "${commit:-}" ] || { echo "PROTOCOL_VERSION must read \"<tag> <commit>\"" >&2; exit 1; }
remote=https://github.com/chessfax/protocol.git
if [ $# -gt 0 ]; then
  tagged=$(git -C "$1" rev-parse "$tag^{commit}")
else
  tagged=$(git ls-remote "$remote" "refs/tags/$tag^{}" | cut -f1)
  [ -n "$tagged" ] || tagged=$(git ls-remote "$remote" "refs/tags/$tag" | cut -f1)
fi
if [ "$tagged" != "$commit" ]; then
  echo "chessfax/protocol $tag is ${tagged:-missing}, not $commit as PROTOCOL_VERSION says" >&2
  exit 1
fi
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
mkdir "$scratch/tag" "$scratch/here"
if [ $# -gt 0 ]; then
  git -C "$1" archive "$commit" | tar -x -C "$scratch/tag"
else
  curl -fsSL --retry 3 --max-time 60 "https://github.com/chessfax/protocol/archive/$commit.tar.gz" \
    | tar -xz -C "$scratch/tag" --strip-components=1
fi
rm -rf "$scratch/tag/.github" "$scratch/tag/scripts"
git archive HEAD protocol | tar -x -C "$scratch/here"
if ! diff -r "$scratch/tag" "$scratch/here/protocol"; then
  echo "protocol/ at HEAD is not chessfax/protocol $tag ($commit)" >&2
  exit 1
fi
echo "protocol/ is chessfax/protocol $tag ($commit)"
