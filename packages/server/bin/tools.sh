#!/bin/sh
# Installs the tools that adjust the timing of the subtitles. The image build and the `update` command run this file.
# Their releases are x86_64, as the image is.
set -eu

apk add --no-cache python3

python3 -m venv /opt/ffsubsync
/opt/ffsubsync/bin/pip install --no-cache-dir ffsubsync==0.5.1
ln -sf /opt/ffsubsync/bin/ffs /usr/local/bin/ffs

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# download <url> <sha256> <file>
download() {
  wget -qO "$3" "$1"
  echo "$2  $3" | sha256sum -c -
}

download https://github.com/kaegi/alass/releases/download/v2.0.0/alass-linux64 \
  7bd0b9ae7e035d3ba940eacffb21243614df36231d47f21f0b4ce42001ab7fcd "$tmp/alass"
chmod 755 "$tmp/alass"
mv "$tmp/alass" /usr/local/bin/alass

download https://github.com/Schwponaco-org/lapse/releases/download/v2.6.0/lapse-linux-musl-amd64.tar.gz \
  7950052c700fc51435ad7a89aa07f2e9d798874be044489338df588d768a2403 "$tmp/lapse.tar.gz"
mkdir -p /opt/lapse
tar -xzf "$tmp/lapse.tar.gz" -C /opt/lapse --strip-components=1
ln -sf /opt/lapse/lapse /usr/local/bin/lapse

# The server compares this with the tools.sh of its version, and asks for `update` when they differ.
mkdir -p /opt/ladarr
sha256sum "$0" | cut -d ' ' -f 1 > /opt/ladarr/tools.sha256
