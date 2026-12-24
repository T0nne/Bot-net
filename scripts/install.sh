#!/data/data/com.termux/files/usr/bin/bash
# Instalação no Termux. Sem FastAPI/uvicorn: só stdlib, pypdf, pytesseract e httpx.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

pkg update -y
pkg install -y nodejs-lts python git
# Pillow vem do repositório do Termux (compilar no celular costuma falhar)
pkg install -y python-pillow || echo "python-pillow indisponível: OCR de imagem fica desligado."
pkg install -y tesseract || echo "tesseract indisponível: OCR fica desligado."
pkg install -y tesseract-data-por 2>/dev/null || echo "pacote de idioma português indisponível: OCR usará inglês."

cd "$ROOT/local_backend"
# --system-site-packages para o venv enxergar o Pillow instalado pelo pkg
python -m venv --system-site-packages .venv
. .venv/bin/activate
pip install --upgrade pip
pip install -r requirements.txt
deactivate

cd "$ROOT"
npm install

if [ ! -f .env ]; then
  cp .env.example .env
  echo "Arquivo .env criado. Edite antes de rodar: nano .env"
fi

echo "Instalação concluída. Próximo passo: bash scripts/run.sh"
