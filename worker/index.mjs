import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import makeWASocket, {
  DisconnectReason,
  buildNativeFlowResponse,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  getContentType,
  normalizeMessageContent,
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
const VERCEL = (process.env.VERCEL_API_URL || '').replace(/\/$/, '');
const WEBHOOK_URL = process.env.WEBHOOK_URL || `http://127.0.0.1:${process.env.PORT || 8010}/webhook/whatsapp`;
// Só dígitos, com DDI e DDD (ex.: 5571999999999). Se definida, pareia por código em vez de QR.
const PAIRING_PHONE = String(process.env.PAIRING_PHONE || '').replace(/\D/g, '');
const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });

if (!TOKEN) {
  console.error('WORKER_TOKEN não definido no .env. O worker não vai aceitar requisições protegidas.');
}
if (PAIRING_PHONE && !/^\d{12,13}$/.test(PAIRING_PHONE)) {
  console.error(`PAIRING_PHONE inválido (${PAIRING_PHONE}). Use só dígitos com DDI e DDD, ex.: 5571999999999.`);
  process.exit(1);
}

let sock = null;
let conectado = false;
let pairingCodePedido = false;
const coletores = new Map();
const estados = {};
const clicados = new Set();      // ids de mensagens com botão já clicado
const flowsRespondidos = new Set(); // flow_token já respondido (token é de uso único)

const EMPRESA_POR_JID = Object.fromEntries(
  Object.entries(CONFIG.empresas).map(([nome, cfg]) => [cfg.jid, nome]),
);

const TIPOS = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

const DICA_DESCONEXAO = {
  401: 'sessão recusada pelo WhatsApp (logout ou credenciais inválidas). Apague worker/auth e pareie de novo.',
  403: 'conta ou número bloqueado para este tipo de conexão. Confira o número e se o chip não está restrito.',
  515: 'reinício pedido pelo WhatsApp logo após o pareamento. Normalmente basta o worker reconectar sozinho.',
};

// Nomes de botão que indicam abertura de Flow (nativeFlowMessage), além dos params flow_token/flow_id.
const NOMES_FLOW = new Set(['galaxy_message', 'mixed', 'flow', 'open_flow']);

const somenteDigitos = (v) => String(v ?? '').replace(/\D/g, '');
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
const normalizarTexto = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();

function preencher(modelo, dados) {
  return modelo.replace(/\{(matricula|cpf)\}/g, (_, chave) => dados[chave] || '');
}

