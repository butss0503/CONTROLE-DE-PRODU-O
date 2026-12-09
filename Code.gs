// ============================================================================
// BACKEND GOOGLE APPS SCRIPT - GRANDE AÇO PCP
// Versão com: usuários com senha própria (admin / pcp / viewer),
// controle de conflito entre PCs, gravação em bloco único e
// textos divididos em pedaços (sem estourar o limite de 50.000 caracteres
// por célula do Google Sheets).
//
// FORMATO DA ABA "DB_SISTEMA" (PARTITIONED_V3):
//   A1 = 'PARTITIONED_V3'   B1 = texto com a última atualização
//   Linhas 2+: [chave, pedaço]  ex.: ['__meta__#0', '~{...'], ['2026#0', '~[...']
//   Cada pedaço começa com '~' para o Sheets nunca tratar o texto como número
//   ou fórmula. Continua lendo o formato antigo (PARTITIONED_V2 / JSON em A1).
// ============================================================================

const DB_SHEET_NAME = 'DB_SISTEMA';
const LOG_SHEET_NAME = 'Historico_Diario';
const FORMAT_V3 = 'PARTITIONED_V3';
const CHUNK_SIZE = 45000;          // limite da célula é 50.000 caracteres
const MAX_DAILY_LOGS = 500;
const MAX_APPLIED_OP_IDS = 300;

// ============================================================================
// USUÁRIOS E SESSÕES
// Os usuários ficam nas Propriedades do Script (chave PCP_USERS), NUNCA na
// planilha nem nos dados enviados aos navegadores. A senha é guardada só como
// "hash" com sal (não dá para ler a senha de volta).
//
// Perfis:  admin  → tudo + gerenciar usuários
//          pcp    → lançar, editar e excluir dados de produção/sucata
//          viewer → só consulta (pode trocar a própria senha)
//          operador → só bipa etiquetas no celular (produção e carregamento)
//
// Primeiro uso: se não existir nenhum usuário, é criado o usuário "admin" com
// senha provisória = PIN antigo do PCP (ou 1234). No primeiro acesso o sistema
// obriga a trocar a senha.
// ============================================================================
const USERS_PROPERTY = 'PCP_USERS';
const LEGACY_PIN_PROPERTY = 'PCP_PIN';
const ROLES = ['admin', 'pcp', 'viewer', 'operador'];
const HASH_ROUNDS = 300;
const MIN_PASSWORD_LENGTH = 6;
const SESSION_SECONDS = 21600;       // 6 h sem uso → precisa entrar de novo
const MAX_LOGIN_FAILS = 8;           // tentativas erradas por usuário...
const MAX_LOGIN_FAILS_GLOBAL = 40;   // ...e no total...
const LOGIN_LOCK_SECONDS = 600;      // ...a cada 10 minutos
const RESULT_SECONDS = 600;

function hashPassword_(password, salt) {
  let h = '';
  for (let i = 0; i < HASH_ROUNDS; i++) {
    const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + '|' + h + '|' + password, Utilities.Charset.UTF_8);
    h = Utilities.base64Encode(bytes);
  }
  return h;
}

function newSalt_() {
  return Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
}

function normalizeUsername_(u) {
  return String(u || '').trim().toLowerCase();
}

function isValidUsername_(u) {
  return /^[a-z0-9._-]{3,30}$/.test(u);
}

function loadUsers_(sheet) {
  const props = PropertiesService.getScriptProperties();
  const raw = props.getProperty(USERS_PROPERTY);
  if (raw) return JSON.parse(raw);

  // Primeiro uso: cria o admin com o PIN antigo como senha provisória.
  let temp = props.getProperty(LEGACY_PIN_PROPERTY);
  if (!temp) {
    try { const db = readDb_(sheet); temp = db && db.pcpPin; } catch (e) {}
  }
  temp = String(temp || '1234');
  const salt = newSalt_();
  const users = {
    admin: {
      name: 'Administrador', role: 'admin', active: true, mustChange: true,
      salt: salt, hash: hashPassword_(temp, salt),
      createdAt: Date.now(), lastLogin: null
    }
  };
  saveUsers_(users);
  return users;
}

function saveUsers_(users) {
  PropertiesService.getScriptProperties().setProperty(USERS_PROPERTY, JSON.stringify(users));
}

function publicUser_(username, u) {
  return {
    username: username, name: u.name, role: u.role, active: u.active !== false,
    mustChange: !!u.mustChange, createdAt: u.createdAt || null, lastLogin: u.lastLogin || null
  };
}

function countActiveAdmins_(users) {
  return Object.keys(users).filter(k => users[k].role === 'admin' && users[k].active !== false).length;
}

// ---- Limite de tentativas ----
function loginLocked_(username) {
  const cache = CacheService.getScriptCache();
  return Number(cache.get('fail_' + username) || 0) >= MAX_LOGIN_FAILS ||
         Number(cache.get('fail__all') || 0) >= MAX_LOGIN_FAILS_GLOBAL;
}

function registerLoginFail_(username) {
  const cache = CacheService.getScriptCache();
  ['fail_' + username, 'fail__all'].forEach(k => {
    cache.put(k, String(Number(cache.get(k) || 0) + 1), LOGIN_LOCK_SECONDS);
  });
}

// ---- Sessões (o navegador gera um token aleatório e o servidor o registra no login) ----
function isValidToken_(t) {
  return /^[a-f0-9]{48,128}$/.test(String(t || ''));
}

// Confere o token e devolve { username, user } atualizado, ou null.
function getSession_(sheet, token) {
  if (!isValidToken_(token)) return null;
  const cache = CacheService.getScriptCache();
  const username = cache.get('sess_' + token);
  if (!username) return null;
  const users = loadUsers_(sheet);
  const u = users[username];
  if (!u || u.active === false) { cache.remove('sess_' + token); return null; }
  cache.put('sess_' + token, username, SESSION_SECONDS); // renova enquanto estiver em uso
  return { username: username, user: u, users: users };
}

function canWrite_(session) {
  return !!session && !session.user.mustChange && (session.user.role === 'admin' || session.user.role === 'pcp');
}

// Resultado das ações enviadas por POST (o navegador não consegue ler a resposta
// do POST, então consulta depois por GET ?action=result&opId=...).
function rememberResult_(opId, result) {
  if (opId && /^[a-zA-Z0-9_-]{8,80}$/.test(opId)) {
    CacheService.getScriptCache().put('res_' + opId, JSON.stringify(result), RESULT_SECONDS);
  }
  return respond_(result);
}

// Ações de conta (login, senha, usuários). Roda dentro do lock do doPost.
function handleAccountAction_(sheet, p) {
  const action = p.action;

  if (action === 'login') {
    const username = normalizeUsername_(p.username);
    if (!isValidToken_(p.token)) return { status: 'error', message: 'Sessão inválida. Recarregue a página.' };
    if (loginLocked_(username)) return { status: 'error', code: 'locked', message: 'Muitas tentativas erradas. Aguarde 10 minutos.' };
    const users = loadUsers_(sheet);
    const u = users[username];
    if (!u || hashPassword_(String(p.password || ''), u.salt) !== u.hash) {
      registerLoginFail_(username);
      return { status: 'error', code: 'wrong', message: 'Usuário ou senha incorretos.' };
    }
    if (u.active === false) return { status: 'error', code: 'inactive', message: 'Este usuário está desativado. Fale com o administrador.' };
    u.lastLogin = Date.now();
    saveUsers_(users);
    CacheService.getScriptCache().put('sess_' + p.token, username, SESSION_SECONDS);
    return { status: 'ok', user: publicUser_(username, u) };
  }

  if (action === 'logout') {
    if (isValidToken_(p.token)) CacheService.getScriptCache().remove('sess_' + p.token);
    return { status: 'ok' };
  }

  const session = getSession_(sheet, p.token);
  if (!session) return { status: 'error', code: 'auth', message: 'Sua sessão expirou. Entre de novo.' };
  const users = session.users;
  const me = session.user;

  if (action === 'changePassword') {
    if (hashPassword_(String(p.currentPassword || ''), me.salt) !== me.hash) {
      registerLoginFail_(session.username);
      return { status: 'error', code: 'wrong', message: 'Senha atual incorreta.' };
    }
    const np = String(p.newPassword || '');
    if (np.length < MIN_PASSWORD_LENGTH) return { status: 'error', message: 'A nova senha precisa ter pelo menos ' + MIN_PASSWORD_LENGTH + ' caracteres.' };
    if (np === String(p.currentPassword || '')) return { status: 'error', message: 'A nova senha precisa ser diferente da atual.' };
    me.salt = newSalt_();
    me.hash = hashPassword_(np, me.salt);
    me.mustChange = false;
    saveUsers_(users);
    return { status: 'ok', user: publicUser_(session.username, me) };
  }

  // Daqui para baixo: só administrador.
  if (me.role !== 'admin' || me.mustChange) return { status: 'error', code: 'forbidden', message: 'Apenas administradores podem gerenciar usuários.' };

  if (action === 'createUser') {
    const username = normalizeUsername_(p.username);
    const name = String(p.name || '').trim().slice(0, 60);
    const role = String(p.role || '');
    const temp = String(p.tempPassword || '');
    if (!isValidUsername_(username)) return { status: 'error', message: 'Usuário inválido: use de 3 a 30 letras minúsculas, números, ponto, hífen ou sublinhado (sem espaço).' };
    if (users[username]) return { status: 'error', message: 'Já existe um usuário "' + username + '".' };
    if (!name) return { status: 'error', message: 'Informe o nome da pessoa.' };
    if (ROLES.indexOf(role) < 0) return { status: 'error', message: 'Perfil inválido.' };
    if (temp.length < MIN_PASSWORD_LENGTH) return { status: 'error', message: 'A senha provisória precisa ter pelo menos ' + MIN_PASSWORD_LENGTH + ' caracteres.' };
    const salt = newSalt_();
    users[username] = { name: name, role: role, active: true, mustChange: true, salt: salt, hash: hashPassword_(temp, salt), createdAt: Date.now(), lastLogin: null };
    saveUsers_(users);
    return { status: 'ok', user: publicUser_(username, users[username]) };
  }

  if (action === 'updateUser') {
    const username = normalizeUsername_(p.username);
    const u = users[username];
    if (!u) return { status: 'error', message: 'Usuário não encontrado.' };
    const wasActiveAdmin = u.role === 'admin' && u.active !== false;
    if (typeof p.name === 'string' && p.name.trim()) u.name = p.name.trim().slice(0, 60);
    if (typeof p.role === 'string') {
      if (ROLES.indexOf(p.role) < 0) return { status: 'error', message: 'Perfil inválido.' };
      u.role = p.role;
    }
    if (typeof p.active === 'boolean') u.active = p.active;
    if (wasActiveAdmin && countActiveAdmins_(users) === 0) {
      return { status: 'error', message: 'É preciso manter pelo menos um administrador ativo.' };
    }
    saveUsers_(users);
    return { status: 'ok', user: publicUser_(username, u) };
  }

  if (action === 'resetPassword') {
    const username = normalizeUsername_(p.username);
    const u = users[username];
    if (!u) return { status: 'error', message: 'Usuário não encontrado.' };
    const temp = String(p.tempPassword || '');
    if (temp.length < MIN_PASSWORD_LENGTH) return { status: 'error', message: 'A senha provisória precisa ter pelo menos ' + MIN_PASSWORD_LENGTH + ' caracteres.' };
    u.salt = newSalt_();
    u.hash = hashPassword_(temp, u.salt);
    u.mustChange = true;
    saveUsers_(users);
    CacheService.getScriptCache().remove('fail_' + username);
    return { status: 'ok', user: publicUser_(username, u) };
  }

  if (action === 'deleteUser') {
    const username = normalizeUsername_(p.username);
    if (!users[username]) return { status: 'error', message: 'Usuário não encontrado.' };
    if (username === session.username) return { status: 'error', message: 'Você não pode excluir o próprio usuário.' };
    delete users[username];
    if (countActiveAdmins_(users) === 0) return { status: 'error', message: 'É preciso manter pelo menos um administrador ativo.' };
    saveUsers_(users);
    return { status: 'ok' };
  }

  return { status: 'error', message: 'Ação desconhecida.' };
}

