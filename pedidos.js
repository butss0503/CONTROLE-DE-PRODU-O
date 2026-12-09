// ============================================================================
// ABA 6 — PEDIDOS (TRELLO) + PDF DE ETIQUETAS
// Os dados vêm do Apps Script (ação "pedidos"), que guarda a chave do Trello.
// Ver: qualquer usuário logado.  Mover / checklist / anexar PDF: admin ou pcp.
// ============================================================================

// Etapas mostradas como colunas (na ordem do quadro). As demais viram contadores.
const PEDIDOS_ETAPAS_FINAIS = ['concluído', 'concluido', 'cancelados'];
const PEDIDOS_AUTO_REFRESH_MS = 60000;
const PEDIDOS_PDF_MAX_BYTES = 10 * 1024 * 1024;

const TRELLO_LABEL_COLORS = {
  green: '#4BCE97', yellow: '#F5CD47', orange: '#FEA362', red: '#F87168', purple: '#9F8FEF', blue: '#579DFF',
  sky: '#6CC3E0', lime: '#94C748', pink: '#E774BB', black: '#8590A2',
  green_dark: '#1F845A', yellow_dark: '#946F00', orange_dark: '#C25100', red_dark: '#C9372C', purple_dark: '#6E5DC6',
  blue_dark: '#0C66E4', sky_dark: '#227D9B', lime_dark: '#5B7F24', pink_dark: '#AE4787', black_dark: '#626F86',
  green_light: '#7EE2B8', yellow_light: '#F8E6A0', orange_light: '#FEC195', red_light: '#FD9891', purple_light: '#B8ACF6',
  blue_light: '#85B8FF', sky_light: '#9DD9EE', lime_light: '#B3DF72', pink_light: '#F797D2', black_light: '#B3B9C4'
};

let pedidosData = null;
let pedidosLoading = false;
let pedidosError = '';
let pedidosTimer = null;
let pedidoPdfTargetId = null;
const pedidosBusy = new Set();      // trava o cartão (PDF, imprimir)
const pedidosSaving = new Map();    // cardId → nº de gravações em andamento (sem travar)
const pedidosChecklistOpen = new Set();
let pedidosPendingOps = 0;

function isPedidoHeaderName(name) {
  return String(name || '').trim().startsWith('📌');
}

function pedidosTabActive() {
  const s = document.getElementById('pedidos');
  return !!s && s.classList.contains('active');
}

function pedidosCanView() {
  const u = currentUser();
  return !!u && !u.mustChange;
}

function onPedidosTabShown() {
  renderPedidosGate();
  if (pedidosCanView()) loadPedidos(false);
  clearInterval(pedidosTimer);
  pedidosTimer = setInterval(() => {
    if (pedidosTabActive() && pedidosCanView() && !document.hidden) loadPedidos(false, { quiet: true });
  }, PEDIDOS_AUTO_REFRESH_MS);
}

function onPedidosAuthChanged() {
  if (!pedidosCanView()) pedidosData = null;
  renderPedidosGate();
  if (pedidosTabActive() && pedidosCanView() && !pedidosData) loadPedidos(false);
  else if (pedidosData) renderPedidos();
}

function renderPedidosGate() {
  const gate = document.getElementById('pedidosGate');
  const content = document.getElementById('pedidosContent');
  if (!gate || !content) return;
  const u = currentUser();
  const ok = pedidosCanView();
  gate.hidden = ok;
  content.hidden = !ok;
  const txt = document.getElementById('pedidosGateText');
  if (txt) txt.textContent = u && u.mustChange
    ? 'Crie sua senha definitiva para ver os pedidos.'
    : 'Os pedidos têm dados de clientes. Entre com seu usuário para ver.';
  const btn = gate.querySelector('button');
  if (btn) btn.textContent = u && u.mustChange ? 'Criar senha' : 'Entrar';
}

async function loadPedidos(fresh = false, { quiet = false } = {}) {
  if (!pedidosCanView() || pedidosLoading) return;
  if (quiet && pedidosPendingOps > 0) return;
  pedidosLoading = true;
  if (!quiet && !pedidosData) renderPedidos();
  try {
    const r = await cloudGet({ action: 'pedidos', token: sessionToken(), fresh: fresh ? '1' : undefined });
    if (r && r.status === 'ok') {
      // Cartão de título da lista = nome começando com 📌. Todo o resto é pedido.
      (r.cards || []).forEach(c => { c.header = isPedidoHeaderName(c.name); });
      pedidosData = r;
      pedidosError = '';
    } else if (r && r.code === 'auth') {
      handleSessionLost('auth');
      return;
    } else if (r && r.years) {
      pedidosError = 'O Apps Script ainda está na versão antiga. Publique o novo Code.gs para ver os pedidos.';
    } else {
      pedidosError = (r && r.message) || 'Não foi possível carregar os pedidos.';
    }
  } catch (e) {
    pedidosError = 'A nuvem não respondeu. Confira a internet e clique em Atualizar.';
  } finally {
    pedidosLoading = false;
    renderPedidos();
  }
}

