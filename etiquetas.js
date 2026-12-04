// =========================================================================
// ETIQUETAS — lê o PDF de etiquetas e põe um QR de rastreio em cada uma
//
// Cada página do PDF é uma etiqueta grande (= 1 feixe). O QR de rastreio
// "GA|pedido|seq|os" entra no lugar do QR da máquina em cada destacável;
// o QR da máquina da etiqueta grande é apagado (ninguém usa, saía borrado).
// Bibliotecas carregadas só na hora de imprimir (pdf.js, pdf-lib, qrcode).
// =========================================================================

const ETQ_LIBS = {
  pdfjs: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js',
  pdfjsWorker: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js',
  pdflib: 'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js',
  qrcode: 'https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.js'
};
const ETQ_QR_PREFIX = 'GA';

const etqScriptPromises = {};
function etqLoadScript(src) {
  if (!etqScriptPromises[src]) {
    etqScriptPromises[src] = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src; s.async = true;
      s.onload = resolve;
      s.onerror = () => { delete etqScriptPromises[src]; reject(new Error('Não foi possível carregar ' + src.split('/npm/')[1])); };
      document.head.appendChild(s);
    });
  }
  return etqScriptPromises[src];
}

async function etqLoadLibs() {
  await Promise.all([etqLoadScript(ETQ_LIBS.pdfjs), etqLoadScript(ETQ_LIBS.pdflib), etqLoadScript(ETQ_LIBS.qrcode)]);
  window.pdfjsLib.GlobalWorkerOptions.workerSrc = ETQ_LIBS.pdfjsWorker;
}

// "12.5" → "12,50 mm" (mesmo formato de ALL_GAUGES)
function etqBitolaLabel(raw) {
  const n = parseFloat(String(raw || '').replace(',', '.'));
  return n > 0 ? n.toFixed(2).replace('.', ',') + ' mm' : '';
}

// "1.378,860" → 1378.86
function etqNumeroBR(raw) {
  const s = String(raw || '').trim();
  if (!s) return 0;
  return Number(s.replace(/\./g, '').replace(',', '.')) || 0;
}

// Lê os campos da etiqueta grande pela posição dos rótulos na página.
function etqParsePage(items) {
  const it = items.filter(i => i.str && i.str.trim()).map(i => ({ s: i.str.trim(), x: i.transform[4], y: i.transform[5] }));
  const peds = it.filter(i => /^Ped:/.test(i.s)).sort((a, b) => b.y - a.y);
  if (peds.length < 2) return null;
  const topo = peds[0], stub = peds[1];
  const header = it.filter(i => i.y > stub.y + 30);          // só a etiqueta grande
  const rotulo = re => header.find(i => re.test(i.s));
  const aDireita = (lab, maxDx = 140) => lab && header
    .filter(i => i !== lab && Math.abs(i.y - lab.y) < 2.5 && i.x > lab.x && i.x - lab.x < maxDx)
    .sort((a, b) => a.x - b.x)[0];
  const abaixo = lab => lab && header
    .filter(i => i.y < lab.y - 3 && i.y > lab.y - 16 && Math.abs(i.x - lab.x) < 40)
    .sort((a, b) => Math.abs(a.x - lab.x) - Math.abs(b.x - lab.x))[0];
  const valor = (lab, fn) => { const v = fn(lab); return v ? v.s : ''; };

  const ped = (topo.s.match(/\d+/) || [''])[0];
  const seqItem = header.find(i => /^Seq:/.test(i.s));
  const seq = seqItem ? (seqItem.s.match(/\d+/) || [''])[0] : '';
  if (!ped || !seq) return null;
  return {
    ped, seq,
    os: valor(rotulo(/^OS:$/), l => aDireita(l, 40)),
    bitola: etqBitolaLabel(valor(rotulo(/^Bit:$/), l => aDireita(l, 40))),
    peso: etqNumeroBR(valor(rotulo(/^Peso$/), abaixo)),
    qtde: valor(rotulo(/^Qtde$/), abaixo),
    desc: valor(rotulo(/^Desc\. Item:$/), l => aDireita(l, 300)).slice(0, 120),
    stubY: stub.y
  };
}

function etqQrTexto(l) {
  return [ETQ_QR_PREFIX, l.ped, l.seq, l.os || ''].join('|');
}

// Caminho SVG do QR (em módulos), juntando módulos pretos vizinhos da mesma linha.
function etqQrPath(texto) {
  const qr = window.qrcode(0, 'M');
  qr.addData(texto);
  qr.make();
  const n = qr.getModuleCount();
  let d = '';
  for (let r = 0; r < n; r++) {
    let c = 0;
    while (c < n) {
      if (qr.isDark(r, c)) {
        const s = c;
        while (c < n && qr.isDark(r, c)) c++;
        d += `M${s} ${r}h${c - s}v1h${s - c}z`;
      } else c++;
    }
  }
  return { d, n };
}

// Posição (pt, origem embaixo à esquerda) de cada QR da máquina na página:
// imagens quadradas de ~45 pt. O desenho da peça (retangular) fica de fora.
async function etqQrSlots(page) {
  const OPS = window.pdfjsLib.OPS;
  const ops = await page.getOperatorList();
  const mul = (a, b) => [a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3], a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]];
  let ctm = [1, 0, 0, 1, 0, 0];
  const stack = [];
  const slots = [];
  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i], args = ops.argsArray[i];
    if (fn === OPS.save) stack.push(ctm);
    else if (fn === OPS.restore) ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
    else if (fn === OPS.transform) ctm = mul(ctm, args);
    else if (fn === OPS.paintFormXObjectBegin) { stack.push(ctm); if (Array.isArray(args[0])) ctm = mul(ctm, args[0]); }
    else if (fn === OPS.paintFormXObjectEnd) ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
    else if (fn === OPS.paintImageXObject || fn === OPS.paintJpegXObject || fn === OPS.paintInlineImageXObject) {
      if (ctm[1] || ctm[2]) continue;                      // imagem girada: não é o QR
      const w = Math.abs(ctm[0]), h = Math.abs(ctm[3]);
      if (Math.abs(w - h) > 1 || w < 30 || w > 70) continue;
      slots.push({ x: Math.min(ctm[4], ctm[4] + ctm[0]), y: Math.min(ctm[5], ctm[5] + ctm[3]), side: w });
    }
  }
  return slots;
}