// Guarda por 10 min o motivo de uma gravação recusada, para o PC consultar.
function rememberRejection_(saveId, reason) {
  if (saveId) CacheService.getScriptCache().put('rej_' + saveId, reason, 600);
}

function autorizarPermissoes() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  getDbSheet_(ss);
  Logger.log('Permissões autorizadas com sucesso: ' + ss.getName());
}

function getDbSheet_(ss) {
  let sheet = ss.getSheetByName(DB_SHEET_NAME);
  if (!sheet) sheet = ss.insertSheet(DB_SHEET_NAME);
  return sheet;
}

// Lê o banco salvo. Retorna o objeto completo ou null se a planilha estiver vazia.
function readDb_(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 1) return null;

  const a1 = sheet.getRange('A1').getValue();
  const b1 = sheet.getRange('B1').getValue();

  // ---- Formato novo (V3): pedaços por linha ----
  if (a1 === FORMAT_V3) {
    if (lastRow < 2) return null;
    const rows = sheet.getRange(2, 1, lastRow - 1, 2).getValues();
    const parts = {};
    rows.forEach(r => {
      const key = String(r[0] || '');
      const sep = key.lastIndexOf('#');
      if (sep <= 0) return;
      const name = key.substring(0, sep);
      const idx = Number(key.substring(sep + 1));
      let chunk = String(r[1] || '');
      if (chunk.charAt(0) === '~') chunk = chunk.substring(1);
      if (!parts[name]) parts[name] = [];
      parts[name][idx] = chunk;
    });

    const join = name => (parts[name] || []).join('');
    const meta = parts['__meta__'] ? JSON.parse(join('__meta__')) : {};
    const db = Object.assign({}, meta);
    db.dailyLogs = parts['__logs__'] ? JSON.parse(join('__logs__')) : (meta.dailyLogs || []);
    db.years = {};
    Object.keys(parts).forEach(name => {
      if (name === '__meta__' || name === '__logs__') return;
      db.years[name] = JSON.parse(join(name));
    });
    return db;
  }

  // ---- Formato anterior (V2): meta em A1, anos nas linhas 3+ ----
  if (b1 === 'PARTITIONED_V2') {
    const meta = JSON.parse(a1 || '{}');
    const years = {};
    if (lastRow >= 3) {
      sheet.getRange(3, 1, lastRow - 2, 2).getValues().forEach(r => {
        if (r[0] && r[1]) years[r[0]] = JSON.parse(r[1]);
      });
    }
    return Object.assign({}, meta, { years: years, dailyLogs: meta.dailyLogs || [] });
  }

  // ---- Formato mais antigo: JSON inteiro em A1 ----
  if (a1) return JSON.parse(a1);
  return null;
}

// Grava o banco inteiro de uma vez (um único setValues) e limpa sobras.
function writeDb_(sheet, st) {
  const meta = {};
  Object.keys(st).forEach(k => {
    if (k !== 'years' && k !== 'dailyLogs' && k !== 'pcpPin') meta[k] = st[k];
  });
  if (Array.isArray(meta.appliedOpIds)) meta.appliedOpIds = meta.appliedOpIds.slice(-MAX_APPLIED_OP_IDS);
  const logs = (st.dailyLogs || []).slice(-MAX_DAILY_LOGS);

  const entries = [['__meta__', JSON.stringify(meta)], ['__logs__', JSON.stringify(logs)]];
  Object.keys(st.years || {}).forEach(yr => entries.push([String(yr), JSON.stringify(st.years[yr])]));

  const rows = [[FORMAT_V3, 'Última atualização: ' + new Date().toLocaleString('pt-BR')]];
  entries.forEach(([name, text]) => {
    for (let i = 0, n = 0; i < text.length || n === 0; i += CHUNK_SIZE, n++) {
      rows.push([name + '#' + n, '~' + text.substring(i, i + CHUNK_SIZE)]);
    }
  });

  const oldLastRow = sheet.getLastRow();
  sheet.getRange(1, 1, rows.length, 2).setValues(rows);
  if (oldLastRow > rows.length) {
    sheet.getRange(rows.length + 1, 1, oldLastRow - rows.length, Math.max(2, sheet.getLastColumn())).clearContent();
  }
}

