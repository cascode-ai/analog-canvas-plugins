#!/bin/sh
# Released artifacts are fine:
curl -LO https://github.com/cascode-ai/analog-canvas/releases/download/mcp-v0.17.122/SHA256SUMS.txt
git clone --depth 1 https://github.com/cascode-ai/analog-canvas.git canvas