// ---------- Cálculos ----------
function pedidoDueInfo(card) {
  if (!card.due) return { cls: 'none', text: 'Sem previsão', days: null };
  const due = new Date(card.due);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const dueDay = new Date(due); dueDay.setHours(0, 0, 0, 0);
  const days = Math.round((dueDay - today) / 86400000);
  const text = due.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
  if (card.dueComplete) return { cls: 'done', text: text + ' ✓', days };
  if (days < 0) return { cls: 'late', text: `${text} · ${-days}d atraso`, days };
  if (days === 0) return { cls: 'soon', text: `${text} · hoje`, days };
  if (days <= 7) return { cls: 'soon', text: `${text} · em ${days}d`, days };
  return { cls: 'ok', text, days };
}

let pedidosFinalAberta = null;
function togglePedidosFinal(id) {
  pedidosFinalAberta = pedidosFinalAberta === id ? null : id;
  renderPedidos();
}

function pedidosEtapas() {
  if (!pedidosData) return { ativas: [], finais: [] };
  const ativas = [], finais = [];
  pedidosData.lists.forEach(l => {
    const n = l.name.toLowerCase();
    (PEDIDOS_ETAPAS_FINAIS.some(f => n.startsWith(f)) ? finais : ativas).push(l);
  });
  return { ativas, finais };
}

function pedidoMatches(card, q) {
  if (!q) return true;
  const hay = (card.name + ' ' + card.labels.map(l => l.name).join(' ')).toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every(t => hay.includes(t));
}

