# Bot-net: faturas Coelba e Embasa

Bot que consulta faturas pelo WhatsApp (Coelba e Embasa), extrai a linha digitável, valida o dígito verificador e mostra tudo num painel. Parte roda no celular (Termux) e parte na Vercel.

## Arquitetura

```
Painel (Vercel ou 127.0.0.1:8000)
   │  /api/*  ──────────────►  Vercel (api/, lib/, Postgres)
   │                              ▲
   │  /consultar (via túnel)      │ POST /api/webhook (WORKER_TOKEN)
   ▼                              │
Worker local (worker/, Baileys) ──┘
   │  POST /extrair-texto, /extrair-arquivo
   ▼
Extrator local (local_backend/, FastAPI, porta 8001)
```

- A Vercel nunca fala com o WhatsApp. Ela só guarda e lista faturas, e repassa o pedido de consulta ao worker pelo túnel.
- O worker conversa com o bot, manda o texto e os arquivos recebidos para o extrator e envia as faturas válidas para a Vercel.
- O painel também funciona com o worker sozinho: o worker encaminha `/api/*` para a Vercel.
- Todo acesso protegido exige `WORKER_TOKEN`. Isso vale para `/consultar`, `/status`, `/api/*` na Vercel e no worker. O túnel expõe o worker inteiro, então o token é obrigatório.

## Estrutura

```
README.md             este arquivo
repertorio/           termos, casos de teste e testar_casos.py
worker/               Baileys (index.mjs) e fluxos dos bots (config.json)
local_backend/        FastAPI (server.py) e extrator (extrator.py)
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

Boleto bancário de 47 dígitos não é tratado pelo extrator atual.

## 1. Instalação no Termux

Instale o Termux pelo F-Droid (a versão da Play Store está desatualizada).

```bash
pkg install -y git
git clone https://github.com/T0nne/Bot-net.git
cd Bot-net
bash scripts/install.sh
nano .env          # preencha VERCEL_API_URL, WORKER_TOKEN e PORT
bash scripts/run.sh
```

Na primeira execução, o worker mostra um QR Code. No WhatsApp: Configurações > Aparelhos conectados > Conectar aparelho.

Acompanhe os logs com `tail -f logs/worker.log logs/extrator.log`. Para o processo continuar com a tela apagada, o `run.sh` pede `termux-wake-lock`.

Os fluxos dos bots estão em `worker/config.json`. Os menus mudam com frequência: observe a conversa real e ajuste os passos. Veja `repertorio/termos.md`.

## 2. Expor o worker (Cloudflare Tunnel ou ngrok)

A Vercel precisa alcançar o worker na porta do `PORT`:

```bash
pkg install -y cloudflared
cloudflared tunnel --url http://127.0.0.1:8000
```

O comando mostra uma URL `https://algo.trycloudflare.com`. Ela é o valor de `WORKER_BASE_URL`. Quick tunnels mudam a cada reinício; para URL fixa, crie um túnel nomeado na sua conta Cloudflare.

Com ngrok: `ngrok http 8000`.

## 3. Banco de dados

Crie um Postgres (Neon, Supabase ou Vercel Postgres) e copie a connection string para `DATABASE_URL`. A tabela `faturas` é criada na primeira requisição. Sem `DATABASE_URL`, a API guarda na memória, o que serve só para testes.

## 4. Variáveis de ambiente na Vercel

| Variável | Valor |
|---|---|
| `DATABASE_URL` | connection string do Postgres |
| `WORKER_BASE_URL` | URL pública do túnel, sem barra final |
| `WORKER_TOKEN` | mesmo segredo longo usado no `.env` do worker |

Pelo painel: Project Settings > Environment Variables. Ou pelo terminal, com `vercel env add NOME production`.

## 5. Git, push e deploy

No computador com Git e Node (ou no Termux):

```bash
git init
git add .
git commit -m "feat: bot faturas bahia + painel + deploy vercel"
git branch -M main
git remote add origin https://github.com/T0nne/Bot-net.git
git push -u origin main

npm install
npx vercel login
npx vercel link
npx vercel deploy --prod
```

Depois do deploy, confira `https://SEU-PROJETO.vercel.app/api/health`: deve responder `ok: true`, e `armazenamento: "postgres"` quando o banco estiver configurado.

No `.env` do worker, `VERCEL_API_URL` deve apontar para essa URL.

## Uso

1. Abra o painel (na Vercel ou em `http://127.0.0.1:8000`).
2. Em "Token do worker", cole o `WORKER_TOKEN` e salve.
3. Escolha Coelba ou Embasa, informe matrícula e CPF e clique em Consultar.
4. O worker conversa com o bot, extrai as faturas e envia para `/api/webhook`. A tabela atualiza a cada 10 segundos.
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
- O OCR erra dígitos com alguma frequência. Quando um dígito falha, o DV rejeita a linha: corrija o texto em `ocr.html` antes de salvar.
- Sem `pypdfium2`, PDF escaneado não passa por OCR; imagens continuam funcionando.
- Vencimento só é extraído com ano (formato dd/mm/aaaa).
- Boleto bancário de 47 dígitos não é suportado.
