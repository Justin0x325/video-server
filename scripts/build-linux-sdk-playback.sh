#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-only
set -euo pipefail

if [[ $(uname -s) != Linux || $(uname -m) != x86_64 ]]; then
  printf '%s\n' 'Linux SDK 目前仅支持 Linux x86_64。' >&2
  exit 1
fi

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
revision=bb697228ef67097bc9942ba36e0b04aeac1e75ba
runtime="$root/.runtime"
mkdir -p -- "$runtime"
staging=$(mktemp -d "$runtime/.sdk-build.XXXXXX")
trap 'rm -rf -- "$staging"' EXIT

git init -q "$staging/upstream"
git -C "$staging/upstream" fetch --depth=1 https://github.com/jackotom/hongguo-drama.git "$revision"
[[ $(git -C "$staging/upstream" rev-parse FETCH_HEAD) == "$revision" ]]
git -C "$staging/upstream" checkout -q --detach FETCH_HEAD

python3 -m venv "$staging/venv"
"$staging/venv/bin/python" -m pip --disable-pip-version-check install --index-url https://pypi.org/simple \
  pyinstaller==6.22.3 unicorn==2.1.4 requests==2.34.2 pycryptodome==4.6.0

source_dir="$staging/upstream/scripts/sdk-playback"
vendor_dir="$source_dir/vendor/phone_account"
(
  cd "$staging"
  "$staging/venv/bin/pyinstaller" --noconfirm --clean --onefile --name hongguo-sdk-playback \
    --collect-all unicorn --collect-all Crypto --paths "$vendor_dir" \
    --add-data "$vendor_dir/vendor:vendor" --add-data "$vendor_dir/medusa_wire_tables.json:." \
    "$source_dir/resolve_cli.py"
)

helper="$staging/dist/hongguo-sdk-playback"
response=$(printf '%s\n' '{"cmd":"ping"}' | "$helper" --serve --cache "$staging/cache")
[[ $response == '{"ok":true}' ]]
mv -T -- "$helper" "$runtime/hongguo-sdk-playback"
printf 'Linux SDK 已构建：%s\n' "$runtime/hongguo-sdk-playback"