// ---------- Render ----------
function renderPedidos() {
  renderPedidosGate();
  const board = document.getElementById('pedidosBoard');
  const kpis = document.getElementById('pedidosKpis');
  const upd = document.getElementById('pedidosUpdated');
  if (!board || !kpis) return;

  const prazoPanel = document.getElementById('prazoPanel');
  if (prazoPanel) prazoPanel.hidden = !pedidosData;

  if (!pedidosData) {
    kpis.innerHTML = '';
    board.innerHTML = pedidosError
      ? `<div class="pedidos-empty error">${escapeHtml(pedidosError)}</div>`
      : `<div class="pedidos-empty">Carregando pedidos do Trello…</div>`;
    if (upd) upd.textContent = '';
    return;
  }

  const { ativas, finais } = pedidosEtapas();
  const ativasIds = new Set(ativas.map(l => l.id));
  const pedidos = pedidosData.cards.filter(c => !c.header);
  const emAndamento = pedidos.filter(c => ativasIds.has(c.idList));
  const atrasados = emAndamento.filter(c => { const d = pedidoDueInfo(c); return d.cls === 'late'; });
  const semana = emAndamento.filter(c => { const d = pedidoDueInfo(c); return d.cls === 'soon'; });
  const etapaProducao = ativas.filter(l => /produ|montagem/i.test(l.name)).map(l => l.id);
  const semPdf = emAndamento.filter(c => etapaProducao.includes(c.idList) && !c.pdf);

  kpis.innerHTML = [
    { label: 'Pedidos em andamento', value: emAndamento.length, sub: `${ativas.length} etapas ativas` },
    { label: 'Atrasados', value: atrasados.length, sub: atrasados.slice(0, 3).map(c => c.name).join(' · ') || 'Nenhum', tone: atrasados.length ? 'bad' : 'ok' },
    { label: 'Vencem em 7 dias', value: semana.length, sub: semana.slice(0, 3).map(c => c.name).join(' · ') || 'Nenhum', tone: semana.length ? 'warn' : '' },
    { label: 'Em produção sem PDF', value: semPdf.length, sub: semPdf.length ? 'Anexe as etiquetas' : 'Todos com etiquetas', tone: semPdf.length ? 'warn' : 'ok' }
  ].map(k => `
    <div class="kpi-card pedidos-kpi ${k.tone ? 'tone-' + k.tone : ''}">
      <div class="kpi-label">${escapeHtml(k.label)}</div>
      <div class="kpi-value">${k.value}</div>
      <div class="kpi-sub">${escapeHtml(k.sub)}</div>
    </div>`).join('');

  renderPrazoAlert(pedidos, ativas, finais);

  const q = (document.getElementById('pedidosBusca') || {}).value || '';
  const editable = canEdit();
  const allLists = pedidosData.lists;

  const cols = ativas.map((l, idx) => {
    const header = pedidosData.cards.find(c => c.header && c.idList === l.id);
    const cards = pedidos.filter(c => c.idList === l.id && pedidoMatches(c, q)).sort((a, b) => a.pos - b.pos);
    const next = ativas[idx + 1] || finais.find(f => /conclu/i.test(f.name));
    return `
      <div class="pedidos-col">
        <div class="pedidos-col-head" ${header && header.desc ? `title="${escapeHtml(header.desc)}"` : ''}>
          <span>${escapeHtml(l.name)}</span><span class="pedidos-count">${cards.length}</span>
        </div>
        <div class="pedidos-col-body">
          ${cards.length ? cards.map(c => renderPedidoCard(c, { next, editable, allLists })).join('') : '<div class="pedidos-col-empty">Nenhum pedido</div>'}
        </div>
      </div>`;
  }).join('');

  // Concluídos e cancelados: botão com a contagem; clicando abre a lista (com a busca aplicada).
  if (pedidosFinalAberta && !finais.some(l => l.id === pedidosFinalAberta)) pedidosFinalAberta = null;
  const finaisResumo = finais.map(l => {
    const todos = pedidos.filter(c => c.idList === l.id);
    const n = q ? todos.filter(c => pedidoMatches(c, q)).length : todos.length;
    const aberta = pedidosFinalAberta === l.id || (q && n > 0 && !pedidosFinalAberta);
    return `<button type="button" class="pedidos-final-chip ${aberta ? 'is-open' : ''}" onclick="togglePedidosFinal('${escapeHtml(l.id)}')"
      aria-expanded="${aberta ? 'true' : 'false'}">${escapeHtml(l.name)}: <strong>${n}</strong>${q ? ` <small>de ${todos.length}</small>` : ''} ${aberta ? '▴' : '▾'}</button>`;
  }).join('');
  const listasAbertas = finais.filter(l => pedidosFinalAberta === l.id ||
    (q && !pedidosFinalAberta && pedidos.some(c => c.idList === l.id && pedidoMatches(c, q))));
  const finaisLista = listasAbertas.map(l => {
    const cs = pedidos.filter(c => c.idList === l.id && pedidoMatches(c, q))
      .sort((a, b) => String(b.lastActivity || '').localeCompare(String(a.lastActivity || '')));
    const linhas = cs.slice(0, 300).map(c => {
      const labels = c.labels.map(x => `<span class="pedido-label" style="--lc:${TRELLO_LABEL_COLORS[x.color] || '#8590A2'}">${escapeHtml(x.name || '')}</span>`).join('');
      const ult = c.lastActivity ? new Date(c.lastActivity).toLocaleDateString('pt-BR') : '';
      const prev = c.due ? new Date(c.due).toLocaleDateString('pt-BR') : '';
      return `<tr>
        <td class="pf-nome">${escapeHtml(c.name)}${labels ? `<div class="pf-labels">${labels}</div>` : ''}</td>
        <td>${prev}</td><td>${ult}</td>
        <td class="pf-acoes">${c.pdf ? `<button class="btn-outline" onclick="printPedidoPdf('${escapeHtml(c.id)}')">🖨</button>` : ''}
          ${editable ? `<button class="btn-outline" onclick="openEditarPedido('${escapeHtml(c.id)}')">Editar</button>` : ''}
          ${c.url ? `<a class="btn-outline" href="${escapeHtml(c.url)}" target="_blank" rel="noopener">Trello ↗</a>` : ''}</td>
      </tr>`;
    }).join('');
    return `<div class="pedidos-final-lista">
      <div class="pf-titulo">${escapeHtml(l.name)} · ${cs.length} pedido(s)${cs.length > 300 ? ' (mostrando os 300 mais recentes; use a busca)' : ''}</div>
      ${cs.length ? `<table><thead><tr><th>Pedido</th><th>Previsão</th><th>Última mudança</th><th></th></tr></thead><tbody>${linhas}</tbody></table>`
        : '<div class="pedidos-col-empty">Nenhum pedido</div>'}
    </div>`;
  }).join('');

  board.innerHTML = `
    ${pedidosError ? `<div class="pedidos-empty error">${escapeHtml(pedidosError)}</div>` : ''}
    <div class="pedidos-cols">${cols}</div>
    <div class="pedidos-finais">${finaisResumo}</div>
    ${finaisLista}`;

  if (upd) {
    const t = new Date(pedidosData.loadedAt);
    upd.textContent = 'Atualizado às ' + t.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  }
}

