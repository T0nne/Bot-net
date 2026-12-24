# Termos

## Concessionárias e números

| Empresa | Número do bot (WhatsApp) | Uso |
|---|---|---|
| Coelba | 557133706350 | energia elétrica |
| Embasa | 5571997170999 | água e esgoto |

Os números estão em `worker/config.json`. Se mudarem, atualize lá.

## Palavras-chave dos menus (a verificar)

Estas são as palavras que se espera ver nos menus dos bots. **Nenhuma foi confirmada ainda numa conversa real.** Ao observar um bot, registre aqui o texto exato e a opção numérica correspondente.

- 2ª via / segunda via de fatura
- unidade consumidora
- matrícula
- CPF

Opções numéricas usadas hoje em `worker/config.json` (não confirmadas): Coelba `2`, Embasa `1`.

## Conceitos

- **Coelba**: concessionária de energia elétrica da Bahia.
- **Embasa**: concessionária de água e esgoto da Bahia.
- **Matrícula**: número de cadastro do imóvel ou da ligação na concessionária.
- **CPF**: documento que o bot pede para confirmar a identidade do titular.
- **Linha digitável**: código de 48 dígitos de uma fatura de convênio, usado para pagamento em bancos e lotéricas. Vem em quatro blocos de 11 dígitos, cada um seguido de um dígito verificador.
- **Dígito verificador (DV)**: dígito calculado sobre os outros do bloco para detectar erro de digitação ou de leitura.
- **Mod10**: DV com pesos alternados 2 e 1. Usado quando o 3º dígito da linha é 6 ou 7.
- **Mod11**: DV com pesos de 2 a 9 em ciclo. Usado quando o 3º dígito é 8 ou 9.
- **Identificador de segmento**: 3º dígito da linha digitável. Define o algoritmo de DV.
- **Código de barras**: 44 dígitos montados a partir da linha digitável. Nas posições 5 a 15 fica o valor em centavos.
- **Boleto bancário (47 dígitos)**: formato diferente do convênio. O extrator atual não o trata.
- **Vencimento**: data-limite de pagamento. Só é extraída do texto quando aparece como "vencimento" seguido de data com ano.
- **Webhook**: envio do worker para a API da Vercel (`POST /api/webhook`), com `WORKER_TOKEN`.
- **Túnel**: serviço (Cloudflare Tunnel ou ngrok) que expõe o worker local para a Vercel alcançar.
- **Baileys**: biblioteca não oficial que conecta ao WhatsApp Web. Uso automatizado pode levar a bloqueio do número.
- **OCR**: reconhecimento de texto em imagem, feito pelo Tesseract.
