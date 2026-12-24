import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';

const aqui = path.dirname(fileURLToPath(import.meta.url));
const RAIZ = path.resolve(aqui, '..');
const FRONT = path.join(RAIZ, 'frontend');
const AUTH_DIR = path.join(aqui, 'auth');
const CONFIG = JSON.parse(await readFile(path.join(aqui, 'config.json'), 'utf8'));

const PORT = Number(process.env.WORKER_PORT || 8001);
const TOKEN = process.env.WORKER_TOKEN || '';
// Só dígitos, com DDI e DDD (ex.: 5571999999999). Se definida, pareia por código em vez de QR.
const PAIRING_PHONE = String(process.env.PAIRING_PHONE || '').replace(/\D/g, '');
let pairingCodePedido = false;
const VERCEL = (process.env.VERCEL_API_URL || '').replace(/\/$/, '');
const WEBHOOK_URL = process.env.WEBHOOK_URL || `http://127.0.0.1:${process.env.PORT || 8000}/webhook/whatsapp`;
const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });

if (!TOKEN) {
  console.error('WORKER_TOKEN não definido no .env. O worker não vai aceitar requisições protegidas.');
}

let sock = null;
let conectado = false;
const coletores = new Map();
const estados = {};

const TIPOS = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

const somenteDigitos = (v) => String(v ?? '').replace(/\D/g, '');
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

function preencher(modelo, dados) {
  return modelo.replace(/\{(matricula|cpf)\}/g, (_, chave) => dados[chave] || '');
}

function textoDaMensagem(m) {
  const msg = m.message || {};
  return msg.conversation
    || msg.extendedTextMessage?.text
    || msg.imageMessage?.caption
    || msg.documentMessage?.caption
    || '';
}

function coletarRodada(jid, limiteMs, silencioMs) {
  return new Promise((resolve) => {
    const msgs = [];
    let tSilencio = null;
    let tLimite = null;
    const fim = () => {
      clearTimeout(tSilencio);
      clearTimeout(tLimite);
      coletores.delete(jid);
      resolve(msgs);
    };
    const reiniciar = () => {
      clearTimeout(tSilencio);
      tSilencio = setTimeout(fim, silencioMs);
    };
    coletores.set(jid, {
      add(m) {
        msgs.push(m);
        reiniciar();
      },
    });
    tLimite = setTimeout(fim, limiteMs);
  });
}

async function enviarParaWebhook(payload) {
  if (!TOKEN) throw new Error('WORKER_TOKEN não configurado');
  const r = await fetch(WEBHOOK_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(60000),
  });
  if (!r.ok) throw new Error(`webhook ${r.status}: ${await r.text()}`);
  return r.json();
}

async function processarMensagem(m, operadora, matricula) {
  const texto = textoDaMensagem(m);
  let enviadas = 0;
  if (texto) {
    await enviarParaWebhook({ operadora, matricula, tipo: 'texto', texto, arquivo_base64: null });
    enviadas++;
  }

  const msg = m.message || {};
  const doc = msg.documentMessage;
  const img = msg.imageMessage;
  if (!doc && !img) return enviadas;

  const mime = (doc?.mimetype || img?.mimetype || '').toLowerCase();
  if (!/pdf|image/.test(mime)) return enviadas;

  const buffer = await downloadMediaMessage(
    m,
    'buffer',
    {},
    { logger, reuploadRequest: sock.updateMediaMessage },
  );
  const nome = doc?.fileName || (img ? 'imagem.jpg' : 'arquivo.pdf');
  await enviarParaWebhook({
    operadora,
    matricula,
    tipo: 'arquivo',
    texto: '',
    arquivo_base64: buffer.toString('base64'),
    nome,
    mime,
  });
  return enviadas + 1;
}

async function executarConsulta(empresa, dados) {
  const cfg = CONFIG.empresas[empresa];
  if (!cfg) throw new Error('empresa desconhecida');
  if (!sock || !conectado) throw new Error('WhatsApp não conectado');

  const jid = cfg.jid;
  const limiteMs = (CONFIG.timeoutSegundos || 40) * 1000;
  const silencioMs = (CONFIG.silencioSegundos || 4) * 1000;
  let enviadas = 0;

  for (const passo of cfg.passos) {
    const espera = coletarRodada(jid, limiteMs, silencioMs);
    if (passo.enviar) await sock.sendMessage(jid, { text: preencher(passo.enviar, dados) });
    const msgs = await espera;
    for (const m of msgs) enviadas += await processarMensagem(m, empresa, dados.matricula || null);
    if (passo.pausaSegundos) await esperar(passo.pausaSegundos * 1000);
  }
  return enviadas;
}

