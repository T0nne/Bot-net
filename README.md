# Bot-net: faturas Coelba e Embasa

Bot que consulta faturas pelo WhatsApp (Coelba e Embasa), extrai a linha digitável, valida o dígito verificador e mostra tudo num painel. Parte roda no celular (Termux) e parte na Vercel.

## Arquitetura

```
Vercel (painel + API, Postgres)
   │  POST /consultar ─────────────┐   (WORKER_BASE_URL + WORKER_TOKEN, via túnel)
   │  POST /api/webhook  ◄─────┐   │
                               │   ▼
Termux
  servidor Python (PORT=8010, stdlib)     ◄── túnel expõe esta porta
     POST /consultar           → worker Node (WORKER_URL)
     GET  /status              → {conectado, sessoes}
     POST /webhook/whatsapp    ← worker Node manda texto/arquivo
         └─ extrator.py: linha digitável, DV, valor, vencimento
         └─ envia faturas válidas → VERCEL_WEBHOOK_URL
  worker Node (WORKER_PORT=8001, Baileys)
     conversa com o bot no WhatsApp e encaminha tudo ao WEBHOOK_URL
     serve o painel local e encaminha /api/* para a Vercel
```

- A Vercel nunca fala com o WhatsApp. Ela só guarda e lista faturas, e pede consultas ao servidor local pelo túnel.
- O servidor Python usa só a biblioteca padrão para as rotas. `pypdf`, `pytesseract` e `pillow` ficam para extração e OCR.
- Todas as rotas protegidas exigem `WORKER_TOKEN`. O túnel expõe o servidor Python na internet, então o token é obrigatório.

## Estrutura

```
README.md             este arquivo
repertorio/           termos, casos de teste e testar_casos.py
worker/               Baileys (index.mjs) e fluxos dos bots (config.json)
local_backend/        server.py (stdlib) e extrator.py
frontend/             painel (index.html, app.js, styles.css), extrator.js e ocr.html para o navegador
api/                  funções serverless da Vercel (faturas, upload, webhook, consultar, health)
lib/                  lógica compartilhada da API (fora de api/, porque a Vercel trata cada arquivo de api/ como função)
scripts/              install.sh e run.sh para o Termux
package.json          dependências do worker e da API, e scripts
vercel.json           output em frontend/ e limite de tempo das funções
tsconfig.json         checagem de tipos da API
.env.example          variáveis de ambiente
```

## Validação

Linha digitável de convênio: 48 dígitos, com 4 blocos de 11 dígitos e um DV por bloco. O 3º dígito define o algoritmo: 6 ou 7 usa mod10; 8 ou 9 usa mod11. O valor fica nas posições 5 a 15 do código de barras, em centavos. Linhas que não passam no DV são recusadas.

CPF em `/consultar`: 11 dígitos e DV válido. Com `ALLOW_FAKE_CPF=1`, o DV não é checado (use só para testes).

Boleto bancário de 47 dígitos não é tratado pelo extrator atual.

## Rotas do servidor local (Python, porta PORT)

| Rota | Entrada | Saída |
|---|---|---|
| `POST /consultar` | `{operadora, matricula, cpf}` | repassa ao worker; `202` quando a consulta começa |
| `GET /status` | — | `{conectado, sessoes}` |
| `POST /webhook/whatsapp` | `{operadora, matricula, tipo, texto, arquivo_base64}` (+ `nome`, `mime` para arquivo) | `{recebidas, enviadas, vercel}` |

## 1. Instalação no Termux

Instale o Termux pelo F-Droid (a versão da Play Store está desatualizada).

```bash
pkg install -y git
git clone https://github.com/T0nne/bot-net.git
cd bot-net
bash scripts/install.sh
cp .env.example .env
nano .env          # WORKER_TOKEN, VERCEL_WEBHOOK_URL, VERCEL_API_URL
bash scripts/run.sh
```

Na primeira execução é preciso parear o WhatsApp. Há dois modos:

**Modo QR Code (padrão).** O worker imprime um QR no terminal. No WhatsApp: Configurações > Aparelhos conectados > Conectar aparelho. Precisa de outro aparelho para ler o QR.

**Modo pareamento por código.** Use quando só há um celular, já que não dá para escanear o QR da própria tela. Defina `PAIRING_PHONE` no `.env` com o número do WhatsApp que vai virar o bot, só dígitos, com DDI e DDD:

```bash
PAIRING_PHONE=5571999999999
```

Depois rode `bash scripts/run.sh` e veja `tail -f logs/worker.log`. O worker imprime algo como `CÓDIGO DE PAREAMENTO: ABCD-1234`. No WhatsApp: Aparelhos conectados → Conectar um aparelho → Conectar com número de telefone, e digite o código. O código expira em pouco tempo; se expirar, reinicie o worker com `kill $(cat logs/worker.pid)` e `bash scripts/run.sh`.

Se o WhatsApp recusar o código com "Não foi possível conectar o dispositivo", veja no `logs/worker.log` o `statusCode` que aparece depois de `Conexão fechada`:

- **401**: sessão recusada. Apague `worker/auth/` e pareie de novo.
- **403**: número ou conta bloqueado para essa conexão. Confira o chip.
- **515**: reinício pedido pelo WhatsApp logo após o pareamento. Normalmente o worker reconecta sozinho.

Se o problema for a versão do protocolo, defina `WA_VERSION` com a versão atual do WhatsApp Web, no formato `2,3000,1027934701`. Você encontra o valor no código do WhatsApp Web no navegador (procure o array `version`). Sem essa variável, o worker usa a versão que o Baileys busca sozinho, e o log mostra qual foi usada.

O worker pede o código uma única vez por execução, mesmo que a conexão caia e volte. Se o pareamento já foi feito (pasta `worker/auth/` com credenciais), o código não é pedido de novo. Para parear de novo, apague `worker/auth/`.

O painel local abre em `http://127.0.0.1:8001` (porta `WORKER_PORT`). Acompanhe os logs com `tail -f logs/worker.log logs/servidor.log`.

Os fluxos dos bots estão em `worker/config.json`. Os menus mudam com frequência: observe a conversa real e ajuste os passos. Veja `repertorio/termos.md`.

## 2. Expor o servidor local (Cloudflare Tunnel ou ngrok)

A Vercel precisa alcançar a porta `PORT` (8010):

```bash
pkg install -y cloudflared
cloudflared tunnel --url http://127.0.0.1:8010
```

O comando mostra uma URL `https://algo.trycloudflare.com`. Ela é o valor de `WORKER_BASE_URL` na Vercel. Quick tunnels mudam a cada reinício; para URL fixa, crie um túnel nomeado na sua conta Cloudflare.

Com ngrok: `ngrok http 8010`.

## 3. Banco de dados

Crie um Postgres (Neon, Supabase ou Vercel Postgres) e copie a connection string para `DATABASE_URL`. A tabela `faturas` é criada na primeira requisição. Sem `DATABASE_URL`, a API guarda na memória, o que serve só para testes.

## 4. Variáveis de ambiente

Na Vercel (Project Settings > Environment Variables):

| Variável | Valor |
|---|---|
| `DATABASE_URL` | connection string do Postgres |
| `WORKER_BASE_URL` | URL pública do túnel (porta 8010), sem barra final |
| `WORKER_TOKEN` | mesmo segredo longo do `.env` do Termux |

No Termux (`.env`):

| Variável | Padrão | Uso |
|---|---|---|
| `PORT` | 8010 | porta do servidor Python (a que o túnel expõe) |
| `WORKER_PORT` | 8001 | porta do worker Node e do painel local |
| `WORKER_URL` | `http://127.0.0.1:8001` | onde o Python chama o worker |
| `WEBHOOK_URL` | `http://127.0.0.1:8010/webhook/whatsapp` | onde o worker manda mensagens |
| `PAIRING_PHONE` | — | número com DDI e DDD (só dígitos); ativa o pareamento por código em vez do QR |
| `WORKER_TOKEN` | — | segredo compartilhado |
| `VERCEL_WEBHOOK_URL` | — | `https://seu-projeto.vercel.app/api/webhook` |
| `VERCEL_API_URL` | — | base da Vercel, usada pelo painel local |
| `ALLOW_FAKE_CPF` | 0 | `1` aceita CPF sem checar DV (só testes) |

## 5. Git, push e deploy

No computador com Git e Node (ou no Termux):

```bash
git init
git add .
git commit -m "feat: bot faturas bahia + painel + deploy vercel"
git branch -M main
git remote add origin https://github.com/T0nne/bot-net.git
git push -u origin main

npm install
npx vercel login
npx vercel link
npx vercel deploy --prod
```

Depois do deploy, confira `https://SEU-PROJETO.vercel.app/api/health`: deve responder `ok: true`, e `armazenamento: "postgres"` quando o banco estiver configurado.

## Fluxo completo em produção

**Vercel** (Project Settings > Environment Variables):

- `WORKER_BASE_URL`: URL pública do túnel que aponta para a porta do servidor Python (ex.: `https://algo.trycloudflare.com`), sem barra final.
- `WORKER_TOKEN`: o mesmo segredo do Termux.
- `DATABASE_URL` (opcional, mas necessário para guardar faturas entre execuções).

**Termux** (`.env` na raiz, antes de rodar):

- `WORKER_TOKEN`: o mesmo segredo da Vercel.
- `VERCEL_WEBHOOK_URL`: `https://SEU-PROJETO.vercel.app/api/webhook`. É para onde o servidor Python envia as faturas.
- `WEBHOOK_URL`: `http://127.0.0.1:8010/webhook/whatsapp`. É para onde o worker envia as mensagens do WhatsApp.
- `ALLOW_FAKE_CPF`: `0` em produção. `1` só para testes com CPF fictício.
- `PORT`: `8010`, porta do servidor Python. É a que o túnel expõe.
- Também: `WORKER_PORT=8001`, `PAIRING_PHONE` (se usar pareamento por código) e `VERCEL_API_URL` (para o painel local).

