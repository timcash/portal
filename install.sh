#!/bin/sh
# Install the host binary. Development commands live in portal-dev.
set -eu

fail() { printf '%s\n' "$*" >&2; exit 1; }

main() {
    version=v0.2.0
    url="https://github.com/timcash/portal/releases/download/$version"
    case "$(uname -s)-$(uname -m)" in
        Darwin-arm64) platform=macos-arm64 ;;
        Linux-x86_64) platform=linux-x64 ;;
        Linux-aarch64|Linux-arm64) platform=linux-arm64 ;;
        *) fail "Unsupported OS or architecture. See https://github.com/timcash/portal/releases" ;;
    esac
    case "$*" in
        '') asset=portal-$platform ;;
        --help|-h) echo 'Usage: ./install.sh   Set PREFIX to override $HOME/.local'; return ;;
        *) fail "For development, run ./portal-dev setup in the checkout." ;;
    esac
    case "$asset" in
        portal-linux-arm64) expected=55fc3a284ac14cabb81e2ab49b2c0eb77acca4ec0f2515ea7bca067889ce4f98 ;;
        portal-linux-x64) expected=07cf224556233312831e5935c1e3e99498a11baeb3cbbf2a7d92738140dd2eb2 ;;
        portal-macos-arm64) expected=351fa5b39e97b5ef882ebdc719c864a8a4bddf1eb2581c4435d2701dfd48073a ;;
    esac
    tmp=$(mktemp -d "${TMPDIR:-/tmp}/portal.XXXXXXXX")
    trap 'rm -r "$tmp"' EXIT
    trap 'exit 1' HUP INT TERM
    curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 "$url/$asset.tar.gz" -o "$tmp/archive"
    if command -v sha256sum >/dev/null 2>&1; then
        digest=$(sha256sum <"$tmp/archive")
    else
        digest=$(shasum -a 256 <"$tmp/archive")
    fi
    [ "${digest%% *}" = "$expected" ] || fail "SHA-256 mismatch for $asset"
    tar -xf "$tmp/archive" -C "$tmp"
    prefix=${PREFIX:-"$HOME/.local"}
    dest="$prefix/bin/portal"
    data="$prefix/share/timcash-portal/$version"
    mkdir -p "$prefix/bin" "$data"
    if [ -e "$dest" ] || [ -L "$dest" ]; then
        [ -f "$dest" ] && cmp -s "$tmp/portal" "$dest" || fail "Refusing to overwrite $dest. Choose a different PREFIX."
    else
        install -m 755 "$tmp/portal" "$dest"
    fi
    cp -R "$tmp/licenses" "$tmp/NATIVE.md" "$data/"
    printf 'Installed %s\n' "$dest"
    case ":$PATH:" in
        *":$prefix/bin:"*) ;;
        *) printf 'Add %s to your PATH to run portal from anywhere.\n' "$prefix/bin" ;;
    esac
}
main "$@"
