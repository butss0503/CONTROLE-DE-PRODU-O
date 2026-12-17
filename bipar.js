// =========================================================================
// BIPAGEM DE ETIQUETAS (celular)
//   Produção     → o operador bipa o feixe pronto (baixa: quem, máquina, hora)
//   Carregamento → bipa cada feixe que sobe no caminhão (contador + faltantes)
// A tela decide na hora (bipe + cor) com a lista do pedido já baixada e manda
// as bipagens para a nuvem em lotes; sem internet elas esperam na fila.
// =========================================================================

// Mesmos valores do dashboard (app.js).
const DEFAULT_CLOUD_URL = "https://script.google.com/macros/s/AKfycbxEgRmd7Z4TXB2sIvFTmmh3-Sx0tXQhlmYxSCvL28ZhZ1NIher81lydZC0eAlb4RUpD_w/exec";
const CUSTOM_URL_KEY = 'GRANDE_ACO_CUSTOM_GAS_URL_V9';
const SESSION_KEY = 'GRANDE_ACO_SESSION_V1';
const MAQUINAS = ['ES02', 'EB10', 'EB12', '20B', 'PT 32'];   // igual a MACHINE_CATALOG em app.js

const FILA_KEY = 'GA_BIPAR_FILA_V1';
const PREFS_KEY = 'GA_BIPAR_PREFS_V1';
const RECENTES_KEY = 'GA_BIPAR_RECENTES_V1';
const MESMO_QR_MS = 2500;       // a câmera lê o mesmo QR várias vezes: ignora repetição nesse intervalo
const ENVIO_MS = 1500;          // intervalo entre envios da fila
const LOTE_MAX = 200;

let sessao = lerJSON(SESSION_KEY, null);
let prefs = Object.assign({ modo: 'prod', maquina: 'auto', carga: '', pedido: '' }, lerJSON(PREFS_KEY, {}));
if (!prefs.maqAuto) { prefs.maquina = 'auto'; prefs.maqAuto = 1; }   // a máquina agora vem da bitola

// Máquina pela bitola (igual a maquinaDaBitola_ no Code.gs):
// até 5 mm ES02 · 6,3 e 8 EB10 · 10 e 12,5 EB12 · 16 20B · 20, 25 e 32 PT 32.
function maquinaDaBitola(bitola) {
  const n = parseFloat(String(bitola || '').replace(',', '.'));
  if (!(n > 0)) return '';
  if (n <= 5.5) return 'ES02';
  if (n <= 9) return 'EB10';
  if (n <= 13) return 'EB12';
  if (n <= 18) return '20B';
  return 'PT 32';
}
let fila = lerJSON(FILA_KEY, []);
let recentes = lerJSON(RECENTES_KEY, []);
const pedidos = {};             // ped → { labels: Map(seq → etiqueta), carregando: Promise }
let listaPedidos = [];           // pedidos com etiquetas cadastradas (para o seletor)
let ultimoQr = { texto: '', em: 0 };
let enviando = false;
let senhaDigitada = '';

// ----------------------------------------------------------------- utilidades
function lerJSON(key, padrao) {
  try { const v = JSON.parse(localStorage.getItem(key) || 'null'); return v === null ? padrao : v; } catch (e) { return padrao; }
}
function gravar(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch (e) {} }
function $(id) { return document.getElementById(id); }
function esc(v) { return String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function hora(ms) { return ms ? new Date(ms).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : ''; }
function quando(ms) { if (!ms) return ''; const d = new Date(ms); return d.toDateString() === new Date().toDateString() ? hora(ms) : d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' }) + ' ' + hora(ms); }
function kg(v) { return Number(v || 0).toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + ' kg'; }
function randomHex(n) { const a = new Uint8Array(n); crypto.getRandomValues(a); return Array.from(a, b => b.toString(16).padStart(2, '0')).join(''); }
const sleep = ms => new Promise(r => setTimeout(r, ms));
function cloudUrl() { return localStorage.getItem(CUSTOM_URL_KEY) || DEFAULT_CLOUD_URL; }

function jsonp(params) {
  return new Promise((resolve, reject) => {
    const cb = 'ga_b_' + Date.now() + '_' + Math.floor(Math.random() * 1e5);
    const q = Object.keys(params).map(k => encodeURIComponent(k) + '=' + encodeURIComponent(params[k])).join('&');
    const base = cloudUrl();
    const s = document.createElement('script');
    const timer = setTimeout(() => { fim(); reject(new Error('timeout')); }, 12000);
    function fim() { clearTimeout(timer); delete window[cb]; s.remove(); }
    window[cb] = d => { fim(); resolve(d); };
    s.onerror = () => { fim(); reject(new Error('rede')); };
    s.src = `${base}${base.includes('?') ? '&' : '?'}${q}&callback=${cb}&t=${Date.now()}`;
    document.body.appendChild(s);
  });
}

// POST sem resposta legível (no-cors) + leitura do resultado por GET.
async function acao(payload, tentativas = 10) {
  if (!navigator.onLine) return { status: 'error', code: 'offline', message: 'Sem internet.' };
  const opId = 'bip_' + randomHex(12);
  try {
    await fetch(cloudUrl(), { method: 'POST', mode: 'no-cors', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ ...payload, opId }) });
  } catch (e) {}
  for (let i = 0; i < tentativas; i++) {
    try { const r = await jsonp({ action: 'result', opId }); if (r && !r.pending) return r; } catch (e) {}
    await sleep(Math.min(500 + i * 300, 2000));
  }
  return { status: 'error', code: 'noresponse', message: 'A nuvem não respondeu.' };
}

// ----------------------------------------------------------------- login
function mostrarLogin(msg) {
  $('app').hidden = true;
  $('loginCard').hidden = false;
  $('btnSair').hidden = true;
  $('whoName').textContent = '';
  if (msg) $('loginMsg').textContent = msg;
  pararCamera();
}