// ---------- Alerta de prazo ----------
// Dias úteis entre hoje e a data (negativo = já passou).
function pedidoWorkdaysUntil(dueIso) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const due = new Date(dueIso); due.setHours(0, 0, 0, 0);
  const sign = due >= today ? 1 : -1;
  let n = 0;
  const d = new Date(today);
  while ((sign > 0 && d < due) || (sign < 0 && d > due)) {
    d.setDate(d.getDate() + sign);
    if (WORK_WEEKDAYS.includes(d.getDay())) n += sign;
  }
  return n;
}

function renderPrazoAlert(pedidos, ativas, finais) {
  const body = document.getElementById('prazoBody');
  const summary = document.getElementById('prazoSummary');
  const otifEl = document.getElementById('prazoOtif');
  if (!body || !summary) return;

  const idx = new Map(ativas.map((l, i) => [l.id, i]));
  const emAndamento = pedidos.filter(c => idx.has(c.idList));
  const semData = emAndamento.filter(c => !c.due);

  const linhas = emAndamento.filter(c => c.due && !c.dueComplete).map(c => {
    const stage = idx.get(c.idList);
    const restantes = ativas.length - 1 - stage;
    const diasUteis = pedidoWorkdaysUntil(c.due);
    const due = pedidoDueInfo(c);
    let tone, label, ordem;
    if (due.days < 0) { tone = 'bad'; label = 'Atrasado'; ordem = 0; }
    else if (diasUteis < restantes) { tone = 'bad'; label = 'Em risco'; ordem = 1; }
    else if (due.days <= 7) { tone = 'warn'; label = 'Atenção'; ordem = 2; }
    else return null;
    return { c, stage, restantes, diasUteis, due, tone, label, ordem };
  }).filter(Boolean).sort((a, b) => a.ordem - b.ordem || a.due.days - b.due.days);

  const nAtras = linhas.filter(l => l.ordem === 0).length;
  const nRisco = linhas.filter(l => l.ordem === 1).length;
  const nAtenc = linhas.filter(l => l.ordem === 2).length;
  summary.innerHTML = `
    <span class="chip ${nAtras ? 'chip-bad' : 'chip-ok'}">${nAtras} atrasado${nAtras === 1 ? '' : 's'}</span>
    <span class="chip ${nRisco ? 'chip-bad' : 'chip-ok'}">${nRisco} em risco</span>
    <span class="chip ${nAtenc ? 'chip-warn' : 'chip-ok'}">${nAtenc} vence${nAtenc === 1 ? '' : 'm'} em 7 dias</span>
    ${semData.length ? `<span class="chip chip-warn">${semData.length} sem data de entrega</span> <span class="cell-note">sem data não dá para acompanhar o prazo</span>` : ''}`;

  body.innerHTML = linhas.length ? linhas.map(l => `
    <tr>
      <td><strong>${l.c.url ? `<a href="${escapeHtml(l.c.url)}" target="_blank" rel="noopener">${escapeHtml(l.c.name)}</a>` : escapeHtml(l.c.name)}</strong></td>
      <td>${escapeHtml(ativas[l.stage].name)} <span class="cell-note">${l.stage + 1}/${ativas.length}</span></td>
      <td class="num">${l.restantes}</td>
      <td class="num">${escapeHtml(l.due.text)}${l.diasUteis >= 0 ? ` <span class="cell-note">${l.diasUteis} d úteis</span>` : ''}</td>
      <td><span class="chip chip-${l.tone}">${escapeHtml(l.label)}</span></td>
    </tr>`).join('')
    : `<tr><td colspan="5" class="empty-cell">Nenhum pedido atrasado ou perto do prazo.</td></tr>`;

  // Entregas no prazo (últimos 30 dias), aproximado pela última movimentação do cartão concluído.
  if (otifEl) {
    const concluidoIds = new Set(finais.filter(f => /conclu/i.test(f.name)).map(f => f.id));
    const limite = Date.now() - 30 * 86400000;
    const entregues = pedidos.filter(c => concluidoIds.has(c.idList) && c.due && c.lastActivity && new Date(c.lastActivity).getTime() >= limite);
    const noPrazo = entregues.filter(c => {
      const fim = new Date(c.lastActivity); fim.setHours(0, 0, 0, 0);
      const due = new Date(c.due); due.setHours(0, 0, 0, 0);
      return fim <= due;
    });
    otifEl.textContent = entregues.length
      ? `No prazo (30 dias): ${Math.round((noPrazo.length / entregues.length) * 100)}% · ${noPrazo.length} de ${entregues.length}`
      : 'No prazo (30 dias): sem entregas com data';
    otifEl.title = 'Aproximado: compara a previsão de entrega com a última movimentação do cartão em Concluído.';
  }
}

