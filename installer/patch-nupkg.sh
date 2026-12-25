#!/bin/bash
# Patch a Velopack nupkg's app.asar in place. Usage: patch-nupkg.sh /path/to/package.nupkg
set -e
NUPKG="$1"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

# Extract app.asar from the nupkg (zip).
unzip -p "$NUPKG" lib/app/resources/app.asar > "$TMP/app.asar"

# Run the CLI patcher against the extracted asar.
FLUXER_ASAR="$TMP/app.asar" node "$(dirname "$0")/cli/index.js" > /dev/null

# Rewrite the zip entry in place.
TMPZIP="$TMP/package.zip"
cp "$NUPKG" "$TMPZIP"
zip -d "$TMPZIP" lib/app/resources/app.asar > /dev/null 2>&1 || true
zip -j "$TMPZIP" lib/app/resources/app.asar > /dev/null 2>&1 || (cd "$TMP" && zip -r "$TMPZIP" app.asar lib/app/resources/app.asar > /dev/null)
cp "$TMPZIP" "$NUPKG"