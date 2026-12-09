#!/usr/bin/env bash
DEMO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PID_FILE="$DEMO_DIR/.demo-server.pid"

if [ -f "$PID_FILE" ]; then
    PID=$(cat "$PID_FILE")
    if kill -0 "$PID" 2>/dev/null; then
        kill "$PID"
        echo "Stopped MIKMAN Demo Server (PID $PID)."
    else
        echo "Server process $PID not running."
    fi
    rm -f "$PID_FILE"
else
    echo "No PID file found. Checking port 3001..."
    pkill -f "mikman-demo/server/dist/server.js" 2>/dev/null || true
fi
