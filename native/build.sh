#!/bin/sh
# Builds the simbridge helper into ../bin/simbridge.
set -e
cd "$(dirname "$0")"
mkdir -p ../bin
clang -fobjc-arc -O2 -Wall -Wno-unused-function \
  -framework Foundation -framework IOSurface -framework CoreVideo -framework CoreMedia \
  -framework VideoToolbox -framework CoreImage -framework CoreGraphics -framework ImageIO \
  simbridge.m dtuhid.m -o ../bin/simbridge
echo "built $(cd ../bin && pwd)/simbridge"
