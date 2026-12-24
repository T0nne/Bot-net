(() => {
  'use strict';

  const $ = (sel) => document.querySelector(sel);
  const estado = { aba: 'coelba', faturas: [] };

  if (window.pdfjsLib) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  }

  const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
  const brl = (c) => (c == null ? '—' : (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }));
  const fmtLinha = (d) => d.replace(/(.{12})/g, '$1 ').trim();
  const fmtData = (iso) => (iso ? iso.split('-').reverse().join('/') : '—');
  const token = () => localStorage.getItem('workerToken') || '';
  const cabecalhos = () => ({ 'content-type': 'application/json', authorization: `Bearer ${token()}` });
  const msg = (el, texto) => { el.textContent = texto; };

  async function carregar() {
    if (!token()) {
      msg($('#status-upload'), 'Informe o WORKER_TOKEN em "Token do worker" para ver as faturas.');
      return;
    }
    try {
      const q = estado.aba === 'todas' ? '' : `?empresa=${estado.aba}`;
      const r = await fetch(`/api/faturas${q}`, { headers: cabecalhos() });
      if (r.status === 401) {
        msg($('#status-upload'), 'Token recusado. Confira o WORKER_TOKEN.');
        return;
      }
      const j = await r.json();
      estado.faturas = j.faturas || [];
      render();
    } catch (e) {
      msg($('#status-upload'), 'Falha ao carregar faturas: ' + e.message);
    }
  }

  function render() {
    $('#corpo').innerHTML = estado.faturas.map((f) => `
      <tr>
        <td>${esc(f.empresa)}</td>
        <td><code>${esc(fmtLinha(f.linha_digitavel))}</code></td>
        <td>${brl(f.valor_centavos)}</td>
        <td>${fmtData(f.vencimento)}</td>
        <td><span class="${f.checksum_ok ? 'ok' : ''}">${f.checksum_ok ? 'OK' : 'falha'}</span></td>
        <td class="acoes">
          <button type="button" data-copiar="${esc(f.linha_digitavel)}">Copiar</button>
          <button type="button" class="perigo" data-excluir="${esc(f.id)}">Excluir</button>
        </td>
      </tr>`).join('');
    $('#vazio').hidden = estado.faturas.length > 0;
    $('#contador').textContent = `${estado.faturas.length} fatura(s)`;
  }

  document.querySelectorAll('[data-aba]').forEach((b) => {
    b.addEventListener('click', () => {
      estado.aba = b.dataset.aba;
      document.querySelectorAll('[data-aba]').forEach((x) => x.classList.toggle('ativa', x === b));
      carregar();
    });
  });

  $('#form-consulta').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const f = ev.target;
    const st = $('#status-consulta');
    if (estado.aba === 'todas') return msg(st, 'Escolha Coelba ou Embasa na aba para consultar.');
    msg(st, 'Enviando consulta…');
    try {
      const r = await fetch('/api/consultar', {
        method: 'POST',
        headers: cabecalhos(),
        body: JSON.stringify({ empresa: estado.aba, matricula: f.matricula.value, cpf: f.cpf.value }),
      });
      const j = await r.json();
      msg(st, r.ok ? 'Consulta enviada. A tabela atualiza sozinha.' : (j.erro || `Erro ${r.status}`));
    } catch (e) {
      msg(st, 'Erro: ' + e.message);
    }
  });

  $('#form-upload').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const f = ev.target;
    const st = $('#status-upload');
    const arquivo = f.arquivo.files[0];
    if (!arquivo) return msg(st, 'Escolha um arquivo.');
    try {
      const nome = arquivo.name.toLowerCase();
      let texto;
      if (arquivo.type === 'application/pdf' || nome.endsWith('.pdf')) {
        texto = await Extrator.textoDePdf(arquivo);
      } else if (arquivo.type.startsWith('text/') || nome.endsWith('.txt')) {
        texto = await arquivo.text();
      } else {
        return msg(st, 'Imagens: use ocr.html.');
      }
      const campos = Extrator.extrairCampos(texto, f.matricula.value.trim() || null);
      if (!campos.length) {
        return msg(st, 'Nenhuma linha digitável válida. Se o PDF for escaneado, use ocr.html.');
      }
      const faturas = campos.map((c) => ({ ...c, empresa: f.empresa.value }));
      const r = await fetch('/api/upload', { method: 'POST', headers: cabecalhos(), body: JSON.stringify({ faturas }) });
      const j = await r.json();
      if (!r.ok) return msg(st, j.erro || `Erro ${r.status}`);
      msg(st, `${j.aceitas} salva(s), ${j.recusadas} recusada(s).`);
      carregar();
    } catch (e) {
      msg(st, 'Erro: ' + e.message);
    }
  });

  $('#corpo').addEventListener('click', async (ev) => {
    const b = ev.target.closest('button');
    if (!b) return;
    if (b.dataset.copiar) {
      await navigator.clipboard.writeText(b.dataset.copiar);
      const antes = b.textContent;
      b.textContent = 'Copiado';
      setTimeout(() => { b.textContent = antes; }, 1200);
    }
    if (b.dataset.excluir && confirm('Excluir esta fatura?')) {
      await fetch(`/api/faturas?id=${encodeURIComponent(b.dataset.excluir)}`, {
        method: 'DELETE',
        headers: cabecalhos(),
      });
      carregar();
    }
  });

  const campoToken = $('#token');
  campoToken.value = token();
  $('#salvar-token').addEventListener('click', () => {
    localStorage.setItem('workerToken', campoToken.value.trim());
    msg($('#status-upload'), 'Token salvo neste navegador.');
    carregar();
  });

  carregar();
  setInterval(carregar, 10000);
})();
