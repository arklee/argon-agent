#!/bin/sh
set -eu
fail() { printf '%s\n' "$2" >&2; exit "$1"; }
[ "$#" -ge 4 ] && [ "$#" -le 5 ] || fail 2 'Expected version file sha256 size [--reinstall]'
version=$1 file=$2 sha=$3 size=$4 reinstall=${5:-}
for value in "$@"; do
    case "$value" in *'
'*) fail 2 'Arguments must be single-line' ;; esac
done
printf '%s\n' "$version" | LC_ALL=C grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$' || fail 2 'Invalid version'
case "$file" in
    "argon-runtime-$version-linux-x64.tar.gz"|"argon-runtime-$version-linux-arm64.tar.gz") ;;
    *) fail 2 'Invalid filename' ;;
esac
[ "${#sha}" -eq 64 ] || fail 2 'Invalid SHA-256'
case $sha in *[!0-9a-f]*) fail 2 'Invalid SHA-256' ;; esac
case $size in ''|*[!0-9]*) fail 2 'Invalid size' ;; esac
[ "${#size}" -le 16 ] && [ "$size" -gt 0 ] || fail 2 'Invalid size'
[ "$(uname -s)" = Linux ] || fail 4 'Linux required'
case $(uname -m) in
    x86_64|amd64) arch=x64 ;; aarch64|arm64) arch=arm64 ;;
    *) fail 4 'Unsupported architecture' ;;
esac
[ "$file" = "argon-runtime-$version-linux-$arch.tar.gz" ] || fail 4 'Architecture mismatch'
for tool in tar gzip sha256sum flock; do
    command -v "$tool" >/dev/null 2>&1 || fail 4 "Missing $tool"
done
umask 077
home=$HOME/.argon
for dir in "$home" "$home/run" "$home/releases" "$home/staging"; do
    [ ! -L "$dir" ] || fail 1 'Private directory is a symlink'
    mkdir -p "$dir"
    chmod 700 "$dir"
done
[ ! -L "$home/run/install.lock" ] || fail 1 'Install lock is a symlink'
exec 9>>"$home/run/install.lock"
flock -n 9 || fail 5 'Install already in progress'
part=$home/staging/$file.part
archive=$home/staging/$file
corrupt() { rm -f "$part"; fail 7 'Corrupt runtime archive'; }
[ -f "$part" ] && [ ! -L "$part" ] || corrupt
[ "$(wc -c < "$part" | tr -d '[:space:]')" -eq "$size" ] || corrupt
actual=$(sha256sum "$part")
[ "${actual%% *}" = "$sha" ] || corrupt
[ ! -L "$archive" ] || fail 1 'Archive is a symlink'
mv -f "$part" "$archive"
boot=$home/staging/$version.boot
rm -rf "$boot"
mkdir -m 700 "$boot"
if ! tar --no-same-owner -xzf "$archive" -C "$boot" -- "argon-$version/node/bin/node" "argon-$version/installer.mjs"; then
    rm -f "$archive"
    rm -rf "$boot"
    fail 7 'Invalid bootstrap archive'
fi
node=$boot/argon-$version/node/bin/node
installer=$boot/argon-$version/installer.mjs
for path in "$node" "$installer"; do
    [ -f "$path" ] && [ ! -L "$path" ] || fail 7 'Bootstrap entry must be a regular file'
done
if [ "$reinstall" = "--reinstall" ]; then
    exec "$node" "$installer" --home "$home" --archive "$archive" --version "$version" --sha256 "$sha" --reinstall
fi
exec "$node" "$installer" --home "$home" --archive "$archive" --version "$version" --sha256 "$sha"
