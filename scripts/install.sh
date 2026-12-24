#!/data/data/com.termux/files/usr/bin/bash
# Instalação no Termux. Também funciona em Linux, ajustando os nomes dos pacotes.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

pkg update -y
pkg install -y nodejs-lts python git
pkg install -y tesseract || echo "tesseract indisponível: OCR de imagem fica desligado."
pkg install -y tesseract-data-por 2>/dev/null || echo "pacote de idioma português indisponível: OCR usará inglês."

cd "$ROOT/local_backend"
python -m venv .venv
. .venv/bin/activate
pip install --upgrade pip
pip install -r requirements.txt
pip install pypdfium2 || echo "pypdfium2 não instalado: PDF escaneado não passa por OCR (imagens funcionam)."
deactivate

cd "$ROOT"
npm install

if [ ! -f .env ]; then
  cp .env.example .env
  echo "Arquivo .env criado. Edite antes de rodar: nano .env"
fi

echo "Instalação concluída. Próximo passo: bash scripts/run.sh"
