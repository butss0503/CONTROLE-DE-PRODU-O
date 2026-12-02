// =========================================================================
// ANÁLISES DE PCP — aba "Máquinas & Carteira"
//   1) Previsão de término da carteira por bitola
//   3) Pareto dos motivos de parada + confiabilidade por máquina (MTTR / MTBF)
// Usa só dados que já existem (itens do mês, carteira, paradas e histórico).
// =========================================================================

// Motivos que contam como FALHA para MTBF/MTTR (setup e falta de material não são quebra).
const FAILURE_REASONS = ['Manutenção Corretiva', 'Ajuste Elétrico / Rolo'];
// Quantos meses anteriores usar quando a bitola ainda não produziu no mês.
const FORECAST_LOOKBACK_MONTHS = 3;

function fmtNum(val, dec = 1) {
  return Number(val || 0).toLocaleString('pt-BR', { minimumFractionDigits: dec, maximumFractionDigits: dec });
}

function fmtPct(val, dec = 0) {
  return fmtNum(val, dec) + '%';
}

// Situação do mês ativo em relação a hoje, em dias úteis.
function activeMonthCalendar() {
  const yr = viewFilter.activeYear, mi = viewFilter.activeMonthIndex;
  const now = new Date();
  const isCurrent = now.getFullYear() === yr && now.getMonth() === mi;
  const isPast = yr < now.getFullYear() || (yr === now.getFullYear() && mi < now.getMonth());
  const workdays = countWorkdays(yr, mi);
  const elapsed = isCurrent ? countWorkdays(yr, mi, 1, now.getDate()) : (isPast ? workdays : 0);
  const remaining = isCurrent ? Math.max(0, workdays - elapsed) : (isPast ? 0 : workdays);
  return { yr, mi, isCurrent, isPast, isFuture: !isCurrent && !isPast, workdays, elapsed, remaining };
}

// Mês anterior (atravessa o ano). Devolve null se o ano não existir nos dados.
function monthObjAt(yr, mi) {
  const months = state.years && state.years[yr];
  return months ? months[mi] || null : null;
}

function gaugeProducedIn(monthObj, gauge) {
  if (!monthObj || !Array.isArray(monthObj.items)) return 0;
  return monthObj.items.filter(i => i.gauge === gauge).reduce((a, b) => a + Number(b.kg || 0), 0);
}

// Ritmo da bitola em kg por dia útil: o do mês, ou a média dos últimos meses.
function gaugeDailyRate(gauge, cal, monthObj) {
  const producedNow = gaugeProducedIn(monthObj, gauge);
  if (cal.elapsed > 0 && producedNow > 0) {
    return { rate: producedNow / cal.elapsed, source: 'ritmo do mês' };
  }
  let kg = 0, days = 0, used = 0;
  let y = cal.yr, m = cal.mi;
  for (let i = 0; i < 12 && used < FORECAST_LOOKBACK_MONTHS; i++) {
    m -= 1; if (m < 0) { m = 11; y -= 1; }
    const mo = monthObjAt(y, m);
    const p = gaugeProducedIn(mo, gauge);
    if (p > 0) { kg += p; days += countWorkdays(y, m); used++; }
  }
  if (kg > 0 && days > 0) return { rate: kg / days, source: `média de ${used} ${used === 1 ? 'mês' : 'meses'}` };
  return { rate: 0, source: 'sem histórico' };
}

// Soma N dias úteis a partir do dia seguinte a "from".
function addWorkdays(from, n) {
  const d = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  let left = n;
  while (left > 0) {
    d.setDate(d.getDate() + 1);
    if (WORK_WEEKDAYS.includes(d.getDay())) left--;
  }
  return d;
}