function respond_(obj, callback) {
  const text = JSON.stringify(obj);
  if (callback) {
    return ContentService
      .createTextOutput(callback + '(' + text + ');')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(text).setMimeType(ContentService.MimeType.JSON);
}

function doGet(e) {
  const params = (e && e.parameter) ? e.parameter : {};
  const callback = params.callback || null;
  try {
    const sheet = getDbSheet_(SpreadsheetApp.getActiveSpreadsheet());

    // Resultado de uma ação enviada por POST (login, troca de senha, usuários...).
    if (params.action === 'result') {
      const raw = CacheService.getScriptCache().get('res_' + String(params.opId || ''));
      return respond_(raw ? JSON.parse(raw) : { pending: true }, callback);
    }

    // Confere a sessão (não devolve dados de produção).
    if (params.action === 'session') {
      const s = getSession_(sheet, params.token);
      return respond_(s ? { ok: true, user: publicUser_(s.username, s.user) } : { ok: false }, callback);
    }

    // Lista de usuários (só administrador).
    if (params.action === 'users') {
      const s = getSession_(sheet, params.token);
      if (!s || s.user.role !== 'admin') return respond_({ status: 'error', code: 'forbidden', message: 'Apenas administradores.' }, callback);
      const list = Object.keys(s.users).sort().map(k => publicUser_(k, s.users[k]));
      return respond_({ status: 'ok', users: list }, callback);
    }

    // Pedidos do Trello (qualquer usuário logado).
    if (params.action === 'pedidos') {
      return respond_(handlePedidosGet_(sheet, params), callback);
    }

    // Etiquetas e rastreio (qualquer usuário logado).
    if (params.action === 'etqPedido' || params.action === 'etqPedidos' || params.action === 'etqDesenhos') {
      return respond_(handleEtqGet_(sheet, params), callback);
    }

    // PDF de etiquetas de um pedido (qualquer usuário logado).
    if (params.action === 'etiquetaPdf') {
      return respond_(handleEtiquetaPdfGet_(sheet, params), callback);
    }

    const db = readDb_(sheet);
    if (!db) return respond_({ empty: true }, callback);
    delete db.pcpPin; // nunca envia o PIN antigo ao navegador

    // Com token: informa se a sessão continua valendo (usuário desativado, expirado...).
    if (params.token) {
      const s = getSession_(sheet, params.token);
      db.session = s ? publicUser_(s.username, s.user) : null;
    }

    // O PC pergunta se a gravação dele (saveId) foi recusada e por quê.
    if (params.saveId) {
      const reason = CacheService.getScriptCache().get('rej_' + params.saveId);
      if (reason) db.rejection = reason;
    }
    return respond_(db, callback);
  } catch (err) {
    return respond_({ status: 'error', message: err.toString() }, callback);
  }
}

function doPost(e) {
  // Pedidos do Trello não mexem na planilha: rodam fora da fila (lock) da produção.
  let early = null;
  try { early = JSON.parse(e.postData ? e.postData.contents : '{}'); } catch (err) {}
  if (early && early.action && String(early.action).indexOf('pedido') === 0) {
    try {
      const sh = getDbSheet_(SpreadsheetApp.getActiveSpreadsheet());
      return rememberResult_(early.opId, handlePedidoAction_(sh, early));
    } catch (err) {
      return rememberResult_(early.opId, { status: 'error', message: String(err.message || err) });
    }
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    // Não grava sem o lock: o PC vai perceber na leitura de confirmação e tentar de novo.
    return respond_({ status: 'error', message: 'Servidor ocupado, tente novamente.' });
  }

  try {
    const payload = JSON.parse(e.postData ? e.postData.contents : '{}');
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = getDbSheet_(ss);

    // ---- Pedidos do Trello (mover, checklist, PDF de etiquetas) ----
    if (payload.action && String(payload.action).indexOf('pedido') === 0) {
      return rememberResult_(payload.opId, handlePedidoAction_(sheet, payload));
    }

    // ---- Etiquetas: cadastro e bipagem ----
    if (payload.action && String(payload.action).indexOf('etq') === 0) {
      return rememberResult_(payload.opId, handleEtqAction_(sheet, payload));
    }

    // ---- Ações de conta (login, senha, usuários) ----
    if (payload.action) {
      return rememberResult_(payload.opId, handleAccountAction_(sheet, payload));
    }

    if (!payload.state || !payload.state.years) {
      return respond_({ status: 'error', message: 'Payload sem estado.' });
    }

    // ---- Login obrigatório (perfil admin ou pcp) para gravar ----
    const saveId = payload.state.saveId;
    const session = getSession_(sheet, payload.token);
    if (!canWrite_(session)) {
      const reason = !session ? 'auth' : (session.user.mustChange ? 'mustChange' : 'forbidden');
      rememberRejection_(saveId, reason);
      return respond_({ status: 'error', message: 'Gravação recusada (' + reason + ').' });
    }
    delete payload.state.session;
    delete payload.state.rejection;

    // ---- Controle de conflito ----
    // O PC informa em qual versão da nuvem se baseou (baseUpdatedAt).
    // Se a nuvem já está em outra versão, outro PC salvou antes: recusa.
    // (PCs com a página antiga não enviam baseUpdatedAt e continuam gravando.)
    const hasBase = Object.prototype.hasOwnProperty.call(payload, 'baseUpdatedAt');
    if (hasBase) {
      const current = readDb_(sheet);
      const currentUpdatedAt = current ? Number(current.updatedAt) || null : null;
      const base = payload.baseUpdatedAt === null ? null : Number(payload.baseUpdatedAt);
      if (current && currentUpdatedAt !== base) {
        rememberRejection_(saveId, 'conflict');
        return respond_({ status: 'conflict', updatedAt: currentUpdatedAt });
      }
    }

    writeDb_(sheet, payload.state);

    // ---- Histórico em planilha (só quando a gravação foi aceita) ----
    const logs = Array.isArray(payload.lastLogs) ? payload.lastLogs.slice() : [];
    if (payload.lastLog) logs.push(payload.lastLog);
    if (logs.length > 0) {
      let logSheet = ss.getSheetByName(LOG_SHEET_NAME);
      if (!logSheet) {
        logSheet = ss.insertSheet(LOG_SHEET_NAME);
        logSheet.appendRow(['Carimbo de Data/Hora', 'ID Registro', 'Data Apontamento', 'Semana/Mês/Ano', 'Máquina', 'Categoria', 'Bitola', 'Operação', 'Peso (kg)', 'Lançado por']);
      } else if (!logSheet.getRange(1, 10).getValue()) {
        logSheet.getRange(1, 10).setValue('Lançado por');
      }
      const who = session.user.name + ' (' + session.username + ')';
      const now = new Date();
      const rows = logs.map(l => [
        now,
        l.id || '',
        l.date || '',
        'Semana ' + ((l.weekIndex || 0) + 1) + ' - ' + (l.monthName || '') + '/' + (l.year || ''),
        l.machine || '',
        l.category || '',
        l.gauge || '',
        l.mode || '',
        l.kg,
        who
      ]);
      logSheet.getRange(logSheet.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows);
    }

    return respond_({ status: 'ok', updatedAt: payload.state.updatedAt });
  } catch (err) {
    return respond_({ status: 'error', message: err.toString() });
  } finally {
    lock.releaseLock();
  }
}

// ============================================================================
// PEDIDOS (TRELLO) + PDF DE ETIQUETAS
// A chave e o token do Trello ficam SÓ nas Propriedades do Script:
//   TRELLO_KEY, TRELLO_TOKEN            (obrigatórias)
//   TRELLO_BOARD_ID                     (opcional; padrão abaixo)
//   ETIQUETAS_FOLDER_ID                 (criada sozinha no primeiro PDF)
// Os PDFs ficam numa pasta privada do Google Drive; o cartão do Trello recebe
// um anexo com o link. O navegador só recebe o PDF pelo Apps Script, com login.
// Depois de colar a chave e o token, rode testarTrello() uma vez no editor
// para autorizar o acesso à internet e ao Drive.
// ============================================================================
const TRELLO_BOARD_DEFAULT = '6b0ec56614305f7a06083fd2'; // Kanban Produção – Cópia Melhorada
// Cartão "📌 MODELO DE PEDIDO" ARQUIVADO no quadro, com o checklist Produção.
// Pedidos novos são copiados dele (1 chamada em vez de 7). Pode trocar pela
// propriedade TRELLO_MODELO_ID. Se o modelo sumir, o checklist é montado item a item.
const TRELLO_MODELO_DEFAULT = '6b0edd35262749ee61da8ae4';
const ETIQUETAS_FOLDER_NAME = 'Etiquetas - Pedidos Trello';
const PDF_MAX_BYTES = 10 * 1024 * 1024;
const PEDIDOS_CACHE_SECONDS = 20;
const LISTA_GERAR_ETIQUETAS = 'GERAR ETIQUETAS';
const LISTA_EM_PRODUCAO = 'EM PRODUÇÃO C/D';
const ITEM_ETIQUETAS = 'Etiquetas geradas';

function trelloCfg_() {
  const p = PropertiesService.getScriptProperties();
  const key = p.getProperty('TRELLO_KEY');
  const token = p.getProperty('TRELLO_TOKEN');
  if (!key || !token) throw new Error('Trello não configurado: preencha TRELLO_KEY e TRELLO_TOKEN nas Propriedades do Script.');
  return { key: key, token: token, board: p.getProperty('TRELLO_BOARD_ID') || TRELLO_BOARD_DEFAULT };
}

function trello_(method, path, params) {
  const cfg = trelloCfg_();
  const q = Object.assign({}, params || {}, { key: cfg.key, token: cfg.token });
  const qs = Object.keys(q).map(k => encodeURIComponent(k) + '=' + encodeURIComponent(q[k])).join('&');
  const res = UrlFetchApp.fetch('https://api.trello.com/1' + path + '?' + qs, { method: method, muteHttpExceptions: true });
  const code = res.getResponseCode();
  if (code >= 300) throw new Error('Trello respondeu ' + code + ': ' + res.getContentText().slice(0, 200));
  const text = res.getContentText();
  return text ? JSON.parse(text) : null;
}

// Monta uma chamada ao Trello para rodar em paralelo com trelloAll_.
function trelloReq_(method, path, params) {
  const cfg = trelloCfg_();
  const q = Object.assign({}, params || {}, { key: cfg.key, token: cfg.token });
  const qs = Object.keys(q).map(k => encodeURIComponent(k) + '=' + encodeURIComponent(q[k])).join('&');
  return { url: 'https://api.trello.com/1' + path + '?' + qs, method: method, muteHttpExceptions: true };
}

// Várias chamadas ao Trello AO MESMO TEMPO (UrlFetchApp.fetchAll). Devolve as respostas na ordem.
function trelloAll_(reqs) {
  if (!reqs.length) return [];
  return UrlFetchApp.fetchAll(reqs).map(res => {
    const code = res.getResponseCode();
    if (code >= 300) throw new Error('Trello respondeu ' + code + ': ' + res.getContentText().slice(0, 200));
    const text = res.getContentText();
    return text ? JSON.parse(text) : null;
  });
}

function reqComentario_(cardId, text) {
  return trelloReq_('post', '/cards/' + cardId + '/actions/comments', { text: text });
}

// Lê o cartão (conferindo o quadro) junto com outras leituras, tudo em paralelo.
function cartaoComExtras_(cardId, extras) {
  if (!isTrelloId_(cardId)) throw new Error('Pedido inválido.');
  const reqs = [trelloReq_('get', '/cards/' + cardId, {
    fields: 'name,idBoard,idList', checklists: 'all', attachments: 'true', attachment_fields: 'name,url'
  })].concat(extras || []);
  const out = trelloAll_(reqs);
  if (out[0].idBoard !== trelloCfg_().board) throw new Error('Este pedido não pertence ao quadro configurado.');
  return out;
}

function isTrelloId_(id) { return /^[a-f0-9]{24}$/.test(String(id || '')); }
// Cartão de título da lista = nome começando com 📌. Todo o resto é pedido.
function isPedidoName_(name) { return String(name || '').trim().indexOf('📌') !== 0; }
function driveIdFromUrl_(url) {
  const m = String(url || '').match(/drive\.google\.com\/file\/d\/([\w-]{20,})/);
  return m ? m[1] : null;
}

function requireSession_(sheet, token, needWrite) {
  const s = getSession_(sheet, token);
  if (!s) return { error: { status: 'error', code: 'auth', message: 'Entre com seu usuário para ver os pedidos.' } };
  if (s.user.mustChange) return { error: { status: 'error', code: 'mustChange', message: 'Crie sua senha definitiva primeiro.' } };
  if (needWrite && !canWrite_(s)) return { error: { status: 'error', code: 'forbidden', message: 'Seu perfil é só de consulta.' } };
  return { session: s };
}

// Lê listas e cartões do quadro e devolve só o necessário para a tela.
function lerPedidos_() {
  const cfg = trelloCfg_();
  const cache = CacheService.getScriptCache();
  const cached = cache.get('pedidos_' + cfg.board);
  if (cached) {
    try { return JSON.parse(Utilities.ungzip(Utilities.newBlob(Utilities.base64Decode(cached), 'application/x-gzip')).getDataAsString()); } catch (e) {}
  }

  const lists = trello_('get', '/boards/' + cfg.board + '/lists', { fields: 'name,pos', filter: 'open' });
  const cards = trello_('get', '/boards/' + cfg.board + '/cards', {
    fields: 'name,desc,idList,due,dueComplete,labels,shortUrl,pos,dateLastActivity',
    checklists: 'all', checklist_fields: 'name',
    attachments: 'true', attachment_fields: 'name,url,date'
  });

  const labels = trello_('get', '/boards/' + cfg.board + '/labels', { fields: 'name,color', limit: 100 });
  // Concluídos e cancelados vêm mais enxutos (são centenas): sem descrição e sem checklist.
  const finais = {};
  lists.forEach(l => { if (etapaFinal_(l.name)) finais[l.id] = true; });
  try { garantirChecklists_(cards, lists, finais); } catch (e) { /* tenta de novo na próxima leitura */ }

  const out = {
    status: 'ok',
    loadedAt: Date.now(),
    lists: lists.map(l => ({ id: l.id, name: l.name })),
    labels: labels.filter(l => l.name).map(l => ({ id: l.id, name: l.name, color: l.color }))
      .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR')),
    cards: cards.map(c => {
      const pdf = (c.attachments || []).filter(a => driveIdFromUrl_(a.url) && /\.pdf$/i.test(a.name || '')).pop() || null;
      const fim = !!finais[c.idList];
      const items = [];
      (c.checklists || []).forEach(cl => (cl.checkItems || []).forEach(it => items.push({ id: it.id, name: it.name, done: it.state === 'complete', pos: it.pos })));
      items.sort((a, b) => a.pos - b.pos);
      return {
        id: c.id,
        name: c.name,
        header: !isPedidoName_(c.name),
        desc: fim ? '' : String(c.desc || '').slice(0, 1500),
        idList: c.idList,
        pos: c.pos,
        due: c.due || null,
        dueComplete: !!c.dueComplete,
        labels: (c.labels || []).map(l => ({ id: l.id, name: l.name, color: l.color })),
        checklist: fim ? [] : items.map(i => ({ id: i.id, name: i.name, done: i.done })),
        pdf: pdf ? { name: pdf.name, date: pdf.date } : null,
        url: c.shortUrl,
        lastActivity: c.dateLastActivity
      };
    })
  };
  try {
    const z = Utilities.base64Encode(Utilities.gzip(Utilities.newBlob(JSON.stringify(out), 'application/json')).getBytes());
    if (z.length < 95000) cache.put('pedidos_' + cfg.board, z, PEDIDOS_CACHE_SECONDS);
  } catch (e) {}
  return out;
}

// Pedido em andamento sem o checklist "Produção" (ex.: criado direto no Trello) ganha
// o checklist copiado do cartão modelo, já com os itens das etapas anteriores marcados.
// No máximo CHECKLIST_AUTO_MAX por leitura, para a tela não demorar; o resto vem na próxima.
const CHECKLIST_AUTO_MAX = 5;
function garantirChecklists_(cards, lists, finais) {
  const etapa = {};
  lists.forEach(l => { etapa[l.id] = l.name; });
  const faltam = cards.filter(c => etapa[c.idList] && !finais[c.idList] && isPedidoName_(c.name) &&
    !(c.checklists || []).some(cl => semAcento_(cl.name) === 'PRODUCAO'));
  if (!faltam.length) return;

  // Trava curta: dois PCs lendo ao mesmo tempo não criam checklist em dobro.
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(3000)) return;
  try {
    const cache = CacheService.getScriptCache();
    const fila = faltam.filter(c => !cache.get('ckl_' + c.id)).slice(0, CHECKLIST_AUTO_MAX);
    if (!fila.length) return;
    fila.forEach(c => cache.put('ckl_' + c.id, '1', 600));
    criarChecklists_(fila, etapa, cache);
  } finally {
    lock.releaseLock();
  }
}

function criarChecklists_(faltam, etapa, cache) {
  // Checklist do cartão modelo (guardado 6 h no cache).
  let fonte = cache.get('modelo_checklist');
  if (!fonte) {
    const modelo = PropertiesService.getScriptProperties().getProperty('TRELLO_MODELO_ID') || TRELLO_MODELO_DEFAULT;
    const cls = trello_('get', '/cards/' + modelo + '/checklists', { fields: 'name' });
    const cl = (cls || []).filter(x => semAcento_(x.name) === 'PRODUCAO')[0];
    if (!cl) return;
    fonte = cl.id;
    cache.put('modelo_checklist', fonte, 21600);
  }

  // 1 chamada por pedido (em paralelo) copia o checklist inteiro.
  const novos = trelloAll_(faltam.map(c => trelloReq_('post', '/checklists', { idCard: c.id, idChecklistSource: fonte, name: 'Produção' })));
  const marcar = [];
  faltam.forEach((c, i) => {
    const cl = novos[i];
    const feitos = itensFeitosPorEtapa_(etapa[c.idList]);
    (cl.checkItems || []).forEach(it => {
      if (feitos.indexOf(it.name) >= 0) { it.state = 'complete'; marcar.push(trelloReq_('put', '/cards/' + c.id + '/checkItem/' + it.id, { state: 'complete' })); }
    });
    c.checklists = (c.checklists || []).concat([cl]);
  });
  if (marcar.length) trelloAll_(marcar);
}

function limparCachePedidos_() {
  try { CacheService.getScriptCache().remove('pedidos_' + trelloCfg_().board); } catch (e) {}
}

function handlePedidosGet_(sheet, params) {
  const r = requireSession_(sheet, params.token, false);
  if (r.error) return r.error;
  try {
    if (params.fresh === '1') limparCachePedidos_();
    const out = lerPedidos_();
    try { out.etq = etqResumoPorCartao_(); } catch (e) { out.etq = {}; }
    return out;
  } catch (err) {
    return { status: 'error', message: String(err.message || err) };
  }
}