async function entrar() {
  const err = $('loginError');
  const btn = $('btnEntrar');
  err.textContent = '';
  btn.disabled = true;
  try {
    // Senha provisória: troca antes de continuar.
    if (!$('newPassBox').hidden) {
      const nova = $('loginNewPass').value;
      if (nova.length < 6) { err.textContent = 'A nova senha precisa ter pelo menos 6 caracteres.'; return; }
      const r = await acao({ action: 'changePassword', token: sessao.token, currentPassword: senhaDigitada, newPassword: nova });
      if (r.status !== 'ok') { err.textContent = r.message || 'Não foi possível trocar a senha.'; return; }
      sessao = { token: sessao.token, user: r.user };
      gravar(SESSION_KEY, sessao);
      $('newPassBox').hidden = true;
      return abrirApp();
    }
    const username = $('loginUser').value.trim().toLowerCase();
    const password = $('loginPass').value;
    if (!username || !password) { err.textContent = 'Preencha usuário e senha.'; return; }
    const token = randomHex(32);
    const r = await acao({ action: 'login', username, password, token });
    if (r.status !== 'ok') { err.textContent = r.message || 'Não foi possível entrar.'; return; }
    sessao = { token, user: r.user };
    gravar(SESSION_KEY, sessao);
    if (r.user.mustChange) {
      senhaDigitada = password;
      $('newPassBox').hidden = false;
      $('loginMsg').textContent = 'Primeiro acesso: crie sua senha.';
      btn.textContent = 'Salvar senha';
      return;
    }
    abrirApp();
  } finally {
    btn.disabled = false;
  }
}

async function sair() {
  if (fila.length && !confirm(`Ainda há ${fila.length} bipagem(ns) para enviar. Sair mesmo assim? Elas serão enviadas quando alguém entrar neste celular.`)) return;
  const token = sessao && sessao.token;
  sessao = null;
  localStorage.removeItem(SESSION_KEY);
  if (token) acao({ action: 'logout', token }, 2);
  $('btnEntrar').textContent = 'Entrar';
  mostrarLogin('Use o mesmo usuário e senha do dashboard.');
}

function abrirApp() {
  const u = sessao.user;
  if (!['admin', 'pcp', 'operador'].includes(u.role)) {
    return mostrarLogin('Seu perfil (' + u.role + ') não pode bipar. Peça ao administrador o perfil Operador ou PCP.');
  }
  $('loginCard').hidden = true;
  $('app').hidden = false;
  $('btnSair').hidden = false;
  $('whoName').textContent = u.name;
  setModo(prefs.modo);
  carregarListaPedidos();
  renderRecentes();
  atualizarSync();
}

// ----------------------------------------------------------------- modo e preferências
function salvarPrefs() {
  prefs.maquina = $('selMaquina').value;
  prefs.carga = $('inpCarga').value.trim();
  gravar(PREFS_KEY, prefs);
}

function setModo(modo) {
  prefs.modo = modo === 'carga' ? 'carga' : 'prod';
  gravar(PREFS_KEY, prefs);
  $('modeProd').setAttribute('aria-pressed', prefs.modo === 'prod');
  $('modeCarga').setAttribute('aria-pressed', prefs.modo === 'carga');
  $('prodSetup').hidden = prefs.modo !== 'prod';
  $('cargaSetup').hidden = prefs.modo !== 'carga';
  $('faltamCard').hidden = !prefs.pedido;
  renderListaPedidos();
  if (prefs.pedido) escolherPedido(prefs.pedido);
  resultado('', prefs.modo === 'prod' ? 'Bipe o destacável do feixe pronto' : 'Bipe cada feixe que sobe no caminhão',
    (matchMedia('(pointer: fine)').matches ? 'No PC: é só bipar com o leitor USB, sem clicar em nada. ' : '') +
    'O contador mostra quantos já foram e a lista abaixo mostra quais faltam.');
}

async function carregarListaPedidos() {
  try {
    const r = await jsonp({ action: 'etqPedidos', token: sessao.token });
    if (r.code === 'auth') return mostrarLogin('Sua sessão expirou. Entre de novo.');
    if (r.status !== 'ok') return;
    listaPedidos = r.pedidos;
    renderListaPedidos();
  } catch (e) {}
}

function renderListaPedidos() {
  const sel = $('selPedido');
  const atual = prefs.pedido;
  const campo = prefs.modo === 'carga' ? 'carga' : 'prod';
  sel.innerHTML = '<option value="">Bipe a 1ª etiqueta…</option>' + listaPedidos.map(p =>
    `<option value="${esc(p.ped)}">${esc(p.cartao || 'Ped ' + p.ped)} · ${p[campo]}/${p.total}</option>`).join('');
  if (atual && !listaPedidos.some(p => p.ped === atual)) sel.insertAdjacentHTML('beforeend', `<option value="${esc(atual)}">Ped ${esc(atual)}</option>`);
  sel.value = atual || '';
}

// Baixa (uma vez) as etiquetas de um pedido com a situação de cada uma.
function carregarPedido(ped, forcar = false) {
  const p = pedidos[ped] || (pedidos[ped] = { labels: null, carregando: null, cartao: '' });
  if (p.carregando && !forcar) return p.carregando;
  p.carregando = jsonp({ action: 'etqPedido', token: sessao.token, ped }).then(r => {
    if (r.code === 'auth') { mostrarLogin('Sua sessão expirou. Entre de novo.'); throw new Error('auth'); }
    if (r.status !== 'ok') throw new Error(r.message || 'erro');
    p.labels = new Map(r.labels.map(l => [l.seq, l]));
    // Reaplica o que ainda está na fila deste celular.
    fila.filter(b => b.ped === ped).forEach(b => marcarLocal(p, b));
    renderCarga();
    carregarDesenhos(ped);
    return p;
  }).catch(e => { p.carregando = null; throw e; });
  return p.carregando;
}

// Desenho (formato da peça) de cada etiqueta: vem uma vez por pedido.
function carregarDesenhos(ped) {
  const p = pedidos[ped];
  if (!p || p.desenhos || p.buscandoDesenhos) return;
  const falta = p.labels && [...p.labels.values()].some(l => l.desenho);
  if (!falta) return;
  p.buscandoDesenhos = true;
  jsonp({ action: 'etqDesenhos', token: sessao.token, ped }).then(r => {
    if (r.status === 'ok') { p.desenhos = r.desenhos || {}; renderCarga(); }
  }).catch(() => {}).finally(() => { p.buscandoDesenhos = false; });
}