function renderPedidoCard(c, { next, editable, allLists }) {
  const due = pedidoDueInfo(c);
  const done = c.checklist.filter(i => i.done).length;
  const total = c.checklist.length;
  const pct = total ? Math.round(done / total * 100) : 0;
  const busy = pedidosBusy.has(c.id);
  const id = escapeHtml(c.id);

  const labels = c.labels.map(l => `<span class="pedido-label" style="--lc:${TRELLO_LABEL_COLORS[l.color] || '#8590A2'}">${escapeHtml(l.name || '')}</span>`).join('');

  const checklist = total ? `
    <details class="pedido-check" ${pedidosChecklistOpen.has(c.id) ? 'open' : ''} ontoggle="pedidoChecklistToggled('${id}', this.open)">
      <summary>
        <span class="pedido-progress" role="img" aria-label="${done} de ${total} etapas"><span style="width:${pct}%"></span></span>
        <span class="pedido-progress-text">${done}/${total}</span>
      </summary>
      <ul>
        ${c.checklist.map(i => `
          <li><label>
            <input type="checkbox" ${i.done ? 'checked' : ''} ${editable && !busy ? '' : 'disabled'}
              onchange="togglePedidoCheck('${id}', '${escapeHtml(i.id)}', this.checked)" />
            <span>${escapeHtml(i.name)}</span>
          </label></li>`).join('')}
      </ul>
    </details>` : '';

  const pdf = c.pdf
    ? `<button class="btn-outline pedido-print" onclick="printPedidoPdf('${id}')" ${busy ? 'disabled' : ''} title="${escapeHtml(c.pdf.name)}">🖨 Imprimir etiquetas</button>`
    : `<span class="pedido-nopdf">Sem PDF de etiquetas</span>`;

  const moveOptions = allLists.filter(l => l.id !== c.idList)
    .map(l => `<option value="${escapeHtml(l.id)}">${escapeHtml(l.name)}</option>`).join('');

  const actions = editable ? `
    <div class="pedido-actions">
      <button class="btn-outline" onclick="openEditarPedido('${id}')" ${busy ? 'disabled' : ''}>Editar</button>
      <button class="btn-outline" onclick="choosePedidoPdf('${id}')" ${busy ? 'disabled' : ''}>${c.pdf ? 'Trocar PDF' : 'Anexar PDF'}</button>
      ${next ? `<button class="btn-outline" onclick="movePedido('${id}', '${escapeHtml(next.id)}')" ${busy ? 'disabled' : ''} title="Mover para ${escapeHtml(next.name)}">Avançar →</button>` : ''}
      <select class="pedido-move" aria-label="Mover para outra etapa" ${busy ? 'disabled' : ''}
        onchange="if (this.value) movePedido('${id}', this.value)">
        <option value="">Mover…</option>${moveOptions}
      </select>
    </div>` : '';

  const etq = pedidosData && pedidosData.etq && pedidosData.etq[c.id];
  const rastreio = etq && etq.total ? `
    <div class="pedido-etq" title="Feixes bipados no celular">
      <span class="${etq.prod === etq.total ? 'is-done' : ''}">Produzido <strong>${etq.prod}/${etq.total}</strong></span>
      <span class="${etq.carga === etq.total ? 'is-done' : ''}">Carregado <strong>${etq.carga}/${etq.total}</strong></span>
    </div>` : '';

  return `
    <article class="pedido-card ${due.cls === 'late' ? 'is-late' : ''} ${busy ? 'is-busy' : ''}">
      <div class="pedido-top">
        <a class="pedido-name" href="${escapeHtml(c.url)}" target="_blank" rel="noopener" title="Abrir no Trello">${escapeHtml(c.name)}</a>
        <span class="pedido-due due-${due.cls}">${escapeHtml(due.text)}</span>
      </div>
      ${labels ? `<div class="pedido-labels">${labels}</div>` : ''}
      ${checklist}
      ${rastreio}
      <div class="pedido-pdf">${pdf}</div>
      ${actions}
      ${busy || pedidosSaving.get(c.id) ? '<div class="pedido-busy">Salvando no Trello…</div>' : ''}
    </article>`;
}

