#!/bin/sh
# Install the host binary. Development commands live in portal-dev.
# Source this script in Bash/Zsh to enable portal in the current shell.
# Keep options, traps, temporary names and failures in a subshell.
_portal_install() (
    set -eu
    fail() { printf '%s\n' "$*" >&2; exit 1; }
    ext=tar.gz
    exe=portal
    version=v0.2.0
    url="https://github.com/timcash/portal/releases/download/$version"
    case "$(uname -s)-$(uname -m)" in
        Darwin-arm64) platform=macos-arm64 ;;
        Linux-x86_64) platform=linux-x64 ;;
        Linux-aarch64|Linux-arm64) platform=linux-arm64 ;;
        MINGW*-x86_64|MSYS*-x86_64) platform=windows-x64; ext=zip; exe=portal.exe ;;
        *) fail "Unsupported OS or architecture. See https://github.com/timcash/portal/releases" ;;
    esac
    case "$*" in
        '') asset=portal-$platform ;;
        --help|-h) echo 'Usage: ./install.sh   Set PREFIX to override $HOME/.local'; return ;;
        *) fail "For development, run ./portal-dev setup in the checkout." ;;
    esac
    case "$asset" in
        portal-windows-x64) expected=f637e7af110d0b744a166737a7db315cb8b3a32572ea6577489670283e6bcc1c ;;
        portal-linux-arm64) expected=55fc3a284ac14cabb81e2ab49b2c0eb77acca4ec0f2515ea7bca067889ce4f98 ;;
        portal-linux-x64) expected=07cf224556233312831e5935c1e3e99498a11baeb3cbbf2a7d92738140dd2eb2 ;;
        portal-macos-arm64) expected=351fa5b39e97b5ef882ebdc719c864a8a4bddf1eb2581c4435d2701dfd48073a ;;
    esac
    tmp=$(mktemp -d "${TMPDIR:-/tmp}/portal.XXXXXXXX") || exit 1
    trap 'rm -r "$tmp"' EXIT
    trap 'exit 1' HUP INT TERM
    curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 "$url/$asset.$ext" -o "$tmp/archive" || exit 1
    if command -v sha256sum >/dev/null 2>&1; then
        digest=$(sha256sum <"$tmp/archive")
    else
        digest=$(shasum -a 256 <"$tmp/archive")
    fi
    [ "${digest%% *}" = "$expected" ] || fail "SHA-256 mismatch for $asset"
    if [ "$ext" = zip ]; then unzip -q "$tmp/archive" -d "$tmp" || exit 1
    else tar -xf "$tmp/archive" -C "$tmp" || exit 1; fi
    prefix=${PREFIX:-"$HOME/.local"}
    dest="$prefix/bin/$exe"
    data="$prefix/share/timcash-portal/$version"
    mkdir -p "$prefix/bin" "$data" || exit 1
    if [ -e "$dest" ] || [ -L "$dest" ]; then
        [ -f "$dest" ] && cmp -s "$tmp/$exe" "$dest" || fail "Refusing to overwrite $dest. Choose a different PREFIX."
    else
        install -m 755 "$tmp/$exe" "$dest" || exit 1
    fi
    cp -R "$tmp/licenses" "$tmp/NATIVE.md" "$data/" || exit 1
    "$dest" --help >/dev/null || fail "The downloaded executable could not run on this system."
    printf 'Installed %s\n' "$dest"
    [ -z "${PREFIX:-}" ] && [ "${PORTAL_NO_PROFILE:-0}" != 1 ] || exit 0
    case ":$PATH:" in *":$prefix/bin:"*) exit 0 ;; esac

    # Also make the installation available in future terminals.
    case "${ZSH_VERSION:-}:${SHELL:-}" in
        ?*:*|*:/bin/zsh|*:/usr/bin/zsh) rc="${ZDOTDIR:-$HOME}/.zshrc" ;;
        *) rc="$HOME/.bashrc" ;;
    esac
    line='case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) export PATH="$HOME/.local/bin:$PATH" ;; esac # Portal'
    if ! grep -Fqx "$line" "$rc" 2>/dev/null; then
        printf '\n%s\n' "$line" >>"$rc" || exit 1
        printf 'Enabled portal in %s\n' "$rc"
    fi
)

# A child shell cannot set its parent's PATH. The one-line installer sources
# this file, so this last change applies to the calling terminal too.
_portal_install "$@"
if [ "$?" -eq 0 ]; then
    unset -f _portal_install
    if [ "$#" -eq 0 ]; then
        case ":$PATH:" in
            *":${PREFIX:-$HOME/.local}/bin:"*) ;;
            *) export PATH="${PREFIX:-$HOME/.local}/bin:$PATH" ;;
        esac
        if [ "$(command -v portal)" != "${PREFIX:-$HOME/.local}/bin/portal" ] && [ "$(command -v portal)" != "${PREFIX:-$HOME/.local}/bin/portal.exe" ]; then
            export PATH="${PREFIX:-$HOME/.local}/bin:$PATH"
        fi
        command portal --help
    fi
else
    unset -f _portal_install
    false
fi