function rodarEmFundo(empresa, dados) {
  estados[empresa] = { estado: 'rodando', mensagem: 'consultando…', atualizado: new Date().toISOString() };
  executarConsulta(empresa, dados)
    .then((n) => {
      estados[empresa] = { estado: 'ok', mensagem: `${n} mensagem(ns) enviada(s) ao webhook`, atualizado: new Date().toISOString() };
    })
    .catch((err) => {
      console.error(`[${empresa}]`, err.message);
      estados[empresa] = { estado: 'erro', mensagem: err.message, atualizado: new Date().toISOString() };
    });
}

const DICA_DESCONEXAO = {
  401: 'sessão recusada pelo WhatsApp (logout ou credenciais inválidas). Apague worker/auth e pareie de novo.',
  403: 'conta ou número bloqueado para este tipo de conexão. Confira o número e se o chip não está restrito.',
  515: 'reinício pedido pelo WhatsApp logo após o pareamento. Normalmente basta o worker reconectar sozinho.',
};

async function pedirCodigoDePareamento() {
  if (!sock) throw new Error('socket ainda não criado');
  if (sock.authState?.creds?.registered) return;
  const codigo = await sock.requestPairingCode(PAIRING_PHONE);
  const formatado = codigo.length === 8 ? `${codigo.slice(0, 4)}-${codigo.slice(4)}` : codigo;
  console.log('');
  console.log('============================================================');
  console.log(`  CÓDIGO DE PAREAMENTO: ${formatado}`);
  console.log('============================================================');
  console.log('No WhatsApp: Aparelhos conectados → Conectar um aparelho → Conectar com número de telefone.');
  console.log('Digite o código acima. Ele expira em pouco tempo; se expirar, reinicie o worker.');
  console.log('');
}

// WA_VERSION="2,3000,1027934701": versão do WhatsApp Web lida do bundle no navegador.
// Se vazia, usa a versão que o Baileys busca sozinho.
function versaoWhatsApp() {
  const fixa = String(process.env.WA_VERSION || '').trim();
  if (fixa) {
    const partes = fixa.split(',').map((n) => Number(n.trim()));
    if (partes.length !== 3 || partes.some((n) => !Number.isInteger(n) || n < 0)) {
      throw new Error('WA_VERSION inválida. Use três números separados por vírgula, ex.: 2,3000,1027934701');
    }
    return { version: partes, origem: 'WA_VERSION' };
  }
  return null;
}

async function conectar() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  let versao = versaoWhatsApp();
  if (!versao) {
    const busca = await fetchLatestBaileysVersion();
    versao = { version: busca.version, origem: busca.isLatest ? 'Baileys (latest)' : 'Baileys (fallback)' };
  }
  console.log(`Versão do protocolo: ${versao.version.join('.')} (${versao.origem})`);
  sock = makeWASocket({ version: versao.version, auth: state, logger, browser: ['Faturas Bahia', 'Chrome', '1.0'] });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (u) => {
    const { connection, lastDisconnect, qr } = u;
    if (qr) {
      if (PAIRING_PHONE) {
        if (!pairingCodePedido) {
          pairingCodePedido = true;
          pedirCodigoDePareamento().catch((e) => {
            pairingCodePedido = false;
            console.error(`Falha ao pedir código de pareamento (statusCode=${e?.output?.statusCode ?? 'n/d'}):`, e.message);
          });
        }
      } else {
        console.log('Escaneie o QR no WhatsApp: Configurações > Aparelhos conectados.');
        qrcode.generate(qr, { small: true });
      }
    }
    if (connection === 'open') {
      conectado = true;
      console.log('WhatsApp conectado.');
    }
    if (connection === 'close') {
      conectado = false;
      const erro = lastDisconnect?.error;
      const codigo = erro?.output?.statusCode;
      console.log(`Conexão fechada. statusCode=${codigo ?? 'n/d'} motivo="${erro?.message ?? 'n/d'}"`);
      if (codigo === 401 || codigo === 403 || codigo === 515) {
        console.log(`Código ${codigo}: ${DICA_DESCONEXAO[codigo]}`);
      }
      if (codigo === DisconnectReason.loggedOut) {
        console.log('Sessão encerrada no celular. Apague worker/auth e reinicie para parear de novo.');
        return;
      }
      console.log('Conexão caiu; reconectando em 3s…');
      setTimeout(() => conectar().catch((e) => console.error(e)), 3000);
    }
  });

  sock.ev.on('messages.upsert', ({ messages }) => {
    for (const m of messages) {
      if (m.key.fromMe) continue;
      const c = coletores.get(m.key.remoteJid);
      if (c) c.add(m);
    }
  });
}

