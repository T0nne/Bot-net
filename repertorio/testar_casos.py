"""Executa repertorio/casos_teste.json contra local_backend/extrator.py.

Uso (a partir da raiz do repositório):
    python repertorio/testar_casos.py
"""
import json
import os
import re
import sys

RAIZ = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(RAIZ, "local_backend"))

import extrator  # noqa: E402

CAMINHO = os.path.join(RAIZ, "repertorio", "casos_teste.json")


def obter(caso: dict) -> dict:
    if caso["tipo"] == "linha":
        digitos = re.sub(r"\D", "", caso["entrada"])
        ok, valor = extrator.validar_linha(digitos)
        return {
            "linha": digitos if ok else None,
            "valor_centavos": valor if ok else None,
            "vencimento": None,
            "checksum_valido": ok,
        }
    achados = extrator.extrair_campos(caso["entrada"])
    if not achados:
        resumo = extrator.extrair_resumo(caso["entrada"])
        return {"linha": None, "valor_centavos": resumo["valor_centavos"],
                "vencimento": resumo["vencimento"], "checksum_valido": None}
    f = achados[0]
    return {
        "linha": f["linha_digitavel"],
        "valor_centavos": f["valor_centavos"],
        "vencimento": f["vencimento"],
        "checksum_valido": True,
    }


def main() -> int:
    with open(CAMINHO, encoding="utf-8") as f:
        casos = json.load(f)["casos"]
    falhas = 0
    for caso in casos:
        obtido = obter(caso)
        esperado = caso["esperado"]
        diffs = {k: (esperado[k], obtido.get(k)) for k in esperado if obtido.get(k) != esperado[k]}
        status = "OK  " if not diffs else "FAIL"
        if diffs:
            falhas += 1
        print(f"{status} {caso['id']}")
        for k, (e, o) in diffs.items():
            print(f"      {k}: esperado={e!r} obtido={o!r}")
    print(f"\n{len(casos) - falhas}/{len(casos)} casos passaram")
    return 1 if falhas else 0


if __name__ == "__main__":
    sys.exit(main())
