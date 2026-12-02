// =========================================================================
// FICHAS DE RETIRADA E ENTREGA — elementos armados sob medida
// Monta a ficha (pilares, vigas, baldrames, sapatas, estacas...) com desenho
// gerado pelas medidas e imprime em A4 (ou salva como PDF pela impressão).
// As fichas ficam salvas no navegador deste computador (localStorage).
// =========================================================================

const FICHAS_KEY = 'GA_FICHAS_V1';
const RASCUNHO_KEY = 'GA_FICHA_RASCUNHO_V1';
const BITOLAS = ['4,2', '5,0', '6,3', '8,0', '10,0', '12,5', '16,0', '20,0', '25,0', '32,0'];
const CORES = { Azul: '#2563EB', Verde: '#16A34A', Amarela: '#EAB308', Vermelha: '#DC2626', Laranja: '#EA580C',
  Branca: '#FFFFFF', Rosa: '#EC4899', Roxa: '#7C3AED', Preta: '#111827' };

const TIPOS = {
  pilar:    { nome: 'Pilar',    plural: 'Pilares',    forma: 'lin',    desc: e => `Gaiola estrutural armada retangular para pilar com estribos fechados Ø ${e} mm distribuídos ao longo da peça.` },
  viga:     { nome: 'Viga',     plural: 'Vigas',      forma: 'lin',    desc: e => `Gaiola armada retangular para viga com estribos fechados Ø ${e} mm distribuídos ao longo da peça.` },
  baldrame: { nome: 'Baldrame', plural: 'Baldrames',  forma: 'lin',    desc: e => `Gaiola armada para viga baldrame com estribos fechados Ø ${e} mm distribuídos ao longo da peça.` },
  estaca:   { nome: 'Estaca',   plural: 'Estacas',    forma: 'estaca', desc: e => `Gaiola circular armada para estaca com estribos Ø ${e} mm distribuídos ao longo da peça.` },
  sapata:   { nome: 'Sapata',   plural: 'Sapatas',    forma: 'sapata', desc: (e, l) => `Malha de armadura para sapata em barras Ø ${l} mm nas duas direções.` },
  outro:    { nome: 'Elemento', plural: 'Elementos',  forma: 'lin',    desc: e => `Elemento armado sob medida com estribos Ø ${e} mm.` }
};

const PADRAO = {
  pilar:    { a: 10, b: 25, comp: 6, nBarras: 4, bitLong: '10,0', bitEst: '5,0', esp: 15 },
  viga:     { a: 12, b: 30, comp: 4, nBarras: 4, bitLong: '10,0', bitEst: '5,0', esp: 15 },
  baldrame: { a: 15, b: 30, comp: 6, nBarras: 4, bitLong: '10,0', bitEst: '5,0', esp: 15 },
  estaca:   { a: 25, b: '', comp: 3, nBarras: 4, bitLong: '10,0', bitEst: '5,0', esp: 20 },
  sapata:   { a: 80, b: 80, h: 30, bitLong: '10,0', esp: 15 },
  outro:    { a: 10, b: 20, comp: 3, nBarras: 4, bitLong: '10,0', bitEst: '5,0', esp: 15 }
};

let ficha = novaFichaVazia();
const $ = id => document.getElementById(id);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = v => { const n = parseFloat(String(v == null ? '' : v).replace(',', '.')); return isFinite(n) ? n : 0; };
const fmt = (v, d = 0) => num(v).toLocaleString('pt-BR', { minimumFractionDigits: d, maximumFractionDigits: d });
const fmtCurto = v => num(v).toLocaleString('pt-BR', { maximumFractionDigits: 2 });   // 6 → "6", 5.5 → "5,5"
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