// ------------------------------------------------------------------ 1) PREVISÃO
function renderCarteiraForecast() {
  const body = document.getElementById('forecastBody');
  const summary = document.getElementById('forecastSummary');
  if (!body || !summary) return;
  const m = getActiveMonthObj();
  const cal = activeMonthCalendar();
  const backlog = m.backlog || {};
  document.getElementById('forecastPeriod').textContent = `${m.name}/${cal.yr}`;

  // Início da contagem: hoje (mês atual ou encerrado) ou o dia anterior ao 1º dia (mês futuro).
  const start = cal.isFuture ? new Date(cal.yr, cal.mi, 0) : new Date();
  const monthEnd = new Date(cal.yr, cal.mi + 1, 0);

  const rows = ALL_GAUGES.map(g => {
    const remainingKg = Math.max(0, Number(backlog[g] || 0));
    if (remainingKg <= 0) return null;
    const { rate, source } = gaugeDailyRate(g, cal, m);
    const daysNeeded = rate > 0 ? Math.ceil(remainingKg / rate) : null;
    const finish = daysNeeded !== null ? addWorkdays(start, daysNeeded) : null;
    const neededPerDay = cal.remaining > 0 ? remainingKg / cal.remaining : null;
    let tone, label;
    if (cal.isPast) { tone = 'warn'; label = 'Ficou para o próximo mês'; }
    else if (!rate) { tone = 'bad'; label = 'Sem ritmo para prever'; }
    else if (finish <= monthEnd) { tone = 'ok'; label = 'Termina no mês'; }
    else { tone = 'warn'; label = 'Passa do mês'; }
    return { g, remainingKg, rate, source, daysNeeded, finish, neededPerDay, tone, label };
  }).filter(Boolean);

  // Resumo: capacidade até o fim do mês contra a carteira total.
  const totalBacklog = rows.reduce((a, r) => a + r.remainingKg, 0);
  const monthProduced = Number(m.producedKg || 0);
  const plantRate = cal.elapsed > 0 && monthProduced > 0
    ? monthProduced / cal.elapsed
    : rows.reduce((a, r) => a + r.rate, 0);
  const capacity = plantRate * cal.remaining;
  if (!rows.length) {
    summary.innerHTML = `<span class="chip chip-ok">Sem carteira pendente</span> Nenhuma bitola com saldo a produzir em ${escapeHtml(m.name)}.`;
  } else if (cal.isPast) {
    summary.innerHTML = `<span class="chip chip-warn">Mês encerrado</span> Sobrou <strong>${formatValue(totalBacklog, 0)}</strong> de carteira sem produzir.`;
  } else {
    const diff = capacity - totalBacklog;
    const ok = diff >= 0;
    summary.innerHTML = `
      <span class="chip ${ok ? 'chip-ok' : 'chip-bad'}">${ok ? 'Capacidade suficiente' : 'Capacidade insuficiente'}</span>
      Carteira <strong>${formatValue(totalBacklog, 0)}</strong> · capacidade até o fim do mês
      <strong>${formatValue(capacity, 0)}</strong> (${formatValue(plantRate, 0)}/dia × ${cal.remaining} dias úteis) ·
      ${ok ? 'sobra' : 'falta'} <strong>${formatValue(Math.abs(diff), 0)}</strong>`;
  }

  if (!rows.length) {
    body.innerHTML = `<tr><td colspan="7" class="empty-cell">Lance a carteira em "Lançamentos & Metas" para ver a previsão.</td></tr>`;
    return;
  }
  body.innerHTML = rows.map(r => `
    <tr>
      <td><strong>${escapeHtml(r.g)}</strong></td>
      <td class="num">${formatValue(r.remainingKg, 0)}</td>
      <td class="num">${r.rate > 0 ? formatValue(r.rate, 0) : '—'} <span class="cell-note">${escapeHtml(r.source)}</span></td>
      <td class="num">${r.daysNeeded !== null ? r.daysNeeded : '—'}</td>
      <td class="num">${r.finish ? r.finish.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit' }) : '—'}</td>
      <td class="num">${r.neededPerDay !== null ? formatValue(r.neededPerDay, 0) : '—'}</td>
      <td><span class="chip chip-${r.tone}">${escapeHtml(r.label)}</span></td>
    </tr>`).join('');
}