function parseParams(json) {
  try {
    const v = JSON.parse(json || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/**
 * Lê uma mensagem interativa recebida do bot.
 * Cobre buttonsMessage, templateMessage (quick reply), interactiveMessage (native flow quick reply e flow),
 * listMessage e flowMessage. Devolve null se a mensagem não tem nada interativo.
 */
function extrairInterativo(m) {
  const conteudo = normalizeMessageContent(m.message);
  if (!conteudo) return null;
  const info = { tipo: getContentType(conteudo) ?? 'desconhecido', corpo: '', botoes: [], flow: null, interativa: false };

  if (conteudo.buttonsMessage) {
    info.interativa = true;
    const bm = conteudo.buttonsMessage;
    info.corpo = bm.contentText || '';
    for (const b of bm.buttons || []) {
      info.botoes.push({ origem: 'buttonsMessage', buttonId: b.buttonId || '', displayText: b.buttonText?.displayText || '' });
    }
  }

  if (conteudo.templateMessage) {
    info.interativa = true;
    const t = conteudo.templateMessage;
    const h = t.hydratedTemplate || t.hydratedFourRowTemplate || {};
    info.corpo = h.hydratedContentText || '';
    for (const b of h.hydratedButtons || []) {
      if (b.quickReplyButton) {
        info.botoes.push({
          origem: 'templateMessage',
          buttonId: b.quickReplyButton.id || '',
          displayText: b.quickReplyButton.displayText || '',
          index: b.index ?? 0,
        });
      }
    }
  }

  if (conteudo.interactiveMessage) {
    info.interativa = true;
    const im = conteudo.interactiveMessage;
    info.corpo = im.body?.text || '';
    for (const b of im.nativeFlowMessage?.buttons || []) {
      const params = parseParams(b.buttonParamsJson);
      if (params.flow_token || params.flow_id || NOMES_FLOW.has(b.name)) {
        info.flow = { nome: b.name || 'desconhecido', params };
      } else {
        info.botoes.push({
          origem: 'interactiveMessage',
          buttonId: params.id || b.name || '',
          displayText: params.display_text || params.displayText || '',
          nome: b.name || '',
        });
      }
    }
  }

  if (conteudo.listMessage) {
    info.interativa = true;
    info.corpo = conteudo.listMessage.description || '';
    for (const sec of conteudo.listMessage.sections || []) {
      for (const row of sec.rows || []) {
        info.botoes.push({ origem: 'listMessage', buttonId: row.rowId || '', displayText: row.title || '' });
      }
    }
  }

  if (conteudo.flowMessage) {
    // Formato alternativo de Flow. Os nomes de campo variam entre versões do protocolo, por isso são lidos com fallback.
    info.interativa = true;
    const fm = conteudo.flowMessage;
    info.flow = {
      nome: 'flowMessage',
      params: { flow_token: fm.flowToken || fm.flow_token, flow_id: fm.flowId || fm.flow_id },
    };
  }

  return info.interativa ? info : null;
}

/** Log de cada mensagem interativa do bot, para diagnosticar mudança de formato. Não loga CPF nem matrícula. */
function registrarInterativo(m, empresa) {
  const info = extrairInterativo(m);
  if (!info) return null;
  const botoes = info.botoes.map((b) => `"${b.displayText}"(${b.buttonId || '-'})`).join(', ') || 'nenhum';
  const flow = info.flow
    ? `nome=${info.flow.nome} flow_token=${info.flow.params.flow_token ?? '-'} flow_id=${info.flow.params.flow_id ?? '-'}`
    : 'nenhum';
  console.log(`[interativo] ${empresa} tipo=${info.tipo} botoes=[${botoes}] flow=${flow} msgId=${m.key.id}`);
  return info;
}

function textoDaMensagem(m) {
  const msg = m.message || {};
  return msg.conversation
    || msg.extendedTextMessage?.text
    || msg.imageMessage?.caption
    || msg.documentMessage?.caption
    || extrairInterativo(m)?.corpo
    || '';
}

/**
 * Clica num botão do bot. Formato escolhido conforme o tipo recebido:
 * - buttonsMessage      → buttonsResponseMessage (selectedButtonId, selectedDisplayText)
 * - templateMessage     → templateButtonReplyMessage (selectedId, selectedDisplayText, selectedIndex)
 * - interactiveMessage  → interactiveResponseMessage com nativeFlowResponseMessage name 'quick_reply'
 * - listMessage         → listResponseMessage (singleSelectReply.selectedRowId)
 */
async function clicarBotao(m, botao) {
  const jid = m.key.remoteJid;
  const contextInfo = { stanzaId: m.key.id, participant: m.key.participant, remoteJid: jid };

  if (botao.origem === 'buttonsMessage') {
    return sock.relayMessage(jid, {
      buttonsResponseMessage: {
        selectedButtonId: botao.buttonId,
        selectedDisplayText: botao.displayText,
        contextInfo,
        type: 1, // DISPLAY_TEXT
      },
    }, {});
  }

  if (botao.origem === 'templateMessage') {
    return sock.relayMessage(jid, {
      templateButtonReplyMessage: {
        selectedId: botao.buttonId,
        selectedDisplayText: botao.displayText,
        selectedIndex: botao.index ?? 0,
        contextInfo,
      },
    }, {});
  }

  if (botao.origem === 'interactiveMessage') {
    return sock.relayMessage(jid, {
      interactiveResponseMessage: {
        body: { text: botao.displayText },
        nativeFlowResponseMessage: {
          name: 'quick_reply',
          paramsJson: JSON.stringify({ id: botao.buttonId, display_text: botao.displayText }),
          version: 1,
        },
        contextInfo,
      },
    }, {});
  }

  if (botao.origem === 'listMessage') {
    return sock.relayMessage(jid, {
      listResponseMessage: {
        title: botao.displayText,
        listType: 1, // SINGLE_SELECT
        singleSelectReply: { selectedRowId: botao.buttonId },
        contextInfo,
      },
    }, {});
  }

  throw new Error(`origem de botão desconhecida: ${botao.origem}`);
}

/**
 * Responde o Flow com nfm_reply (interactiveResponseMessage + nativeFlowResponseMessage).
 * Monta o objeto com buildNativeFlowResponse do Baileys, que produz body + nativeFlowResponseMessage
 * (name, paramsJson, version). O paramsJson leva o flow_token recebido e os campos de config.flow.campos.
 */
async function responderFlow(m, flow, cfgFlow, dados) {
  const jid = m.key.remoteJid;
  const campos = Object.fromEntries(
    Object.entries(cfgFlow.campos || {}).map(([chave, modelo]) => [chave, preencher(modelo, dados)]),
  );
  const resposta = buildNativeFlowResponse({
    body: 'Resposta enviada',
    name: cfgFlow.nome || 'galaxy_message',
    params: { flow_token: flow.params.flow_token, ...campos },
    version: cfgFlow.versao || 3,
  });
  await sock.relayMessage(jid, {
    interactiveResponseMessage: {
      ...resposta,
      contextInfo: { stanzaId: m.key.id, participant: m.key.participant, remoteJid: jid },
    },
  }, {});
  // Log sem valores dos campos (matrícula e CPF)
  console.log(`[flow] nfm_reply enviado: nome=${resposta.nativeFlowResponseMessage.name} campos=[${Object.keys(campos).join(', ')}]`);
}

/** Decide o que fazer com uma mensagem interativa durante uma consulta: responder Flow ou clicar botão. */
async function reagirAInterativo(m, empresa, cfg, dados) {
  const info = extrairInterativo(m);
  if (!info) return;

  if (info.flow && cfg.flow?.responder) {
    const token = info.flow.params.flow_token;
    if (!token) {
      console.log(`[flow] ${empresa}: flow sem flow_token, nada a responder (msgId=${m.key.id}).`);
      return;
    }
    if (flowsRespondidos.has(token)) return;
    flowsRespondidos.add(token);
    try {
      await responderFlow(m, info.flow, cfg.flow, dados);
    } catch (e) {
      flowsRespondidos.delete(token);
      throw e;
    }
    return;
  }

  if (!info.botoes.length || !cfg.cliques?.length || clicados.has(m.key.id)) return;
  const alvos = cfg.cliques.map(normalizarTexto);
  const botao = info.botoes.find((b) => alvos.includes(normalizarTexto(b.displayText)));
  if (!botao) return;
  clicados.add(m.key.id);
  await clicarBotao(m, botao);
  console.log(`[clique] ${empresa}: "${botao.displayText}" (origem=${botao.origem})`);
}

function coletarRodada(jid, limiteMs, silencioMs, reagir) {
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
      reagir,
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
  const limiteMs = (CONFIG.timeoutSegundos || 60) * 1000;
  const silencioMs = (CONFIG.silencioSegundos || 8) * 1000;
  const reagir = (m) => reagirAInterativo(m, empresa, cfg, dados).catch((e) => {
    console.error(`[${empresa}] falha ao reagir a interativo:`, e.message);
  });
  let enviadas = 0;

  for (const passo of cfg.passos) {
    const espera = coletarRodada(jid, limiteMs, silencioMs, reagir);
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
      const jid = m.key.remoteJid;
      const empresa = EMPRESA_POR_JID[jid];
      if (empresa) {
        registrarInterativo(m, empresa);
      } else {
        // Diagnóstico: se o bot responder por outro identificador (ex.: LID), o JID aparece aqui.
        const info = extrairInterativo(m);
        if (info) console.log(`[interativo] JID sem empresa configurada: ${jid} tipo=${info.tipo}`);
      }
      const c = coletores.get(jid);
      if (c) {
        c.add(m);
        c.reagir?.(m);
      }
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

if (PAIRING_PHONE) {
  console.log(`Modo: pareamento por código para ${PAIRING_PHONE}.`);
} else {
  console.log('Modo: QR Code. Para parear por código, defina PAIRING_PHONE no .env.');
}
conectar().catch((e) => console.error('Falha ao iniciar WhatsApp:', e));
