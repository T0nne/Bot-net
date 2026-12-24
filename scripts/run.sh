#!/data/data/com.termux/files/usr/bin/bash
# Sobe o extrator (FastAPI, porta 8001) e o worker (Baileys + painel, porta PORT) em segundo plano.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
mkdir -p logs

if [ ! -f .env ]; then
  echo "Crie o .env primeiro: cp .env.example .env"
  exit 1
fi

if command -v termux-wake-lock >/dev/null 2>&1; then
  termux-wake-lock || true
fi

parar() {
  if [ -f "logs/$1.pid" ]; then
    kill "$(cat "logs/$1.pid")" 2>/dev/null || true
    rm -f "logs/$1.pid"
  fi
}
parar extrator
parar worker

(
  cd "$ROOT/local_backend"
  nohup .venv/bin/uvicorn server:app --host 127.0.0.1 --port 8001 >> "$ROOT/logs/extrator.log" 2>&1 &
  echo $! > "$ROOT/logs/extrator.pid"
)

(
  nohup node --env-file="$ROOT/.env" worker/index.mjs >> "$ROOT/logs/worker.log" 2>&1 &
  echo $! > "$ROOT/logs/worker.pid"
)

PORTA="$(grep -E '^PORT=' .env | cut -d= -f2 | tr -d ' ')"
sleep 2
echo "Extrator: http://127.0.0.1:8001/health"
echo "Painel local: http://127.0.0.1:${PORTA:-8000}"
echo "Logs: tail -f logs/worker.log logs/extrator.log"
echo "Parar: kill \$(cat logs/worker.pid logs/extrator.pid)"
