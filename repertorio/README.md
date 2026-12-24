# Repertório

Referência para o bot de faturas. Tudo aqui é documentação ou teste, sem dados reais.

- `termos.md`: glossário, números dos bots e palavras-chave dos menus (a verificar).
- `casos_teste.json`: casos sintéticos para a validação de linha digitável e extração de texto.
- `testar_casos.py`: executa os casos contra `local_backend/extrator.py`.

## Rodar os testes

```bash
cd local_backend && python3 -m venv .venv && . .venv/bin/activate && pip install -r requirements.txt && cd ..
python3 repertorio/testar_casos.py
```

## Regras para contribuir

- Não coloque dados reais de titulares: matrícula, CPF, linha digitável de fatura verdadeira ou nome. Se precisar de um caso real, mascare os dígitos e não os versione.
- Linhas de teste precisam ter DV calculado pelo próprio `extrator.py`. Um número que só parece válido vai dar falso positivo.
- Ao confirmar um menu real, atualize `termos.md` com o texto exato e a opção numérica.
