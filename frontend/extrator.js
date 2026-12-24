/* Extrator de linha digitável de convênio (Coelba/Embasa), roda no navegador.
 * Mesma regra de extrator.py: mod10 para identificador 6/7, mod11 para 8/9, valor em centavos nas posições 5 a 15. */
(function (global) {
  'use strict';

  function mod10(s) {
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

  function mod11(s) {
    let soma = 0;
    let peso = 2;
    for (let i = s.length - 1; i >= 0; i--) {
      soma += Number(s[i]) * peso;
      peso = peso === 9 ? 2 : peso + 1;
    }
    const r = soma % 11;
    return r === 0 || r === 1 ? 0 : 11 - r;
  }

  function validarLinha(d) {
    if (d.length !== 48 || !/^\d+$/.test(d)) return { valido: false, valorCentavos: null };
    const ident = d[2];
    let usa;
    if (ident === '6' || ident === '7') usa = mod10;
    else if (ident === '8' || ident === '9') usa = mod11;
    else return { valido: false, valorCentavos: null };

    let barcode = '';
    for (let b = 0; b < 4; b++) {
      const bloco = d.slice(b * 12, b * 12 + 12);
      const corpo = bloco.slice(0, 11);
      if (usa(corpo) !== Number(bloco[11])) return { valido: false, valorCentavos: null };
      barcode += corpo;
    }
    const valor = Number(barcode.slice(4, 15));
    return { valido: true, valorCentavos: valor > 0 ? valor : null };
  }

  function extrairLinhas(texto) {
    const achados = [];
    const vistos = new Set();
    const re = /(?:\d[\s.\-]*){48}/g;
    let m;
    while ((m = re.exec(texto)) !== null) {
      const d = m[0].replace(/\D/g, '');
      const v = validarLinha(d);
      if (v.valido) {
        if (!vistos.has(d)) {
          vistos.add(d);
          achados.push({ linha_digitavel: d, valor_centavos: v.valorCentavos });
        }
        re.lastIndex = m.index + m[0].length;
      } else {
        re.lastIndex = m.index + 1;
      }
    }
    return achados;
  }

  function valorDoTexto(texto) {
    const m = texto.match(/(?:valor|R\$)[^\d]{0,30}(\d{1,3}(?:\.\d{3})*,\d{2})/i);
    if (!m) return null;
    return Number(m[1].replace(/\./g, '').replace(',', ''));
  }

  function extrairCampos(texto, matriculaInformada) {
    let matricula = matriculaInformada || null;
    if (!matricula) {
      const m = texto.match(/matr[ií]cula[^\d]{0,20}(\d{5,20})/i);
      matricula = m ? m[1] : null;
    }
    const v = texto.match(/vencimento[^\d]{0,40}(\d{2})\/(\d{2})\/(\d{4})/i);
    const vencimento = v ? `${v[3]}-${v[2]}-${v[1]}` : null;
    const valorTexto = valorDoTexto(texto);
    return extrairLinhas(texto).map((l) => ({
      linha_digitavel: l.linha_digitavel,
      valor_centavos: l.valor_centavos ?? valorTexto,
      vencimento,
      matricula,
      origem: 'upload',
    }));
  }

  async function textoDePdf(arquivo) {
    if (!global.pdfjsLib) throw new Error('pdf.js não carregou (verifique a conexão)');
    const pdf = await global.pdfjsLib.getDocument({ data: await arquivo.arrayBuffer() }).promise;
    let texto = '';
    for (let i = 1; i <= pdf.numPages; i++) {
      const pagina = await pdf.getPage(i);
      const conteudo = await pagina.getTextContent();
      texto += conteudo.items.map((it) => it.str).join(' ') + '\n';
    }
    return texto;
  }

  global.Extrator = { validarLinha, extrairLinhas, extrairCampos, textoDePdf };
})(typeof window !== 'undefined' ? window : globalThis);