// A etiqueta "em miniatura": cabeçalho com os dados e o desenho da peça.
function miniEtiqueta(p, l, tag) {
  const url = l.desenho && p && p.desenhos && p.desenhos[l.desenho];
  const dados = [l.pos && 'Pos ' + esc(l.pos), esc(l.bitola), l.aco && esc(l.aco), l.comp && 'Comp ' + esc(l.comp),
    l.qtde && esc(l.qtde) + ' pç', kg(l.peso)].filter(Boolean).join(' · ');
  const desenho = url ? `<img class="mini-desenho" src="${url}" alt="Desenho da peça">`
    : (l.desenho ? '<div class="mini-sem">carregando desenho…</div>' : '');
  return `<li class="mini"><div class="mini-cab"><div class="main faltam-seq">Seq ${esc(l.seq)} · OS ${esc(l.os)}</div>${tag}</div>
    <div class="meta">${dados}</div>
    ${l.desc || l.local ? `<div class="mini-desc">${esc(l.desc)}${l.local ? ' · ' + esc(l.local) : ''}</div>` : ''}
    ${desenho}</li>`;
}

function escolherPedido(ped) {
  prefs.pedido = ped || '';
  gravar(PREFS_KEY, prefs);
  $('selPedido').value = prefs.pedido;
  $('faltamCard').hidden = !prefs.pedido;
  renderCarga();
  if (prefs.pedido) carregarPedido(prefs.pedido, true).catch(() => {});
}

// ----------------------------------------------------------------- bipagem
function lerQr(texto) {
  // Leitor USB com teclado em outro idioma troca letras e o "|" (ex.: "WF§201432§25571§3"):
  // vale qualquer prefixo curto e qualquer separador, desde que venha pedido · seq · OS.
  const m = String(texto || '').trim().match(/^\D{1,4}(\d{5,})\D{1,3}(\d+)(?:\D{1,3}(\d*))?\D*$/);
  return m ? { ped: m[1], seq: m[2], os: m[3] } : null;
}

// Leitor USB às vezes perde teclas ("WF§202§32812§"): o pedido chega cortado.
// Procura a Seq exata nos pedidos cadastrados que combinam com o pedaço lido
// e só aceita se existir em UM pedido. Devolve null quando não dá para ter certeza.
async function resolverQrParcial(texto) {
  const m = String(texto || '').trim().match(/^\D{1,4}(\d{3,})\D{1,3}(\d{4,})(?:\D{1,3}\d*)?\D*$/);
  if (!m) return null;
  const combina = ped => { let i = 0; for (const c of ped) if (c === m[1][i]) i++; return i === m[1].length; };
  const peds = [...new Set([prefs.pedido, ...listaPedidos.map(p => p.ped)])].filter(ped => ped && combina(ped));
  if (!peds.length || peds.length > 12) return null;
  let achados;
  try {
    achados = await Promise.race([
      Promise.all(peds.map(ped => carregarPedido(ped).then(p => p.labels.get(m[2]) ? { ped, seq: m[2], os: p.labels.get(m[2]).os } : null))),
      sleep(10000).then(() => null)
    ]);
  } catch (e) { return null; }
  achados = (achados || []).filter(Boolean);
  return achados.length === 1 ? achados[0] : null;
}

function marcarLocal(p, b) {
  const l = p.labels && p.labels.get(b.seq);
  if (!l) return;
  if (b.modo === 'carga') { l.cargaEm = l.cargaEm || b.em; l.cargaPor = l.cargaPor || sessao.user.name; if (!l.prodEm) l.prodEm = b.em; }
  else { l.prodEm = l.prodEm || b.em; l.prodPor = l.prodPor || sessao.user.name; l.maquina = l.maquina || (b.maquina !== 'auto' ? b.maquina : maquinaDaBitola(l.bitola)); }
}

async function aoLerQr(texto) {
  const agora = Date.now();
  if (texto === ultimoQr.texto && agora - ultimoQr.em < MESMO_QR_MS) return;
  ultimoQr = { texto, em: agora };
  const q = lerQr(texto) || await resolverQrParcial(texto);
  if (!q) return sinal('bad', 'Não é o QR de rastreio', `O leitor leu "${esc(String(texto).slice(0, 40))}". Bipe o QR de um destacável (etiqueta impressa pelo dashboard).`);
  await bipar(q);
}

function biparManual() {
  const nums = ($('inpManual').value.match(/\d+/g) || []);
  let ped, seq;
  if (nums.length >= 2) { ped = nums[0]; seq = nums[1]; }
  else if (nums.length === 1 && prefs.pedido) { ped = prefs.pedido; seq = nums[0]; }
  else return sinal('bad', 'Digite pedido e Seq', 'Exemplo: 201244 25413' + (prefs.pedido ? ' (ou só o Seq)' : ''));
  $('inpManual').value = '';
  bipar({ ped, seq, os: '' });
}

