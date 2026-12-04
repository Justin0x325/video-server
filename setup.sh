#!/usr/bin/env bash
set -euo pipefail
umask 077

die() { printf '%s\n' "$*" >&2; exit 1; }
mode=${1:-start}
[[ $# -le 1 ]] || die '用法：bash setup.sh [--check | --install-only]'
case $mode in
  start|--check|--install-only) ;;
  -h|--help) printf '用法：bash setup.sh [--check | --install-only]\n'; exit 0 ;;
  *) die '用法：bash setup.sh [--check | --install-only]' ;;
esac

cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
root=$(pwd -P)
[[ -f package-lock.json && -f main.js && -f python_service.py ]] || die '请在 HG_Server 完整源码目录运行脚本。'
runtime=$root/.runtime
staging=
worker_pid=
api_pid=
cleanup() {
  for pid in "$api_pid" "$worker_pid"; do
    [[ -z $pid ]] || kill -TERM "$pid" 2>/dev/null || true
  done
  for pid in "$api_pid" "$worker_pid"; do
    [[ -z $pid ]] || wait "$pid" 2>/dev/null || true
  done
  [[ $staging != "$runtime"/.install.* ]] || rm -rf -- "$staging"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

[[ $(uname -s) == Linux ]] || die '本脚本用于 Linux，请在服务器上运行。'
kernel=$(uname -r)
machine=$(uname -m)
libc=$(getconf GNU_LIBC_VERSION 2>/dev/null || true)
glibc=${libc#glibc }
if [[ -r /etc/os-release ]]; then
  while IFS='=' read -r key value; do
    if [[ $key == PRETTY_NAME ]]; then printf '系统版本 %s\n' "${value//\"/}"; break; fi
  done < /etc/os-release
fi
printf '系统架构 %s · 内核 %s · %s\n' "$machine" "$kernel" "${libc:-glibc 未识别}"

# Fixed release assets and SHA-256 from the publishers' release records.
node_release=v24.23.0
python_release=20261124
ffmpeg_release=autobuild-2026-11-30-12-45
case $machine in
  x86_64)
    node_arch=x64
    python_arch=x86_64
    ffmpeg_arch=linux64
    node_hash=87245483164e626bcc267117435d5642609c53df37a26cc51d9545cc9956b49a
    python_hash=7e1adaea26c959d13aa1120be1ae62a1ea1bb52adcb382679fffe9217e22adff
    ffmpeg_hash=e74164b65c9ea1487ace76af2c1ff7b3b1476bd4d62bd584b0fd986e0a8f3222
    ;;
  aarch64|arm64)
    node_arch=arm64
    python_arch=aarch64
    ffmpeg_arch=linuxarm64
    node_hash=bf65da170e4379961830989f2ae8e56cc537797ff836568da955ea66a267a7fd
    python_hash=518e24b37e356775d82d5609cd9d48e27e211381a39ae416381ba696bf76c25c
    ffmpeg_hash=3cf9679bd93da40c3c0baa18ad2ecff319e9a2ebca69633aa4b6095340bf1171
    ;;
  *) die "自动安装支持 x86_64 与 aarch64，当前架构为 $machine。" ;;
esac
node_name=node-$node_release-linux-$node_arch
python_name=cpython-3.12.16+$python_release-$python_arch-unknown-linux-gnu-install_only_stripped
ffmpeg_prefix=ffmpeg-n8.1.3-1018-g945159fc5b-$ffmpeg_arch-gpl
ffmpeg_name=$ffmpeg_prefix-shared-8.1

export PATH="$runtime/$node_name/bin:$runtime/$ffmpeg_name/bin:$runtime/$ffmpeg_prefix-8.1/bin:$PATH"

version_at_least() {
  [[ $1 =~ ^([0-9]+)\.([0-9]+) ]] || return 1
  (( BASH_REMATCH[1] > $2 || (BASH_REMATCH[1] == $2 && BASH_REMATCH[2] >= $3) ))
}