function hojeISO() {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function dataBR(iso) { const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? `${m[3]}/${m[2]}/${m[1]}` : ''; }
function novaFichaVazia() {
  return { id: '', tipo: 'retirada', pedido: '', parte: '', cor: 'Azul', data: hojeISO(), obra: '', motorista: '', placa: '', itens: [] };
}
function novoId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
function ler(k, padrao) { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? padrao : v; } catch (e) { return padrao; } }
function gravar(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
function toast(msg) { const t = $('toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 2200); }

// ----------------------------------------------------------------- textos do elemento
function nomeAuto(it) {
  const T = TIPOS[it.tipo], P = T.plural.toUpperCase();
  if (T.forma === 'sapata') return `${P} ${fmtCurto(it.a)}×${fmtCurto(it.b)}${num(it.h) ? '×' + fmtCurto(it.h) : ''}`;
  if (T.forma === 'estaca') return `${P} Ø${fmtCurto(it.a)}×${fmtCurto(it.comp)}M` + (it.bitEst && it.bitEst !== '5,0' ? ` (ESTRIBO ${it.bitEst}MM)` : '');
  return `${P} ${fmtCurto(it.a)}×${fmtCurto(it.b)}×${fmtCurto(it.comp)}M` + (it.bitEst && it.bitEst !== '5,0' ? ` (ESTRIBO ${it.bitEst}MM)` : '');
}
const nomeItem = it => (it.nome || '').trim() || nomeAuto(it);

function especificacao(it) {
  const T = TIPOS[it.tipo];
  const partes = [];
  if (T.forma === 'sapata') {
    partes.push(`Dim.: ${fmtCurto(it.a)} × ${fmtCurto(it.b)} cm`);
    if (num(it.h)) partes.push(`Alt.: ${fmtCurto(it.h)} cm`);
    partes.push(`Malha Ø ${it.bitLong} mm` + (num(it.esp) ? ` c/ ${fmtCurto(it.esp)} cm` : ''));
    return partes.join(' • ');
  }
  partes.push(T.forma === 'estaca' ? `Ø ${fmtCurto(it.a)} cm` : `Seção: ${fmtCurto(it.a)} × ${fmtCurto(it.b)} cm`);
  partes.push(`Comp.: ${fmt(it.comp, 2)} m`);
  partes.push(`Estribos ${it.bitEst} mm` + (num(it.esp) ? ` c/ ${fmtCurto(it.esp)} cm` : ''));
  if (num(it.nBarras)) partes.push(`${fmtCurto(it.nBarras)} barras Ø ${it.bitLong} mm`);
  return partes.join(' • ');
}

function resumoItem(it) {
  const T = TIPOS[it.tipo];
  if ((it.nome || '').trim()) return `${it.qtd} ${it.nome.trim()}`;
  if (T.forma === 'sapata') return `${it.qtd} ${T.plural} ${fmtCurto(it.a)}×${fmtCurto(it.b)} (malha ${it.bitLong}mm)`;
  if (T.forma === 'estaca') return `${it.qtd} ${T.plural} Ø${fmtCurto(it.a)}×${fmtCurto(it.comp)}m (${it.bitEst}mm)`;
  return `${it.qtd} ${T.plural} ${fmtCurto(it.a)}×${fmtCurto(it.b)}×${fmtCurto(it.comp)}m (${it.bitEst}mm)`;
}

// ----------------------------------------------------------------- desenhos (SVG)
const AZUL = '#1D4ED8', AZUL_ESC = '#1E3A8A', VERM = '#DC2626';

function cotaSvg(x1, x2, y, texto) {
  return `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${VERM}" stroke-width="1"/>` +
    `<text x="${(x1 + x2) / 2}" y="${y + 9}" fill="${VERM}" font-size="6.6" font-weight="800" text-anchor="middle" font-family="Archivo, Arial, sans-serif">${esc(texto)}</text>`;
}

function secaoRetSvg(cx, cy, a, b, nBarras) {
  const s = 40 / Math.max(a || 1, b || 1);
  const w = Math.max(10, (a || 1) * s), h = Math.max(10, (b || 1) * s);
  const x = cx - w / 2, y = cy - h / 2, i = 3.2;
  const pts = [[x + i, y + i], [x + w - i, y + i], [x + i, y + h - i], [x + w - i, y + h - i]];
  const extra = Math.max(0, Math.round(nBarras || 4) - 4);
  const ladoLongo = h >= w;
  const porLado = [Math.ceil(extra / 2), Math.floor(extra / 2)];
  porLado.forEach((k, lado) => {
    for (let j = 1; j <= k; j++) {
      const t = j / (k + 1);
      if (ladoLongo) pts.push([lado ? x + w - i : x + i, y + i + (h - 2 * i) * t]);
      else pts.push([x + i + (w - 2 * i) * t, lado ? y + h - i : y + i]);
    }
  });
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="2" fill="none" stroke="${AZUL_ESC}" stroke-width="1.6"/>` +
    pts.map(p => `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="1.9" fill="${AZUL}"/>`).join('') +
    `<text x="${cx}" y="${cy + h / 2 + 11}" font-size="6.4" font-weight="800" text-anchor="middle" fill="#111827" font-family="Archivo, Arial, sans-serif">${fmtCurto(a)} × ${fmtCurto(b)} cm</text>`;
}

function gaiolaSvg(it) {
  const L = 200, x0 = 4, y0 = 54, dx = 13, dy = 8;
  const h = clamp(Math.round(num(it.b) * 0.9), 14, 28);
  const n = clamp(Math.round(num(it.comp) * 1.1), 4, 9);
  let s = '';
  // arestas de trás e longitudinais escondidas
  s += `<path d="M${x0 + dx} ${y0 - h - dy}H${x0 + L + dx}V${y0 - dy}" fill="none" stroke="${AZUL}" stroke-width="1"/>`;
  s += `<line x1="${x0 + dx}" y1="${y0 - dy}" x2="${x0 + L + dx}" y2="${y0 - dy}" stroke="${AZUL}" stroke-width="0.9" stroke-dasharray="2 2"/>`;
  s += `<line x1="${x0 + dx}" y1="${y0 - h - dy}" x2="${x0 + dx}" y2="${y0 - dy}" stroke="${AZUL}" stroke-width="0.9" stroke-dasharray="2 2"/>`;
  // estribos
  for (let k = 0; k < n; k++) {
    const x = x0 + 12 + (L - 24) * k / (n - 1);
    s += `<path d="M${x} ${y0}V${y0 - h}L${x + dx} ${y0 - h - dy}V${y0 - dy}" fill="none" stroke="${AZUL_ESC}" stroke-width="1.2"/>`;
    s += `<line x1="${x + dx}" y1="${y0 - dy}" x2="${x}" y2="${y0}" stroke="${AZUL_ESC}" stroke-width="0.8" stroke-dasharray="1.5 1.5"/>`;
  }
  // frente e ligações
  s += `<rect x="${x0}" y="${y0 - h}" width="${L}" height="${h}" fill="none" stroke="${AZUL}" stroke-width="1.5"/>`;
  s += `<path d="M${x0} ${y0 - h}l${dx} ${-dy}M${x0 + L} ${y0 - h}l${dx} ${-dy}M${x0 + L} ${y0}l${dx} ${-dy}" stroke="${AZUL}" stroke-width="1.2"/>`;
  s += cotaSvg(x0, x0 + L, 64, `L = ${fmt(it.comp, 2)} M • ESTRIBOS ${it.bitEst} MM`);
  s += secaoRetSvg(266, 32, num(it.a), num(it.b), num(it.nBarras));
  return `<svg viewBox="0 0 300 78" xmlns="http://www.w3.org/2000/svg">${s}</svg>`;
}

function estacaSvg(it) {
  const L = 200, x0 = 8, cy = 33, r = 11;
  const n = clamp(Math.round(num(it.comp) * 1.6), 4, 10);
  let s = `<line x1="${x0}" y1="${cy - r}" x2="${x0 + L}" y2="${cy - r}" stroke="${AZUL}" stroke-width="1.4"/>` +
    `<line x1="${x0}" y1="${cy + r}" x2="${x0 + L}" y2="${cy + r}" stroke="${AZUL}" stroke-width="1.4"/>` +
    `<line x1="${x0}" y1="${cy}" x2="${x0 + L}" y2="${cy}" stroke="${AZUL}" stroke-width="0.8" stroke-dasharray="2 2"/>`;
  for (let k = 0; k < n; k++) {
    const x = x0 + (L) * k / (n - 1);
    s += `<ellipse cx="${x}" cy="${cy}" rx="3.6" ry="${r}" fill="none" stroke="${AZUL_ESC}" stroke-width="1.1"/>`;
  }
  s += cotaSvg(x0, x0 + L, 58, `L = ${fmt(it.comp, 2)} M • ESTRIBOS ${it.bitEst} MM`);
  const R = 18, nb = Math.max(3, Math.round(num(it.nBarras) || 4));
  s += `<circle cx="266" cy="30" r="${R}" fill="none" stroke="${AZUL_ESC}" stroke-width="1.6"/>`;
  for (let k = 0; k < nb; k++) {
    const t = -Math.PI / 2 + 2 * Math.PI * k / nb;
    s += `<circle cx="${(266 + (R - 4) * Math.cos(t)).toFixed(1)}" cy="${(30 + (R - 4) * Math.sin(t)).toFixed(1)}" r="1.9" fill="${AZUL}"/>`;
  }
  s += `<text x="266" y="61" font-size="6.4" font-weight="800" text-anchor="middle" fill="#111827" font-family="Archivo, Arial, sans-serif">Ø ${fmtCurto(it.a)} cm</text>`;
  return `<svg viewBox="0 0 300 70" xmlns="http://www.w3.org/2000/svg">${s}</svg>`;
}

function sapataSvg(it) {
  const a = num(it.a) || 1, b = num(it.b) || 1, esp = num(it.esp) || 15;
  const sc = 48 / Math.max(a, b), w = a * sc, h = b * sc, x = 44 - w / 2, y = 30 - h / 2;
  const nx = clamp(Math.round(a / esp) + 1, 3, 14), ny = clamp(Math.round(b / esp) + 1, 3, 14);
  let s = `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="none" stroke="${AZUL}" stroke-width="1.5"/>`;
  for (let k = 0; k < nx; k++) { const xx = x + 3 + (w - 6) * k / (nx - 1); s += `<line x1="${xx}" y1="${y + 2}" x2="${xx}" y2="${y + h - 2}" stroke="${AZUL_ESC}" stroke-width="0.9"/>`; }
  for (let k = 0; k < ny; k++) { const yy = y + 3 + (h - 6) * k / (ny - 1); s += `<line x1="${x + 2}" y1="${yy}" x2="${x + w - 2}" y2="${yy}" stroke="${AZUL_ESC}" stroke-width="0.9"/>`; }
  s += `<text x="44" y="${y + h + 10}" font-size="6.2" font-weight="800" text-anchor="middle" fill="#111827" font-family="Archivo, Arial, sans-serif">PLANTA ${fmtCurto(a)} × ${fmtCurto(b)} cm</text>`;
  // corte: barra com dobras para cima
  const cx0 = 118, cx1 = 280, by = 44, hh = clamp((num(it.h) || 30) * 0.5, 10, 24);
  s += `<rect x="${cx0 - 6}" y="${by - hh - 4}" width="${cx1 - cx0 + 12}" height="${hh + 10}" fill="none" stroke="#9CA3AF" stroke-width="0.8" stroke-dasharray="3 2"/>`;
  s += `<path d="M${cx0} ${by - hh}V${by}H${cx1}V${by - hh}" fill="none" stroke="${AZUL_ESC}" stroke-width="1.6"/>`;
  for (let k = 0; k < 7; k++) s += `<circle cx="${cx0 + 8 + (cx1 - cx0 - 16) * k / 6}" cy="${by - 3}" r="1.7" fill="${AZUL}"/>`;
  s += cotaSvg(cx0, cx1, 60, `MALHA Ø ${it.bitLong} MM` + (num(it.esp) ? ` C/ ${fmtCurto(it.esp)} CM` : '') + (num(it.h) ? ` • ALT. ${fmtCurto(it.h)} CM` : ''));
  return `<svg viewBox="0 0 300 72" xmlns="http://www.w3.org/2000/svg">${s}</svg>`;
}

function desenho(it) {
  const f = TIPOS[it.tipo].forma;
  if (f === 'sapata') return sapataSvg(it);
  if (f === 'estaca') return estacaSvg(it);
  if (!num(it.a) || !num(it.b) || !num(it.comp)) return '';
  return gaiolaSvg(it);
}

// ----------------------------------------------------------------- editor
function setTipo(tipo) {
  ficha.tipo = tipo === 'entrega' ? 'entrega' : 'retirada';
  $('tipoRetirada').setAttribute('aria-pressed', ficha.tipo === 'retirada');
  $('tipoEntrega').setAttribute('aria-pressed', ficha.tipo === 'entrega');
  $('lblParte').textContent = ficha.tipo === 'retirada' ? 'Armador / responsável' : 'Cliente / recebedor';
  $('btnVirar').hidden = ficha.tipo === 'entrega';
  renderFolha();
  autoSalvar();
}

function opcoesBitola(sel) {
  return BITOLAS.map(b => `<option value="${b}" ${b === sel ? 'selected' : ''}>${b} mm</option>`).join('');
}

function addItem(tipo) {
  ficha.itens.push(Object.assign({ tipo, qtd: 1, nome: '', obs: '', a: '', b: '', h: '', comp: '', nBarras: '', bitLong: '10,0', bitEst: '5,0', esp: '' }, PADRAO[tipo]));
  renderItens();
  atualizar();
  const ult = $('itens').lastElementChild;
  if (ult) { ult.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); const q = ult.querySelector('[data-k="qtd"]'); if (q) q.select(); }
}

function moverItem(i, d) {
  const j = i + d;
  if (j < 0 || j >= ficha.itens.length) return;
  [ficha.itens[i], ficha.itens[j]] = [ficha.itens[j], ficha.itens[i]];
  renderItens(); atualizar();
}
function removerItem(i) { ficha.itens.splice(i, 1); renderItens(); atualizar(); }
function duplicarItem(i) { ficha.itens.splice(i + 1, 0, JSON.parse(JSON.stringify(ficha.itens[i]))); renderItens(); atualizar(); }

function mudarTipoItem(i, tipo) {
  const it = ficha.itens[i];
  const formaAntes = TIPOS[it.tipo].forma;
  it.tipo = tipo;
  if (TIPOS[tipo].forma !== formaAntes) Object.assign(it, PADRAO[tipo]);
  renderItens(); atualizar();
}

function campoItem(i, k, v) {
  ficha.itens[i][k] = v;
  const head = $('itens').children[i];
  if (head) head.querySelector('.nome').textContent = nomeItem(ficha.itens[i]);
  atualizar();
}

function renderItens() {
  const box = $('itens');
  if (!ficha.itens.length) { box.innerHTML = '<p class="hint" style="margin:0 0 4px">Nenhum elemento ainda. Use os botões abaixo para adicionar.</p>'; return; }
  box.innerHTML = ficha.itens.map((it, i) => {
    const f = TIPOS[it.tipo].forma;
    const inp = (k, label, cls, extra = '') => `<label class="f ${cls}">${label}<input class="num" data-k="${k}" value="${esc(it[k])}" inputmode="decimal" oninput="campoItem(${i}, '${k}', this.value)" ${extra}/></label>`;
    const sel = (k, label, cls) => `<label class="f ${cls}">${label}<select data-k="${k}" onchange="campoItem(${i}, '${k}', this.value)">${opcoesBitola(it[k])}</select></label>`;
    let campos = '';
    if (f === 'sapata') {
      campos = inp('a', 'Largura (cm)', 'c1') + inp('b', 'Compr. (cm)', 'c1') + inp('h', 'Altura (cm)', 'c1') +
        sel('bitLong', 'Bitola da malha', 'c2') + inp('esp', 'Espaç. (cm)', 'c1');
    } else {
      campos = (f === 'estaca' ? inp('a', 'Diâm. (cm)', 'c1') + '<span class="c1"></span>' : inp('a', 'Seção A (cm)', 'c1') + inp('b', 'Seção B (cm)', 'c1')) +
        inp('comp', 'Compr. (m)', 'c1') +
        sel('bitEst', 'Estribo', 'c2') + inp('esp', 'Espaç. (cm)', 'c1') + inp('nBarras', 'Nº barras', 'c1') + sel('bitLong', 'Bitola barras', 'c2');
    }
    return `<div class="item">
      <div class="item-head">
        <strong>${i + 1}</strong>
        <span class="nome">${esc(nomeItem(it))}</span>
        <button class="icon-btn" title="Subir" onclick="moverItem(${i}, -1)">↑</button>
        <button class="icon-btn" title="Descer" onclick="moverItem(${i}, 1)">↓</button>
        <button class="icon-btn" title="Duplicar" onclick="duplicarItem(${i})">⧉</button>
        <button class="icon-btn danger" title="Remover" onclick="removerItem(${i})">✕</button>
      </div>
      <div class="grid">
        <label class="f c2">Elemento
          <select onchange="mudarTipoItem(${i}, this.value)">${Object.keys(TIPOS).map(t => `<option value="${t}" ${t === it.tipo ? 'selected' : ''}>${TIPOS[t].nome}</option>`).join('')}</select>
        </label>
        ${inp('qtd', 'Qtd.', 'c1', 'inputmode="numeric"')}
        ${campos}
        <label class="f c3">Nome na ficha (vazio = automático)<input data-k="nome" value="${esc(it.nome)}" placeholder="${esc(nomeAuto(it))}" oninput="campoItem(${i}, 'nome', this.value)" /></label>
        <label class="f c3">Observação<input data-k="obs" value="${esc(it.obs)}" placeholder="opcional (ex.: P1 a P8, com arranque)" oninput="campoItem(${i}, 'obs', this.value)" /></label>
      </div>
    </div>`;
  }).join('');
}

function lerCabecalho() {
  ficha.pedido = $('fPedido').value.trim();
  ficha.parte = $('fParte').value.trim();
  ficha.cor = $('fCor').value;
  ficha.data = $('fData').value;
  ficha.obra = $('fObra').value.trim();
  ficha.motorista = $('fMotorista').value.trim();
  ficha.placa = $('fPlaca').value.trim();
}

function preencherCabecalho() {
  $('fPedido').value = ficha.pedido || '';
  $('fParte').value = ficha.parte || '';
  $('fCor').value = ficha.cor || '';
  $('fData').value = ficha.data || '';
  $('fObra').value = ficha.obra || '';
  $('fMotorista').value = ficha.motorista || '';
  $('fPlaca').value = ficha.placa || '';
}

function atualizar() {
  lerCabecalho();
  renderFolha();
  autoSalvar();
}

function autoSalvar() { gravar(RASCUNHO_KEY, ficha); }

// ----------------------------------------------------------------- folha
function tituloFicha() {
  return ficha.tipo === 'retirada'
    ? { h: 'FICHA DE RETIRADA DE MATERIAL (MONTAGEM EXTERNA)', sub: 'CONTROLE DE EXPEDIÇÃO • ARMAÇÃO ESTRUTURAL SOB MEDIDA', arq: 'Ficha de Retirada' }
    : { h: 'FICHA DE ENTREGA DE ELEMENTOS ARMADOS', sub: 'CONTROLE DE EXPEDIÇÃO • ENTREGA DE ARMAÇÃO SOB MEDIDA', arq: 'Ficha de Entrega' };
}

function linhaCampo(rotulo, valor) {
  return `<div class="s-line">${rotulo}: <span>${esc(valor)}</span></div>`;
}

function renderFolha() {
  const t = tituloFicha();
  const itens = ficha.itens.filter(it => num(it.qtd) > 0);
  const total = itens.reduce((a, it) => a + num(it.qtd), 0);
  const ped = ficha.pedido || '______';
  const parte = (ficha.parte || '').toUpperCase();
  const ano = (ficha.data || hojeISO()).slice(0, 4);
  const corHex = CORES[ficha.cor];
  const badge = parte || ficha.cor
    ? `<span class="s-badge">${corHex ? `<i style="display:inline-block;width:9px;height:9px;border-radius:2px;margin-right:6px;vertical-align:-1px;background:${corHex};border:1px solid #9CA3AF"></i>` : ''}${esc(parte)}${ficha.cor ? `${parte ? ' ' : ''}(ETIQUETA ${esc(ficha.cor.toUpperCase())})` : ''}</span>`
    : '';

  const linhas = itens.map((it, i) => {
    const e = it.bitEst || '5,0', l = it.bitLong || '10,0';
    return `<tr>
      <td class="it">${i + 1}</td>
      <td class="el"><h4>${esc(nomeItem(it))}</h4>
        <p>${esc(TIPOS[it.tipo].desc(e, l))}</p>
        <p class="spec">${esc(especificacao(it))}</p>
        ${it.obs ? `<p class="obs">${esc(it.obs)}</p>` : ''}</td>
      <td class="qt">${fmtCurto(it.qtd)}</td>
      <td class="vs"><i>[&nbsp;&nbsp;]</i>Visto</td>
      <td class="il">${desenho(it)}</td>
    </tr>`;
  }).join('') || `<tr><td colspan="5" style="text-align:center;color:#9CA3AF;padding:22px">Adicione os elementos no painel ao lado.</td></tr>`;

  const decl = ficha.tipo === 'retirada'
    ? `<b>Declaração de Recebimento e Conferência:</b> Declaro ter conferido e recebido em perfeito estado quantitativo e físico as <b>${total} peças / volumes</b> discriminados acima${ficha.cor ? `, devidamente identificados com <b>Etiqueta ${esc(ficha.cor)}</b>` : ''}${ficha.parte ? ` referentes ao Romaneio de <b>${esc(ficha.parte)}</b>` : ''} sob o <b>Pedido nº ${esc(ped)}</b>.`
    : `<b>Declaração de Entrega e Recebimento:</b> Declaro ter recebido em perfeito estado quantitativo e físico as <b>${total} peças / volumes</b> de elementos armados discriminados acima${ficha.cor ? `, identificados com <b>Etiqueta ${esc(ficha.cor)}</b>` : ''}, referentes ao <b>Pedido nº ${esc(ped)}</b>${ficha.obra ? `, com entrega em <b>${esc(ficha.obra)}</b>` : ''}.`;
  const ass = ficha.tipo === 'retirada'
    ? [`Assinatura Conferente / Expedição (Data: ___/___/${ano})`, 'Assinatura de Conferência e Recebimento']
    : ['Entregue por (Motorista / Expedição)', `Recebido por — nome legível (Data: ___/___/${ano})`];

  $('sheet').innerHTML = `
    <div class="s-head">
      <div class="s-brand"><img src="assets/logo-grande-aco-selo.jpg" alt="Grande Aço" />
        <div><div class="ga">GA</div><div class="nm">GRANDE AÇO</div><div class="sub">INDÚSTRIA DE AÇO</div></div></div>
      <div class="s-title"><h3>${t.h}</h3><p>${t.sub}</p></div>
    </div>
    <div class="s-info">
      <div class="r1"><div class="s-ped">PEDIDO:<b>${esc(ped)}</b></div><div>${badge}</div></div>
      <div class="r2">${linhaCampo('MOTORISTA', ficha.motorista)}${linhaCampo('PLACA / VEÍCULO', ficha.placa)}</div>
      <div class="r2">${linhaCampo(ficha.tipo === 'entrega' ? 'OBRA / ENDEREÇO' : 'OBRA', ficha.obra)}${linhaCampo('EMISSÃO', dataBR(ficha.data))}</div>
    </div>
    <table class="s-tab">
      <thead><tr><th>ITEM</th><th>ELEMENTO</th><th>QTD</th><th>ASSINATURA</th><th>OBSERVAÇÃO / ILUSTRAÇÃO TÉCNICA</th></tr></thead>
      <tbody>${linhas}</tbody>
      <tfoot><tr><td colspan="2" class="lbl">TOTAL DE PEÇAS / VOLUMES:</td><td class="tot">${total}</td>
        <td colspan="2" class="desc">${esc(itens.map(resumoItem).join(' + '))}</td></tr></tfoot>
    </table>
    <div class="s-decl">${decl}
      <div class="s-sign"><div>${ass[0]}</div><div>${ass[1]}</div></div>
    </div>
    <div class="s-gap"></div>
    <div class="s-foot"><span>GRANDE AÇO INDÚSTRIA DE AÇO • Controle de Expedição e Romaneio</span><span>Pedido nº ${esc(ped)}</span></div>`;
  $('pvInfo').textContent = `${itens.length} ${itens.length === 1 ? 'item' : 'itens'} · ${total} peças`;
  escalarPrevia();
}

function escalarPrevia() {
  const wrap = $('sheetScale'), sheet = $('sheet');
  const largura = wrap.clientWidth || 794;
  const esc_ = Math.min(1, largura / sheet.offsetWidth);
  sheet.style.transform = `scale(${esc_})`;
  wrap.style.height = (sheet.offsetHeight * esc_) + 'px';
}

// ----------------------------------------------------------------- salvar, abrir, imprimir
function validar() {
  if (!ficha.pedido) { toast('Informe o número do pedido.'); $('fPedido').focus(); return false; }
  if (!ficha.itens.some(it => num(it.qtd) > 0)) { toast('Adicione pelo menos um elemento com quantidade.'); return false; }
  return true;
}

function salvar(silencioso) {
  lerCabecalho();
  if (!validar()) return false;
  const lista = ler(FICHAS_KEY, []);
  if (!ficha.id) ficha.id = novoId();
  ficha.salvoEm = Date.now();
  const i = lista.findIndex(f => f.id === ficha.id);
  if (i >= 0) lista[i] = JSON.parse(JSON.stringify(ficha)); else lista.unshift(JSON.parse(JSON.stringify(ficha)));
  gravar(FICHAS_KEY, lista.slice(0, 300));
  autoSalvar();
  renderSalvas();
  if (!silencioso) toast('Ficha salva.');
  return true;
}

function imprimir() {
  if (!salvar(true)) return;
  const tituloAntes = document.title;
  document.title = `${tituloFicha().arq} - Pedido ${ficha.pedido}`;   // nome sugerido do PDF
  const sheet = $('sheet');
  sheet.style.transform = 'none';
  setTimeout(() => {
    window.print();
    document.title = tituloAntes;
    escalarPrevia();
  }, 50);
}

function abrir(id) {
  const f = ler(FICHAS_KEY, []).find(x => x.id === id);
  if (!f) return;
  ficha = Object.assign(novaFichaVazia(), JSON.parse(JSON.stringify(f)));
  carregarNaTela();
  toast(`Ficha do pedido ${ficha.pedido} aberta.`);
}

function excluir(id) {
  const f = ler(FICHAS_KEY, []).find(x => x.id === id);
  if (!f || !confirm(`Excluir a ficha de ${f.tipo} do pedido ${f.pedido}?`)) return;
  gravar(FICHAS_KEY, ler(FICHAS_KEY, []).filter(x => x.id !== id));
  if (ficha.id === id) ficha.id = '';
  renderSalvas();
}

function novaFicha() {
  ficha = novaFichaVazia();
  carregarNaTela();
}

// Copia os elementos da retirada para uma ficha de entrega nova.
function virarEntrega() {
  lerCabecalho();
  if (!ficha.itens.length) return toast('Adicione os elementos primeiro.');
  if (ficha.id) salvar(true);
  const copia = JSON.parse(JSON.stringify(ficha));
  ficha = Object.assign(copia, { id: '', tipo: 'entrega', data: hojeISO(), motorista: '', placa: '', parte: '' });
  carregarNaTela();
  toast('Ficha de entrega criada com os mesmos elementos.');
}

function renderSalvas() {
  const lista = ler(FICHAS_KEY, []);
  $('salvas').innerHTML = lista.length ? lista.map(f => {
    const tot = (f.itens || []).reduce((a, it) => a + num(it.qtd), 0);
    return `<li><div><div>${f.tipo === 'entrega' ? 'Entrega' : 'Retirada'} · Pedido <b>${esc(f.pedido)}</b>${f.parte ? ' · ' + esc(f.parte) : ''}</div>
      <div class="meta">${dataBR(f.data)} · ${tot} peças</div></div>
      <button class="icon-btn" title="Abrir" onclick="abrir('${f.id}')">Abrir</button>
      <button class="icon-btn danger" title="Excluir" onclick="excluir('${f.id}')">✕</button></li>`;
  }).join('') : '<li class="empty">Nenhuma ficha salva ainda.</li>';
}

function carregarNaTela() {
  preencherCabecalho();
  setTipo(ficha.tipo);
  renderItens();
  renderFolha();
  renderSalvas();
  autoSalvar();
}

// ----------------------------------------------------------------- início
(function iniciar() {
  const r = ler(RASCUNHO_KEY, null);
  if (r && Array.isArray(r.itens)) ficha = Object.assign(novaFichaVazia(), r);
  const q = new URLSearchParams(location.search);
  if (q.get('pedido')) { ficha = novaFichaVazia(); ficha.pedido = q.get('pedido'); }
  carregarNaTela();
  window.addEventListener('resize', escalarPrevia);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(escalarPrevia);
})();