**Ordem de subida:**

1. Servidor Python: sobe junto com o worker pelo `run.sh`, em `PORT` (8010).
2. Worker Node: sobe pelo mesmo `run.sh`, em `WORKER_PORT` (8001), e conecta ao WhatsApp.
3. Túnel: `cloudflared tunnel --url http://127.0.0.1:8010`, em outra sessão. Copie a URL gerada para `WORKER_BASE_URL` na Vercel.

No Termux, com um terminal só:

```bash
bash scripts/run.sh
cloudflared tunnel --url http://127.0.0.1:8010
```

O `cloudflared` fica em primeiro plano, então ele precisa de uma segunda sessão do Termux (ou de `nohup` e `&`) para o `run.sh` continuar disponível.

**Testar o /status com token:**

```bash
# local, direto no Termux
curl -s -H "Authorization: Bearer $WORKER_TOKEN" http://127.0.0.1:8010/status

# pelo túnel, como a Vercel vai chamar
curl -s -H "Authorization: Bearer SEU_WORKER_TOKEN" https://algo.trycloudflare.com/status
```

Resposta esperada: `{"conectado": true, "sessoes": {...}}`. Sem o header, o servidor responde `401`.

## Mensagens interativas (botões e Flows)

O bot da Coelba responde com botões e WhatsApp Flow em vez de menu de texto. O worker trata isso assim:

- **Detecção:** lê `buttonsMessage`, `templateMessage`, `interactiveMessage` (quick reply e `native_flow`), `listMessage` e `flowMessage`. Cada mensagem interativa recebida gera um log `[interativo]` com o tipo, os botões e o `flow_token`, para diagnosticar mudança de formato.
- **Clique:** se um botão tiver o texto listado em `cliques` no `worker/config.json` (ex.: `Começar`, `Continue`), o worker clica nele. O formato da resposta depende do tipo recebido:
  - `buttonsMessage` → `buttonsResponseMessage` (`selectedButtonId`, `selectedDisplayText`, `type: 1`).
  - `templateMessage` → `templateButtonReplyMessage` (`selectedId`, `selectedDisplayText`, `selectedIndex`).
  - `interactiveMessage` (quick reply) → `interactiveResponseMessage` com `nativeFlowResponseMessage` (`name: quick_reply`, `paramsJson` com `id` e `display_text`).
  - `listMessage` → `listResponseMessage` (`singleSelectReply.selectedRowId`).
  - O envio usa `sock.relayMessage`.
- **Flow:** se a mensagem abrir um Flow (`nativeFlowMessage` com `flow_token`/`flow_id`) e `flow.responder` estiver ligado, o worker responde uma vez por `flow_token` com `nfm_reply`. A resposta é montada com `buildNativeFlowResponse` do Baileys e enviada como `interactiveResponseMessage`. O `paramsJson` leva o `flow_token` e os campos definidos em `flow.campos` do `config.json` (ex.: `uc` → matrícula, `cpf` → CPF).
- **Logs:** o log do Flow mostra só o nome dos campos enviados, nunca os valores (matrícula e CPF).
- **Texto:** o texto do corpo da mensagem interativa também vai para o webhook, então o fallback de texto continua funcionando.

**Pontos a confirmar no primeiro teste real:** os nomes dos campos do Flow (`uc` e `cpf`) e o nome do botão de abertura (`galaxy_message`). Eles estão em `worker/config.json` e precisam bater com o JSON do Flow da Coelba. Se o log `[flow]` mostrar campos errados, ajuste só o `config.json`.

## Uso

1. Abra o painel na Vercel, ou em `http://127.0.0.1:8001` no Termux.
2. Em "Token do worker", cole o `WORKER_TOKEN` e salve.
3. Escolha Coelba ou Embasa, informe matrícula e CPF e clique em Consultar.
4. O worker conversa com o bot e manda cada mensagem ao servidor Python, que extrai as faturas e as envia para a Vercel. A tabela atualiza a cada 10 segundos.
5. Para PDF com texto, use "Upload manual". Para foto ou PDF escaneado, use `ocr.html`.

## Testes

```bash
npm run check          # sintaxe do worker e dos módulos Python
npm run typecheck      # tipos da API
npm run test:casos     # casos de repertorio/ contra o extrator
```

## Limites conhecidos

- Baileys é uma biblioteca não oficial. Uso automatizado pode resultar em bloqueio do número; use um chip dedicado.
- Os passos dos bots são palpites até serem confirmados numa conversa real.
- O OCR erra dígitos com frequência. Quando um dígito falha, o DV rejeita a linha: corrija o texto em `ocr.html` antes de salvar.
- Sem `pypdfium2` (caso do Termux), PDF escaneado não passa por OCR; PDF com texto e imagens continuam funcionando.
- Vencimento só é extraído com ano (formato dd/mm/aaaa).
- Boleto bancário de 47 dígitos não é suportado.
