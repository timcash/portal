#!/bin/sh
set -eu
root=$(pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/portal-media.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
case "$(uname -s)" in
    Darwin) export MACOSX_DEPLOYMENT_TARGET=15.0 ;;
    Linux) ;;
    *) echo "Media preview supports macOS and Linux" >&2; exit 1 ;;
esac
export CARGO_TARGET_DIR="$root/dev/media/target"
if [ "${1:-}" = test ]; then
    cargo test --release --locked --manifest-path dev/media/Cargo.toml
fi
cargo build --release --locked --manifest-path dev/media/Cargo.toml
mkdir -p "$tmp/src" "$tmp/vendor/lib"
cp src/*.blood "$tmp/src/"
cp dev/media/host.blood "$tmp/src/cli.blood"
cp vendor/lib/* dev/media/target/release/libportal_quic.a "$tmp/vendor/lib/"
sed -e 's/libs: \["hyperdht"/libs: ["portal_quic","hyperdht"/g' package.blood > "$tmp/package.blood"
cd "$tmp"
if [ "${1:-}" = test ]; then
    blood test --release
    blood check
    blood lint
fi
blood build --release -o "$root/portal-media"