async function lerBruto(req, limite) {
  const chunks = [];
  let tamanho = 0;
  for await (const c of req) {
    tamanho += c.length;
    if (tamanho > limite) throw new Error('corpo grande demais');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

function enviarJson(res, codigo, obj) {
  res.writeHead(codigo, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function autorizado(req) {
  return Boolean(TOKEN) && req.headers.authorization === `Bearer ${TOKEN}`;
}

async function consultarLocal(req, res) {
  const texto = (await lerBruto(req, 64 * 1024)).toString('utf8');
  const corpo = texto ? JSON.parse(texto) : {};
  const empresa = String(corpo.empresa || '').toLowerCase();
  if (!CONFIG.empresas[empresa]) return enviarJson(res, 400, { erro: 'empresa inválida' });
  if (estados[empresa]?.estado === 'rodando') {
    return enviarJson(res, 409, { erro: 'consulta já em andamento para esta empresa' });
  }
  if (!conectado) return enviarJson(res, 503, { erro: 'WhatsApp desconectado' });
  rodarEmFundo(empresa, {
    matricula: somenteDigitos(corpo.matricula),
    cpf: somenteDigitos(corpo.cpf),
  });
  return enviarJson(res, 202, { ok: true, status: 'iniciado' });
}

async function encaminharParaVercel(req, res, url) {
  if (!VERCEL) return enviarJson(res, 503, { erro: 'VERCEL_API_URL não configurado' });
  const semCorpo = req.method === 'GET' || req.method === 'HEAD';
  const corpo = semCorpo ? undefined : await lerBruto(req, 64 * 1024);
  const r = await fetch(`${VERCEL}${url.pathname}${url.search}`, {
    method: req.method,
    headers: {
      'content-type': req.headers['content-type'] || 'application/json',
      authorization: req.headers.authorization || '',
    },
    body: corpo,
    signal: AbortSignal.timeout(20000),
  });
  res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'application/json; charset=utf-8' });
  res.end(Buffer.from(await r.arrayBuffer()));
}

async function servirEstatico(pathname, res) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
  const alvo = path.resolve(FRONT, rel);
  if (!alvo.startsWith(FRONT + path.sep)) return enviarJson(res, 403, { erro: 'proibido' });
  try {
    const dados = await readFile(alvo);
    res.writeHead(200, { 'content-type': TIPOS[path.extname(alvo)] || 'application/octet-stream' });
    res.end(dados);
  } catch {
    enviarJson(res, 404, { erro: 'não encontrado' });
  }
}

const servidor = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    const protegida = url.pathname === '/status' || url.pathname === '/consultar' || url.pathname.startsWith('/api/');

    if (protegida && !autorizado(req)) return enviarJson(res, 401, { erro: 'não autorizado' });

    if (req.method === 'GET' && url.pathname === '/status') {
      return enviarJson(res, 200, {
        whatsapp: conectado ? 'conectado' : 'desconectado',
        empresas: estados,
      });
    }

    if (req.method === 'POST' && (url.pathname === '/consultar' || url.pathname === '/api/consultar')) {
      return consultarLocal(req, res);
    }

    if (url.pathname.startsWith('/api/')) return encaminharParaVercel(req, res, url);

    if (req.method === 'GET') return servirEstatico(url.pathname, res);
    return enviarJson(res, 405, { erro: 'método não permitido' });
  } catch (e) {
    return enviarJson(res, 500, { erro: String(e.message || e) });
  }
});

servidor.listen(PORT, '127.0.0.1', () => {
  console.log(`Worker em http://127.0.0.1:${PORT}`);
});

if (PAIRING_PHONE && !/^\d{12,13}$/.test(PAIRING_PHONE)) {
  console.error(`PAIRING_PHONE inválido (${PAIRING_PHONE}). Use só dígitos com DDI e DDD, ex.: 5571999999999.`);
  process.exit(1);
}
if (PAIRING_PHONE) {
  console.log(`Modo: pareamento por código para ${PAIRING_PHONE}.`);
} else {
  console.log('Modo: QR Code. Para parear por código, defina PAIRING_PHONE no .env.');
}
conectar().catch((e) => console.error('Falha ao iniciar WhatsApp:', e));
