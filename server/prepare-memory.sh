#!/usr/bin/env bash
# Prepare the shared Rust binary without touching per-user memory databases.
set -euo pipefail
umask 077

server_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
source_dir="$server_dir/memory"
cache_dir="${THECAST_MEMORY_BUILD_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/thecast-ai/memory-build}"
mkdir -p "$cache_dir"
exec 9>"$cache_dir/build.lock"
flock -x 9

# systemd user services need not inherit the interactive shell's Cargo PATH.
export PATH="$PATH:$HOME/.cargo/bin"
command -v cargo >/dev/null
command -v rustc >/dev/null
[ -f "$source_dir/Cargo.toml" ] && [ -f "$source_dir/Cargo.lock" ]
fingerprint=$(
  {
    cd "$source_dir"
    find . -type d -name target -prune -o -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum
    cargo --version
    rustc -vV
    uname -sm
  } | sha256sum | cut -d ' ' -f 1
)
binary="$server_dir/thecast-memory"
stamp="$server_dir/.thecast-memory-build"
if [ -x "$binary" ] && [ -f "$stamp" ]; then
  read -r saved_fingerprint saved_binary < "$stamp" || true
  if [ "${saved_fingerprint:-}" = "$fingerprint" ] && [ "${saved_binary:-}" = "$(sha256sum "$binary" | cut -d ' ' -f 1)" ]; then
    exit 0
  fi
fi

# A deployment can preserve an older source mtime. Isolate Cargo artifacts by
# source/toolchain fingerprint so changed source can never reuse stale objects.
target_dir="$cache_dir/target/$fingerprint"
cargo build --locked --release --manifest-path "$source_dir/Cargo.toml" --target-dir "$target_dir"
# Install atomically so running services see either the previous binary or the complete new one.
tmp_binary=$(mktemp "$server_dir/.thecast-memory.XXXXXX")
tmp_stamp=''
cleanup() { rm -f "$tmp_binary" ${tmp_stamp:+"$tmp_stamp"}; }
trap cleanup EXIT
install -m 700 "$target_dir/release/thecast-memory" "$tmp_binary"
mv -f "$tmp_binary" "$binary"
tmp_stamp=$(mktemp "$server_dir/.thecast-memory-stamp.XXXXXX")
printf '%s %s\n' "$fingerprint" "$(sha256sum "$binary" | cut -d ' ' -f 1)" > "$tmp_stamp"
mv -f "$tmp_stamp" "$stamp"
printf '%s\n' 'THECAST-AI: Rust 메모리 바이너리 빌드 및 설치 완료' >&2
