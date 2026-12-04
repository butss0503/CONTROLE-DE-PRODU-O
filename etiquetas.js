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

// Amplia o desenho da peça na etiqueta grande: a imagem do desenho e as medidas
// (a 0,50 · b 9,15…) crescem juntas até ocupar o espaço livre entre o "Desc. Item"
// e o 1º destacável. O QR da máquina da etiqueta grande sai daqui (já não era usado).
// Trabalha nos blocos q…Q do nível de cima do conteúdo; se algo fugir do padrão, não mexe.
const ETQ_DESENHO_MAX = 2.6;   // zoom máximo do desenho

function etqAmpliarDesenho(txt) {
  const eol = txt.includes('\r\n') ? '\r\n' : '\n';
  const linhas = txt.split(/\r?\n/);
  const blocos = [];
  let prof = 0, ini = -1;
  for (let i = 0; i < linhas.length; i++) {
    const t = linhas[i].trim();
    if (t === 'q') { if (prof === 0) ini = i; prof++; }
    else if (t === 'Q') { prof--; if (prof === 0 && ini >= 0) { blocos.push({ ini, fim: i }); ini = -1; } if (prof < 0) return { txt, ampliou: false }; }
  }
  if (prof !== 0 || !blocos.length) return { txt, ampliou: false };

  const num = s => parseFloat(s);
  blocos.forEach(b => {
    const corpo = linhas.slice(b.ini, b.fim + 1).join('\n');
    const xs = [], ys = [];
    const ponto = (x, y) => { xs.push(x); ys.push(y); };
    let m;
    const img = corpo.match(/(-?[\d.]+)\s+0(?:\.0+)?\s+0(?:\.0+)?\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+cm\s+\/[^\s]+\s+Do\b/);
    if (img) {
      const a = num(img[1]), d = num(img[2]), x = num(img[3]), y = num(img[4]);
      ponto(x, y); ponto(x + a, y + d);
      b.img = { w: Math.abs(a), h: Math.abs(d) };
    } else if (/\bBT\b/.test(corpo)) {
      const tm = corpo.match(/(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+Tm\b/);
      const tf = corpo.match(/([\d.]+)\s+Tf\b/);
      if (!tm) { b.ruim = true; return; }
      const tam = tf ? num(tf[1]) : 10;
      const glifos = (corpo.match(/<([0-9A-Fa-f]{4})/g) || []).length || (corpo.match(/\(([^)]*)\)/g) || []).join('').length;
      const x = num(tm[5]), y = num(tm[6]);
      ponto(x, y - tam); ponto(x + glifos * tam * 0.6, y + tam * 0.25);
      b.texto = true;
    } else {
      const re = /(-?[\d.]+)\s+(-?[\d.]+)\s+(m|l)\b/g;
      while ((m = re.exec(corpo))) ponto(num(m[1]), num(m[2]));
      const r = /(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+re\b/g;
      while ((m = r.exec(corpo))) { ponto(num(m[1]), num(m[2])); ponto(num(m[1]) + num(m[3]), num(m[2]) + num(m[4])); }
      if (/\bS\b/.test(corpo) && !/\bf\*?\b|\bW/.test(corpo) && xs.length === 2) b.linha = true;
    }
    if (!xs.length) { b.vazio = true; return; }
    b.x0 = Math.min(...xs); b.x1 = Math.max(...xs); b.y0 = Math.min(...ys); b.y1 = Math.max(...ys);
  });

  // Desenho = a maior imagem não quadrada.
  const desenho = blocos.filter(b => b.img && Math.abs(b.img.w - b.img.h) > 8 && b.img.w > 40)
    .sort((a, b) => b.img.w * b.img.h - a.img.w * a.img.h)[0];
  if (!desenho) return { txt, ampliou: false };
  const cy = (desenho.y0 + desenho.y1) / 2;

  // Moldura: linhas horizontais de ponta a ponta acima e abaixo do desenho.
  const horiz = blocos.filter(b => b.linha && b.y1 - b.y0 < 0.5);
  const larg = Math.max(...horiz.map(b => b.x1 - b.x0), 0);
  const cheias = horiz.filter(b => b.x1 - b.x0 > larg * 0.9);
  const acima = cheias.filter(b => b.y0 < cy).map(b => b.y0);
  const abaixo = cheias.filter(b => b.y0 > cy).map(b => b.y0);
  if (!acima.length || !abaixo.length) return { txt, ampliou: false };
  const topo = Math.max(...acima), base = Math.min(...abaixo);
  const esq = Math.min(...cheias.map(b => b.x0)), dir = Math.max(...cheias.map(b => b.x1));

  // "Desc. Item" e o fundo dele ficam no alto da área; o resto da área é do desenho.
  const dentro = b => !b.vazio && !b.ruim && b.x0 >= esq - 1 && b.x1 <= dir + 1 && b.y0 >= topo - 1 && b.y1 <= base + 1 && !b.linha;
  const cabeca = blocos.filter(b => dentro(b) && b.y0 < topo + 26);
  const livreTopo = Math.max(topo, ...cabeca.map(b => b.y1)) + 6;
  const qrs = blocos.filter(b => dentro(b) && b.img && Math.abs(b.img.w - b.img.h) <= 8 && b !== desenho);
  const grupo = blocos.filter(b => dentro(b) && b.y0 >= topo + 26 && !qrs.includes(b));
  if (!grupo.includes(desenho)) return { txt, ampliou: false };

  const gx0 = Math.min(...grupo.map(b => b.x0)), gx1 = Math.max(...grupo.map(b => b.x1));
  const gy0 = Math.min(...grupo.map(b => b.y0)), gy1 = Math.max(...grupo.map(b => b.y1));
  const ax0 = esq + 8, ax1 = dir - 8, ay0 = livreTopo, ay1 = base - 6;
  const s = Math.min((ax1 - ax0) / (gx1 - gx0), (ay1 - ay0) / (gy1 - gy0), ETQ_DESENHO_MAX);
  if (!(s > 1.1)) return { txt, ampliou: false };
  const tx = (ax0 + ax1) / 2 - s * (gx0 + gx1) / 2;
  const ty = (ay0 + ay1) / 2 - s * (gy0 + gy1) / 2;
  const cm = `${s.toFixed(4)} 0 0 ${s.toFixed(4)} ${tx.toFixed(3)} ${ty.toFixed(3)} cm`;

  grupo.forEach(b => { linhas[b.ini] = linhas[b.ini] + eol + cm; });
  qrs.forEach(b => { for (let i = b.ini; i <= b.fim; i++) linhas[i] = linhas[i].replace(/\/[^\s]+\s+Do\b/, ''); });
  return { txt: linhas.join(eol), ampliou: true, zoom: s };
}

function etqNegritoPagina(pdf, page) {
  const { PDFName, PDFArray, decodePDFRawStream } = window.PDFLib;
  const c = page.node.get(PDFName.of('Contents'));
  if (!c) return;
  const refs = c instanceof PDFArray ? c.asArray() : [c];
  // Junta os pedaços (o desenho e as medidas podem cair em pedaços diferentes).
  let txt = refs.map(ref => etqBytesParaTexto(decodePDFRawStream(pdf.context.lookup(ref)).decode())).join('\n');
  let ampliou = false;
  try { const r = etqAmpliarDesenho(txt); txt = r.txt; ampliou = r.ampliou; } catch (e) { console.warn('Desenho não ampliado', e); }
  page.node.set(PDFName.of('Contents'), pdf.context.register(pdf.context.flateStream(etqTextoParaBytes(etqNegritoConteudo(txt)))));
  return ampliou;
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
    let ampliou = false;
    try { ampliou = etqNegritoPagina(pdf, pages[i]); } catch (e) { console.warn('Não deu para engrossar o texto da página', i + 1, e); }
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
      else if (!ampliou) out.drawRectangle({ x: s.x, y: s.y, width: s.side, height: s.side, color: white });   // ampliado: o QR já saiu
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
