import type { VercelRequest, VercelResponse } from '@vercel/node';
import { autorizado, listar, modoArmazenamento, remover } from '../lib/faturas.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (!autorizado(req)) return res.status(401).json({ erro: 'não autorizado' });

  if (req.method === 'GET') {
    const empresa = typeof req.query.empresa === 'string' ? req.query.empresa : undefined;
    const faturas = await listar(empresa);
    return res.status(200).json({ armazenamento: modoArmazenamento(), faturas });
  }

  if (req.method === 'DELETE') {
    const id = String(req.query.id ?? '').replace(/\D/g, '');
    if (!id) return res.status(400).json({ erro: 'id inválido' });
    await remover(id);
    return res.status(200).json({ ok: true });
  }

  res.setHeader('Allow', 'GET, DELETE');
  return res.status(405).json({ erro: 'método não permitido' });
}
