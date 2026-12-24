"""Extração de linhas digitáveis de convênio (Coelba/Embasa) com validação de DV."""
import os
import re
import shutil
from typing import Optional

from pypdf import PdfReader

try:
    import pypdfium2 as pdfium
except ImportError:
    pdfium = None

try:
    import pytesseract
    from PIL import Image
except ImportError:
    pytesseract = None
    Image = None

TESSERACT = shutil.which("tesseract")
if pytesseract is not None and TESSERACT:
    pytesseract.pytesseract.tesseract_cmd = TESSERACT

IMAGENS = (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff")
PADRAO_LINHA = re.compile(r"(?:\d[\s.\-]*){48}")


def ocr_disponivel() -> bool:
    return bool(pytesseract is not None and Image is not None and TESSERACT)


def mod10(s: str) -> int:
    soma = 0
    peso = 2
    for ch in reversed(s):
        p = int(ch) * peso
        if p > 9:
            p = p // 10 + p % 10
        soma += p
        peso = 1 if peso == 2 else 2
    r = soma % 10
    return 0 if r == 0 else 10 - r


def mod11(s: str) -> int:
    soma = 0
    peso = 2
    for ch in reversed(s):
        soma += int(ch) * peso
        peso = 2 if peso == 9 else peso + 1
    r = soma % 11
    return 0 if r in (0, 1) else 11 - r


def validar_linha(digitos: str) -> tuple[bool, Optional[int]]:
    if len(digitos) != 48 or not digitos.isdigit():
        return False, None
    ident = digitos[2]
    if ident in "67":
        usa = mod10
    elif ident in "89":
        usa = mod11
    else:
        return False, None

    barcode = ""
    for b in range(4):
        bloco = digitos[b * 12:b * 12 + 12]
        corpo, dv = bloco[:11], int(bloco[11])
        if usa(corpo) != dv:
            return False, None
        barcode += corpo
    valor = int(barcode[4:15])
    return True, (valor if valor > 0 else None)


def extrair_linhas(texto: str):
    vistos = set()
    pos = 0
    while True:
        m = PADRAO_LINHA.search(texto, pos)
        if not m:
            break
        digitos = re.sub(r"\D", "", m.group())
        ok, valor = validar_linha(digitos)
        if ok:
            if digitos not in vistos:
                vistos.add(digitos)
                yield digitos, valor
            pos = m.end()
        else:
            pos = m.start() + 1


def _valor_do_texto(texto: str) -> Optional[int]:
    m = re.search(r"(?:valor|R\$)[^\d]{0,30}(\d{1,3}(?:\.\d{3})*,\d{2})", texto, re.IGNORECASE)
    if not m:
        return None
    return int(m.group(1).replace(".", "").replace(",", ""))


def _vencimento_do_texto(texto: str) -> Optional[str]:
    m = re.search(r"vencimento[^\d]{0,40}(\d{2})/(\d{2})/(\d{4})", texto, re.IGNORECASE)
    return f"{m.group(3)}-{m.group(2)}-{m.group(1)}" if m else None


def extrair_resumo(texto: str) -> dict:
    """Valor e vencimento de uma mensagem, mesmo sem linha digitável."""
    return {"valor_centavos": _valor_do_texto(texto), "vencimento": _vencimento_do_texto(texto)}


def extrair_campos(texto: str, matricula: Optional[str] = None) -> list:
    if not matricula:
        m = re.search(r"matr[ií]cula[^\d]{0,20}(\d{5,20})", texto, re.IGNORECASE)
        matricula = m.group(1) if m else None
    vencimento = _vencimento_do_texto(texto)
    valor_texto = _valor_do_texto(texto)
    return [
        {
            "linha_digitavel": linha,
            "valor_centavos": valor if valor is not None else valor_texto,
            "vencimento": vencimento,
            "matricula": matricula,
            "origem": "upload",
        }
        for linha, valor in extrair_linhas(texto)
    ]


def texto_de_pdf(caminho: str) -> str:
    leitor = PdfReader(caminho)
    return "\n".join((p.extract_text() or "") for p in leitor.pages)


def _tem_idioma(lang: str) -> bool:
    try:
        return lang in pytesseract.get_languages(config="")
    except Exception:
        return False


def ocr_imagem(imagem) -> str:
    lang = "por" if _tem_idioma("por") else "eng"
    return pytesseract.image_to_string(imagem, lang=lang)


def _paginas_pdf(caminho: str) -> list:
    """Imagens das páginas do PDF para OCR. Lista vazia se pypdfium2 não estiver instalado (ex.: Termux)."""
    if pdfium is None:
        return []
    pdf = pdfium.PdfDocument(caminho)
    return [pdf[i].render(scale=2).to_pil() for i in range(len(pdf))]


def ocr_pdf(caminho: str) -> str:
    paginas = _paginas_pdf(caminho)
    return "\n".join(ocr_imagem(imagem) for imagem in paginas)


def ler_texto(caminho: str, nome: str) -> tuple[str, str]:
    ext = os.path.splitext(nome.lower())[1]
    if ext == ".pdf":
        texto = texto_de_pdf(caminho)
        if len(texto.strip()) >= 30:
            return texto, "texto"
        if ocr_disponivel() and pdfium is not None:
            return ocr_pdf(caminho), "ocr"
        return "", "sem_ocr"
    if ext in IMAGENS:
        if not ocr_disponivel():
            return "", "sem_ocr"
        return ocr_imagem(Image.open(caminho)), "ocr"
    if ext in (".txt", ".csv", ".md"):
        with open(caminho, encoding="utf-8", errors="ignore") as f:
            return f.read(), "texto"
    raise ValueError(f"formato não suportado: {ext or 'sem extensão'}")


def extrair_faturas(texto: str = "", matricula: Optional[str] = None) -> list:
    """Faturas (linha digitável, valor, vencimento) encontradas em um texto. Usado pelo webhook."""
    return extrair_campos(texto or "", matricula)
