#!/bin/bash

set -o errexit -o pipefail

host="${1:?usage: npm run sync -- <host>}"
app_dir='/var/www/virgo-api/app'
package=$(jq -r '.name' package.json)
paths=(index.js config.js package.json package-lock.json cli cert src indexer systemd)

local_files=$(git ls-files --cached --others --exclude-standard -- "${paths[@]}" | while IFS= read -r file; do [ -e "$file" ] && printf '%s\n' "$file"; done | sort -u)

remote_extra=$(ssh "voyager@$host" bash -s -- "$app_dir" "$package" <<'EOF'
comm -13 <(dpkg -L "$2" | sort) <(find "$1" -path '*/node_modules' -prune -o -path '*/cert' -prune -o -type f -print | sort) | sed "s#^$1/##"
EOF
)

stale=$(comm -23 <(printf '%s\n' "$remote_extra" | sed '/^$/d' | sort) <(printf '%s\n' "$local_files"))
if [ -n "$stale" ]; then
	echo "Removing from $host:"
	printf '%s\n' "$stale"
	printf '%s\n' "$stale" | ssh "voyager@$host" "cd '$app_dir' && xargs -r -d '\n' sudo rm -f --"
fi

files=$({ git diff --name-only --diff-filter=d HEAD -- "${paths[@]}"; git ls-files --others --exclude-standard -- "${paths[@]}"; } | sort -u)
if [ -n "$files" ]; then
	echo "Copying to $host:"
	printf '%s\n' "$files"
	printf '%s\n' "$files" | rsync -rltp --files-from=- --rsync-path='sudo rsync' ./ "voyager@$host:$app_dir/"
fi

if [ -z "$stale" ] && [ -z "$files" ]; then
	echo 'No changed files'
	exit 0
fi

ssh "voyager@$host" sudo systemctl restart virgo-api
