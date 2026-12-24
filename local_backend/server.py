"""Servidor local em stdlib: /consultar, /status e /webhook/whatsapp.

Sem FastAPI nem uvicorn, para instalar no Termux. Rotas:
  POST /consultar          {operadora, matricula, cpf}  -> worker Node (WORKER_URL/consultar)
  GET  /status                                          -> {conectado, sessoes}
  POST /webhook/whatsapp   {operadora, matricula, tipo, texto, arquivo_base64[, nome, mime]}
                           -> extrai faturas e envia para VERCEL_WEBHOOK_URL
"""
import base64
import binascii
import hmac
import json
import os
import re
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib import error, request

import extrator

PORT = int(os.environ.get("PORT", "8010"))
WORKER_PORT = int(os.environ.get("WORKER_PORT", "8001"))
WORKER_URL = os.environ.get("WORKER_URL", f"http://127.0.0.1:{WORKER_PORT}").rstrip("/")
WORKER_TOKEN = os.environ.get("WORKER_TOKEN", "")
VERCEL_WEBHOOK_URL = os.environ.get("VERCEL_WEBHOOK_URL", "").rstrip("/")
ALLOW_FAKE_CPF = os.environ.get("ALLOW_FAKE_CPF") == "1"

OPERADORAS = ("coelba", "embasa")
LIMITE_CORPO = 25 * 1024 * 1024
TIMEOUT_WORKER = 60
TIMEOUT_VERCEL = 20


def cpf_valido(cpf: str) -> bool:
    if len(cpf) != 11 or not cpf.isdigit() or cpf == cpf[0] * 11:
        return False
    for t in (9, 10):
        soma = sum(int(cpf[i]) * ((t + 1) - i) for i in range(t))
        dv = (soma * 10 % 11) % 10
        if dv != int(cpf[t]):
            return False
    return True


def somente_digitos(v) -> str:
    return re.sub(r"\D", "", str(v or ""))


def chamar(url: str, metodo: str, corpo: dict | None, timeout: int):
    """Chamada HTTP com token. Devolve (status, dict). Erro de rede vira (502, ...)."""
    dados = json.dumps(corpo).encode("utf-8") if corpo is not None else None
    req = request.Request(
        url,
        data=dados,
        method=metodo,
        headers={"content-type": "application/json", "authorization": f"Bearer {WORKER_TOKEN}"},
    )
    try:
        with request.urlopen(req, timeout=timeout) as r:
            return r.status, _json_seguro(r.read())
    except error.HTTPError as e:
        return e.code, _json_seguro(e.read())
    except (error.URLError, TimeoutError, OSError) as e:
        return 502, {"erro": "destino inacessível", "detalhe": str(e)}


def _json_seguro(bruto: bytes) -> dict:
    try:
        return json.loads(bruto.decode("utf-8") or "{}")
    except (ValueError, UnicodeDecodeError):
        return {"resposta": bruto.decode("utf-8", errors="replace")}


def processar_webhook(corpo: dict) -> tuple[int, dict]:
    operadora = str(corpo.get("operadora", "")).lower()
    if operadora not in OPERADORAS:
        return 400, {"erro": "operadora deve ser coelba ou embasa"}
    matricula = somente_digitos(corpo.get("matricula")) or None
    texto = str(corpo.get("texto") or "")

    faturas = list(extrator.extrair_faturas(texto, matricula))

    arquivo_b64 = corpo.get("arquivo_base64")
    if arquivo_b64:
        try:
            dados = base64.b64decode(arquivo_b64, validate=True)
        except (binascii.Error, ValueError):
            return 400, {"erro": "arquivo_base64 inválido"}
        if len(dados) > LIMITE_CORPO:
            return 413, {"erro": "arquivo grande demais"}
        nome = os.path.basename(str(corpo.get("nome") or "arquivo"))
        sufixo = os.path.splitext(nome)[1] or ".bin"
        with tempfile.NamedTemporaryFile(suffix=sufixo, delete=False) as tmp:
            tmp.write(dados)
            caminho = tmp.name
        try:
            texto_arquivo, _metodo = extrator.ler_texto(caminho, nome)
        except ValueError as e:
            return 415, {"erro": str(e)}
        finally:
            os.unlink(caminho)
        faturas.extend(extrator.extrair_faturas(texto_arquivo, matricula))

    vistos = set()
    unicas = []
    for f in faturas:
        if f["linha_digitavel"] in vistos:
            continue
        vistos.add(f["linha_digitavel"])
        unicas.append({**f, "empresa": operadora, "matricula": matricula or f.get("matricula"), "origem": "whatsapp"})

    if not unicas:
        return 200, {"recebidas": 0, "enviadas": 0}
    if not VERCEL_WEBHOOK_URL:
        return 503, {"erro": "VERCEL_WEBHOOK_URL não configurado", "faturas": len(unicas)}

    status, resposta = chamar_vercel(unicas)
    if status >= 400:
        return 502, {"erro": "Vercel recusou as faturas", "status": status, "detalhe": resposta}
    return 200, {"recebidas": len(unicas), "enviadas": len(unicas), "vercel": resposta}


