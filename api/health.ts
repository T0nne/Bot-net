import type { VercelRequest, VercelResponse } from '@vercel/node';
import { modoArmazenamento } from '../lib/faturas.js';

export default function handler(_req: VercelRequest, res: VercelResponse) {
  return res.status(200).json({
    ok: true,
    armazenamento: modoArmazenamento(),
    worker_configurado: Boolean(process.env.WORKER_BASE_URL && process.env.WORKER_TOKEN),
  });
}