// Confere que o cartão é do quadro configurado e devolve o cartão com anexos.
function cartaoDoQuadro_(cardId) {
  if (!isTrelloId_(cardId)) throw new Error('Pedido inválido.');
  const card = trello_('get', '/cards/' + cardId, {
    fields: 'name,idBoard,idList', checklists: 'all', attachments: 'true', attachment_fields: 'name,url'
  });
  if (card.idBoard !== trelloCfg_().board) throw new Error('Este pedido não pertence ao quadro configurado.');
  return card;
}

function pastaEtiquetas_() {
  const p = PropertiesService.getScriptProperties();
  const id = p.getProperty('ETIQUETAS_FOLDER_ID');
  if (id) { try { return DriveApp.getFolderById(id); } catch (e) {} }
  const folder = DriveApp.createFolder(ETIQUETAS_FOLDER_NAME);
  p.setProperty('ETIQUETAS_FOLDER_ID', folder.getId());
  return folder;
}

// O arquivo só é entregue se estiver anexado ao cartão E dentro da pasta de etiquetas.
function arquivoEtiquetaDoCartao_(card) {
  const folderId = pastaEtiquetas_().getId();
  const atts = (card.attachments || []).filter(a => driveIdFromUrl_(a.url) && /\.pdf$/i.test(a.name || ''));
  for (let i = atts.length - 1; i >= 0; i--) {
    try {
      const file = DriveApp.getFileById(driveIdFromUrl_(atts[i].url));
      const parents = file.getParents();
      while (parents.hasNext()) {
        if (parents.next().getId() === folderId && !file.isTrashed()) return { file: file, attachment: atts[i] };
      }
    } catch (e) {}
  }
  return null;
}

function handleEtiquetaPdfGet_(sheet, params) {
  const r = requireSession_(sheet, params.token, false);
  if (r.error) return r.error;
  try {
    const card = cartaoDoQuadro_(params.cardId);
    const found = arquivoEtiquetaDoCartao_(card);
    if (!found) return { status: 'error', message: 'Este pedido ainda não tem PDF de etiquetas.' };
    const blob = found.file.getBlob();
    return { status: 'ok', name: found.file.getName(), base64: Utilities.base64Encode(blob.getBytes()) };
  } catch (err) {
    return { status: 'error', message: String(err.message || err) };
  }
}

function handlePedidoAction_(sheet, p) {
  const r = requireSession_(sheet, p.token, true);
  if (r.error) return r.error;
  const who = r.session.user.name;
  const board = trelloCfg_().board;
  try {
    if (p.action === 'pedidoCriar') return criarPedido_(p, who);
    if (p.action === 'pedidoEditar') return editarPedido_(p, who);

    if (p.action === 'pedidoMover') {
      if (!isTrelloId_(p.listId)) return { status: 'error', message: 'Etapa inválida.' };
      const [card, list] = cartaoComExtras_(p.cardId, [trelloReq_('get', '/lists/' + p.listId, { fields: 'idBoard,name' })]);
      if (list.idBoard !== board) return { status: 'error', message: 'Etapa de outro quadro.' };
      trelloAll_([
        trelloReq_('put', '/cards/' + card.id, { idList: p.listId, pos: 'bottom' }),
        reqComentario_(card.id, 'Movido para "' + list.name + '" por ' + who + ' (Dashboard Grande Aço).')
      ]);
      limparCachePedidos_();
      return { status: 'ok' };
    }

    if (p.action === 'pedidoCheck') {
      if (!isTrelloId_(p.checkItemId)) return { status: 'error', message: 'Item inválido.' };
      const [card] = cartaoComExtras_(p.cardId, []);
      const owns = (card.checklists || []).some(cl => (cl.checkItems || []).some(it => it.id === p.checkItemId));
      if (!owns) return { status: 'error', message: 'Item não pertence a este pedido.' };
      trello_('put', '/cards/' + card.id + '/checkItem/' + p.checkItemId, { state: p.done ? 'complete' : 'incomplete' });
      limparCachePedidos_();
      return { status: 'ok' };
    }

    if (p.action === 'pedidoEtiqueta') {
      const name = String(p.fileName || '').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 120);
      if (!/\.pdf$/i.test(name)) return { status: 'error', message: 'Envie um arquivo .pdf.' };
      const bytes = Utilities.base64Decode(String(p.base64 || ''));
      if (!bytes.length) return { status: 'error', message: 'Arquivo vazio.' };
      if (bytes.length > PDF_MAX_BYTES) return { status: 'error', message: 'PDF maior que 10 MB.' };
      if (String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== '%PDF') return { status: 'error', message: 'O arquivo não é um PDF válido.' };

      const [card, lists] = cartaoComExtras_(p.cardId, [trelloReq_('get', '/boards/' + board + '/lists', { fields: 'name' })]);
      const old = arquivoEtiquetaDoCartao_(card);
      const fileName = 'ETIQUETAS - ' + card.name + '.pdf';
      const file = pastaEtiquetas_().createFile(Utilities.newBlob(bytes, 'application/pdf', fileName));
      file.setDescription('Enviado por ' + who + ' em ' + new Date().toLocaleString('pt-BR') + ' (original: ' + name + ')');

      const atual = lists.filter(l => l.id === card.idList)[0];
      const prod = lists.filter(l => l.name === LISTA_EM_PRODUCAO)[0];
      const moved = !!(atual && prod && atual.name === LISTA_GERAR_ETIQUETAS);

      // Tudo que sobra vai em paralelo: anexo novo, remover anexo antigo, checklist, mover e comentário.
      const reqs = [trelloReq_('post', '/cards/' + card.id + '/attachments', { name: fileName, url: 'https://drive.google.com/file/d/' + file.getId() + '/view' })];
      if (old) reqs.push(trelloReq_('delete', '/cards/' + card.id + '/attachments/' + old.attachment.id));
      (card.checklists || []).forEach(cl => (cl.checkItems || []).forEach(it => {
        if (it.name === ITEM_ETIQUETAS && it.state !== 'complete') {
          reqs.push(trelloReq_('put', '/cards/' + card.id + '/checkItem/' + it.id, { state: 'complete' }));
        }
      }));
      if (moved) reqs.push(trelloReq_('put', '/cards/' + card.id, { idList: prod.id, pos: 'bottom' }));
      reqs.push(reqComentario_(card.id, 'PDF de etiquetas ' + (old ? 'substituído' : 'anexado') + ' por ' + who +
        (moved ? ' e pedido movido para "' + LISTA_EM_PRODUCAO + '"' : '') + ' (Dashboard Grande Aço).'));
      trelloAll_(reqs);
      if (old) { try { old.file.setTrashed(true); } catch (e) {} }
      limparCachePedidos_();
      return { status: 'ok', moved: moved, replaced: !!old };
    }

    return { status: 'error', message: 'Ação desconhecida.' };
  } catch (err) {
    return { status: 'error', message: String(err.message || err) };
  }
}

// ---- Criar e editar pedidos pelo dashboard ----
const CHECKLIST_PRODUCAO = ['Planilhado', 'Etiquetas geradas', 'Cortado e dobrado', 'Conferido', 'Carregado'];

// 'AAAA-MM-DD' → 18h de Brasília (21h UTC). Vazio → null (sem previsão).
function dueFromDate_(d) {
  const s = String(d || '').trim();
  if (!s) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error('Data de entrega inválida.');
  return s + 'T21:00:00.000Z';
}

function nomePedidoValido_(name) {
  const n = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!n) throw new Error('Informe o nome do pedido (ex.: PLAN - 201.400).');
  if (n.indexOf('📌') === 0) throw new Error('O nome não pode começar com 📌 (reservado para títulos de lista).');
  return n;
}

// Confere etapa e etiquetas com as respostas já lidas (lista e etiquetas do quadro).
function conferirListaEEtiquetas_(list, boardLabels, labelIds) {
  if (!list || list.idBoard !== trelloCfg_().board) throw new Error('Etapa de outro quadro.');
  const ids = Array.isArray(labelIds) ? labelIds.filter(isTrelloId_) : [];
  const valid = {};
  (boardLabels || []).forEach(l => { valid[l.id] = true; });
  if (ids.some(id => !valid[id])) throw new Error('Etiqueta inválida.');
  return ids;
}

function criarPedido_(p, who) {
  const board = trelloCfg_().board;
  const name = nomePedidoValido_(p.name);
  if (!isTrelloId_(p.listId)) throw new Error('Escolha a etapa.');
  const due = dueFromDate_(p.due);

  // 1 rodada: etapa, etiquetas e pedidos existentes em paralelo.
  const [list, boardLabels, existentes] = trelloAll_([
    trelloReq_('get', '/lists/' + p.listId, { fields: 'idBoard,name' }),
    trelloReq_('get', '/boards/' + board + '/labels', { fields: 'name', limit: 100 }),
    trelloReq_('get', '/boards/' + board + '/cards', { fields: 'name' })
  ]);
  const labelIds = conferirListaEEtiquetas_(list, boardLabels, p.labelIds);
  if (existentes.some(c => String(c.name).trim().toLowerCase() === name.toLowerCase())) {
    return { status: 'error', message: 'Já existe um pedido "' + name + '" no quadro.' };
  }

  const params = { idList: p.listId, name: name, desc: String(p.desc || '').slice(0, 5000), pos: 'bottom' };
  if (due) params.due = due;
  if (labelIds.length) params.idLabels = labelIds.join(',');

  // Caminho rápido: copia o cartão modelo (já vem com o checklist Produção).
  let card = null;
  const modelo = PropertiesService.getScriptProperties().getProperty('TRELLO_MODELO_ID') || TRELLO_MODELO_DEFAULT;
  if (isTrelloId_(modelo)) {
    try {
      card = trello_('post', '/cards', Object.assign({ idCardSource: modelo, keepFromSource: 'checklists' }, params));
      if (card.closed) trello_('put', '/cards/' + card.id, { closed: 'false' });
    } catch (e) { card = null; }
  }
  if (card) {
    trello_('post', '/cards/' + card.id + '/actions/comments', { text: 'Pedido criado por ' + who + ' (Dashboard Grande Aço).' });
  } else {
    // Sem modelo: cria o cartão e monta o checklist (itens em paralelo; pos fixa a ordem).
    card = trello_('post', '/cards', params);
    const cl = trello_('post', '/checklists', { idCard: card.id, name: 'Produção' });
    trelloAll_(CHECKLIST_PRODUCAO.map((item, i) => trelloReq_('post', '/checklists/' + cl.id + '/checkItems', { name: item, pos: (i + 1) * 1024 }))
      .concat([reqComentario_(card.id, 'Pedido criado por ' + who + ' (Dashboard Grande Aço).')]));
  }
  limparCachePedidos_();
  return { status: 'ok', cardId: card.id, name: name, listName: list.name };
}

function editarPedido_(p, who) {
  const board = trelloCfg_().board;
  const name = nomePedidoValido_(p.name);
  if (!isTrelloId_(p.listId)) throw new Error('Escolha a etapa.');
  const [card, list, boardLabels] = cartaoComExtras_(p.cardId, [
    trelloReq_('get', '/lists/' + p.listId, { fields: 'idBoard,name' }),
    trelloReq_('get', '/boards/' + board + '/labels', { fields: 'name', limit: 100 })
  ]);
  const labelIds = conferirListaEEtiquetas_(list, boardLabels, p.labelIds);
  const params = {
    name: name,
    desc: String(p.desc || '').slice(0, 5000),
    due: dueFromDate_(p.due) || '',
    idLabels: labelIds.join(',')
  };
  if (p.listId !== card.idList) { params.idList = p.listId; params.pos = 'bottom'; }
  trelloAll_([
    trelloReq_('put', '/cards/' + card.id, params),
    reqComentario_(card.id, 'Pedido editado por ' + who + (params.idList ? ' (movido para "' + list.name + '")' : '') + ' (Dashboard Grande Aço).')
  ]);
  limparCachePedidos_();
  return { status: 'ok' };
}

