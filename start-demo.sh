#!/usr/bin/env bash
set -e

DEMO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER_DIR="$DEMO_DIR/server"
PID_FILE="$DEMO_DIR/.demo-server.pid"
LOG_FILE="$DEMO_DIR/demo-server.log"
PORT=3001

# Ensure nvm/node is in PATH even when launched from Desktop GUI
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"

# Check if already running
if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
    echo "MIKMAN Demo is already running (PID $(cat "$PID_FILE")). Opening browser..."
else
    echo "Starting MIKMAN Al Neelain Demo Server on http://localhost:$PORT ..."
    cd "$SERVER_DIR"
    setsid nohup node dist/server.js > "$LOG_FILE" 2>&1 < /dev/null &
    echo $! > "$PID_FILE"

    # Wait up to 10s for server to respond
    for i in $(seq 1 20); do
        if curl -s "http://127.0.0.1:$PORT/" >/dev/null 2>&1; then
            break
        fi
        sleep 0.5
    done
fi

echo "Server ready at http://localhost:$PORT"
xdg-open "http://localhost:$PORT" >/dev/null 2>&1 &
