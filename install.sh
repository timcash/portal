#!/bin/sh
# Install the CLI with no sudo, or fetch the native libraries for a source build.
set -eu

fail() { printf '%s\n' "$*" >&2; exit 1; }

main() {
    version=v0.1.0
    url="https://github.com/timcash/link/releases/download/$version"
    case "$(uname -s)-$(uname -m)" in
        Darwin-arm64) platform=macos-arm64 ;;
        Linux-x86_64) platform=linux-x64 ;;
        Linux-aarch64|Linux-arm64) platform=linux-arm64 ;;
        *) fail "Unsupported OS or architecture. See https://github.com/timcash/link/releases" ;;
    esac
    case "$*" in
        '') asset=peer-$platform ;;
        --dev)
            [ -f package.blood ] && [ -f src/native.blood ] || fail "Run ./install.sh --dev in the link checkout."
            [ ! -e vendor ] && [ ! -L vendor ] || fail "Move the existing vendor directory aside before reinstalling."
            asset=peer-sdk-$platform ;;
        --help|-h) echo 'Usage: ./install.sh [--dev]   Set PREFIX to override $HOME/.local'; return ;;
        *) fail "Usage: ./install.sh [--dev]" ;;
    esac
    case "$asset" in
        peer-linux-arm64) expected=ac7ded0024ac24f977f8c72f07b67dc996180682fef8f3af18fbbf7e4aa59cae ;;
        peer-linux-x64) expected=c925743cb1e2c3baf2be127e04aa051f12f11abcfcae8d5fdc53f8a05e7af431 ;;
        peer-macos-arm64) expected=ffcfac64e7946984b53401c905a555d6f28519a6aed6ad369d5aaed7196a7a57 ;;
        peer-sdk-linux-arm64) expected=b77a3edef6328d937166b2de63b00a70bfb877f8a5b6a3fef47053f7bdc5402d ;;
        peer-sdk-linux-x64) expected=6633d9757bfa6f2919af654e28f6d21fddd42cef739f448f3ab8c7cf9c498196 ;;
        peer-sdk-macos-arm64) expected=c770c2c01c7822fe90d838f7280f34d9eb13167ab498aa3d63cbff874822e785 ;;
    esac
    tmp=$(mktemp -d "${TMPDIR:-/tmp}/peer.XXXXXXXX")
    trap 'rm -r "$tmp"' EXIT
    trap 'exit 1' HUP INT TERM
    curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 "$url/$asset.tar.gz" -o "$tmp/archive"
    if command -v sha256sum >/dev/null 2>&1; then
        digest=$(sha256sum <"$tmp/archive")
    else
        digest=$(shasum -a 256 <"$tmp/archive")
    fi
    [ "${digest%% *}" = "$expected" ] || fail "SHA-256 mismatch for $asset"
    tar -xzf "$tmp/archive" -C "$tmp"
    if [ "$asset" = "peer-sdk-$platform" ]; then
        mv "$tmp/vendor" ./vendor
        echo "Installed $platform libraries. Run blood test --release and blood build --release -o peer"
        return
    fi
    prefix=${PREFIX:-"$HOME/.local"}
    dest="$prefix/bin/peer"
    data="$prefix/share/timcash-link/$version"
    mkdir -p "$prefix/bin" "$data"
    if [ -e "$dest" ] || [ -L "$dest" ]; then
        [ -f "$dest" ] && cmp -s "$tmp/peer" "$dest" || fail "Refusing to overwrite $dest. Choose a different PREFIX."
    else
        install -m 755 "$tmp/peer" "$dest"
    fi
    cp -R "$tmp/licenses" "$tmp/NATIVE.md" "$data/"
    printf 'Installed %s\n' "$dest"
    case ":$PATH:" in
        *":$prefix/bin:"*) ;;
        *) printf 'Add %s to your PATH to run peer from anywhere.\n' "$prefix/bin" ;;
    esac
}
main "$@"