node_ready() {
  node -e 'const db = new (require("node:sqlite").DatabaseSync)(":memory:"); db.exec("SELECT 1"); if (+process.versions.node.split(".")[0] < 24) process.exit(1)' \
    >/dev/null 2>&1 && npm --version >/dev/null 2>&1
}
python_bin=
python_ready() {
  local candidate path
  if (( $# == 0 )); then
    set -- python3 python3.15 python3.14 python3.13 python3.12 python3.11 python3.10 "$runtime/$python_name/bin/python3"
  fi
  for candidate in "$@"; do
    path=$(command -v "$candidate") || continue
    if "$path" -c 'import sys, ssl, http.server; sys.exit(sys.version_info < (3, 10))' >/dev/null 2>&1; then
      python_bin=$path
      return 0
    fi
  done
  return 1
}
ffmpeg_ready() { ffmpeg -version >/dev/null 2>&1 && ffprobe -version >/dev/null 2>&1; }
npm_ready() { node -e 'require("axios"); import("openhongguo").catch(() => process.exit(1))' >/dev/null 2>&1; }

modern_host() {
  version_at_least "$glibc" 2 28 && version_at_least "$kernel" 4 18
}

missing=0
if node_ready; then printf 'Node.js %s，npm %s\n' "$(node --version)" "$(npm --version)"; else
  missing=1
  if modern_host; then printf '缺少可用的 Node.js 24 或 npm，可自动安装。\n'; else
    die '当前内核或 glibc 不满足 Node.js 官方包要求（内核 >= 4.18、glibc >= 2.28）。请使用较新的 Linux 环境，或将本机已验证能运行 node:sqlite 的 Node.js 24 和 npm 加入 PATH。'
  fi
fi
if python_ready; then
  printf '%s · %s\n' "$("$python_bin" --version)" "$python_bin"
else
  missing=1
  version_at_least "$glibc" 2 17 || die '当前 glibc 不满足自动安装 Python 的要求（>= 2.17）。'
  printf '缺少可用的 Python 3.10+，可自动安装。\n'
fi
if ffmpeg_ready; then printf 'FFmpeg 与 FFprobe 已可用。\n'; else
  missing=1
  modern_host || die '自动下载的 FFmpeg 要求内核 >= 4.18、glibc >= 2.28。请在当前环境提供可运行的 ffmpeg 和 ffprobe。'
  printf '缺少可用的 FFmpeg 或 FFprobe，可自动安装。\n'
fi
if [[ $mode == --check ]]; then
  if ! npm_ready; then printf '项目 npm 依赖未就绪。\n'; missing=1; fi
  exit "$missing"
fi

for cmd in sha256sum mktemp; do
  command -v "$cmd" >/dev/null || die "缺少基础命令 $cmd，请由服务器环境提供后重试。"
done
mkdir -p -- "$runtime"
staging=$(mktemp -d "$runtime/.install.XXXXXX")

verified_archive() {
  [[ -s $1 ]] && printf '%s  %s\n' "$2" "$1" | sha256sum -c - >/dev/null 2>&1
}

download_archive() {
  local url=$1 partial=$2 hash=$3 status=0 http_code
  local -a options=(-fL --show-error --connect-timeout 10 --max-time 600 --speed-limit 1024 --speed-time 20
    --proto '=https' --proto-redir '=https' --write-out '%{http_code}' -o "$partial")
  if verified_archive "$partial" "$hash"; then return; fi
  if [[ -s $partial ]]; then
    printf '继续下载，已有 %s 字节。\n' "$(wc -c < "$partial")"
    http_code=$(curl "${options[@]}" --continue-at - "$url") || status=$?
    if (( status == 33 )) || [[ $http_code == 416 ]]; then
      printf '下载站不接受当前续传位置，重新下载。\n'
      rm -f -- "$partial"
      status=0
      http_code=$(curl "${options[@]}" "$url") || status=$?
    fi
  else
    http_code=$(curl "${options[@]}" "$url") || status=$?
  fi
  if (( status != 0 )); then
    die "下载中断（curl $status，HTTP ${http_code:-000}）。已下载部分会保留，重新运行 ./setup.sh 可续传。若 GitHub 发布包始终无法下载，可将已下载的原始发布包放到 $(dirname -- "$partial")。"
  fi
  if ! verified_archive "$partial" "$hash"; then
    rm -f -- "$partial"
    die '下载包的 SHA-256 校验失败，重新运行脚本可以重试。'
  fi
}

install_archive() {
  local name=$1 url=$2 hash=$3 checker=$4 component=$5 destination=$runtime/$1 filename archive partial bundled
  shift 5
  command -v tar >/dev/null || die '缺少解包命令 tar。'
  [[ ! -e $destination ]] || die "本地依赖目录不可用。请检查 $destination 后重试。"
  mkdir -p -- "$runtime/archives"
  filename=${url##*/}
  filename=${filename//%2B/+}
  archive=$runtime/archives/$filename
  partial=$archive.part
  bundled=$root/vendor/$component/$filename
  if [[ ! -f $archive && -f $bundled ]]; then
    archive=$bundled
  fi
  if [[ -f $archive ]]; then
    printf '检查本地安装包 %s\n' "${archive##*/}"
    verified_archive "$archive" "$hash" || die "本地安装包 ${archive##*/} 的 SHA-256 校验失败。"
  else
    if ! verified_archive "$partial" "$hash"; then
      command -v curl >/dev/null || die '缺少下载命令 curl。'
      printf '下载 %s\n发布地址 %s\n' "$name" "$url"
      download_archive "$url" "$partial" "$hash"
    fi
    archive=$partial
  fi
  printf '正在解包并检查 %s\n' "$name"
  mkdir -p -- "$staging/$name"
  if [[ $url == *.tar.xz ]] && ! command -v xz >/dev/null; then
    "$python_bin" -c 'import lzma, shutil, sys
with lzma.open(sys.argv[1], "rb") as source:
    shutil.copyfileobj(source, sys.stdout.buffer)' "$archive" | \
      tar -xf - --strip-components=1 --no-same-owner -C "$staging/$name"
  else
    tar -xf "$archive" --strip-components=1 --no-same-owner -C "$staging/$name"
  fi
  if ! PATH="$staging/$name/bin:$PATH" "$checker" "$@"; then
    die "$name 下载成功但无法运行。请检查当前操作系统版本、libstdc++ 与目录执行权限。"
  fi
  mv -T -- "$staging/$name" "$destination"
  [[ $archive != "$partial" ]] || rm -f -- "$partial"
  hash -r
}

node_ready || install_archive "$node_name" "https://nodejs.org/dist/$node_release/$node_name.tar.gz" "$node_hash" node_ready node
if [[ -z $python_bin ]]; then
  install_archive "$python_name" "https://github.com/astral-sh/python-build-standalone/releases/download/$python_release/${python_name/+/%2B}.tar.gz" "$python_hash" python_ready python "$staging/$python_name/bin/python3"
  python_ready "$runtime/$python_name/bin/python3" || die '本地 Python 安装后无法运行。'
fi
if ! ffmpeg_ready; then
  if ! command -v xz >/dev/null && ! "$python_bin" -c 'import lzma' >/dev/null 2>&1; then
    die '缺少 xz 和 Python lzma 模块，无法解压 FFmpeg。请提供其一，或使用已安装的 FFmpeg。'
  fi
  install_archive "$ffmpeg_name" "https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/$ffmpeg_release/$ffmpeg_name.tar.xz" "$ffmpeg_hash" ffmpeg_ready ffmpeg
fi

read -r lock_hash _ < <(sha256sum package-lock.json)
installed_hash=
if [[ -f $runtime/npm.lock ]]; then read -r installed_hash < "$runtime/npm.lock" || true; fi
if [[ $installed_hash != "$lock_hash" ]] || ! npm_ready; then
  npm_bundle=$root/vendor/npm
  if [[ -f $npm_bundle/lock.sha256 && $(< "$npm_bundle/lock.sha256") == "$lock_hash" ]]; then
    printf '从仓库安装 npm 依赖。\n'
    npm cache add --offline --ignore-scripts --cache "$staging/npm-cache" -- "$npm_bundle"/*.tgz
    npm ci --offline --ignore-scripts --omit=dev --no-audit --no-fund --cache "$staging/npm-cache"
  else
    npm ci --omit=dev --no-audit --no-fund
  fi
  npm_ready || die 'npm 依赖安装后仍无法加载。'
  printf '%s\n' "$lock_hash" > "$runtime/npm.lock"
fi
rm -rf -- "$staging"
staging=
printf '运行依赖已就绪。\n'
if [[ $mode == --install-only ]]; then
  printf 'Python %s\n' "$python_bin"
  for cmd in node ffmpeg ffprobe; do printf '%s %s\n' "$cmd" "$(command -v "$cmd")"; done
  exit 0
fi

export HG_DOWNLOAD_SERVICE_DATA=${HG_DOWNLOAD_SERVICE_DATA:-$root/state}
export HG_DOWNLOAD_SERVICE_OUTPUT=${HG_DOWNLOAD_SERVICE_OUTPUT:-$root/downloads}
export HG_DOWNLOAD_SERVICE_PORT=${HG_DOWNLOAD_SERVICE_PORT:-8787}
export HG_PYTHON_SERVICE_PORT=${HG_PYTHON_SERVICE_PORT:-8080}
export HG_PYTHON_SERVICE_HOST=${HG_PYTHON_SERVICE_HOST:-127.0.0.1}

[[ $HG_DOWNLOAD_SERVICE_DATA == /* && $HG_DOWNLOAD_SERVICE_OUTPUT == /* ]] || die '资料目录和下载目录须使用绝对路径。'
mkdir -p -- "$HG_DOWNLOAD_SERVICE_DATA" "$HG_DOWNLOAD_SERVICE_OUTPUT"
output_probe=$(mktemp "$HG_DOWNLOAD_SERVICE_OUTPUT/.hardlink-check.XXXXXX")
if ! ln -- "$output_probe" "$output_probe.link"; then
  rm -f -- "$output_probe"
  die '下载目录须支持硬链接，请通过 HG_DOWNLOAD_SERVICE_OUTPUT 选择其他目录。'
fi
rm -f -- "$output_probe" "$output_probe.link"

token_from_file() {
  local file=$1 temp token
  if [[ ! -e $file ]]; then
    temp=$(mktemp "$runtime/.token.XXXXXX")
    "$python_bin" -c 'import secrets; print(secrets.token_hex(32))' > "$temp"
    ln -- "$temp" "$file" 2>/dev/null || [[ -f $file ]]
    rm -f -- "$temp"
  fi
  chmod 600 -- "$file"
  read -r token < "$file"
  [[ $token =~ ^[0-9a-f]{64}$ ]] || die "无法读取有效密钥 $file"
  printf '%s' "$token"
}
if [[ -z ${HG_DOWNLOAD_SERVICE_TOKEN:-} ]]; then
  HG_DOWNLOAD_SERVICE_TOKEN=$(token_from_file "$runtime/worker-token")
fi
if [[ -z ${HG_PYTHON_SERVICE_TOKEN:-} ]]; then
  HG_PYTHON_SERVICE_TOKEN=$(token_from_file "$runtime/api-token")
  printf 'API 密钥文件 %s\n' "$runtime/api-token"
fi
export HG_DOWNLOAD_SERVICE_TOKEN HG_PYTHON_SERVICE_TOKEN

wait_for_health() {
  "$python_bin" - "$@" <<'PY'
import http.client
import os
import sys
import time

host, port, token_name, pid = sys.argv[1:]
for attempt in range(30):
    try:
        os.kill(int(pid), 0)
    except ProcessLookupError:
        break
    conn = http.client.HTTPConnection(host, int(port), timeout=1)
    try:
        conn.request('GET', '/v1/health', headers={'Authorization': f'Bearer {os.environ[token_name]}'})
        if conn.getresponse().status == 200:
            sys.exit(0)
    except (OSError, http.client.HTTPException):
        pass
    finally:
        conn.close()
    time.sleep(0.25)
sys.exit(1)
PY
}

for port in "$HG_DOWNLOAD_SERVICE_PORT" "$HG_PYTHON_SERVICE_PORT"; do
  [[ $port =~ ^[1-9][0-9]{0,4}$ ]] && (( port <= 65535 )) || die "端口无效 $port"
done
[[ $HG_DOWNLOAD_SERVICE_PORT != "$HG_PYTHON_SERVICE_PORT" ]] || die 'Python 和 Node 的端口必须不同。'
node main.js &
worker_pid=$!
wait_for_health 127.0.0.1 "$HG_DOWNLOAD_SERVICE_PORT" HG_DOWNLOAD_SERVICE_TOKEN "$worker_pid" || die 'Node Worker 未就绪，请检查上方日志。'
"$python_bin" python_service.py &
api_pid=$!
health_host=$HG_PYTHON_SERVICE_HOST
[[ $health_host != 0.0.0.0 ]] || health_host=127.0.0.1
wait_for_health "$health_host" "$HG_PYTHON_SERVICE_PORT" HG_PYTHON_SERVICE_TOKEN "$api_pid" || die 'Python API 未就绪，请检查上方日志。'
printf '服务已就绪，API 监听 %s:%s。按 Ctrl+C 停止。\n' "$HG_PYTHON_SERVICE_HOST" "$HG_PYTHON_SERVICE_PORT"
while kill -0 "$worker_pid" 2>/dev/null && kill -0 "$api_pid" 2>/dev/null; do sleep 1; done
die '有服务进程已退出，请检查上方日志。'