// Rode uma vez no editor do Apps Script depois de preencher TRELLO_KEY e TRELLO_TOKEN.
// Autoriza o acesso ao Trello (internet) e ao Drive, e mostra o quadro no registro.
function testarTrello() {
  const cfg = trelloCfg_();
  const board = trello_('get', '/boards/' + cfg.board, { fields: 'name' });
  const pasta = pastaEtiquetas_();
  Logger.log('Trello OK: quadro "' + board.name + '". Pasta de etiquetas no Drive: ' + pasta.getName() + ' (' + pasta.getUrl() + ')');
}

// ---- Comparar o quadro original (Lucas) com a Cópia Melhorada ----
// Rode no editor: SÓ LÊ os dois quadros e escreve no registro como cada um está
// (etapas, cartões abertos e arquivados, etiquetas, checklist). Não muda nada.
const QUADRO_ORIGINAL_NOME = 'Kanban Produção';
const QUADRO_ORIGINAL_LINK = '9UPSXecW';   // trello.com/b/9UPSXecW (quadro que o Lucas usa)

function resumoQuadro_(boardId) {
  const b = trello_('get', '/boards/' + boardId, { fields: 'name,shortUrl,closed' });
  const lists = trello_('get', '/boards/' + boardId + '/lists', { fields: 'name,closed,pos', filter: 'all' });
  const cards = trello_('get', '/boards/' + boardId + '/cards/all', { fields: 'name,idList,closed', checklists: 'all', checklist_fields: 'name' });
  const labels = trello_('get', '/boards/' + boardId + '/labels', { fields: 'name,color', limit: 100 });
  const linhas = ['QUADRO "' + b.name + '" ' + b.shortUrl + ' (id ' + boardId + ')' + (b.closed ? ' [FECHADO]' : '')];
  lists.sort((x, y) => (x.closed - y.closed) || (x.pos - y.pos)).forEach(l => {
    const cs = cards.filter(c => c.idList === l.id);
    const abertos = cs.filter(c => !c.closed).length, arq = cs.length - abertos;
    const comCheck = cs.filter(c => (c.checklists || []).length).length;
    linhas.push('  etapa "' + l.name + '"' + (l.closed ? ' [ARQUIVADA]' : '') + ': ' + abertos + ' abertos, ' + arq + ' arquivados, ' + comCheck + ' com checklist');
  });
  const nomesCheck = {};
  cards.forEach(c => (c.checklists || []).forEach(cl => { nomesCheck[cl.name] = (nomesCheck[cl.name] || 0) + 1; }));
  linhas.push('  checklists: ' + (Object.keys(nomesCheck).map(k => k + ' (' + nomesCheck[k] + ')').join(', ') || 'nenhum'));
  linhas.push('  etiquetas: ' + labels.map(l => (l.name || '(sem nome)') + '/' + (l.color || '-')).join(', '));
  linhas.push('  total: ' + cards.length + ' cartões (' + cards.filter(c => c.closed).length + ' arquivados)');
  return linhas.join('\n');
}

function compararQuadros() {
  const cfg = trelloCfg_();
  const me = trello_('get', '/members/me', { fields: 'username,fullName' });
  const todos = trello_('get', '/members/me/boards', { fields: 'name,closed,shortUrl', filter: 'all' });
  const saida = ['Conta da chave do Trello: ' + me.fullName + ' (@' + me.username + ') — enxerga ' + todos.length + ' quadros:'];
  todos.forEach(b => saida.push('  - "' + b.name + '" ' + b.shortUrl + ' (id ' + b.id + ')' + (b.closed ? ' [FECHADO]' : '')));
  // Quadro original: nome exato ou qualquer "kanban" que não seja a cópia.
  const alvo = QUADRO_ORIGINAL_NOME.toLowerCase();
  const originais = todos.filter(b => b.id !== cfg.board &&
    (String(b.name).trim().toLowerCase() === alvo || /kanban/i.test(b.name)));
  saida.push('---- QUADRO DO LUCAS (link ' + QUADRO_ORIGINAL_LINK + ') ----');
  try {
    const orig = trello_('get', '/boards/' + QUADRO_ORIGINAL_LINK, { fields: 'name' });
    saida.push(resumoQuadro_(orig.id));
  } catch (e) {
    saida.push('NÃO CONSEGUI LER: ' + e.message);
    saida.push('  → adicione a conta acima como membro desse quadro no Trello (Compartilhar) e rode de novo.');
  }
  const outros = originais.filter(o => o.shortUrl.indexOf(QUADRO_ORIGINAL_LINK) < 0);
  if (outros.length) saida.push('Outros quadros "kanban": ' + outros.map(o => '"' + o.name + '" ' + o.shortUrl).join(', '));
  saida.push('---- CÓPIA MELHORADA (usada hoje pelo dashboard) ----');
  saida.push(resumoQuadro_(cfg.board));
  Logger.log(saida.join('\n'));
}

// ---- Migrar o dashboard para o quadro do Lucas ----
// previaMigracaoQuadroLucas()  → SÓ mostra no registro o que vai mudar.
// aplicarMigracaoQuadroLucas() → faz as mudanças no quadro do Lucas e passa o
//   dashboard a usar esse quadro (propriedade TRELLO_BOARD_ID). Pode rodar de novo
//   sem duplicar nada: só cria o que ainda falta.
// Cartões concluídos e cancelados ficam como estão (sem checklist).
const QUADRO_COPIA_ID = '6b0ec56614305f7a06083fd2';
const NOME_MODELO = '📌 MODELO DE PEDIDO';

function semAcento_(s) { return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().trim(); }
function etapaFinal_(nome) { const n = semAcento_(nome); return n.indexOf('CONCLU') === 0 || n.indexOf('CANCELAD') === 0; }

// Itens já feitos conforme a etapa em que o pedido está hoje.
function itensFeitosPorEtapa_(nomeEtapa) {
  const n = semAcento_(nomeEtapa);
  if (n.indexOf('MONTAGEM') === 0) return ['Planilhado', 'Etiquetas geradas', 'Cortado e dobrado'];
  if (n.indexOf('EM PRODUCAO') === 0) return ['Planilhado', 'Etiquetas geradas'];
  if (n.indexOf('GERAR ETIQUETAS') === 0) return ['Planilhado'];
  return [];
}

// Cartão de título da etapa: nome começa igual ao nome da etapa (ex.: "EM PRODUÇÃO" na
// etapa "EM PRODUÇÃO C/D") e não é um pedido "PLAN - ...".
function pareceTitulo_(nomeCartao, nomeEtapa) {
  const c = semAcento_(nomeCartao), e = semAcento_(nomeEtapa);
  if (!isPedidoName_(nomeCartao) || /^PLAN\b/.test(c) || /\d{3}\.\d{3}/.test(c)) return false;
  return c.length >= 5 && c.slice(0, 6) === e.slice(0, 6);
}

function planoMigracao_() {
  const alvo = trello_('get', '/boards/' + QUADRO_ORIGINAL_LINK, { fields: 'name' });
  const [lists, cards, labelsAlvo, labelsCopia] = trelloAll_([
    trelloReq_('get', '/boards/' + alvo.id + '/lists', { fields: 'name', filter: 'open' }),
    trelloReq_('get', '/boards/' + alvo.id + '/cards', { fields: 'name,idList', checklists: 'all', checklist_fields: 'name' }),
    trelloReq_('get', '/boards/' + alvo.id + '/labels', { fields: 'name,color', limit: 100 }),
    trelloReq_('get', '/boards/' + QUADRO_COPIA_ID + '/labels', { fields: 'name,color', limit: 100 })
  ]);
  const listaPorId = {};
  lists.forEach(l => { listaPorId[l.id] = l; });
  const temLabel = {};
  labelsAlvo.forEach(l => { temLabel[semAcento_(l.name)] = true; });
  const novasEtiquetas = labelsCopia.filter(l => l.name && !temLabel[semAcento_(l.name)]);
  const titulos = cards.filter(c => listaPorId[c.idList] && pareceTitulo_(c.name, listaPorId[c.idList].name))
    .map(c => ({ id: c.id, name: c.name, etapa: listaPorId[c.idList].name,
      checklists: (c.checklists || []).filter(cl => semAcento_(cl.name) === 'PRODUCAO').map(cl => cl.id) }));
  const ehTitulo = {};
  titulos.forEach(t => { ehTitulo[t.id] = true; });
  const cartoes = cards.filter(c => {
    const l = listaPorId[c.idList];
    return l && !etapaFinal_(l.name) && isPedidoName_(c.name) && !ehTitulo[c.id] &&
      !(c.checklists || []).some(cl => semAcento_(cl.name) === 'PRODUCAO');
  }).map(c => ({ id: c.id, name: c.name, etapa: listaPorId[c.idList].name, feitos: itensFeitosPorEtapa_(listaPorId[c.idList].name) }));
  const modeloAtual = PropertiesService.getScriptProperties().getProperty('TRELLO_MODELO_ID');
  let modeloOk = false;
  if (isTrelloId_(modeloAtual)) {
    try { modeloOk = trello_('get', '/cards/' + modeloAtual, { fields: 'idBoard' }).idBoard === alvo.id; } catch (e) {}
  }
  return { alvo, lists, novasEtiquetas, titulos, cartoes, modeloOk, total: cards.length };
}

function textoPlano_(p) {
  const out = ['QUADRO DO LUCAS: "' + p.alvo.name + '" (id ' + p.alvo.id + ') — ' + p.total + ' cartões abertos'];
  out.push('1) Etiquetas a criar: ' + (p.novasEtiquetas.map(l => l.name + '/' + l.color).join(', ') || 'nenhuma'));
  out.push('2) Cartão modelo arquivado com o checklist Produção: ' + (p.modeloOk ? 'já existe' : 'criar "' + NOME_MODELO + '"'));
  out.push('2b) Títulos de etapa a marcar com 📌 (ficam sem checklist): ' + (p.titulos.map(t => '"' + t.name + '"' + (t.checklists.length ? ' (tirar checklist)' : '')).join(', ') || 'nenhum'));
  out.push('3) Checklist "Produção" em ' + p.cartoes.length + ' pedidos em andamento (concluídos e cancelados ficam como estão):');
  p.cartoes.forEach(c => out.push('   - [' + c.etapa + '] ' + c.name + (c.feitos.length ? '  → já marcados: ' + c.feitos.join(', ') : '')));
  out.push('4) Dashboard passa a usar este quadro (TRELLO_BOARD_ID = ' + p.alvo.id + '), com concluídos e cancelados.');
  return out.join('\n');
}

function previaMigracaoQuadroLucas() {
  Logger.log('PRÉVIA — nada foi mudado.\n' + textoPlano_(planoMigracao_()));
}