def chamar_vercel(faturas: list) -> tuple[int, dict]:
    req = request.Request(
        VERCEL_WEBHOOK_URL,
        data=json.dumps({"faturas": faturas}).encode("utf-8"),
        method="POST",
        headers={"content-type": "application/json", "authorization": f"Bearer {WORKER_TOKEN}"},
    )
    try:
        with request.urlopen(req, timeout=TIMEOUT_VERCEL) as r:
            return r.status, _json_seguro(r.read())
    except error.HTTPError as e:
        return e.code, _json_seguro(e.read())
    except (error.URLError, TimeoutError, OSError) as e:
        return 502, {"erro": str(e)}


class Handler(BaseHTTPRequestHandler):
    server_version = "faturas-local/1.0"

    def log_message(self, formato, *args):
        if os.environ.get("LOG_LEVEL") == "debug":
            super().log_message(formato, *args)

    def _enviar(self, status: int, obj: dict):
        dados = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(dados)))
        self.end_headers()
        self.wfile.write(dados)

    def _autorizado(self) -> bool:
        esperado = f"Bearer {WORKER_TOKEN}"
        recebido = self.headers.get("authorization", "")
        return bool(WORKER_TOKEN) and hmac.compare_digest(recebido.encode(), esperado.encode())

    def _corpo(self) -> dict:
        tamanho = int(self.headers.get("content-length") or 0)
        if tamanho > LIMITE_CORPO:
            raise ValueError("corpo grande demais")
        bruto = self.rfile.read(tamanho) if tamanho else b""
        return json.loads(bruto.decode("utf-8") or "{}")

    def do_GET(self):
        if self.path != "/status":
            return self._enviar(404, {"erro": "não encontrado"})
        if not self._autorizado():
            return self._enviar(401, {"erro": "não autorizado"})
        status, dados = chamar(f"{WORKER_URL}/status", "GET", None, 10)
        if status != 200:
            return self._enviar(503, {"conectado": False, "sessoes": {}, "erro": dados.get("erro", "worker indisponível")})
        return self._enviar(200, {
            "conectado": dados.get("whatsapp") == "conectado",
            "sessoes": dados.get("empresas", {}),
        })

    def do_POST(self):
        if not self._autorizado():
            return self._enviar(401, {"erro": "não autorizado"})
        try:
            corpo = self._corpo()
        except (ValueError, json.JSONDecodeError):
            return self._enviar(400, {"erro": "JSON inválido ou corpo grande demais"})

        if self.path == "/consultar":
            operadora = str(corpo.get("operadora", "")).lower()
            matricula = somente_digitos(corpo.get("matricula"))
            cpf = somente_digitos(corpo.get("cpf"))
            if operadora not in OPERADORAS:
                return self._enviar(400, {"erro": "operadora deve ser coelba ou embasa"})
            if not 1 <= len(matricula) <= 30:
                return self._enviar(400, {"erro": "matrícula inválida"})
            if not ALLOW_FAKE_CPF and not cpf_valido(cpf):
                return self._enviar(400, {"erro": "CPF inválido"})
            if ALLOW_FAKE_CPF and len(cpf) != 11:
                return self._enviar(400, {"erro": "CPF deve ter 11 dígitos"})
            status, dados = chamar(f"{WORKER_URL}/consultar", "POST",
                                   {"empresa": operadora, "matricula": matricula, "cpf": cpf}, TIMEOUT_WORKER)
            return self._enviar(status, dados)

        if self.path == "/webhook/whatsapp":
            status, dados = processar_webhook(corpo)
            return self._enviar(status, dados)

        return self._enviar(404, {"erro": "não encontrado"})


def main():
    servidor = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"Servidor local em http://127.0.0.1:{PORT} (worker: {WORKER_URL})", flush=True)
    try:
        servidor.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        servidor.server_close()


if __name__ == "__main__":
    main()
