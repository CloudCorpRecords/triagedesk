#!/bin/bash
# Double-click this file on macOS to install (first run only) and open Triage Desk.
set -e
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is needed to run Triage Desk. Install it from https://nodejs.org and double-click this file again."
  read -r -p "Press Enter to close..."
  exit 1
fi

if [ ! -d "app/node_modules" ]; then
  echo "First-time setup: installing Triage Desk (takes ~10 seconds)..."
  npm --prefix app install
fi

echo "Opening Triage Desk..."
npm --prefix app start