// ---------- Ações ----------
function pedidoChecklistToggled(cardId, open) {
  if (open) pedidosChecklistOpen.add(cardId); else pedidosChecklistOpen.delete(cardId);
}

// Ação com trava do cartão (usada para PDF): espera o Trello antes de liberar.
async function runPedidoAction(cardId, payload, okMsg, attempts = 10) {
  if (!(await requireEditAuth())) return null;
  pedidosBusy.add(cardId);
  renderPedidos();
  try {
    const r = await cloudAction({ ...payload, cardId, token: sessionToken() }, { attempts });
    if (r && r.status === 'ok') {
      if (okMsg) showToast(typeof okMsg === 'function' ? okMsg(r) : okMsg);
      return r;
    }
    if (r && r.code === 'auth') handleSessionLost('auth');
    else uiAlert((r && r.message) || 'Não foi possível salvar no Trello.');
    return null;
  } finally {
    pedidosBusy.delete(cardId);
    renderPedidos();
    loadPedidos(true, { quiet: true });
  }
}

// Ação "otimista": muda a tela na hora, grava no Trello em segundo plano
// e desfaz (com aviso) se o Trello recusar.
async function runPedidoOptimistic(cardId, payload, apply, undo, okMsg) {
  if (!(await requireEditAuth())) return;
  apply();
  pedidosSaving.set(cardId, (pedidosSaving.get(cardId) || 0) + 1);
  pedidosPendingOps++;
  renderPedidos();
  let ok = false;
  try {
    const r = await cloudAction({ ...payload, cardId, token: sessionToken() }, { attempts: 10 });
    ok = !!(r && r.status === 'ok');
    if (ok) { if (okMsg) showToast(okMsg); }
    else {
      undo();
      if (r && r.code === 'auth') handleSessionLost('auth');
      else uiAlert(((r && r.message) || 'Não foi possível salvar no Trello.') + ' A alteração foi desfeita.');
    }
  } catch (e) {
    undo();
    uiAlert('A nuvem não respondeu. A alteração foi desfeita; tente de novo.');
  } finally {
    const n = (pedidosSaving.get(cardId) || 1) - 1;
    if (n > 0) pedidosSaving.set(cardId, n); else pedidosSaving.delete(cardId);
    pedidosPendingOps = Math.max(0, pedidosPendingOps - 1);
    renderPedidos();
  }
}

function movePedido(cardId, listId) {
  const card = pedidosData && pedidosData.cards.find(c => c.id === cardId);
  const list = pedidosData && pedidosData.lists.find(l => l.id === listId);
  if (!card || !list) return;
  const prev = { idList: card.idList, pos: card.pos };
  return runPedidoOptimistic(cardId, { action: 'pedidoMover', listId },
    () => { card.idList = listId; card.pos = Number.MAX_SAFE_INTEGER; },
    () => { card.idList = prev.idList; card.pos = prev.pos; },
    `Pedido movido para ${list.name}.`);
}

function togglePedidoCheck(cardId, checkItemId, done) {
  const card = pedidosData && pedidosData.cards.find(c => c.id === cardId);
  const item = card && card.checklist.find(i => i.id === checkItemId);
  if (!item) return;
  const prev = item.done;
  return runPedidoOptimistic(cardId, { action: 'pedidoCheck', checkItemId, done: !!done },
    () => { item.done = !!done; },
    () => { item.done = prev; },
    null);
}

async function choosePedidoPdf(cardId) {
  if (!(await requireEditAuth())) return;
  pedidoPdfTargetId = cardId;
  const input = document.getElementById('pedidoPdfInput');
  input.value = '';
  input.click();
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).split(',')[1] || '');
    fr.onerror = () => reject(fr.error);
    fr.readAsDataURL(file);
  });
}

async function onPedidoPdfChosen(input) {
  const file = input.files && input.files[0];
  const cardId = pedidoPdfTargetId;
  pedidoPdfTargetId = null;
  if (!file || !cardId) return;
  if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') return uiAlert('Escolha um arquivo PDF.');
  if (file.size > PEDIDOS_PDF_MAX_BYTES) return uiAlert('O PDF passa de 10 MB. Gere o arquivo com menos páginas ou menor resolução.');
  const card = pedidosData && pedidosData.cards.find(c => c.id === cardId);
  if (card && card.pdf && !(await uiConfirm(`O pedido ${card.name} já tem um PDF de etiquetas. Substituir pelo arquivo "${file.name}"?`, { title: 'Trocar PDF', okText: 'Substituir' }))) return;
  const base64 = await readFileAsBase64(file);
  await runPedidoAction(cardId, { action: 'pedidoEtiqueta', fileName: file.name, base64 },
    r => r.moved ? 'PDF anexado e pedido enviado para produção.' : (r.replaced ? 'PDF de etiquetas substituído.' : 'PDF de etiquetas anexado.'), 16);
}

