#!/data/data/com.termux/files/usr/bin/bash
# Sobe o servidor Python (porta PORT) e o worker Node (porta WORKER_PORT) em segundo plano.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
mkdir -p logs

if [ ! -f .env ]; then
  echo "Crie o .env primeiro: cp .env.example .env"
  exit 1
fi

set -a
. ./.env
set +a

if command -v termux-wake-lock >/dev/null 2>&1; then
  termux-wake-lock || true
fi

parar() {
  if [ -f "logs/$1.pid" ]; then
    kill "$(cat "logs/$1.pid")" 2>/dev/null || true
    rm -f "logs/$1.pid"
  fi
}
parar servidor
parar worker

PY="$ROOT/local_backend/.venv/bin/python"
[ -x "$PY" ] || PY="$(command -v python3)"

nohup "$PY" "$ROOT/local_backend/server.py" >> "$ROOT/logs/servidor.log" 2>&1 &
echo $! > "$ROOT/logs/servidor.pid"

nohup node --env-file="$ROOT/.env" "$ROOT/worker/index.mjs" >> "$ROOT/logs/worker.log" 2>&1 &
echo $! > "$ROOT/logs/worker.pid"

sleep 2
echo "Servidor Python: http://127.0.0.1:${PORT:-8000}/status (precisa do WORKER_TOKEN)"
echo "Painel local:    http://127.0.0.1:${WORKER_PORT:-8001}"
echo "Logs:            tail -f logs/worker.log logs/servidor.log"
echo "Parar:           kill \$(cat logs/worker.pid logs/servidor.pid)"
