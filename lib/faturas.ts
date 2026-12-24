import type { VercelRequest, VercelResponse } from '@vercel/node';
import pg from 'pg';

const { Pool } = pg;

export interface Fatura {
  id: string;
  empresa: string;
  matricula: string | null;
  linha_digitavel: string;
  valor_centavos: number | null;
  vencimento: string | null;
  checksum_ok: boolean;
  origem: string;
  criado_em: string;
}

interface NovaFatura {
  id: string;
  empresa: string;
  matricula: string | null;
  valor_centavos: number | null;
  vencimento: string | null;
  origem: string;
}

const EMPRESAS = ['coelba', 'embasa'];
const memoria = new Map<string, Fatura>();
let pool: Pool | null = null;
let tabelaPronta = false;

function obterPool(): Pool | null {
  const url = process.env.DATABASE_URL;
  if (!url) return null;
  if (!pool) pool = new Pool({ connectionString: url, ssl: { rejectUnauthorized: false }, max: 3 });
  return pool;
}

async function garantirTabela(p: Pool): Promise<void> {
  if (tabelaPronta) return;
  await p.query(`
    CREATE TABLE IF NOT EXISTS faturas (
      id TEXT PRIMARY KEY,
      empresa TEXT NOT NULL,
      matricula TEXT,
      linha_digitavel TEXT NOT NULL,
      valor_centavos BIGINT,
      vencimento TEXT,
      checksum_ok BOOLEAN NOT NULL,
      origem TEXT NOT NULL,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
  tabelaPronta = true;
}

export function modoArmazenamento(): 'postgres' | 'memoria' {
  return obterPool() ? 'postgres' : 'memoria';
}

function mod10(s: string): number {
  let soma = 0;
  let peso = 2;
  for (let i = s.length - 1; i >= 0; i--) {
    let p = Number(s[i]) * peso;
    if (p > 9) p = Math.floor(p / 10) + (p % 10);
    soma += p;
    peso = peso === 2 ? 1 : 2;
  }
  const r = soma % 10;
  return r === 0 ? 0 : 10 - r;
}

function mod11(s: string): number {
  let soma = 0;
  let peso = 2;
  for (let i = s.length - 1; i >= 0; i--) {
    soma += Number(s[i]) * peso;
    peso = peso === 9 ? 2 : peso + 1;
  }
  const r = soma % 11;
  return r === 0 || r === 1 ? 0 : 11 - r;
}

export function validarLinha(digitos: string): { valido: boolean; valorCentavos: number | null } {
  if (digitos.length !== 48 || !/^\d+$/.test(digitos)) return { valido: false, valorCentavos: null };
  const ident = digitos[2];
  let usa: (s: string) => number;
  if (ident === '6' || ident === '7') usa = mod10;
  else if (ident === '8' || ident === '9') usa = mod11;
  else return { valido: false, valorCentavos: null };

  let barcode = '';
  for (let b = 0; b < 4; b++) {
    const bloco = digitos.slice(b * 12, b * 12 + 12);
    const corpo = bloco.slice(0, 11);
    if (usa(corpo) !== Number(bloco[11])) return { valido: false, valorCentavos: null };
    barcode += corpo;
  }
  const valor = Number(barcode.slice(4, 15));
  return { valido: true, valorCentavos: valor > 0 ? valor : null };
}

function normalizarData(v: unknown): string | null {
  const s = String(v ?? '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
}

export function normalizar(item: any): NovaFatura | null {
  if (!item || typeof item !== 'object') return null;
  const empresa = String(item.empresa ?? '').toLowerCase();
  if (!EMPRESAS.includes(empresa)) return null;
  const digitos = String(item.linha_digitavel ?? '').replace(/\D/g, '');
  const v = validarLinha(digitos);
  if (!v.valido) return null;
  const matricula = item.matricula ? String(item.matricula).replace(/\D/g, '').slice(0, 30) || null : null;
  return {
    id: digitos,
    empresa,
    matricula,
    valor_centavos: item.valor_centavos ?? v.valorCentavos,
    vencimento: normalizarData(item.vencimento),
    origem: String(item.origem ?? 'manual').slice(0, 30),
  };
}

function linhaParaFatura(r: any): Fatura {
  return {
    id: r.id,
    empresa: r.empresa,
    matricula: r.matricula,
    linha_digitavel: r.linha_digitavel,
    valor_centavos: r.valor_centavos === null ? null : Number(r.valor_centavos),
    vencimento: r.vencimento,
    checksum_ok: r.checksum_ok,
    origem: r.origem,
    criado_em: r.criado_em instanceof Date ? r.criado_em.toISOString() : String(r.criado_em),
  };
}

export async function listar(empresa?: string): Promise<Fatura[]> {
  const p = obterPool();
  if (p) {
    await garantirTabela(p);
    const r = empresa
      ? await p.query('SELECT * FROM faturas WHERE empresa = $1 ORDER BY criado_em DESC LIMIT 500', [empresa])
      : await p.query('SELECT * FROM faturas ORDER BY criado_em DESC LIMIT 500');
    return r.rows.map(linhaParaFatura);
  }
  const todas = [...memoria.values()].sort((a, b) => b.criado_em.localeCompare(a.criado_em));
  return empresa ? todas.filter((f) => f.empresa === empresa) : todas;
}

export async function gravar(n: NovaFatura): Promise<void> {
  const p = obterPool();
  if (p) {
    await garantirTabela(p);
    await p.query(
      `INSERT INTO faturas (id, empresa, matricula, linha_digitavel, valor_centavos, vencimento, checksum_ok, origem)
       VALUES ($1, $2, $3, $1, $4, $5, TRUE, $6)
       ON CONFLICT (id) DO UPDATE SET
         matricula = COALESCE(EXCLUDED.matricula, faturas.matricula),
         valor_centavos = COALESCE(EXCLUDED.valor_centavos, faturas.valor_centavos),
         vencimento = COALESCE(EXCLUDED.vencimento, faturas.vencimento),
         origem = EXCLUDED.origem`,
      [n.id, n.empresa, n.matricula, n.valor_centavos, n.vencimento, n.origem],
    );
    return;
  }
  const antiga = memoria.get(n.id);
  memoria.set(n.id, {
    id: n.id,
    empresa: n.empresa,
    matricula: n.matricula ?? antiga?.matricula ?? null,
    linha_digitavel: n.id,
    valor_centavos: n.valor_centavos ?? antiga?.valor_centavos ?? null,
    vencimento: n.vencimento ?? antiga?.vencimento ?? null,
    checksum_ok: true,
    origem: n.origem,
    criado_em: antiga?.criado_em ?? new Date().toISOString(),
  });
}

export async function remover(id: string): Promise<void> {
  const p = obterPool();
  if (p) {
    await garantirTabela(p);
    await p.query('DELETE FROM faturas WHERE id = $1', [id]);
    return;
  }
  memoria.delete(id);
}

export function autorizado(req: VercelRequest): boolean {
  const token = process.env.WORKER_TOKEN;
  if (!token) return false;
  return req.headers.authorization === `Bearer ${token}`;
}

export async function receberFaturas(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ erro: 'método não permitido' });
  }
  if (!autorizado(req)) return res.status(401).json({ erro: 'não autorizado' });

  const lista: unknown[] = Array.isArray(req.body?.faturas) ? req.body.faturas : [];
  if (lista.length === 0 || lista.length > 200) {
    return res.status(400).json({ erro: 'envie de 1 a 200 itens em "faturas"' });
  }

  let aceitas = 0;
  let recusadas = 0;
  for (const item of lista) {
    const n = normalizar(item);
    if (!n) {
      recusadas++;
      continue;
    }
    await gravar(n);
    aceitas++;
  }
  return res.status(200).json({ aceitas, recusadas, armazenamento: modoArmazenamento() });
}