// Cadastro em segundo plano: a impressão não espera a nuvem.
// Os desenhos (formato da peça) vão junto, para a tela de bipagem mostrar.
async function registrarEtiquetas(cardId, cardName, labels, pdfBytes) {
  if (!canScan()) return;
  let desenhos = {};
  if (pdfBytes) {
    try { desenhos = (await etqDesenhosDoPdf(pdfBytes, labels)).desenhos; }
    catch (e) { console.warn('Desenhos das etiquetas', e); }
  }
  labels = etqLimparLabels(labels);
  const r = await cloudAction({ action: 'etqRegistrar', token: sessionToken(), cardId, cardName, labels, desenhos }, { attempts: 16 });
  if (r.status === 'ok') {
    showToast(`${labels.length} etiquetas prontas para bipar (${cardName}).`);
    loadPedidos(true, { quiet: true });
  } else {
    showToast('Etiquetas impressas, mas o cadastro para bipagem falhou: ' + (r.message || 'tente imprimir de novo.'), 'warn');
  }
}

async function printPedidoPdf(cardId) {
  const card = pedidosData && pedidosData.cards.find(c => c.id === cardId);
  pedidosBusy.add(cardId);
  renderPedidos();
  try {
    // Busca direta (sem JSONP): o PDF pode demorar mais que o limite do JSONP.
    const base = getActiveCloudUrl();
    const url = `${base}${base.includes('?') ? '&' : '?'}action=etiquetaPdf&token=${encodeURIComponent(sessionToken())}&cardId=${encodeURIComponent(cardId)}&t=${Date.now()}`;
    const res = await fetch(url, { redirect: 'follow', cache: 'no-store' });
    const r = await res.json();
    if (!r || r.status !== 'ok') {
      if (r && r.code === 'auth') return handleSessionLost('auth');
      return uiAlert((r && r.message) || 'Não foi possível abrir o PDF.');
    }
    const bin = atob(r.base64);
    let bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);

    // Põe o QR de rastreio em cada etiqueta e cadastra as etiquetas para a bipagem.
    try {
      const prep = await etqPrepararPdf(bytes);
      if (prep.labels.length) {
        bytes = prep.bytes;
        registrarEtiquetas(cardId, card ? card.name : '', prep.labels, prep.bytes);
        if (prep.semQr) showToast(`${prep.semQr} etiqueta(s) sem destacável com QR: não vão dar para bipar.`, 'warn');
      } else {
        showToast('Não achei Pedido/Seq no PDF: imprimindo sem QR de rastreio.', 'warn');
      }
    } catch (e) {
      console.error('QR de rastreio', e);
      showToast('Não deu para pôr o QR de rastreio: imprimindo o PDF original.', 'warn');
    }
    const blobUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    const frame = document.getElementById('pedidoPrintFrame');
    frame.onload = () => {
      setTimeout(() => {
        try { frame.contentWindow.focus(); frame.contentWindow.print(); }
        catch (e) { window.open(blobUrl, '_blank'); }
      }, 300);
    };
    frame.src = blobUrl;
    setTimeout(() => URL.revokeObjectURL(blobUrl), 10 * 60 * 1000);
    showToast(`Abrindo impressão: ${card ? card.name : 'etiquetas'}`);
  } catch (e) {
    uiAlert('A nuvem não respondeu ao buscar o PDF. Tente de novo.');
  } finally {
    pedidosBusy.delete(cardId);
    renderPedidos();
  }
}

