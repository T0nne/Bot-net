import type { VercelRequest, VercelResponse } from '@vercel/node';
import { autorizado } from '../lib/faturas.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ erro: 'método não permitido' });
  }
  if (!autorizado(req)) return res.status(401).json({ erro: 'não autorizado' });

  const workerBase = process.env.WORKER_BASE_URL;
  const token = process.env.WORKER_TOKEN;
  if (!workerBase || !token) {
    return res.status(503).json({ erro: 'worker não configurado (WORKER_BASE_URL e WORKER_TOKEN)' });
  }

  const empresa = String(req.body?.empresa ?? '').toLowerCase();
  if (!['coelba', 'embasa'].includes(empresa)) {
    return res.status(400).json({ erro: 'empresa deve ser coelba ou embasa' });
  }
  const matricula = String(req.body?.matricula ?? '').replace(/\D/g, '');
  const cpf = String(req.body?.cpf ?? '').replace(/\D/g, '');

  try {
    const r = await fetch(`${workerBase.replace(/\/$/, '')}/consultar`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ operadora: empresa, matricula, cpf }),
      signal: AbortSignal.timeout(20000),
    });
    const texto = await r.text();
    let dados: unknown;
    try {
      dados = JSON.parse(texto);
    } catch {
      dados = { resposta: texto };
    }
    return res.status(r.status).json(dados);
  } catch (e) {
    return res.status(502).json({ erro: 'worker inacessível', detalhe: String(e) });
  }
}
