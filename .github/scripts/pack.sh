#!/usr/bin/env bash
# Builds the extension ZIP the same way `gnome-extensions pack` would name it.
# Prints the path of the created ZIP on stdout.
set -euo pipefail

out_dir="${1:-dist}"
uuid="$(jq -r '.uuid' metadata.json)"
zip_path="${out_dir}/${uuid}.shell-extension.zip"

files=(metadata.json ./*.js)
for optional in stylesheet.css schemas locale icons; do
  [[ -e "$optional" ]] && files+=("$optional")
done

mkdir -p "$out_dir"
rm -f "$zip_path"
zip -qr "$zip_path" "${files[@]}"
echo "$zip_path"
