#!/bin/sh
# Read-only; no Node, jq, temporary files, or service startup.
one_line() { tr '\r\n' '  '; }
os=$(uname -s 2>/dev/null | tr '[:upper:]' '[:lower:]')
case $(uname -m 2>/dev/null) in
    x86_64|amd64) arch=x64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) arch=other ;;
esac
glibc=$(getconf GNU_LIBC_VERSION 2>/dev/null || :)
case "$glibc" in
    'glibc '*) glibc=${glibc#glibc } ;;
    *) glibc=$(ldd --version 2>/dev/null | sed -n '1p')
       case "$glibc" in
           *GLIBC*|*'GNU libc'*) glibc=$(printf '%s\n' "$glibc" | sed 's/.* //') ;;
           *) glibc= ;;
       esac ;;
esac
missing=
for tool in tar gzip sha256sum flock; do
    command -v "$tool" >/dev/null 2>&1 || missing="${missing}${missing:+ }$tool"
done
home=$(CDPATH= cd -P -- "$HOME" 2>/dev/null && pwd -P)
current=
if [ -d "$HOME/.argon/current" ]; then
    target=$(CDPATH= cd -P -- "$HOME/.argon/current" 2>/dev/null && pwd -P)
    if [ "$target" = "$home/.argon/releases/dev" ]; then
        current=dev
    elif [ -f "$HOME/.argon/current/BUILD.json" ]; then
        current=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$HOME/.argon/current/BUILD.json" | sed -n '1p')
    fi
fi
installed=
for release in "$HOME/.argon/releases/"*; do
    [ -d "$release" ] || continue
    installed="${installed}${installed:+ }${release##*/}"
done
status=
if [ -x "$HOME/.argon/current/bin/argon" ]; then
    status=$("$HOME/.argon/current/bin/argon" status 2>/dev/null || :)
fi
linger=$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null) || linger=
case "$linger" in yes|no) ;; *) linger= ;; esac
systemd_user=
if systemctl --user show-environment >/dev/null 2>&1; then systemd_user=yes; fi
for key in os arch glibc missing home current installed status linger systemd_user; do
    case $key in
        os) value=$os ;; arch) value=$arch ;; glibc) value=$glibc ;;
        missing) value=$missing ;; home) value=$home ;; current) value=$current ;;
        installed) value=$installed ;; status) value=$status ;;
        linger) value=$linger ;; systemd_user) value=$systemd_user ;;
    esac
    printf '%s=' "$key"
    printf '%s' "$value" | one_line
    printf '\n'
done