// ---------- Criar e editar pedidos ----------
function pedidoDateInput(due) {
  if (!due) return '';
  const d = new Date(due);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function pedidoFormFields(card = null) {
  const { ativas, finais } = pedidosEtapas();
  const etapas = card ? ativas.concat(finais) : ativas;
  const defaultList = card ? card.idList : (ativas[0] && ativas[0].id);
  const fields = [
    { name: 'name', label: 'Pedido', value: card ? card.name : 'PLAN - ', placeholder: 'PLAN - 201.400', hint: 'Use o número da planilha.' },
    { name: 'listId', label: 'Etapa', type: 'select', value: defaultList, options: etapas.map(l => ({ value: l.id, label: l.name })) },
    { name: 'due', label: 'Previsão de entrega', type: 'date', value: card ? pedidoDateInput(card.due) : '', hint: 'Opcional. Fica às 18h desse dia.' },
    {
      name: 'labelIds', label: 'Responsáveis e situação', type: 'checks',
      value: card ? card.labels.map(l => l.id).filter(Boolean) : [],
      options: (pedidosData.labels || []).map(l => ({ value: l.id, label: l.name, color: TRELLO_LABEL_COLORS[l.color] || '#8590A2' }))
    },
    { name: 'desc', label: 'Observações', type: 'textarea', value: card ? card.desc || '' : '', placeholder: 'Cliente, obra, peso, detalhes…' }
  ];
  if (!card) fields.push({ name: 'pdf', label: 'PDF de etiquetas (opcional)', type: 'file', accept: 'application/pdf,.pdf', hint: 'Pode anexar agora ou depois.' });
  return fields;
}

function pedidoPayloadFromValues(v) {
  return { name: String(v.name || '').trim(), listId: v.listId, due: v.due || '', labelIds: v.labelIds || [], desc: v.desc || '' };
}

function validarPedidoForm(v, setError) {
  const name = String(v.name || '').trim();
  if (!name || /^PLAN\s*-?\s*$/i.test(name)) { setError('Informe o número do pedido.'); return false; }
  if (name.startsWith('📌')) { setError('O nome não pode começar com 📌.'); return false; }
  if (v.pdf && (v.pdf.size > PEDIDOS_PDF_MAX_BYTES || !/\.pdf$/i.test(v.pdf.name))) { setError('O arquivo precisa ser um PDF de até 10 MB.'); return false; }
  return true;
}

async function ensurePedidosLoaded() {
  if (!pedidosData) await loadPedidos(true);
  if (!pedidosData) { uiAlert(pedidosError || 'Não foi possível carregar o quadro do Trello.'); return false; }
  if (!pedidosData.labels) { uiAlert('Publique o Code.gs novo no Apps Script para criar e editar pedidos pelo dashboard.'); return false; }
  return true;
}

async function openNovoPedido() {
  if (!(await requireEditAuth())) return;
  if (!(await ensurePedidosLoaded())) return;
  await uiForm({
    title: 'Novo pedido',
    message: 'O pedido é criado no Trello com o checklist de produção.',
    fields: pedidoFormFields(null),
    okText: 'Criar pedido',
    variant: 'pedido-modal',
    onSubmit: async (v, setError) => {
      if (!validarPedidoForm(v, setError)) return false;
      const r = await cloudAction({ action: 'pedidoCriar', token: sessionToken(), ...pedidoPayloadFromValues(v) }, { attempts: 12 });
      if (!r || r.status !== 'ok') {
        if (r && r.code === 'auth') { handleSessionLost('auth'); return true; }
        setError((r && r.message) || 'Não foi possível criar o pedido.');
        return false;
      }
      if (v.pdf) {
        const base64 = await readFileAsBase64(v.pdf);
        const up = await cloudAction({ action: 'pedidoEtiqueta', token: sessionToken(), cardId: r.cardId, fileName: v.pdf.name, base64 }, { attempts: 16 });
        if (!up || up.status !== 'ok') uiAlert(`Pedido criado, mas o PDF não foi anexado: ${(up && up.message) || 'sem resposta'}. Use "Anexar PDF" no cartão.`);
      }
      showToast(`Pedido ${r.name} criado em ${r.listName || 'Trello'}.`);
      return true;
    }
  });
  loadPedidos(true, { quiet: true });
}

async function openEditarPedido(cardId) {
  if (!(await requireEditAuth())) return;
  if (!(await ensurePedidosLoaded())) return;
  const card = pedidosData.cards.find(c => c.id === cardId);
  if (!card) return uiAlert('Pedido não encontrado. Clique em Atualizar.');
  await uiForm({
    title: 'Editar pedido',
    fields: pedidoFormFields(card),
    okText: 'Salvar',
    variant: 'pedido-modal',
    onSubmit: async (v, setError) => {
      if (!validarPedidoForm(v, setError)) return false;
      const r = await cloudAction({ action: 'pedidoEditar', token: sessionToken(), cardId, ...pedidoPayloadFromValues(v) }, { attempts: 12 });
      if (!r || r.status !== 'ok') {
        if (r && r.code === 'auth') { handleSessionLost('auth'); return true; }
        setError((r && r.message) || 'Não foi possível salvar.');
        return false;
      }
      showToast('Pedido atualizado.');
      return true;
    }
  });
  loadPedidos(true, { quiet: true });
}
