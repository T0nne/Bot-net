#!/data/data/com.termux/files/usr/bin/bash
# Sobe o servidor Python (PORT, padrão 8010) e o worker Node (WORKER_PORT, padrão 8001) em segundo plano.
# Depois, o túnel (cloudflared) expõe a PORT para a Vercel.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
mkdir -p logs

if [ ! -f .env ]; then
  echo "Crie o .env primeiro: cp .env.example .env"
  exit 1
fi

# Carrega o .env e exporta tudo para os processos filhos
set -a
. ./.env
set +a

PORT="${PORT:-8010}"
WORKER_PORT="${WORKER_PORT:-8001}"
WORKER_URL="${WORKER_URL:-http://127.0.0.1:${WORKER_PORT}}"
WEBHOOK_URL="${WEBHOOK_URL:-http://127.0.0.1:${PORT}/webhook/whatsapp}"
ALLOW_FAKE_CPF="${ALLOW_FAKE_CPF:-0}"
export PORT WORKER_PORT WORKER_URL WEBHOOK_URL ALLOW_FAKE_CPF

if [ -z "${WORKER_TOKEN:-}" ]; then
  echo "WORKER_TOKEN está vazio no .env. Defina o mesmo valor configurado na Vercel."
  exit 1
fi
if [ -z "${VERCEL_WEBHOOK_URL:-}" ]; then
  echo "Aviso: VERCEL_WEBHOOK_URL vazio. Faturas extraídas não serão enviadas à Vercel."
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
parar servidor
parar worker

PY="$ROOT/local_backend/.venv/bin/python"
[ -x "$PY" ] || PY="$(command -v python3)"

nohup "$PY" "$ROOT/local_backend/server.py" >> "$ROOT/logs/servidor.log" 2>&1 &
echo $! > "$ROOT/logs/servidor.pid"

nohup node --env-file="$ROOT/.env" "$ROOT/worker/index.mjs" >> "$ROOT/logs/worker.log" 2>&1 &
echo $! > "$ROOT/logs/worker.pid"

sleep 3

CODIGO="$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${WORKER_TOKEN}" "http://127.0.0.1:${PORT}/status" || echo 000)"
echo "Servidor Python  : http://127.0.0.1:${PORT}  (/status respondeu HTTP ${CODIGO})"
echo "Worker Node      : http://127.0.0.1:${WORKER_PORT}  (painel local)"
echo "Logs             : tail -f logs/servidor.log logs/worker.log"
echo "Parar tudo       : kill \$(cat logs/worker.pid logs/servidor.pid)"
if [ "$CODIGO" != "200" ]; then
  echo "Atenção: /status não respondeu 200. Veja logs/servidor.log antes de expor o túnel."
fi
