#!/usr/bin/env bash
# Builds shellmail.mcpb, the one-click Claude Desktop bundle, from this package.
# Usage: npm run build:mcpb   (output: clients/mcp/shellmail.mcpb, attach it to the GitHub release)
set -euo pipefail
cd "$(dirname "$0")/.."
npm run build
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
cp -R dist manifest.json icon.png package.json package-lock.json README.md "$stage"/
cp ../../LICENSE "$stage"/LICENSE
(cd "$stage" && npm ci --omit=dev --ignore-scripts --silent)
npx -y @anthropic-ai/mcpb@2 validate "$stage/manifest.json"
npx -y @anthropic-ai/mcpb@2 pack "$stage" shellmail.mcpb
