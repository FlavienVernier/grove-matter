#!/bin/sh
# Tests of the sketch on a computer (g++ and Node 22 or later), without a board.
set -e
cd "$(dirname "$0")"
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
g++ -std=gnu++17 -Wall -Wextra -Wno-unused-function -Istubs -o "$out/sketch" test_sketch.cpp ../grove_matter_thermostat/Settings.cpp
"$out/sketch"
node test_settings.mjs "$out/sketch"