function etqDesenharQr(out, d, n, x, y, side, white, black) {
  const quiet = 2;
  const mod = side / (n + 2 * quiet);
  out.drawRectangle({ x, y, width: side, height: side, color: white });
  out.drawSvgPath(d, { x: x + quiet * mod, y: y + side - quiet * mod, scale: mod, color: black, borderWidth: 0 });
}

// Engrossa as letras: o texto passa de "só preencher" (0 Tr) para
// "preencher + contornar" (2 Tr) com um traço fino da mesma cor.
// Cada texto da máquina vem dentro de q…Q, então o traço não vaza para as linhas.
const ETQ_NEGRITO_W = 0.6;   // espessura do contorno (unidades da página; ~1 ponto da Zebra)

function etqBytesParaTexto(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i += 8192) s += String.fromCharCode.apply(null, u8.subarray(i, i + 8192));
  return s;
}
function etqTextoParaBytes(s) {
  const u8 = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i) & 0xff;
  return u8;
}

function etqNegritoConteudo(txt) {
  let cor = '0 G';
  // strings (literais e hex) passam intactas; operadores de cor e texto são reescritos
  return txt.replace(/\((?:\\[\s\S]|[^\\)])*\)|<[^<>]*>|(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+k\b|(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+rg\b|(-?[\d.]+)\s+g\b|\bBT\b|\b[0-7]\s+Tr\b/g,
    (m, c, mm, y, k, r, gg, b, cinza) => {
      if (m[0] === '(' || m[0] === '<') return m;
      if (k !== undefined) { cor = `${c} ${mm} ${y} ${k} K`; return m; }
      if (b !== undefined) { cor = `${r} ${gg} ${b} RG`; return m; }
      if (cinza !== undefined) { cor = `${cinza} G`; return m; }
      if (m === 'BT') return `BT 2 Tr ${cor} ${ETQ_NEGRITO_W} w`;
      return /^0\s/.test(m) ? '2 Tr' : m;           // texto invisível/recorte (3, 7…) fica como está
    });
}

function etqNegritoPagina(pdf, page) {
  const { PDFName, PDFArray, decodePDFRawStream } = window.PDFLib;
  const c = page.node.get(PDFName.of('Contents'));
  if (!c) return;
  const refs = c instanceof PDFArray ? c.asArray() : [c];
  const novos = refs.map(ref => {
    const s = pdf.context.lookup(ref);
    const txt = etqBytesParaTexto(decodePDFRawStream(s).decode());
    return pdf.context.register(pdf.context.flateStream(etqTextoParaBytes(etqNegritoConteudo(txt))));
  });
  page.node.set(PDFName.of('Contents'), novos.length === 1 ? novos[0] : pdf.context.obj(novos));
}

// Lê as etiquetas e devolve { bytes: PDF com QR de rastreio, labels, semDados, semQr }.
async function etqPrepararPdf(bytes) {
  await etqLoadLibs();
  const src = await window.pdfjsLib.getDocument({ data: bytes.slice(0) }).promise;
  const pdf = await window.PDFLib.PDFDocument.load(bytes);
  const black = window.PDFLib.rgb(0, 0, 0), white = window.PDFLib.rgb(1, 1, 1);
  const pages = pdf.getPages();
  const labels = [];
  const vistos = new Set();
  let semDados = 0, qrsTrocados = 0, semQr = 0;

  for (let i = 0; i < src.numPages; i++) {
    try { etqNegritoPagina(pdf, pages[i]); } catch (e) { console.warn('Não deu para engrossar o texto da página', i + 1, e); }
    const page = await src.getPage(i + 1);
    const tc = await page.getTextContent();
    const l = etqParsePage(tc.items);
    if (!l) { page.cleanup(); semDados++; continue; }
    let slots = [];
    try { slots = await etqQrSlots(page); } catch (e) { console.warn('QRs da máquina não localizados na página', i + 1, e); }
    page.cleanup();

    // Destacáveis (abaixo do 1º "Ped:" deles) recebem o QR de rastreio;
    // o QR da máquina na etiqueta grande é só apagado.
    const out = pages[i];
    const { d, n } = etqQrPath(etqQrTexto(l));
    let naPagina = 0;
    slots.forEach(s => {
      if (s.y + s.side / 2 < l.stubY + 25) { etqDesenharQr(out, d, n, s.x, s.y, s.side, white, black); naPagina++; }
      else out.drawRectangle({ x: s.x, y: s.y, width: s.side, height: s.side, color: white });
    });
    qrsTrocados += naPagina;
    if (!naPagina) semQr++;

    const key = l.ped + '|' + l.seq;
    if (!vistos.has(key)) {
      vistos.add(key);
      labels.push({ ped: l.ped, seq: l.seq, os: l.os, bitola: l.bitola, peso: l.peso, qtde: l.qtde, desc: l.desc });
    }
  }
  await src.destroy();
  return { bytes: await pdf.save(), labels, semDados, qrsTrocados, semQr };
}