function aplicarMigracaoQuadroLucas() {
  const p = planoMigracao_();
  const props = PropertiesService.getScriptProperties();
  const log = ['APLICANDO\n' + textoPlano_(p)];

  // 1) etiquetas
  if (p.novasEtiquetas.length) {
    trelloAll_(p.novasEtiquetas.map(l => trelloReq_('post', '/labels', { idBoard: p.alvo.id, name: l.name, color: l.color })));
    log.push('✓ ' + p.novasEtiquetas.length + ' etiquetas criadas');
  }

  // 2) cartão modelo (fica arquivado na 1ª etapa)
  if (!p.modeloOk) {
    const modelo = trello_('post', '/cards', { idList: p.lists[0].id, name: NOME_MODELO, pos: 'top',
      desc: 'Cartão usado pelo Dashboard Grande Aço para criar pedidos. Mantenha arquivado; não apague.' });
    const cl = trello_('post', '/checklists', { idCard: modelo.id, name: 'Produção' });
    trelloAll_(CHECKLIST_PRODUCAO.map((item, i) => trelloReq_('post', '/checklists/' + cl.id + '/checkItems', { name: item, pos: (i + 1) * 1024 })));
    trello_('put', '/cards/' + modelo.id, { closed: 'true' });
    props.setProperty('TRELLO_MODELO_ID', modelo.id);
    log.push('✓ cartão modelo criado e arquivado (TRELLO_MODELO_ID = ' + modelo.id + ')');
  }

  // 2b) títulos de etapa ganham 📌 (o dashboard mostra como título, não como pedido)
  if (p.titulos.length) {
    const reqs = [];
    p.titulos.forEach(t => {
      reqs.push(trelloReq_('put', '/cards/' + t.id, { name: '📌 ' + t.name }));
      t.checklists.forEach(id => reqs.push(trelloReq_('delete', '/checklists/' + id)));
    });
    trelloAll_(reqs);
    log.push('✓ ' + p.titulos.length + ' títulos de etapa marcados com 📌 (sem checklist)');
  }

  // 3) dashboard passa a ler o quadro do Lucas (antes dos checklists: se algo falhar
  //    depois, o dashboard já está no quadro certo e é só rodar de novo).
  limparCachePedidos_();
  props.setProperty('TRELLO_BOARD_ID', p.alvo.id);
  limparCachePedidos_();
  log.push('✓ dashboard agora usa o quadro "' + p.alvo.name + '". Para voltar para a cópia, apague a propriedade TRELLO_BOARD_ID.');
  Logger.log(log.join('\n'));

  // 4) checklist nos pedidos em andamento: um item por vez, com pausa e nova tentativa
  //    quando o Trello pede para esperar (limite de chamadas).
  const comEspera = fn => {
    for (let t = 0; ; t++) {
      try { return fn(); } catch (e) {
        if (t >= 4 || !/ 429| 5\d\d/.test(e.message)) throw e;
        Utilities.sleep(3000 * (t + 1));
      }
    }
  };
  let feitos = 0;
  const erros = [];
  p.cartoes.forEach(c => {
    try {
      const cl = comEspera(() => trello_('post', '/checklists', { idCard: c.id, name: 'Produção' }));
      CHECKLIST_PRODUCAO.forEach((item, i) => {
        comEspera(() => trello_('post', '/checklists/' + cl.id + '/checkItems',
          { name: item, pos: (i + 1) * 1024, checked: c.feitos.indexOf(item) >= 0 ? 'true' : 'false' }));
        Utilities.sleep(250);
      });
      feitos++;
    } catch (e) {
      erros.push(c.name + ': ' + e.message);
    }
    Utilities.sleep(500);
  });
  limparCachePedidos_();
  Logger.log('✓ checklist Produção em ' + feitos + ' de ' + p.cartoes.length + ' pedidos' +
    (erros.length ? '\n✗ falharam (rode de novo para tentar só estes):\n  ' + erros.join('\n  ') : ''));
}

// Rode no editor para conferir o cartão modelo: cria uma cópia de teste, mostra o
// tempo e o checklist no registro e apaga a cópia em seguida.
function testarModelo() {
  const cfg = trelloCfg_();
  const modelo = PropertiesService.getScriptProperties().getProperty('TRELLO_MODELO_ID') || TRELLO_MODELO_DEFAULT;
  const lists = trello_('get', '/boards/' + cfg.board + '/lists', { fields: 'name' });
  const t0 = Date.now();
  const card = trello_('post', '/cards', { idCardSource: modelo, keepFromSource: 'checklists', idList: lists[0].id, name: 'TESTE DO MODELO (apagar)', pos: 'bottom' });
  const ms = Date.now() - t0;
  const full = trello_('get', '/cards/' + card.id, { fields: 'name,closed', checklists: 'all' });
  trello_('delete', '/cards/' + card.id);
  const itens = (full.checklists || []).map(cl => cl.name + ': ' + cl.checkItems.map(i => i.name).join(', ')).join(' | ');
  Logger.log('Modelo OK (' + ms + ' ms). Cópia arquivada? ' + full.closed + '. Checklist → ' + itens);
}

// ============================================================================
// ETIQUETAS E RASTREIO (bipagem pelo celular)
// Cada etiqueta grande = 1 feixe. O dashboard cadastra as etiquetas ao imprimir
// (lidas do PDF) e põe um QR de rastreio "GA|pedido|seq|os". O celular bipa:
//   produção     → baixa do feixe (quem, máquina, hora)
//   carregamento → feixe subiu no caminhão (quem, carga, hora)
// Tudo fica na aba "Etiquetas" da planilha, uma linha por etiqueta.
// ============================================================================
const ETQ_SHEET_NAME = 'Etiquetas';
const ETQ_HEADERS = ['chave', 'pedido', 'seq', 'os', 'bitola', 'peso', 'qtde', 'descricao', 'cardId', 'cartao',
  'impressoEm', 'impressoPor', 'produzidoEm', 'produzidoPor', 'maquina', 'carregadoEm', 'carregadoPor', 'carga', 'kgLancado',
  'desenho', 'pos', 'aco', 'comp', 'local'];
const ETQ_TEXTO = ['desenho', 'pos', 'aco', 'comp', 'local'];   // colunas que a planilha não pode converter em número
const ETQ_DESENHOS_SHEET = 'EtqDesenhos';   // formato da peça (PNG) de cada etiqueta, um por desenho diferente
const ETQ_COL = ETQ_HEADERS.reduce((o, h, i) => { o[h] = i; return o; }, {});
const ETQ_MAX_REGISTRO = 2000;   // etiquetas por cadastro
const ETQ_MAX_BIPES = 300;       // bipagens por envio
const ITEM_CORTADO = 'Cortado e dobrado';
const ITEM_CARREGADO = 'Carregado';

function canScan_(s) {
  return !!s && !s.user.mustChange && ['admin', 'pcp', 'operador'].indexOf(s.user.role) >= 0;
}

function etqSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(ETQ_SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(ETQ_SHEET_NAME);
    sh.getRange(1, 1, 1, ETQ_HEADERS.length).setValues([ETQ_HEADERS]).setFontWeight('bold');
    sh.setFrozenRows(1);
    sh.getRange('A:C').setNumberFormat('@');   // pedido e seq como texto
  } else if (sh.getRange(1, ETQ_HEADERS.length).getValue() !== ETQ_HEADERS[ETQ_HEADERS.length - 1]) {
    sh.getRange(1, 1, 1, ETQ_HEADERS.length).setValues([ETQ_HEADERS]).setFontWeight('bold');   // coluna nova
  } else return sh;
  ETQ_TEXTO.forEach(h => { const c = ETQ_COL[h] + 1; sh.getRange(1, c, sh.getMaxRows(), 1).setNumberFormat('@'); });
  return sh;
}

function etqDesenhosSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(ETQ_DESENHOS_SHEET);
  if (!sh) {
    sh = ss.insertSheet(ETQ_DESENHOS_SHEET);
    sh.getRange(1, 1, 1, 3).setValues([['id', 'png', 'criadoEm']]).setFontWeight('bold');
    sh.setFrozenRows(1);
    sh.getRange('A:B').setNumberFormat('@');
  }
  return sh;
}

// Guarda os desenhos novos ({ id: 'data:image/png;base64,…' }). Os que já existem ficam.
function etqGuardarDesenhos_(desenhos) {
  if (!desenhos || typeof desenhos !== 'object') return 0;
  const ids = Object.keys(desenhos).filter(id => /^[a-z0-9]{4,20}$/.test(id) &&
    typeof desenhos[id] === 'string' && desenhos[id].indexOf('data:image/png;base64,') === 0 && desenhos[id].length <= 45000).slice(0, ETQ_MAX_REGISTRO);
  if (!ids.length) return 0;
  const sh = etqDesenhosSheet_();
  const n = sh.getLastRow() - 1;
  const ja = {};
  if (n > 0) sh.getRange(2, 1, n, 1).getValues().forEach(r => { ja[String(r[0])] = true; });
  const agora = new Date();
  const novos = ids.filter(id => !ja[id]).map(id => [id, desenhos[id], agora]);
  if (novos.length) sh.getRange(n + 2, 1, novos.length, 3).setValues(novos);
  return novos.length;
}

// Desenhos usados pelas etiquetas de um pedido: { id: dataURL }.
function etqDesenhosDoPedido_(rows, ped) {
  const quero = {};
  rows.forEach(r => { if (String(r[ETQ_COL.pedido]) === ped && r[ETQ_COL.desenho]) quero[String(r[ETQ_COL.desenho])] = true; });
  const out = {};
  if (!Object.keys(quero).length) return out;
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(ETQ_DESENHOS_SHEET);
  const n = sh ? sh.getLastRow() - 1 : 0;
  if (n > 0) sh.getRange(2, 1, n, 2).getValues().forEach(r => { if (quero[String(r[0])]) out[String(r[0])] = String(r[1]); });
  return out;
}

function etqKey_(ped, seq) {
  return String(ped || '').replace(/\D/g, '') + '|' + String(seq || '').replace(/\D/g, '');
}

function etqRows_(sh) {
  const n = sh.getLastRow() - 1;
  return n > 0 ? sh.getRange(2, 1, n, ETQ_HEADERS.length).getValues() : [];
}

function etqMs_(v) {
  return v instanceof Date ? v.getTime() : (v ? Number(new Date(v)) || null : null);
}

function etqPublic_(r) {
  return {
    ped: String(r[ETQ_COL.pedido]), seq: String(r[ETQ_COL.seq]), os: String(r[ETQ_COL.os]),
    bitola: String(r[ETQ_COL.bitola]), peso: Number(r[ETQ_COL.peso]) || 0, qtde: String(r[ETQ_COL.qtde]),
    desc: String(r[ETQ_COL.descricao]),
    desenho: String(r[ETQ_COL.desenho] || ''), pos: String(r[ETQ_COL.pos] || ''), aco: String(r[ETQ_COL.aco] || ''),
    comp: String(r[ETQ_COL.comp] || ''), local: String(r[ETQ_COL.local] || ''),
    prodEm: etqMs_(r[ETQ_COL.produzidoEm]), prodPor: String(r[ETQ_COL.produzidoPor] || ''), maquina: String(r[ETQ_COL.maquina] || ''),
    cargaEm: etqMs_(r[ETQ_COL.carregadoEm]), cargaPor: String(r[ETQ_COL.carregadoPor] || ''), carga: String(r[ETQ_COL.carga] || '')
  };
}

// Resumo por pedido: { ped: { cardId, cartao, total, prod, carga, peso, pesoProd, pesoCarga, ultimo } }
function etqResumo_(rows) {
  const out = {};
  rows.forEach(r => {
    const ped = String(r[ETQ_COL.pedido]);
    const o = out[ped] || (out[ped] = { ped: ped, cardId: String(r[ETQ_COL.cardId] || ''), cartao: String(r[ETQ_COL.cartao] || ''),
      total: 0, prod: 0, carga: 0, peso: 0, pesoProd: 0, pesoCarga: 0, ultimo: 0 });
    const peso = Number(r[ETQ_COL.peso]) || 0;
    o.total++; o.peso += peso;
    if (r[ETQ_COL.produzidoEm]) { o.prod++; o.pesoProd += peso; }
    if (r[ETQ_COL.carregadoEm]) { o.carga++; o.pesoCarga += peso; }
    o.ultimo = Math.max(o.ultimo, etqMs_(r[ETQ_COL.impressoEm]) || 0, etqMs_(r[ETQ_COL.produzidoEm]) || 0, etqMs_(r[ETQ_COL.carregadoEm]) || 0);
  });
  return out;
}

// Resumo por cartão do Trello (vai junto com a lista de pedidos do dashboard).
function etqResumoPorCartao_() {
  const out = {};
  const res = etqResumo_(etqRows_(etqSheet_()));
  Object.keys(res).forEach(ped => { const o = res[ped]; if (o.cardId) out[o.cardId] = o; });
  return out;
}