async function bipar(q) {
  const modo = prefs.modo;

  if (modo === 'carga') {
    if (!prefs.pedido) escolherPedido(q.ped);
    else if (q.ped !== prefs.pedido) {
      return sinal('bad', 'ETIQUETA DE OUTRO PEDIDO', `Esta é do pedido <strong>${esc(q.ped)}</strong>. O carregamento é do pedido <strong>${esc(prefs.pedido)}</strong>. Não suba este feixe.`);
    }
  } else if (q.ped !== prefs.pedido) {
    escolherPedido(q.ped);   // produção: o contador e os faltantes seguem o pedido bipado
  }

  let p = null;
  try { p = await Promise.race([carregarPedido(q.ped), sleep(4000).then(() => null)]); } catch (e) {}
  const l = p && p.labels ? p.labels.get(q.seq) : null;

  if (p && p.labels && !l) {
    return sinal('bad', 'Etiqueta não cadastrada', `Pedido ${esc(q.ped)} · Seq ${esc(q.seq)}. Imprima as etiquetas pelo dashboard para cadastrar.`);
  }
  if (l) {
    const feito = modo === 'carga' ? l.cargaEm : l.prodEm;
    if (feito) {
      const quem = modo === 'carga' ? l.cargaPor : [l.prodPor, l.maquina].filter(Boolean).join(' · ');
      return sinal('warn', modo === 'carga' ? 'Já carregada' : 'Já baixada',
        `OS ${esc(l.os)} · Seq ${esc(l.seq)} — às ${hora(feito)}${quem ? ' por ' + esc(quem) : ''}.` +
        `<br><button class="btn-ghost btn-desfazer" onclick="desfazerSeq('${esc(q.ped)}', '${esc(q.seq)}', '${modo}')">Bipou errado? Desfazer esta</button>`);
    }
  }

  // Máquina: a escolhida à mão vale; no automático vem da bitola da etiqueta
  // (sem a etiqueta na tela, a nuvem decide pela bitola cadastrada).
  let maquina = prefs.maquina && prefs.maquina !== 'auto' ? prefs.maquina : (l ? maquinaDaBitola(l.bitola) : 'auto');
  if (modo === 'prod' && !maquina) return sinal('warn', 'Bitola sem máquina', `A etiqueta diz "${esc(l.bitola || 'sem bitola')}". Escolha a máquina na lista e bipe de novo.`);
  const b = { id: randomHex(6), ped: q.ped, seq: q.seq, modo, maquina, carga: prefs.carga, em: Date.now() };
  fila.push(b);
  gravar(FILA_KEY, fila);
  if (p) marcarLocal(p, b);
  addRecente({ ...b, os: l ? l.os : q.os, bitola: l ? l.bitola : '', peso: l ? l.peso : 0, estado: 'fila' });
  atualizarSync();
  renderCarga();
  if (l) {
    const falta = faltantes(p, modo).length;
    sinal('ok', modo === 'carga' ? 'Carregada ✓' : `Baixa feita ✓ · ${maquina}`,
      `OS <strong>${esc(l.os)}</strong> · Seq <strong>${esc(l.seq)}</strong> · ${esc(l.bitola)} · <strong>${kg(l.peso)}</strong>` +
      (falta ? `<br>Faltam <strong>${falta}</strong> neste pedido.` : `<br><strong>Pedido completo: ${modo === 'carga' ? 'todos os feixes carregados' : 'todos os feixes produzidos'}.</strong>`));
  } else {
    sinal('ok', 'Registrada (sem internet)', `Pedido ${esc(q.ped)} · Seq ${esc(q.seq)}. A conferência acontece quando o sinal voltar.`);
  }
  enviarFila();
}

// ----------------------------------------------------------------- envio da fila
async function enviarFila() {
  if (enviando || !fila.length || !sessao) return;
  enviando = true;
  atualizarSync();
  try {
    const lote = fila.slice(0, LOTE_MAX);
    const r = await acao({ action: 'etqBipar', token: sessao.token, bipes: lote }, 12);
    if (r.code === 'auth') { mostrarLogin('Sua sessão expirou. Entre de novo (as bipagens continuam guardadas).'); return; }
    if (r.status !== 'ok') return;
    const ids = new Set(lote.map(b => b.id));
    fila = fila.filter(b => !ids.has(b.id));
    gravar(FILA_KEY, fila);
    const porId = new Map((r.results || []).map(x => [x.id, x]));
    lote.forEach(b => {
      const x = porId.get(b.id) || { status: 'ok' };
      atualizarRecente(b.id, x.status === 'ok' ? 'ok' : x.status);
      if (x.status === 'duplicada') sinal('warn', 'Já tinha sido bipada', `Seq ${esc(b.seq)} já estava ${b.modo === 'carga' ? 'carregada' : 'baixada'} por ${esc(x.por || 'outro celular')} às ${hora(x.em)}.`);
      if (x.status === 'desconhecida') sinal('bad', 'Etiqueta não cadastrada', `Pedido ${esc(b.ped)} · Seq ${esc(b.seq)} não existe na planilha.`);
    });
    const peds = new Set(lote.map(b => b.ped));
    peds.forEach(ped => { if (pedidos[ped]) carregarPedido(ped, true).catch(() => {}); });
    carregarListaPedidos();
  } finally {
    enviando = false;
    atualizarSync();
  }
}

function atualizarSync() {
  const el = $('syncBadge');
  el.hidden = false;
  if (!navigator.onLine) { el.className = 'sync is-off'; el.textContent = fila.length ? `sem internet · ${fila.length} na fila` : 'sem internet'; }
  else if (fila.length) { el.className = 'sync is-pending'; el.textContent = `enviando ${fila.length}…`; }
  else { el.className = 'sync is-ok'; el.textContent = 'tudo enviado'; }
}

// ----------------------------------------------------------------- telas
function sinal(tipo, titulo, sub) {
  const box = $('result');
  box.className = 'result ' + (tipo ? 'is-' + tipo : '');
  $('resTitle').textContent = titulo;
  $('resSub').innerHTML = sub || '';
  const cam = $('cam');
  cam.classList.remove('flash-ok', 'flash-warn', 'flash-bad');
  void cam.offsetWidth;
  cam.classList.add('flash-' + tipo);
  setTimeout(() => cam.classList.remove('flash-' + tipo), 600);
  bip(tipo);
}

function resultado(tipo, titulo, sub) {
  $('result').className = 'result' + (tipo ? ' is-' + tipo : '');
  $('resTitle').textContent = titulo;
  $('resSub').innerHTML = sub;
}

let audio = null;
function bip(tipo) {
  try {
    audio = audio || new (window.AudioContext || window.webkitAudioContext)();
    const tons = tipo === 'ok' ? [[1250, 0.09]] : tipo === 'warn' ? [[700, 0.12], [700, 0.12]] : [[220, 0.5]];
    let t = audio.currentTime;
    tons.forEach(([f, d]) => {
      const o = audio.createOscillator(), g = audio.createGain();
      o.type = tipo === 'bad' ? 'square' : 'sine';
      o.frequency.value = f;
      g.gain.setValueAtTime(0.25, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + d);
      o.connect(g).connect(audio.destination);
      o.start(t); o.stop(t + d);
      t += d + 0.07;
    });
  } catch (e) {}
  if (navigator.vibrate) navigator.vibrate(tipo === 'ok' ? 60 : tipo === 'warn' ? [80, 60, 80] : [300, 100, 300]);
}

