#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
node --check sw.js
node --check scout-nav-protocol.js
for suite in tests/scout/*.cjs; do node "$suite" index.html; done
python3 tests/scout/pipeline.py