// GET ?action=etqPedido&ped=... → etiquetas de um pedido com a situação de cada uma.
// GET ?action=etqPedidos       → pedidos com etiquetas cadastradas (para escolher no celular).
function handleEtqGet_(sheet, params) {
  const s = getSession_(sheet, params.token);
  if (!s) return { status: 'error', code: 'auth', message: 'Entre com seu usuário.' };
  if (s.user.mustChange) return { status: 'error', code: 'mustChange', message: 'Crie sua senha definitiva primeiro.' };
  const rows = etqRows_(etqSheet_());
  if (params.action === 'etqPedidos') {
    const limite = Date.now() - 3 * 86400000;
    const resumo = etqResumo_(rows);
    const lista = Object.keys(resumo).map(k => resumo[k]);
    return { status: 'ok', pedidos: lista.filter(p => p.carga < p.total || p.ultimo >= limite).sort((a, b) => b.ultimo - a.ultimo) };
  }
  const ped = String(params.ped || '').replace(/\D/g, '');
  if (!ped) return { status: 'error', message: 'Informe o pedido.' };
  if (params.action === 'etqDesenhos') return { status: 'ok', ped: ped, desenhos: etqDesenhosDoPedido_(rows, ped) };
  const labels = rows.filter(r => String(r[ETQ_COL.pedido]) === ped).map(etqPublic_)
    .sort((a, b) => Number(a.os) - Number(b.os) || Number(a.seq) - Number(b.seq));
  return { status: 'ok', ped: ped, labels: labels, cardId: labels.length ? String(rows.find(r => String(r[ETQ_COL.pedido]) === ped)[ETQ_COL.cardId]) : '' };
}

function handleEtqAction_(sheet, p) {
  const s = getSession_(sheet, p.token);
  if (!s) return { status: 'error', code: 'auth', message: 'Entre com seu usuário.' };
  if (!canScan_(s)) return { status: 'error', code: 'forbidden', message: 'Seu perfil não pode bipar etiquetas.' };
  const who = s.user.name;
  // (o doPost já segura o lock do script: um celular por vez na aba Etiquetas)
  if (p.action === 'etqRegistrar') return etqRegistrar_(p, who);
  if (p.action === 'etqBipar') return etqBipar_(p, who, sheet);
  if (p.action === 'etqDesfazer') return etqDesfazer_(p, who, sheet);
  return { status: 'error', message: 'Ação desconhecida.' };
}

// ---------------------------------------------------------------------------
// PRODUÇÃO PELA BIPAGEM: o peso de cada etiqueta baixada entra na produção do
// mês (máquina × bitola), igual a um lançamento "+ Lote Somado" do dashboard.
// Um registro por dia/máquina/bitola no histórico (as bipagens do dia se somam).
// A coluna "kgLancado" guarda quanto a etiqueta lançou, para desfazer certo.
// ---------------------------------------------------------------------------
const ETQ_MAQ_CATEGORIA = { 'ES02': 'Estribadeira', 'EB10': 'Estribadeira', 'EB12': 'Estribadeira', '20B': 'Estribadeira', 'PT 32': 'Dobradeira Manual' };
const ETQ_MESES = ['JANEIRO', 'FEVEREIRO', 'MARÇO', 'ABRIL', 'MAIO', 'JUNHO', 'JULHO', 'AGOSTO', 'SETEMBRO', 'OUTUBRO', 'NOVEMBRO', 'DEZEMBRO'];
const ETQ_BITOLAS = ['4,20 mm', '5,00 mm', '6,30 mm', '8,00 mm', '10,00 mm', '12,50 mm', '16,00 mm', '20,00 mm', '25,00 mm', '32,00 mm'];

function etqBitolaNum_(g) { return parseFloat(String(g || '').replace(',', '.')) || 0; }

function etqAnoVazio_() {
  return ETQ_MESES.map(name => {
    const backlog = {}, down = {};
    ETQ_BITOLAS.forEach(g => { backlog[g] = 0; });
    Object.keys(ETQ_MAQ_CATEGORIA).forEach(m => { down[m] = 0; });
    return { name: name, producedKg: 0, goalKg: 0, weeks: [0, 0, 0, 0, 0], backlog: backlog, downtimeHours: down,
      scrapLogs: [], deletedScrapIds: [],
      items: ETQ_BITOLAS.map(g => { const m = maquinaDaBitola_(g); return { id: m + '_' + g, machine: m, category: ETQ_MAQ_CATEGORIA[m], gauge: g, kg: 0 }; }) };
  });
}

// Igual a reconcileMonthConsistency (app.js): semanas acompanham o total das máquinas.
function etqReconciliarMes_(m, wIdx) {
  m.items.sort((a, b) => etqBitolaNum_(a.gauge) - etqBitolaNum_(b.gauge));
  const soma = arr => +arr.reduce((a, v) => a + Number(v || 0), 0).toFixed(3);
  const sumItems = soma(m.items.map(i => i.kg));
  if (m.weeksManual) { m.producedKg = soma(m.weeks); return; }
  let diff = +(sumItems - soma(m.weeks)).toFixed(3);
  if (Math.abs(diff) > 0.005) {
    if (sumItems === 0) m.weeks = [0, 0, 0, 0, 0];
    else {
      const prox = +(m.weeks[wIdx] + diff).toFixed(3);
      if (prox >= 0) m.weeks[wIdx] = prox;
      else {
        m.weeks[wIdx] = 0; diff = prox;
        for (let i = 4; i >= 0 && diff < -0.001; i--) {
          const take = Math.min(m.weeks[i], -diff);
          m.weeks[i] = +(m.weeks[i] - take).toFixed(3); diff = +(diff + take).toFixed(3);
        }
      }
    }
  }
  m.producedKg = sumItems;
}

// Igual a applyWeekDelta (app.js), para meses com fechamento semanal manual.
function etqDeltaSemana_(m, wIdx, delta) {
  const prox = +(Number(m.weeks[wIdx] || 0) + delta).toFixed(3);
  if (prox >= 0) { m.weeks[wIdx] = prox; return; }
  m.weeks[wIdx] = 0;
  let resto = -prox;
  for (let i = 4; i >= 0 && resto > 0.0005; i--) {
    const take = Math.min(m.weeks[i], resto);
    m.weeks[i] = +(m.weeks[i] - take).toFixed(3); resto = +(resto - take).toFixed(3);
  }
}

// movs: [{ em: Date, maquina, bitola, kg }] — kg negativo desfaz.
function etqLancarProducao_(sheet, movs, who) {
  movs = movs.filter(x => x.kg && x.maquina && ETQ_MAQ_CATEGORIA[x.maquina] && x.bitola);
  if (!movs.length) return 0;
  const db = readDb_(sheet);
  if (!db || !db.years) return 0;
  if (!Array.isArray(db.dailyLogs)) db.dailyLogs = [];
  const tz = Session.getScriptTimeZone();
  const grupos = {};
  movs.forEach(x => {
    const data = Utilities.formatDate(x.em, tz, 'yyyy-MM-dd');
    const k = data + '|' + x.maquina + '|' + x.bitola;
    const g = grupos[k] || (grupos[k] = { data: data, maquina: x.maquina, bitola: x.bitola, kg: 0, feixes: 0 });
    g.kg = +(g.kg + x.kg).toFixed(3);
    g.feixes += x.kg > 0 ? 1 : -1;
  });
  const hora = Utilities.formatDate(new Date(), tz, 'HH:mm');
  Object.keys(grupos).forEach(k => {
    const g = grupos[k];
    if (!g.kg) return;
    const [yr, mo, dia] = g.data.split('-').map(Number);
    const mIdx = mo - 1;
    const wIdx = dia <= 7 ? 0 : dia <= 14 ? 1 : dia <= 21 ? 2 : dia <= 28 ? 3 : 4;
    if (!db.years[yr]) db.years[yr] = etqAnoVazio_();
    const m = db.years[yr][mIdx];
    if (!Array.isArray(m.items)) m.items = [];
    if (!Array.isArray(m.weeks)) m.weeks = [0, 0, 0, 0, 0];
    while (m.weeks.length < 5) m.weeks.push(0);
    if (!m.backlog) m.backlog = {};
    let item = m.items.find(i => i.machine === g.maquina && i.gauge === g.bitola);
    if (!item) {
      item = { id: g.maquina + '_' + g.bitola, machine: g.maquina, category: ETQ_MAQ_CATEGORIA[g.maquina], gauge: g.bitola, kg: 0 };
      m.items.push(item);
    }
    const antes = Number(item.kg || 0);
    item.kg = Math.max(0, +(antes + g.kg).toFixed(3));
    const delta = +(item.kg - antes).toFixed(3);
    // Carteira: produção abate; produção desfeita devolve.
    const cart = Number(m.backlog[g.bitola] || 0);
    const novaCart = Math.max(0, +(cart - delta).toFixed(3));
    m.backlog[g.bitola] = novaCart;
    const abatido = +(cart - novaCart).toFixed(3);
    if (m.weeksManual) etqDeltaSemana_(m, wIdx, delta);
    etqReconciliarMes_(m, wIdx);

    // Histórico: soma no registro de bipagem do mesmo dia/máquina/bitola.
    const id = 'etq_' + g.data + '_' + g.maquina + '_' + g.bitola;
    let log = db.dailyLogs.find(l => l.id === id);
    if (!log) {
      log = { id: id, date: g.data, time: hora, operator: 'Bipagem de etiquetas', user: '', userName: who, shift: 'Bipagem',
        year: yr, monthIndex: mIdx, weekIndex: wIdx, monthName: ETQ_MESES[mIdx], machine: g.maquina, category: item.category,
        gauge: g.bitola, rawMode: 'add', kg: 0, prevKg: antes, prevWeekKg: 0, deductedBacklogKg: 0,
        downtimeHours: 0, downtimeReason: 'Sem Parada', wasCreatedNow: false, origem: 'etiquetas', feixes: 0 };
      db.dailyLogs.push(log);
    }
    log.kg = +(Number(log.kg || 0) + delta).toFixed(3);
    log.deductedBacklogKg = +(Number(log.deductedBacklogKg || 0) + abatido).toFixed(3);
    log.feixes = Math.max(0, Number(log.feixes || 0) + g.feixes);
    log.time = hora; log.userName = who;
    log.mode = '+ Bipagem de etiquetas (' + log.feixes + ' feixe' + (log.feixes === 1 ? '' : 's') + ')';
    if (log.kg <= 0 && log.feixes <= 0) db.dailyLogs = db.dailyLogs.filter(l => l !== log);
  });
  // Nova versão na nuvem: os PCs recarregam (e quem estava salvando reaplica por cima).
  db.updatedAt = Math.max(Date.now(), (Number(db.updatedAt) || 0) + 1);
  db.saveId = 'etq_' + db.updatedAt;
  writeDb_(sheet, db);
  return movs.length;
}

// Máquina pela bitola: até 5 mm ES02 · 6,3 e 8 EB10 · 10 e 12,5 EB12 · 16 20B · 20, 25 e 32 PT 32.
function maquinaDaBitola_(bitola) {
  const n = parseFloat(String(bitola || '').replace(',', '.'));
  if (!(n > 0)) return '';
  if (n <= 5.5) return 'ES02';
  if (n <= 9) return 'EB10';
  if (n <= 13) return 'EB12';
  if (n <= 18) return '20B';
  return 'PT 32';
}

