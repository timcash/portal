#!/bin/sh
# Install the host binary. Development commands live in portal-dev.
# Source this script in Bash/Zsh to enable portal in the current shell.
# Keep options, traps, temporary names and failures in a subshell.
_portal_install() (
    set -eu
    fail() { printf '%s\n' "$*" >&2; exit 1; }
    exe=portal
    version=v0.5.4
    url="https://github.com/timcash/portal/releases/download/$version"
    case "$(uname -s)-$(uname -m)" in
        Darwin-arm64) platform=macos-arm64 ;;
        Linux-x86_64) platform=linux-x64 ;;
        Linux-aarch64|Linux-arm64) platform=linux-arm64 ;;
        MINGW*|MSYS*) fail "On Windows, run install.ps1 in PowerShell." ;;
        *) fail "Unsupported OS or architecture. See https://github.com/timcash/portal/releases" ;;
    esac
    case "$*" in
        '') asset=portal-$platform ;;
        --help|-h) echo 'Usage: ./install.sh   Set PREFIX to override $HOME/.local'; return ;;
        *) fail "For development, run ./portal-dev setup in the checkout." ;;
    esac
    case "$asset" in
        portal-linux-arm64) expected=c6d704bac60890526002df6d5d81b406c12856ba48bd40004980e9f99d145ad0 ;;
        portal-linux-x64) expected=8168cc97bb77d71ddde58c854eed91909b3d8c9b1e5d9ab8252e62dcfccc15ea ;;
        portal-macos-arm64) expected=cd7cef9d76f7f6d0a5dc339372d3c68613896ccbc0c99196c3cc4079ac9383c1 ;;
    esac
    tmp=$(mktemp -d "${TMPDIR:-/tmp}/portal.XXXXXXXX") || exit 1
    trap 'rm -r "$tmp"' EXIT
    trap 'exit 1' HUP INT TERM
    if command -v curl >/dev/null 2>&1; then
        curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 "$url/$asset.tar.gz" -o "$tmp/archive" || exit 1
    elif command -v wget >/dev/null 2>&1; then
        wget -qO "$tmp/archive" "$url/$asset.tar.gz" || exit 1
    else
        fail "Download $url/$asset.tar.gz in your browser. No curl or wget found."
    fi
    sha256() {
        if command -v sha256sum >/dev/null 2>&1; then
            sha256sum <"$1"
        else
            shasum -a 256 <"$1"
        fi
    }
    digest=$(sha256 "$tmp/archive")
    [ "${digest%% *}" = "$expected" ] || fail "SHA-256 mismatch for $asset"
    tar -xzf "$tmp/archive" -C "$tmp" || exit 1
    prefix=${PREFIX:-"$HOME/.local"}
    dest="$prefix/bin/$exe"
    data="$prefix/share/timcash-portal/$version"
    mkdir -p "$prefix/bin" "$data" || exit 1
    [ ! -L "$dest" ] || fail "Refusing to overwrite a link at $dest."
    if [ -e "$dest" ]; then
        [ -f "$dest" ] || fail "Not a regular file: $dest"
        old=$(sha256 "$dest")
        new=$(sha256 "$tmp/$exe")
        case "${old%% *}" in
            "${new%% *}") ;;
            ee065febc098f69544a9beae6935d6d49065ad8a7b4e51c2206fa03602597699|010b8e416da46035f424ec7c2f057da2fbf64d46db3be9ee7074b21862ea6d58|2258d49a1858adb7dff012cb293e29db837c4a44688957ea8ca9f7d59623ea20|c2c385b01c1aa0c8da4bebd5a02e8bde60e0d4002486d9290de9a4aeccbac564|48bd5adf11d2861ab5525c05a19188d787a4829e2a4e2df7502fd45468dd0883|f8c623f4e31588111f5bbbe915269160176f61d4b5fca86fa57c44d859225718|0f4a450c17ec2317b30762989191ffe193376cda0b2ad42090f7e22550c79bc5|febe7d7889821dcf520ebf47202bb2cf481b1db9a84025fa0c332db9d110138b|c7fcba110916c1e0cb20c7f42833c95c9a7f37da9eadfdc8fa54fcaa1cc8ccd4|6f2c4581abd4b15de75b4244b2b293ff4b1092f54859b04846e3fd6099054cc4|6e2473bcdd6b58b7b411631b9cb71ab435d3514710e8e115d200a937659849c4|678b25525a0bcfe9bc7d774c05ec7cf4b4b04b5d4e19ff6996a39ca5e98b5a15|072af6da5482b47b79c8fcea850a4ce956306014e440e17ae8b694145600a9b8|f71d81d2f15b83c8a127822711cc4cec762f7cb181af88f9535f4ea8cb2ca9d9|651c3125dcb2d9eb59cbe200fd82dbc1c3dd975a52f77c18808f5b577b261630|9430e237329e060f6b6128fbcf1f5dbd68d39767b545bcd788d2e108b83e9218|080f9e2f68e3c523864c54e88642542acaaf3e68386b29abb7d43479fbbe4a20|6cba2ad1664792f815850c8a223faeb6179ed171e1f3e80ad6a3230c65fa9dab|f086978a26a39925fe92fe9e24e99a32aff3aa2bffd291f6d98b8e1921bfb69d|66e328d3786d129f8592a294f5c257f638bbb0767dc11fce91ca232a8fe81ba6) ;;
            *) fail "Refusing to overwrite $dest. Choose a different PREFIX." ;;
        esac
    fi
    # Stage on the destination filesystem. /tmp may be mounted noexec.
    stage=$(mktemp -d "$prefix/bin/.portal.XXXXXXXX") || exit 1
    trap 'rm -r "$tmp" "$stage"' EXIT
    mv "$tmp/$exe" "$stage/$exe" || exit 1
    chmod 755 "$stage/$exe" || exit 1
    "$stage/$exe" --help >/dev/null || fail "The downloaded executable could not run on this system."
    cp -R "$tmp/licenses" "$tmp/NATIVE.md" "$data/" || exit 1
    mv -f "$stage/$exe" "$dest" || exit 1
    printf 'Installed %s\n' "$dest"
    [ -z "${PREFIX:-}" ] && [ "${PORTAL_NO_PROFILE:-0}" != 1 ] || exit 0
    case ":$PATH:" in *":$prefix/bin:"*) exit 0 ;; esac

    # Also make the installation available in future terminals.
    login=
    case "${ZSH_VERSION:-}:${SHELL:-}" in
        ?*:*|*:/bin/zsh|*:/usr/bin/zsh) rc="${ZDOTDIR:-$HOME}/.zshrc" ;;
        *)
            rc="$HOME/.bashrc"
            # Login Bash reads just the first existing login profile.
            for profile in .bash_profile .bash_login .profile; do
                if [ -f "$HOME/$profile" ]; then login="$HOME/$profile"; break; fi
            done
            login=${login:-$HOME/.profile} ;;

    esac
    line='case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) export PATH="$HOME/.local/bin:$PATH" ;; esac # Portal'
    for rc in "$rc" "$login"; do
        [ -n "$rc" ] || continue
        grep -Fqx "$line" "$rc" 2>/dev/null && continue
        printf '\n%s\n' "$line" >>"$rc" || exit 1
        printf 'Enabled portal in %s\n' "$rc"
    done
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
        if [ "$(command -v portal)" != "${PREFIX:-$HOME/.local}/bin/portal" ]; then
            export PATH="${PREFIX:-$HOME/.local}/bin:$PATH"
        fi
        command portal --help
    fi
else
    unset -f _portal_install
    false
fi