// Etiquetas do pedido que ainda não foram bipadas no modo atual, em ordem de OS.
function faltantes(p, modo) {
  const labels = p && p.labels ? [...p.labels.values()] : [];
  return labels.filter(l => !(modo === 'carga' ? l.cargaEm : l.prodEm))
    .sort((a, b) => Number(a.os) - Number(b.os) || Number(a.seq) - Number(b.seq));
}

function renderCarga() {
  const modo = prefs.modo;
  const p = prefs.pedido && pedidos[prefs.pedido];
  const labels = p && p.labels ? [...p.labels.values()] : [];
  const total = labels.length;
  const faltam = faltantes(p, modo);
  const feitos = labels.filter(l => modo === 'carga' ? l.cargaEm : l.prodEm);
  const pesoTotal = labels.reduce((a, l) => a + (l.peso || 0), 0);
  const pesoFeito = feitos.reduce((a, l) => a + (l.peso || 0), 0);
  $('cargaCount').innerHTML = `${feitos.length}<small> / ${total}</small>`;
  $('cargaKg').innerHTML = total ? `${kg(pesoFeito)}<br>de ${kg(pesoTotal)}` : (prefs.pedido ? 'carregando…' : '—');
  const bar = $('cargaBar');
  bar.classList.toggle('is-done', total > 0 && !faltam.length);
  bar.firstElementChild.style.width = (total ? (feitos.length / total) * 100 : 0) + '%';
  $('btnFalta').disabled = !total;
  $('btnBaixarTodas').hidden = !faltam.length;
  $('btnBaixarTodas').textContent = modo === 'carga' ? `Marcar todas como carregadas (${faltam.length})` : `Dar baixa em todas que faltam (${faltam.length})`;
  $('btnZerar').hidden = !feitos.length;
  $('btnZerar').textContent = modo === 'carga' ? 'Zerar carregamento deste pedido' : 'Zerar produção deste pedido';

  const verbo = modo === 'carga' ? 'carregar' : 'produzir';
  $('faltamTitle').textContent = total && !faltam.length ? (modo === 'carga' ? 'Tudo carregado ✓' : 'Tudo produzido ✓') : `Faltam ${verbo} ${faltam.length}`;
  $('faltamList').innerHTML = faltam.length ? faltam.map(l => miniEtiqueta(p, l,
      modo === 'carga' ? `<span class="tag ${l.prodEm ? 'tag-wait' : 'tag-warn'}">${l.prodEm ? 'produzida' : 'sem baixa'}</span>` : '<span class="tag tag-warn">falta</span>')).join('')
    : `<li class="empty">${total ? 'Nenhum feixe faltando neste pedido.' : 'Escolha o pedido ou bipe a primeira etiqueta.'}</li>`;

  // Já bipadas: para passar para o sistema da empresa (botão Copiar cola no Excel).
  const lista = feitasOrdenadas(p, modo);
  $('feitasCard').hidden = !lista.length;
  $('feitasTitle').textContent = `Já ${modo === 'carga' ? 'carregadas' : 'bipadas'} ${lista.length} · ${kg(pesoFeito)}`;
  $('feitasList').innerHTML = lista.map(l => {
    const em = modo === 'carga' ? l.cargaEm : l.prodEm;
    const quem = modo === 'carga' ? l.cargaPor : l.maquina;
    return `<li><div><div class="main faltam-seq">Seq ${esc(l.seq)} · OS ${esc(l.os)}</div>
      <div class="meta">${esc(l.bitola)} · ${kg(l.peso)}${l.qtde ? ' · ' + esc(l.qtde) + ' pç' : ''}${quem ? ' · ' + esc(quem) : ''} · ${quando(em)}</div></div>
      <span class="tag tag-ok">${modo === 'carga' ? 'carregada' : 'produzida'}</span></li>`;
  }).join('');
}

function feitasOrdenadas(p, modo) {
  const labels = p && p.labels ? [...p.labels.values()] : [];
  return labels.filter(l => modo === 'carga' ? l.cargaEm : l.prodEm)
    .sort((a, b) => Number(a.os) - Number(b.os) || Number(a.seq) - Number(b.seq));
}

// Copia as já bipadas do pedido como tabela (colunas separadas por TAB) para colar no Excel/sistema.
async function copiarFeitas() {
  const modo = prefs.modo;
  const p = prefs.pedido && pedidos[prefs.pedido];
  const lista = feitasOrdenadas(p, modo);
  if (!lista.length) return;
  const num = v => String(Number(v || 0).toFixed(2)).replace('.', ',');
  const dataHora = t => { const d = new Date(t); return isNaN(d) ? '' : d.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }); };
  const cab = ['Pedido', 'OS', 'Seq', 'Bitola', 'Qtde', 'Peso (kg)', modo === 'carga' ? 'Carregado por' : 'Máquina', modo === 'carga' ? 'Carregado em' : 'Produzido em'];
  const linhas = lista.map(l => [prefs.pedido, l.os, l.seq, l.bitola, l.qtde || '', num(l.peso),
    (modo === 'carga' ? l.cargaPor : l.maquina) || '', dataHora(modo === 'carga' ? l.cargaEm : l.prodEm)]);
  const texto = [cab, ...linhas].map(r => r.map(c => String(c == null ? '' : c).replace(/[\t\r\n]+/g, ' ')).join('\t')).join('\r\n');
  try {
    await navigator.clipboard.writeText(texto);
  } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = texto; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch (e2) {}
    ta.remove();
  }
  sinal('ok', `Copiado ✓ (${lista.length})`, `Lista do pedido ${esc(prefs.pedido)} copiada. Cole no Excel ou no sistema (Ctrl+V).`);
}

