"""Servidor local FastAPI: recebe texto ou arquivo do worker e devolve faturas extraídas."""
import os
import tempfile
from typing import Optional

from fastapi import FastAPI, File, HTTPException, UploadFile
from pydantic import BaseModel

import extrator

LIMITE_BYTES = 15 * 1024 * 1024

app = FastAPI(title="Extrator local de faturas")


class Texto(BaseModel):
    texto: str
    matricula: Optional[str] = None


@app.get("/health")
def health():
    return {
        "ok": True,
        "ocr_disponivel": extrator.ocr_disponivel(),
        "pypdfium2": extrator.pdfium is not None,
    }


@app.post("/extrair-texto")
def extrair_texto(corpo: Texto):
    return {"faturas": extrator.extrair_campos(corpo.texto, corpo.matricula), "metodo": "texto"}


@app.post("/extrair-arquivo")
async def extrair_arquivo(arquivo: UploadFile = File(...)):
    dados = await arquivo.read()
    if len(dados) > LIMITE_BYTES:
        raise HTTPException(status_code=413, detail="arquivo grande demais")
    nome = arquivo.filename or "arquivo"
    sufixo = os.path.splitext(nome)[1] or ".bin"
    with tempfile.NamedTemporaryFile(suffix=sufixo, delete=False) as tmp:
        tmp.write(dados)
        caminho = tmp.name
    try:
        texto, metodo = extrator.ler_texto(caminho, nome)
    except ValueError as e:
        raise HTTPException(status_code=415, detail=str(e))
    finally:
        os.unlink(caminho)
    return {
        "faturas": extrator.extrair_campos(texto),
        "metodo": metodo,
        "ocr_disponivel": extrator.ocr_disponivel(),
    }
