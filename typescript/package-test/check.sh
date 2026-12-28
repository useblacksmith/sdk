#!/bin/sh
# Packs the package and tests the tarball as a customer's project would use it.
# The project is a copy of this directory outside the package, so nothing
# resolves from the package's own node_modules.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

cd "$here/.."
npm run build
npm pack --pack-destination "$work"
tarball=$(ls "$work"/*.tgz)

mkdir "$work/consumer"
cp "$here"/consumer.ts "$here"/package.json "$here"/tsconfig*.json "$work/consumer"
cd "$work/consumer"
npm install --no-audit --no-fund
npm install --no-audit --no-fund --no-save "$tarball"

npx tsc -p tsconfig.json
npx tsc -p tsconfig.bundler.json
node consumer.ts
npx publint "$tarball" --strict
# The package is ES modules only, so a CommonJS require of it is expected to fail.
npx attw "$tarball" --profile esm-only