// --------------------------------------------------------------- 3) PARADAS
function renderDowntimeAnalysis() {
  const paretoEl = document.getElementById('paretoList');
  const machBody = document.getElementById('reliabilityBody');
  if (!paretoEl || !machBody) return;
  const m = getActiveMonthObj();
  const cal = activeMonthCalendar();
  document.getElementById('paretoPeriod').textContent = `${m.name}/${cal.yr}`;
  document.getElementById('reliabilityPeriod').textContent = `${m.name}/${cal.yr}`;

  const logs = (state.dailyLogs || []).filter(l =>
    Number(l.year) === cal.yr && Number(l.monthIndex) === cal.mi && Number(l.downtimeHours) > 0);

  // Pareto por motivo
  const byReason = new Map();
  logs.forEach(l => {
    const r = l.downtimeReason && l.downtimeReason !== 'Sem Parada' ? l.downtimeReason : 'Sem motivo registrado';
    const cur = byReason.get(r) || { hours: 0, count: 0 };
    cur.hours += Number(l.downtimeHours); cur.count++;
    byReason.set(r, cur);
  });
  const downMap = m.downtimeHours || {};
  const totalMonthHours = Object.values(downMap).reduce((a, b) => a + Number(b || 0), 0);
  const loggedHours = logs.reduce((a, l) => a + Number(l.downtimeHours), 0);
  const gap = totalMonthHours - loggedHours;
  if (gap > 0.05) {
    const cur = byReason.get('Sem motivo registrado') || { hours: 0, count: 0 };
    cur.hours += gap; byReason.set('Sem motivo registrado', cur);
  }
  const reasons = [...byReason.entries()].map(([reason, v]) => ({ reason, ...v })).sort((a, b) => b.hours - a.hours);
  const total = reasons.reduce((a, r) => a + r.hours, 0);

  if (!total) {
    paretoEl.innerHTML = `<div class="empty-cell">Nenhuma parada lançada em ${escapeHtml(m.name)}.</div>`;
  } else {
    let acc = 0;
    const max = reasons[0].hours;
    paretoEl.innerHTML = `
      <div class="pareto-row pareto-head" role="row">
        <span role="columnheader">Motivo</span><span role="columnheader">Horas</span>
        <span role="columnheader">Paradas</span><span role="columnheader">% do total</span><span role="columnheader">Acumulado</span>
      </div>` + reasons.map(r => {
      const before = acc;
      acc += r.hours;
      const pct = (r.hours / total) * 100;
      const accPct = (acc / total) * 100;
      const vital = (before / total) * 100 < 80; // entra até cruzar 80%
      const unknown = r.reason === 'Sem motivo registrado';
      return `
        <div class="pareto-row ${vital ? 'is-vital' : ''} ${unknown ? 'is-unknown' : ''}" role="row">
          <span class="pareto-reason" role="cell">${escapeHtml(r.reason)}
            <span class="pareto-bar" aria-hidden="true"><i style="width:${(r.hours / max) * 100}%"></i></span></span>
          <span class="num" role="cell">${fmtNum(r.hours)} h</span>
          <span class="num" role="cell">${r.count || '—'}</span>
          <span class="num" role="cell">${fmtPct(pct)}</span>
          <span class="num" role="cell">${fmtPct(accPct)}</span>
        </div>`;
    }).join('') + `
      <p class="panel-note">Em destaque, os motivos que somam 80% das horas paradas: atacar estes resolve a maior parte do problema.
      ${gap > 0.05 ? `${fmtNum(gap)} h foram lançadas antes de existir o motivo no histórico.` : ''}</p>`;
  }

  // Confiabilidade por máquina
  const planned = cal.elapsed * WORK_HOURS_PER_DAY;
  machBody.innerHTML = Object.keys(MACHINE_CATALOG).map(mach => {
    const down = Number(downMap[mach] || 0);
    const machLogs = logs.filter(l => l.machine === mach);
    const failures = machLogs.filter(l => FAILURE_REASONS.includes(l.downtimeReason));
    const failHours = failures.reduce((a, l) => a + Number(l.downtimeHours), 0);
    const mttr = failures.length ? failHours / failures.length : null;
    const mtbf = failures.length && planned > 0 ? Math.max(0, planned - down) / failures.length : null;
    const avail = planned > 0 ? Math.max(0, Math.min(100, ((planned - down) / planned) * 100)) : null;
    const tone = avail === null ? '' : avail >= 95 ? 'ok' : avail >= 85 ? 'warn' : 'bad';
    return `
      <tr>
        <td><strong>${escapeHtml(mach)}</strong></td>
        <td class="num">${fmtNum(down)} h</td>
        <td class="num">${machLogs.length}</td>
        <td class="num">${failures.length}</td>
        <td class="num">${mttr !== null ? fmtNum(mttr) + ' h' : '—'}</td>
        <td class="num">${mtbf !== null ? fmtNum(mtbf) + ' h' : '—'}</td>
        <td>${avail !== null ? `<span class="chip chip-${tone}">${fmtPct(avail, 1)}</span>` : '—'}</td>
      </tr>`;
  }).join('');
}

function renderAnalises() {
  try { renderCarteiraForecast(); } catch (e) { console.error('Previsão da carteira', e); }
  try { renderDowntimeAnalysis(); } catch (e) { console.error('Análise de paradas', e); }
}