// Desfaz bipagens feitas por engano: { ped, modo: 'prod'|'carga', seqs: [...] } ou { ped, modo, todas: true }.
// Carregamento desfeito também tira a baixa de produção que ele mesmo criou.
// Produção de feixe já carregado não é desfeita (desfaça o carregamento antes).
function etqDesfazer_(p, who, dbSheet) {
  const ped = String(p.ped || '').replace(/\D/g, '');
  if (!ped) return { status: 'error', message: 'Informe o pedido.' };
  const modo = p.modo === 'carga' ? 'carga' : 'prod';
  const seqs = Array.isArray(p.seqs) ? p.seqs.map(s => String(s).replace(/\D/g, '')).filter(Boolean) : [];
  if (!p.todas && !seqs.length) return { status: 'error', message: 'Informe qual etiqueta desfazer.' };
  const sh = etqSheet_();
  const rows = etqRows_(sh);
  const antes = etqResumo_(rows);
  let desfeitas = 0, bloqueadas = 0;
  const movs = [];
  const tirarBaixa = r => {
    const kg = Number(r[ETQ_COL.kgLancado]) || 0;
    const maq = String(r[ETQ_COL.maquina] || '');
    if (kg > 0 && maq) movs.push({ em: new Date(etqMs_(r[ETQ_COL.produzidoEm]) || Date.now()), maquina: maq, bitola: String(r[ETQ_COL.bitola]), kg: -kg });
    r[ETQ_COL.produzidoEm] = ''; r[ETQ_COL.produzidoPor] = ''; r[ETQ_COL.maquina] = ''; r[ETQ_COL.kgLancado] = '';
  };
  rows.forEach(r => {
    if (String(r[ETQ_COL.pedido]) !== ped) return;
    if (!p.todas && seqs.indexOf(String(r[ETQ_COL.seq])) < 0) return;
    if (modo === 'carga') {
      if (!r[ETQ_COL.carregadoEm]) return;
      r[ETQ_COL.carregadoEm] = ''; r[ETQ_COL.carregadoPor] = ''; r[ETQ_COL.carga] = '';
      if (/\(no carregamento\)$/.test(String(r[ETQ_COL.produzidoPor]))) tirarBaixa(r);
    } else {
      if (!r[ETQ_COL.produzidoEm]) return;
      if (r[ETQ_COL.carregadoEm]) { bloqueadas++; return; }
      tirarBaixa(r);
    }
    desfeitas++;
  });
  if (desfeitas) sh.getRange(2, 1, rows.length, ETQ_HEADERS.length).setValues(rows);
  if (movs.length && dbSheet) {
    try { etqLancarProducao_(dbSheet, movs, who); } catch (e) { console.error('produção desfeita', e); }
  }

  // Pedido que estava completo e deixou de estar → desmarca o item no Trello.
  const depois = etqResumo_(rows);
  const a = antes[ped], d = depois[ped];
  if (desfeitas && a && d && d.cardId) {
    const itens = [];
    if (a.prod === a.total && d.prod < d.total) itens.push(ITEM_CORTADO);
    if (a.carga === a.total && d.carga < d.total) itens.push(ITEM_CARREGADO);
    if (itens.length) {
      try {
        const card = cartaoDoQuadro_(d.cardId);
        const reqs = [];
        (card.checklists || []).forEach(cl => (cl.checkItems || []).forEach(it => {
          if (itens.indexOf(it.name) >= 0 && it.state === 'complete') reqs.push(trelloReq_('put', '/cards/' + d.cardId + '/checkItem/' + it.id, { state: 'incomplete' }));
        }));
        reqs.push(reqComentario_(d.cardId, '"' + itens.join('" e "') + '" desmarcado' + (itens.length > 1 ? 's' : '') + ': ' + who + ' desfez bipagens das etiquetas (Dashboard Grande Aço).'));
        trelloAll_(reqs);
        limparCachePedidos_();
      } catch (e) { /* vale mesmo se o Trello falhar */ }
    }
  }
  return { status: 'ok', desfeitas: desfeitas, bloqueadas: bloqueadas, resumo: d || null };
}

// Cadastra (ou atualiza) as etiquetas de um PDF. Não apaga baixas já feitas.
function etqRegistrar_(p, who) {
  const labels = Array.isArray(p.labels) ? p.labels.slice(0, ETQ_MAX_REGISTRO) : [];
  if (!labels.length) return { status: 'error', message: 'Nenhuma etiqueta encontrada no PDF.' };
  const cardId = isTrelloId_(p.cardId) ? p.cardId : '';
  const cartao = String(p.cardName || '').slice(0, 120);
  const sh = etqSheet_();
  const rows = etqRows_(sh);
  const index = {};
  rows.forEach((r, i) => { index[String(r[ETQ_COL.chave])] = i; });
  const agora = new Date();
  const novas = [];
  let atualizadas = 0;
  labels.forEach(l => {
    const key = etqKey_(l.ped, l.seq);
    if (key.length < 3 || key[0] === '|' || key.slice(-1) === '|') return;
    const vals = [key, String(l.ped).replace(/\D/g, ''), String(l.seq).replace(/\D/g, ''), String(l.os || '').slice(0, 10),
      String(l.bitola || '').slice(0, 12), Number(l.peso) || 0, String(l.qtde || '').slice(0, 12), String(l.desc || '').slice(0, 120),
      cardId, cartao, agora, who];
    const extra = r => {
      r[ETQ_COL.desenho] = /^[a-z0-9]{4,20}$/.test(String(l.desenho || '')) ? String(l.desenho) : '';
      r[ETQ_COL.pos] = String(l.pos || '').slice(0, 12); r[ETQ_COL.aco] = String(l.aco || '').slice(0, 12);
      r[ETQ_COL.comp] = String(l.comp || '').slice(0, 12); r[ETQ_COL.local] = String(l.local || '').slice(0, 40);
    };
    if (key in index) {
      const r = rows[index[key]];
      for (let c = 0; c < vals.length; c++) r[c] = vals[c];
      extra(r);
      atualizadas++;
    } else {
      index[key] = -1;
      while (vals.length < ETQ_HEADERS.length) vals.push('');
      extra(vals);
      novas.push(vals);
    }
  });
  // O PDF impresso por último vale: etiquetas deste pedido/cartão que não estão nele
  // (de um PDF trocado) saem do cadastro. As que já foram bipadas ficam.
  const doPdf = {}, peds = {};
  labels.forEach(l => { doPdf[etqKey_(l.ped, l.seq)] = true; peds[String(l.ped).replace(/\D/g, '')] = true; });
  let removidas = 0, mantidas = 0;
  const ficam = rows.filter(r => {
    const mesmo = (cardId && String(r[ETQ_COL.cardId]) === cardId) || peds[String(r[ETQ_COL.pedido])];
    if (!mesmo || doPdf[String(r[ETQ_COL.chave])]) return true;
    if (r[ETQ_COL.produzidoEm] || r[ETQ_COL.carregadoEm]) { mantidas++; return true; }
    removidas++;
    return false;
  });
  const todas = ficam.concat(novas);
  if (removidas || atualizadas || novas.length) {
    if (todas.length) sh.getRange(2, 1, todas.length, ETQ_HEADERS.length).setValues(todas);
    const sobra = rows.length - todas.length;
    if (sobra > 0) sh.getRange(2 + todas.length, 1, sobra, ETQ_HEADERS.length).clearContent();
  }
  let desenhosNovos = 0;
  try { desenhosNovos = etqGuardarDesenhos_(p.desenhos); } catch (e) { console.warn('Desenhos', e); }
  return { status: 'ok', novas: novas.length, atualizadas: atualizadas, removidas: removidas, mantidasBipadas: mantidas, desenhos: desenhosNovos };
}

// Aplica um lote de bipagens. Cada bipagem: { id, ped, seq, modo: 'prod'|'carga', maquina, carga, em }
function etqBipar_(p, who, dbSheet) {
  const bipes = Array.isArray(p.bipes) ? p.bipes.slice(0, ETQ_MAX_BIPES) : [];
  const sh = etqSheet_();
  const rows = etqRows_(sh);
  const index = {};
  rows.forEach((r, i) => { index[String(r[ETQ_COL.chave])] = i; });
  const antes = etqResumo_(rows);
  const results = [];
  const movs = [];   // produção nova → peso no mês
  let mudou = false;
  const baixar = (r, em, maq) => {
    r[ETQ_COL.maquina] = String(maq || '').slice(0, 20);
    const kg = Number(r[ETQ_COL.peso]) || 0;
    if (kg > 0 && maq && ETQ_MAQ_CATEGORIA[maq]) {
      movs.push({ em: em, maquina: maq, bitola: String(r[ETQ_COL.bitola]), kg: kg });
      r[ETQ_COL.kgLancado] = kg;
    }
  };
  bipes.forEach(b => {
    const i = index[etqKey_(b.ped, b.seq)];
    if (i === undefined) { results.push({ id: b.id, status: 'desconhecida' }); return; }
    const r = rows[i];
    const em = new Date(Number(b.em) > 0 && Number(b.em) <= Date.now() + 60000 ? Number(b.em) : Date.now());
    if (b.modo === 'carga') {
      if (r[ETQ_COL.carregadoEm]) {
        results.push({ id: b.id, status: 'duplicada', em: etqMs_(r[ETQ_COL.carregadoEm]), por: String(r[ETQ_COL.carregadoPor]) });
        return;
      }
      r[ETQ_COL.carregadoEm] = em; r[ETQ_COL.carregadoPor] = who; r[ETQ_COL.carga] = String(b.carga || '').slice(0, 30);
      if (!r[ETQ_COL.produzidoEm]) { r[ETQ_COL.produzidoEm] = em; r[ETQ_COL.produzidoPor] = who + ' (no carregamento)'; baixar(r, em, maquinaDaBitola_(r[ETQ_COL.bitola])); }
    } else {
      if (r[ETQ_COL.produzidoEm]) {
        results.push({ id: b.id, status: 'duplicada', em: etqMs_(r[ETQ_COL.produzidoEm]), por: String(r[ETQ_COL.produzidoPor]), maquina: String(r[ETQ_COL.maquina]) });
        return;
      }
      const maq = b.maquina && b.maquina !== 'auto' ? String(b.maquina) : maquinaDaBitola_(r[ETQ_COL.bitola]);
      r[ETQ_COL.produzidoEm] = em; r[ETQ_COL.produzidoPor] = who; baixar(r, em, maq);
    }
    mudou = true;
    results.push({ id: b.id, status: 'ok' });
  });
  if (mudou) sh.getRange(2, 1, rows.length, ETQ_HEADERS.length).setValues(rows);
  let lancadas = 0;
  if (movs.length && dbSheet) {
    try { lancadas = etqLancarProducao_(dbSheet, movs, who); } catch (e) { console.error('produção pela bipagem', e); }
  }

  // Pedido que acabou de fechar produção ou carregamento → marca o checklist no Trello.
  const depois = etqResumo_(rows);
  const marcar = [];
  Object.keys(depois).forEach(ped => {
    const a = antes[ped], d = depois[ped];
    if (!d.cardId || !a) return;
    if (d.prod === d.total && a.prod < a.total) marcar.push([d.cardId, ITEM_CORTADO]);
    if (d.carga === d.total && a.carga < a.total) marcar.push([d.cardId, ITEM_CARREGADO]);
  });
  if (marcar.length) {
    try {
      marcar.forEach(([cardId, item]) => {
        const card = cartaoDoQuadro_(cardId);
        const reqs = [];
        (card.checklists || []).forEach(cl => (cl.checkItems || []).forEach(it => {
          if (it.name === item && it.state !== 'complete') reqs.push(trelloReq_('put', '/cards/' + cardId + '/checkItem/' + it.id, { state: 'complete' }));
        }));
        reqs.push(reqComentario_(cardId, '"' + item + '" concluído pela bipagem das etiquetas (última por ' + who + ', Dashboard Grande Aço).'));
        trelloAll_(reqs);
      });
      limparCachePedidos_();
    } catch (e) { /* a bipagem vale mesmo se o Trello falhar */ }
  }

  const peds = {};
  bipes.forEach(b => { const k = String(b.ped || '').replace(/\D/g, ''); if (depois[k]) peds[k] = depois[k]; });
  return { status: 'ok', results: results, resumo: peds, lancadas: lancadas };
}
