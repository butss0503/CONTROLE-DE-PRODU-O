// =========================================================================
// ETIQUETAS — lê o PDF de etiquetas e põe um QR de rastreio em cada uma
//
// Cada página do PDF é uma etiqueta grande (= 1 feixe). O QR novo leva
// "GA|pedido|seq|os" e fica no canto inferior esquerdo da área do desenho,
// logo acima dos 3 destacáveis. O QR da máquina não é alterado.
// Bibliotecas carregadas só na hora de imprimir (pdf.js, pdf-lib, qrcode).
// =========================================================================

const ETQ_LIBS = {
  pdfjs: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js',
  pdfjsWorker: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js',
  pdflib: 'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js',
  qrcode: 'https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.js'
};
const ETQ_QR_PREFIX = 'GA';
const ETQ_QR_SIDE = 44;        // pt (≈ 15,5 mm)
const ETQ_QR_LEFT = 16;        // pt a partir da borda esquerda da página
const ETQ_STUB_GAP = 22.5;     // pt entre a linha de base do 1º "Ped:" do destacável e a base do QR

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

// Lê as etiquetas e devolve { bytes: PDF com QR de rastreio, labels, semDados }.
async function etqPrepararPdf(bytes) {
  await etqLoadLibs();
  const src = await window.pdfjsLib.getDocument({ data: bytes.slice(0) }).promise;
  const pdf = await window.PDFLib.PDFDocument.load(bytes);
  const font = await pdf.embedFont(window.PDFLib.StandardFonts.Helvetica);
  const black = window.PDFLib.rgb(0, 0, 0), white = window.PDFLib.rgb(1, 1, 1);
  const pages = pdf.getPages();
  const labels = [];
  const vistos = new Set();
  let semDados = 0;

  for (let i = 0; i < src.numPages; i++) {
    const page = await src.getPage(i + 1);
    const tc = await page.getTextContent();
    page.cleanup();
    const l = etqParsePage(tc.items);
    if (!l) { semDados++; continue; }

    const out = pages[i];
    const quiet = 2;
    const { d, n } = etqQrPath(etqQrTexto(l));
    const mod = ETQ_QR_SIDE / (n + 2 * quiet);
    const x = ETQ_QR_LEFT, y = l.stubY + ETQ_STUB_GAP;     // canto inferior esquerdo
    out.drawRectangle({ x, y, width: ETQ_QR_SIDE, height: ETQ_QR_SIDE, color: white });
    out.drawSvgPath(d, { x: x + quiet * mod, y: y + ETQ_QR_SIDE - quiet * mod, scale: mod, color: black, borderWidth: 0 });
    out.drawText('RASTREIO', { x: x + ETQ_QR_SIDE + 3, y: y + 4, size: 6, font, color: black });

    const key = l.ped + '|' + l.seq;
    if (!vistos.has(key)) {
      vistos.add(key);
      labels.push({ ped: l.ped, seq: l.seq, os: l.os, bitola: l.bitola, peso: l.peso, qtde: l.qtde, desc: l.desc });
    }
  }
  await src.destroy();
  return { bytes: await pdf.save(), labels, semDados };
}
