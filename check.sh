#!/bin/sh

cd "$(git rev-parse --show-toplevel)"

if git grep -In '[[:space:]]$' -- ':!package-lock.json'; then
    echo "check.sh: trailing whitespace in the lines above" >&2
    exit 1
fi
if git grep -Il "$(printf '\t')" -- '*.ts' '*.json' '*.md'; then
    echo "check.sh: tab indentation in the files above" >&2
    exit 1
fi
for f in $(git ls-files -- '*.ts' '*.json' '*.md'); do
    if [ -s "$f" ] && [ -n "$(tail -c1 "$f")" ]; then
        echo "check.sh: $f does not end with a newline" >&2
        exit 1
    fi
done

npm test