// Botão "O que falta?": mostra no quadro de resultado quais etiquetas faltam.
function conferirFaltam() {
  const p = prefs.pedido && pedidos[prefs.pedido];
  if (!p || !p.labels) return;
  const faltam = faltantes(p, prefs.modo);
  const acao = prefs.modo === 'carga' ? 'carregar' : 'produzir';
  if (!faltam.length) return sinal('ok', 'Nada faltando ✓', `Todos os ${p.labels.size} feixes do pedido ${esc(prefs.pedido)} já foram ${prefs.modo === 'carga' ? 'carregados' : 'produzidos'}.`);
  const max = 12;
  const chips = faltam.slice(0, max).map(l => `<span>Seq ${esc(l.seq)} · OS ${esc(l.os)}</span>`).join('');
  sinal('warn', `Falta${faltam.length > 1 ? 'm' : ''} ${acao} ${faltam.length}`,
    `Pedido ${esc(prefs.pedido)} · ${kg(faltam.reduce((a, l) => a + (l.peso || 0), 0))}<div class="faltam-chips">${chips}</div>` +
    (faltam.length > max ? `e mais ${faltam.length - max} — veja a lista abaixo.` : ''));
  $('result').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function addRecente(r) {
  recentes.unshift(r);
  recentes = recentes.slice(0, 30);
  gravar(RECENTES_KEY, recentes);
  renderRecentes();
}

function atualizarRecente(id, estado) {
  const r = recentes.find(x => x.id === id);
  if (r) { r.estado = estado; gravar(RECENTES_KEY, recentes); renderRecentes(); }
}

function renderRecentes() {
  const tags = { fila: ['tag-wait', 'enviando'], ok: ['tag-ok', 'salvo'], duplicada: ['tag-warn', 'já bipada'], desconhecida: ['tag-bad', 'não cadastrada'], desfeita: ['tag-wait', 'desfeita'] };
  $('recentes').innerHTML = recentes.length ? recentes.slice(0, 15).map(r => {
    const [cls, txt] = tags[r.estado] || tags.fila;
    const maq = r.maquina && r.maquina !== 'auto' ? esc(r.maquina) : 'Produção';
    const podeDesfazer = r.estado === 'ok' || r.estado === 'fila';
    return `<li><div><div class="main">${r.modo === 'carga' ? 'Carga' : maq} · OS ${esc(r.os || '?')} · Seq ${esc(r.seq)}</div>
      <div class="meta">Ped ${esc(r.ped)} · ${hora(r.em)}${r.peso ? ' · ' + kg(r.peso) : ''}</div></div>
      <div class="rec-acoes"><span class="tag ${cls}">${txt}</span>${podeDesfazer ? `<button class="btn-ghost btn-desfazer" onclick="desfazerRecente('${esc(r.id)}')">Desfazer</button>` : ''}</div></li>`;
  }).join('') : '<li class="empty">Nenhuma ainda.</li>';
}

// ----------------------------------------------------------------- desfazer / zerar
// Tira da fila (ainda não enviada) ou pede à nuvem para apagar a bipagem.
async function desfazerNaNuvem(ped, modo, seqs, todas) {
  sinal('warn', 'Desfazendo…', 'Aguarde a confirmação da nuvem.');
  const r = await acao({ action: 'etqDesfazer', token: sessao.token, ped, modo, seqs: seqs || [], todas: !!todas }, 12);
  if (r.code === 'auth') { mostrarLogin('Sua sessão expirou. Entre de novo.'); return null; }
  if (r.status !== 'ok') { sinal('bad', 'Não deu para desfazer', esc(r.message || 'Tente de novo.')); return null; }
  return r;
}

function tirarDaFila(filtro) {
  const antes = fila.length;
  fila = fila.filter(b => !filtro(b));
  gravar(FILA_KEY, fila);
  atualizarSync();
  return antes - fila.length;
}

async function depoisDeDesfazer(ped, modo, r, daFila) {
  const p = pedidos[ped];
  if (p && p.labels) p.labels.forEach(l => {
    if (!r.todas && !r.seqs.includes(l.seq)) return;
    if (modo === 'carga') { l.cargaEm = null; l.cargaPor = ''; }
    else if (!l.cargaEm) { l.prodEm = null; l.prodPor = ''; l.maquina = ''; }
  });
  renderCarga();
  recentes.forEach(x => { if (x.ped === ped && x.modo === modo && (r.todas || r.seqs.includes(x.seq)) && (x.estado === 'ok' || x.estado === 'fila')) x.estado = 'desfeita'; });
  gravar(RECENTES_KEY, recentes);
  renderRecentes();
  if (pedidos[ped]) await carregarPedido(ped, true).catch(() => {});
  carregarListaPedidos();
  const n = (r.desfeitas || 0) + daFila;
  const nome = modo === 'carga' ? 'carregamento' : 'baixa de produção';
  if (!n && r.bloqueadas) return sinal('bad', 'Não desfeito', `O feixe já foi carregado. Desfaça o carregamento primeiro (modo Carregamento).`);
  sinal(n ? 'ok' : 'warn', n ? `Desfeito ✓ (${n})` : 'Nada para desfazer',
    n ? `${n} ${nome}${n > 1 ? 's' : ''} apagada${n > 1 ? 's' : ''} do pedido ${esc(ped)}. Pode bipar de novo.` +
        (r.bloqueadas ? `<br>${r.bloqueadas} já carregada(s) ficaram — desfaça o carregamento antes.` : '')
      : 'Essa etiqueta não estava bipada.');
}

async function desfazerSeq(ped, seq, modo) {
  const nome = modo === 'carga' ? 'o carregamento' : 'a baixa de produção';
  if (!confirm(`Desfazer ${nome} da Seq ${seq} (pedido ${ped})?`)) return;
  if (enviando && fila.some(b => b.ped === ped && b.seq === seq && b.modo === modo)) return sinal('warn', 'Enviando…', 'Espere terminar de enviar e toque em Desfazer de novo.');
  const daFila = tirarDaFila(b => b.ped === ped && b.seq === seq && b.modo === modo);
  const r = await desfazerNaNuvem(ped, modo, [seq], false);
  if (!r && !daFila) return;
  await depoisDeDesfazer(ped, modo, Object.assign({ desfeitas: 0, bloqueadas: 0 }, r || {}, { seqs: [seq] }), daFila);
}

function desfazerRecente(id) {
  const x = recentes.find(r => r.id === id);
  if (x) desfazerSeq(x.ped, x.seq, x.modo);
}

// Zera o pedido inteiro no modo atual (bipou o carregamento todo errado, por exemplo).
async function zerarPedido() {
  const ped = prefs.pedido, modo = prefs.modo;
  const p = ped && pedidos[ped];
  if (!p || !p.labels) return;
  const feitos = [...p.labels.values()].filter(l => modo === 'carga' ? l.cargaEm : l.prodEm).length;
  const nome = modo === 'carga' ? 'CARREGAMENTO' : 'PRODUÇÃO';
  if (!confirm(`Zerar o ${nome} do pedido ${ped}?\n\n${feitos} etiqueta(s) bipada(s) voltam para "falta". Isso vale para todos os celulares.`)) return;
  if (enviando && fila.some(b => b.ped === ped && b.modo === modo)) return sinal('warn', 'Enviando…', 'Espere terminar de enviar e toque em Zerar de novo.');
  const daFila = tirarDaFila(b => b.ped === ped && b.modo === modo);
  const r = await desfazerNaNuvem(ped, modo, [], true);
  if (!r && !daFila) return;
  await depoisDeDesfazer(ped, modo, Object.assign({ desfeitas: 0, bloqueadas: 0 }, r || {}, { todas: true, seqs: [] }), daFila);
}

// ----------------------------------------------------------------- baixa automática
// Dá baixa de uma vez em tudo que falta no pedido, no modo atual, sem bipar.
// A confirmação fica na própria tela: numa janela confirm() o Enter do leitor USB
// aceitaria sozinho. Na produção cada etiqueta vai para a máquina da sua bitola.
let baixaPendente = null;        // { ped, modo, seqs } esperando o "Confirmar"
let ultimaBaixa = null;          // { ped, modo, seqs } para desfazer só este lote

function maquinaDaBaixa(l) {
  return maquinaDaBitola(l.bitola) || (prefs.maquina !== 'auto' ? prefs.maquina : '');
}

async function baixarTodas() {
  const ped = prefs.pedido, modo = prefs.modo;
  if (!ped) return;
  baixaPendente = null;
  if (!navigator.onLine) return sinal('bad', 'Sem internet', 'A baixa automática precisa de internet para conferir o que falta.');
  resultado('', 'Conferindo o pedido…', 'Buscando na nuvem o que ainda falta.');
  $('btnBaixarTodas').disabled = true;
  let p;
  try { p = await carregarPedido(ped, true); }
  catch (e) { return sinal('bad', 'Não deu para conferir', 'A nuvem não respondeu. Nenhuma baixa foi feita; tente de novo.'); }
  finally { $('btnBaixarTodas').disabled = false; }
  if (prefs.pedido !== ped || prefs.modo !== modo) return;

  const faltam = faltantes(p, modo);
  if (!faltam.length) return sinal('ok', 'Nada faltando ✓', `O pedido ${esc(ped)} já está completo.`);
  const vao = modo === 'carga' ? faltam : faltam.filter(maquinaDaBaixa);
  const semMaquina = faltam.length - vao.length;
  if (!vao.length) return sinal('warn', 'Bitola sem máquina', 'Escolha a máquina na lista e tente de novo.');

  // Peso que entra na produção do mês, por máquina (carregar sem baixa também produz).
  const porMaquina = {};
  vao.filter(l => !l.prodEm).forEach(l => {
    const m = modo === 'carga' ? maquinaDaBitola(l.bitola) : maquinaDaBaixa(l);
    if (m) porMaquina[m] = (porMaquina[m] || 0) + (l.peso || 0);
  });
  const maquinas = Object.keys(porMaquina).map(m => `<span>${esc(m)} · ${kg(porMaquina[m])}</span>`).join('');
  baixaPendente = { ped, modo, seqs: vao.map(l => l.seq) };
  sinal('warn', modo === 'carga' ? `Marcar ${vao.length} como carregadas?` : `Dar baixa em ${vao.length} etiquetas?`,
    `Pedido <strong>${esc(ped)}</strong> · <strong>${kg(vao.reduce((a, l) => a + (l.peso || 0), 0))}</strong>, sem bipar.` +
    (modo === 'carga' && prefs.carga ? ` Carga ${esc(prefs.carga)}.` : '') +
    (maquinas ? `<br>Entra na produção do mês:<div class="faltam-chips">${maquinas}</div>` : '') +
    (semMaquina ? `<br>${semMaquina} sem bitola reconhecida fica(m) de fora.` : '') +
    `<div class="confirma"><button class="btn" onclick="confirmarBaixarTodas()">Confirmar</button>
      <button class="btn-ghost" onclick="cancelarBaixarTodas()">Cancelar</button></div>`);
  $('result').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function cancelarBaixarTodas() {
  baixaPendente = null;
  resultado('', 'Cancelado', 'Nenhuma baixa foi feita.');
}

function confirmarBaixarTodas() {
  const x = baixaPendente;
  baixaPendente = null;
  if (!x) return;
  if (x.ped !== prefs.pedido || x.modo !== prefs.modo) return sinal('warn', 'O pedido mudou', 'Nenhuma baixa foi feita. Toque no botão de novo.');
  const p = pedidos[x.ped];
  const vao = faltantes(p, x.modo).filter(l => x.seqs.includes(l.seq));
  if (!vao.length) return sinal('ok', 'Nada faltando ✓', `O pedido ${esc(x.ped)} já está completo.`);
  const em = Date.now();
  vao.forEach(l => {
    const b = { id: randomHex(6), ped: x.ped, seq: l.seq, modo: x.modo, maquina: x.modo === 'carga' ? 'auto' : maquinaDaBaixa(l), carga: prefs.carga, em };
    fila.push(b);
    marcarLocal(p, b);
  });
  gravar(FILA_KEY, fila);
  ultimaBaixa = { ped: x.ped, modo: x.modo, seqs: vao.map(l => l.seq) };
  atualizarSync();
  renderCarga();
  sinal('ok', x.modo === 'carga' ? `${vao.length} carregadas ✓` : `Baixa feita em ${vao.length} ✓`,
    `Pedido <strong>${esc(x.ped)}</strong> · <strong>${kg(vao.reduce((a, l) => a + (l.peso || 0), 0))}</strong>. Espere aparecer "tudo enviado" no topo antes de fechar.` +
    '<br><button class="btn-ghost btn-desfazer" onclick="desfazerUltimaBaixa()">Desfazer esta baixa</button>');
  enviarFila();
}

// Desfaz só as etiquetas do último lote; as bipadas de verdade continuam.
async function desfazerUltimaBaixa() {
  const x = ultimaBaixa;
  if (!x) return;
  const doLote = b => b.ped === x.ped && b.modo === x.modo && x.seqs.includes(b.seq);
  if (fila.some(doLote)) {
    alert('Ainda está enviando. Espere aparecer "tudo enviado" no topo e toque em Desfazer de novo.');
    return;
  }
  if (!confirm(`Desfazer a baixa automática de ${x.seqs.length} etiqueta(s) do pedido ${x.ped}?`)) return;
  const r = await desfazerNaNuvem(x.ped, x.modo, x.seqs, false);
  if (!r) return;
  ultimaBaixa = null;
  await depoisDeDesfazer(x.ped, x.modo, Object.assign({ desfeitas: 0, bloqueadas: 0 }, r, { todas: false, seqs: x.seqs }), 0);
}

// ----------------------------------------------------------------- câmera
let stream = null, detector = null, lendo = false, canvas = null, ctx = null;

async function iniciarCamera() {
  try {
    // Libera o som no iPhone (o áudio só começa depois de um toque na tela).
    if (!audio) { audio = new (window.AudioContext || window.webkitAudioContext)(); audio.resume(); }
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
  } catch (e) {
    return sinal('bad', 'Câmera bloqueada', 'Permita o uso da câmera para este site nas configurações do navegador.');
  }
  const v = $('video');
  v.srcObject = stream;
  await v.play();
  $('btnStart').hidden = true;
  const track = stream.getVideoTracks()[0];
  const caps = track.getCapabilities ? track.getCapabilities() : {};
  $('btnTorch').hidden = !caps.torch;
  if ('BarcodeDetector' in window) {
    try {
      const formatos = await window.BarcodeDetector.getSupportedFormats();
      if (formatos.includes('qr_code')) detector = new window.BarcodeDetector({ formats: ['qr_code'] });
    } catch (e) {}
  }
  lendo = true;
  loopLeitura();
}

function pararCamera() {
  lendo = false;
  if (stream) stream.getTracks().forEach(t => t.stop());
  stream = null;
  const b = $('btnStart');
  if (b) b.hidden = false;
}

let lanterna = false;
async function alternarLanterna() {
  if (!stream) return;
  lanterna = !lanterna;
  try { await stream.getVideoTracks()[0].applyConstraints({ advanced: [{ torch: lanterna }] }); } catch (e) {}
}

async function loopLeitura() {
  const v = $('video');
  while (lendo) {
    if (v.readyState >= 2) {
      try {
        let texto = null;
        if (detector) {
          const r = await detector.detect(v);
          if (r.length) texto = r[0].rawValue;
        } else if (window.jsQR) {
          const w = 640, h = Math.round(640 * v.videoHeight / v.videoWidth) || 480;
          if (!canvas) { canvas = document.createElement('canvas'); ctx = canvas.getContext('2d', { willReadFrequently: true }); }
          canvas.width = w; canvas.height = h;
          ctx.drawImage(v, 0, 0, w, h);
          const img = ctx.getImageData(0, 0, w, h);
          const r = window.jsQR(img.data, w, h, { inversionAttempts: 'dontInvert' });
          if (r) texto = r.data;
        }
        if (texto) await aoLerQr(texto);
      } catch (e) {}
    }
    await sleep(110);
  }
}

// ----------------------------------------------------------------- início
window.addEventListener('online', () => { atualizarSync(); enviarFila(); });
window.addEventListener('offline', atualizarSync);
document.addEventListener('visibilitychange', () => { if (document.hidden) pararCamera(); });
$('inpManual').addEventListener('keydown', e => { if (e.key === 'Enter') biparManual(); });

// ----------------------------------------------------------------- leitor QR USB (PC)
// O leitor "digita" o texto do QR e aperta Enter. Fora dos campos de texto, junta as
// teclas e bipa no Enter. Segura as teclas para o Enter não apertar um botão
// em foco (ex.: Zerar) nem trocar a opção de uma lista.
let usbBuf = '', usbUltima = 0;
window.addEventListener('keydown', e => {
  if ($('app').hidden || e.ctrlKey || e.altKey || e.metaKey) return;
  const t = e.target;
  if (t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT')) return;   // campos digitáveis seguem normal
  const agora = Date.now();
  if (agora - usbUltima > 300) usbBuf = '';
  usbUltima = agora;
  if (e.key === 'Enter') {
    if (usbBuf.length >= 6) {
      e.preventDefault(); e.stopPropagation();
      const texto = usbBuf; usbBuf = '';
      const q = lerQr(texto);
      aoLerQr(q ? `GA|${q.ped}|${q.seq}|${q.os}` : texto);
    }
    return;
  }
  if (e.key.length === 1) {
    usbBuf += e.key;
    if (t && (t.tagName === 'SELECT' || t.tagName === 'BUTTON')) e.preventDefault();
  }
}, true);
$('loginPass').addEventListener('keydown', e => { if (e.key === 'Enter') entrar(); });

$('selMaquina').innerHTML = '<option value="auto">Automática (pela bitola)</option>' + MAQUINAS.map(m => `<option>${esc(m)}</option>`).join('');
$('selMaquina').value = prefs.maquina || 'auto';
$('inpCarga').value = prefs.carga;

setInterval(enviarFila, ENVIO_MS);
if (sessao && sessao.token && sessao.user && !sessao.user.mustChange) {
  abrirApp();
  jsonp({ action: 'session', token: sessao.token }).then(r => { if (r && r.ok === false) mostrarLogin('Sua sessão expirou. Entre de novo.'); }).catch(() => {});
} else {
  mostrarLogin();
}
