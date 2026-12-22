'use strict';

/* =====================================================================
   BodyEvo — acompanhamento de bulking (PWA)
   ---------------------------------------------------------------------
   Estrutura do arquivo:
     1. Camada de dados  → só estas funções falam com o Supabase
     2. Fila de sincronização (offline-first)
     3. Estado e utilidades
     4. Telas (4a a 4l), sheets e pop-up
     5. Navegação, eventos globais e service worker
   As regras da planilha ficam em regras.js (objeto global R).
   ===================================================================== */

const R = (typeof REGRAS !== 'undefined') ? REGRAS : window.REGRAS;


/* =====================================================================
   1. CAMADA DE DADOS
   ---------------------------------------------------------------------
   Para trocar de banco, basta mexer nesta seção. Sem URL e chave, o app
   roda em "modo local": tudo fica só neste aparelho e não há login.
   ===================================================================== */

const SUPABASE_URL = 'https://icqwjsnirrxbgzojfjag.supabase.co';
const SUPABASE_KEY = 'sb_publishable_IScOrD6nNJzUTSDmrUk2_Q_wj728kfK';   // chave publishable, pública por natureza
const API_URL = 'https://rumo-api-cnp3.onrender.com';        // api/ (Garmin e push), ex.: 'https://rumo-api.onrender.com'
const VAPID_PUBLICA = 'BIEoDcQTzNEX-bOTGHb1kGu3EnT3JVJ7w--1lIIVDabhODo-MAxihrT6hvinLo6850dbxqc6wK03vKFjVj5FFAM';

const MODO_LOCAL = !SUPABASE_URL || !SUPABASE_KEY;
const ID_LOCAL = '00000000-0000-4000-8000-000000000000';

const sb = MODO_LOCAL ? null : window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true,
    flowType: 'pkce',          // o link do e-mail volta com ?code=, que não briga com o #hash das telas
    storageKey: 'rumo.auth',
  },
});

/* Chave de upsert de cada tabela: reenviar a mesma linha nunca duplica. */
const TABELAS = {
  settings:           { conflito: 'user_id', ordem: 'user_id' },
  kcal_targets:       { conflito: 'user_id,effective_from' },
  macro_goals:        { conflito: 'user_id,macro' },
  daily_logs:         { conflito: 'user_id,date' },
  foods:              { conflito: 'id' },
  meal_types:         { conflito: 'id' },
  meal_entries:       { conflito: 'id' },
  weekly_checkins:    { conflito: 'user_id,week_number' },
  push_subscriptions: { conflito: 'endpoint', soEnvio: true },
  // opcional: tabela criada depois (supabase/003_dietas.sql). Sem ela (ou sem as colunas novas),
  // fica só no aparelho. diets = planos (início, fim, objetivo, metas e refeições).
  diets:              { conflito: 'id', opcional: true },
  diet_days:          { conflito: 'user_id,date', opcional: true },   // troca de dieta: vale do dia em diante
};

/** A tabela ainda não existe no Supabase (PostgREST: PGRST205; Postgres: 42P01). */
function tabelaAusente(e) {
  return !!(e && (e.code === 'PGRST205' || e.code === '42P01'));
}

/** Coluna nova que o banco ainda não tem (PostgREST: PGRST204; Postgres: 42703). */
function colunaAusente(e) {
  return !!(e && (e.code === 'PGRST204' || e.code === '42703'));
}

/** Lê uma tabela inteira, em páginas de 1000 linhas. A RLS devolve só as do usuário. */
async function buscarTabela(tabela) {
  const TAM = 1000;
  const linhas = [];
  for (let de = 0; ; de += TAM) {
    const { data, error } = await sb.from(tabela).select('*')
      .order(TABELAS[tabela].ordem || 'id')
      .range(de, de + TAM - 1);
    if (error) throw error;
    linhas.push(...data);
    if (data.length < TAM) return linhas;
  }
}

/** Tudo do usuário. Uma tabela opcional que ainda não existe volta como null. */
async function buscarTudo() {
  const nomes = Object.keys(TABELAS).filter((t) => !TABELAS[t].soEnvio);
  const res = await Promise.all(nomes.map((t) => buscarTabela(t).catch((e) => {
    if (TABELAS[t].opcional && tabelaAusente(e)) return null;
    throw e;
  })));
  const dados = {};
  nomes.forEach((t, i) => { dados[t] = res[i]; });
  return dados;
}

/** Upsert de uma linha (reenvio é seguro). Em daily_logs vão só as colunas que o app controla. */
async function salvarLinha(tabela, linha) {
  const { error } = await sb.from(tabela).upsert(linha, { onConflict: TABELAS[tabela].conflito });
  if (error) throw error;
}

async function removerLinha(tabela, id) {
  const { error } = await sb.from(tabela).delete().eq('id', id);
  if (error) throw error;
}

async function tokenAtual() {
  if (MODO_LOCAL) return null;
  const { data } = await sb.auth.getSession();
  return data && data.session ? data.session.access_token : null;
}

/* Login por e-mail e senha. A conta nova recebe um e-mail de confirmação
   (Authentication › Sign In / Providers › Confirm email) e só entra depois de confirmar. */
async function entrarComSenha(email, senha) {
  const { data, error } = await sb.auth.signInWithPassword({ email, password: senha });
  if (error) throw error;
  return data.session;
}

/* O link do e-mail volta para esta mesma página (precisa estar nas Redirect URLs do Supabase). */
function urlDeVolta() { return location.origin + location.pathname; }

/** Cria a conta. Devolve a sessão só se o projeto não exigir confirmação de e-mail. */
async function cadastrar(email, senha) {
  const { data, error } = await sb.auth.signUp({ email, password: senha, options: { emailRedirectTo: urlDeVolta() } });
  if (error) throw error;
  return data.session;
}

async function reenviarConfirmacao(email) {
  const { error } = await sb.auth.resend({ type: 'signup', email, options: { emailRedirectTo: urlDeVolta() } });
  if (error) throw error;
}

/* Volta do link de confirmação. Com PKCE, a sessão só nasce no mesmo navegador do cadastro;
   aberto em outro (o Safari, quando o cadastro foi feito no app instalado), o e-mail fica
   confirmado mas sem sessão, e basta entrar com a senha. */
async function retornoDoEmail() {
  const busca = new URLSearchParams(location.search);
  const hash = new URLSearchParams(location.hash.replace(/^#/, ''));
  const erro = busca.get('error_code') || hash.get('error_code') || busca.get('error') || hash.get('error');
  const veioDoLink = busca.has('code') || !!erro;
  if (!veioDoLink) return null;
  let sessao = null;
  try { const { data } = await sb.auth.getSession(); sessao = data && data.session; } catch (e) { /* sem sessão */ }
  history.replaceState(history.state, '', location.pathname + (location.hash.includes('error') ? '' : location.hash));
  if (sessao) return null;
  return erro ? (/expired/.test(erro) ? 'expirado' : 'invalido') : 'confirmado';
}

async function sairDaConta() {
  if (!MODO_LOCAL) await sb.auth.signOut().catch(() => {});
}

/* Notificações: a inscrição deste aparelho (bodyevo_registrar_push passa o aparelho para a conta
   atual) e o envio de teste. Os lembretes saem do Supabase (supabase/004_push.sql). */
async function registrarPush(sub) {
  const j = sub.toJSON();
  const { error } = await sb.rpc('bodyevo_registrar_push', { p_endpoint: j.endpoint, p_p256dh: j.keys.p256dh, p_auth: j.keys.auth });
  if (error) throw error;
}

async function apagarPush(endpoint) {
  const { error } = await sb.from('push_subscriptions').delete().eq('endpoint', endpoint);
  if (error) throw error;
}

/** Pede uma notificação de verdade para os aparelhos da conta. Devolve quantos são. */
async function testarPush() {
  const { data, error } = await sb.rpc('bodyevo_testar_push');
  if (error) throw error;
  return data;
}

/** Chamada à api/ (Garmin). O app nunca depende dela: se falhar, o valor manual continua valendo. */
async function chamarApi(caminho, corpo) {
  const token = await tokenAtual();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 75000);   // hospedagem gratuita pode estar "acordando"
  try {
    const r = await fetch(API_URL.replace(/\/$/, '') + caminho, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(corpo || {}),
      signal: ctrl.signal,
    });
    if (!r.ok) {
      // A api/ manda o motivo em "detail" (ex.: chave do Garmin recusada → 422).
      const corpoErro = await r.json().catch(() => ({}));
      const e = new Error(typeof corpoErro.detail === 'string' ? corpoErro.detail : 'HTTP ' + r.status);
      e.status = r.status;
      throw e;
    }
    return await r.json().catch(() => ({}));
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- Bases de alimentos (só leitura) ---------- */

/* TACO 4ª ed. (NEPA/UNICAMP), por 100 g. Fica em dados/taco.json (gerado por ferramentas/gerar_taco.py)
   e o service worker guarda o arquivo para funcionar sem internet. Carrega só na primeira busca. */
let taco = null;
let tacoPromessa = null;
function carregarTaco() {
  if (taco) return Promise.resolve(taco);
  if (!tacoPromessa) {
    tacoPromessa = fetch('dados/taco.json')
      .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then((d) => {
        taco = d.itens.map(([nome, kcal, p, c, g]) => ({ nome, kcal, p, c, g, chave: R.normalizar(nome) }));
        return taco;
      })
      .catch((e) => { tacoPromessa = null; throw e; });
  }
  return tacoPromessa;
}

/* Open Food Facts: produto pelo código de barras (sem chave; precisa de internet).
   Devolve null se o produto não existe ou não tem as calorias por 100 g. */
async function buscarCodigoBarras(codigo) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const campos = 'product_name,product_name_pt,brands,nutriments';
    const r = await fetch(`https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(codigo)}.json?fields=${campos}`, { signal: ctrl.signal });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const d = await r.json();
    const p = d && d.status === 1 && d.product;
    const n = p && p.nutriments;
    const kcal = n && numOuNada(n['energy-kcal_100g']);
    if (!kcal) return null;
    const nome = String(p.product_name_pt || p.product_name || '').trim();
    const marca = String(p.brands || '').split(',')[0].trim();
    const comMarca = marca && !R.normalizar(nome).includes(R.normalizar(marca)) ? `${nome} (${marca})` : nome;
    return {
      nome: (comMarca || `Produto ${codigo}`).slice(0, 60),
      kcal, p: numOuNada(n.proteins_100g), c: numOuNada(n.carbohydrates_100g), g: numOuNada(n.fat_100g),
    };
  } finally {
    clearTimeout(timer);
  }
}

function numOuNada(v) {
  const x = typeof v === 'number' ? v : parseFloat(v);
  return Number.isFinite(x) && x >= 0 ? x : null;
}


/* =====================================================================
   2. FILA DE SINCRONIZAÇÃO (offline-first)
   A interface grava primeiro no cache local e enfileira o envio.
   sincronizar() envia a fila e depois baixa o que está no servidor.
   ===================================================================== */

const CHAVES = {
  cache: 'rumo.cache',
  fila: 'rumo.fila',
  usuario: 'rumo.usuario',
  push: 'rumo.push',
  soLocal: 'rumo.so_local',   // tabelas opcionais que ainda não existem no servidor: { diets: true }
};

const store = {
  ler(chave, padrao) {
    try {
      const v = localStorage.getItem(chave);
      return v == null ? padrao : JSON.parse(v);
    } catch (e) { return padrao; }
  },
  gravar(chave, valor) {
    try { localStorage.setItem(chave, JSON.stringify(valor)); }
    catch (e) { console.warn('Falha ao gravar no localStorage', e); }
  },
  apagar(chave) {
    try { localStorage.removeItem(chave); } catch (e) { /* sem armazenamento */ }
  },
};

function cacheVazio() {
  return {
    settings: null, kcal_targets: [], macro_goals: [], daily_logs: [],
    foods: [], meal_types: [], meal_entries: [], weekly_checkins: [], diets: [], diet_days: [],
  };
}

let usuario = store.ler(CHAVES.usuario, null);          // { id, email }
if (MODO_LOCAL && !usuario) usuario = { id: ID_LOCAL, email: null, local: true };
let cache = Object.assign(cacheVazio(), store.ler(CHAVES.cache, {}));
let fila = store.ler(CHAVES.fila, []);
let soLocal = store.ler(CHAVES.soLocal, {});
let sincronizando = false;
let erroSync = false;
let semSessao = false;
let retryTimer = null;
let revisaoFila = 0;     // muda a cada alteração da fila; detecta mudanças durante um download
let revisao = 0;         // muda a cada alteração do cache; invalida os cálculos guardados
let ultimoDownload = 0;
let baixando = false;

function gravarCache() { revisao++; store.gravar(CHAVES.cache, cache); }
function gravarFila() { revisaoFila++; store.gravar(CHAVES.fila, fila); atualizarSync(); }

function chaveFila(tabela, linha) {
  const c = TABELAS[tabela].conflito;
  return tabela + '|' + c.split(',').map((k) => linha[k]).join('|');
}

/** Tira o que o servidor controla. */
function paraEnvio(linha) {
  const l = { ...linha };
  delete l.updated_at;
  return l;
}

function enfileirarUpsert(tabela, linha) {
  if (MODO_LOCAL) return;
  const k = chaveFila(tabela, linha);
  // Junta com um envio da mesma linha ainda pendente (menos o que já está a caminho).
  const i = fila.findIndex((o, idx) => o.op === 'upsert' && o.k === k && !(sincronizando && idx === 0));
  if (i >= 0) fila[i].linha = { ...fila[i].linha, ...paraEnvio(linha) };
  else fila.push({ op: 'upsert', tabela, k, linha: paraEnvio(linha) });
  gravarFila();
}

function enfileirarDelete(tabela, id) {
  if (MODO_LOCAL) return;
  fila = fila.filter((o, idx) => !(o.op === 'upsert' && o.tabela === tabela && o.linha.id === id
    && !(sincronizando && idx === 0)));
  fila.push({ op: 'delete', tabela, id });
  gravarFila();
}

/* Erro de dado (classe 22) ou de restrição (23) nunca vai passar: descarta para não travar a
   fila. Os demais (rede, sessão, tabela faltando) ficam e são reenviados depois. */
function erroPermanente(e) {
  return !!(e && typeof e.code === 'string' && /^(22|23)/.test(e.code));
}

async function processarFila() {
  if (MODO_LOCAL || sincronizando) return;
  if (!navigator.onLine) { atualizarSync(); return; }
  if (!fila.length) { erroSync = false; atualizarSync(); return; }
  const token = await tokenAtual().catch(() => null);
  semSessao = !token;
  if (!token) { atualizarSync(); return; }

  sincronizando = true;
  atualizarSync();
  try {
    while (fila.length) {
      const op = fila[0];
      try {
        if (op.op === 'upsert') await salvarLinha(op.tabela, op.linha);
        else if (op.op === 'delete') await removerLinha(op.tabela, op.id);
      } catch (e) {
        if (TABELAS[op.tabela] && TABELAS[op.tabela].opcional && (tabelaAusente(e) || colunaAusente(e))) {
          // A linha continua no aparelho; sobe quando a tabela existir (baixarDoServidor).
          soLocal[op.tabela] = true;
          store.gravar(CHAVES.soLocal, soLocal);
        } else if (!erroPermanente(e)) throw e;
        else console.error('Operação descartada pelo servidor', op, e);
      }
      fila.shift();
      gravarFila();
    }
    erroSync = false;
  } catch (e) {
    console.warn('Sincronização falhou, tentando de novo em breve', e);
    erroSync = true;
    clearTimeout(retryTimer);
    // Em segundo plano não insiste: a volta do app já sincroniza (visibilitychange).
    if (!document.hidden) retryTimer = setTimeout(sincronizar, 15000);
  } finally {
    sincronizando = false;
    atualizarSync();
  }
}

/* Traz o servidor para este aparelho. Só roda com a fila vazia: com envios pendentes o
   servidor ainda não reflete o que foi feito aqui. Com a fila vazia, o servidor é a fonte
   da verdade (inclusive o que a api/ gravou do Garmin). */
async function baixarDoServidor({ forcar = false } = {}) {
  if (MODO_LOCAL || baixando || !navigator.onLine || fila.length) return;
  if (!forcar && Date.now() - ultimoDownload < 30000) return;
  const token = await tokenAtual().catch(() => null);
  if (!token) return;
  const rev = revisaoFila;
  let dados;
  baixando = true;
  try {
    dados = await buscarTudo();
  } catch (e) {
    console.warn('Não foi possível baixar os dados', e);
    return;
  } finally {
    baixando = false;
  }
  if (fila.length || rev !== revisaoFila) return;
  ultimoDownload = Date.now();

  if (!dados.settings.length) { primeiroAcesso(); return; }
  // Tabelas opcionais: sem a tabela, vale o que está no aparelho; quando ela aparece,
  // o que ficou só aqui sobe.
  const reenviar = [];
  Object.keys(TABELAS).filter((t) => TABELAS[t].opcional).forEach((t) => {
    if (dados[t] === null) { dados[t] = cache[t] || []; soLocal[t] = true; return; }
    if (!soLocal[t]) return;
    // O servidor ainda não guardava tudo (tabela ou coluna faltando): vale o que está aqui.
    const locais = new Map((cache[t] || []).map((l) => [l.id, l]));
    dados[t] = dados[t].filter((l) => !locais.has(l.id)).concat([...locais.values()]);
    locais.forEach((l) => reenviar.push([t, l]));
    delete soLocal[t];
  });
  store.gravar(CHAVES.soLocal, soLocal);
  cache = normalizarDados(dados);
  gravarCache();
  reenviar.forEach(([t, l]) => enfileirarUpsert(t, { ...l, user_id: usuario.id }));
  if (reenviar.length) processarFila();
  migrarPlanos();
  atualizarTelaComDados();
}

function normalizarDados(dados) {
  const c = cacheVazio();
  c.settings = { ...dados.settings[0] };
  ['summary_time', 'weigh_reminder_time'].forEach((k) => {
    if (c.settings[k]) c.settings[k] = String(c.settings[k]).slice(0, 5);
  });
  Object.keys(c).forEach((t) => { if (t !== 'settings' && dados[t]) c[t] = dados[t]; });
  c.meal_types.forEach((m) => { if (m.default_time) m.default_time = String(m.default_time).slice(0, 5); });
  return c;
}

/* Servidor vazio (primeiro login): aproveita o que este aparelho já tem ou cria os dados
   iniciais, e manda tudo pela fila. */
function primeiroAcesso() {
  if (!cache.settings) {
    cache = criarSemente(usuario.id);
  } else {
    Object.keys(cache).forEach((t) => {
      if (t === 'settings') cache.settings.user_id = usuario.id;
      else cache[t].forEach((l) => { l.user_id = usuario.id; });
    });
  }
  gravarCache();
  enfileirarTudo();
  processarFila();
  atualizarTelaComDados();
}

function enfileirarTudo() {
  Object.keys(TABELAS).forEach((t) => {
    if (TABELAS[t].soEnvio) return;
    if (t === 'settings') { if (cache.settings) enfileirarUpsert(t, cache.settings); return; }
    cache[t].forEach((l) => enfileirarUpsert(t, l));
  });
}

async function sincronizar(opcoes) {
  await processarFila();
  await baixarDoServidor(opcoes);
}

function atualizarSync() {
  const n = fila.length;
  let classe = '';
  let texto = 'Salvo';
  let aria = 'Tudo salvo';

  if (MODO_LOCAL) {
    classe = 'is-local'; texto = 'Neste aparelho'; aria = 'Modo local: os dados ficam só neste aparelho';
  } else if (!navigator.onLine) {
    classe = 'is-offline';
    texto = n ? `Offline · ${n}` : 'Offline';
    aria = n ? `Sem conexão. ${n} ${n === 1 ? 'alteração será enviada' : 'alterações serão enviadas'} depois.` : 'Sem conexão.';
  } else if (semSessao && n) {
    classe = 'is-erro'; texto = `Entrar · ${n}`; aria = 'Sessão expirada. Toque para entrar e enviar.';
  } else if (sincronizando) {
    classe = 'is-enviando'; texto = 'Sincronizando'; aria = 'Sincronizando';
  } else if (erroSync && n) {
    classe = 'is-erro'; texto = `Erro · ${n}`; aria = 'Erro ao enviar. Tentando de novo em instantes.';
  }

  document.querySelectorAll('.sync').forEach((el) => {
    el.className = 'sync num ' + classe;
    el.setAttribute('aria-label', aria);
    el.innerHTML = '<span class="ponto" aria-hidden="true"></span><span></span>';
    el.lastChild.textContent = texto;
  });
}

/* ---------- Gravações locais (cache + fila) ---------- */

function novoId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Insere ou atualiza uma linha inteira (tabelas que só o app altera). */
function gravarLinha(tabela, linha) {
  linha.user_id = usuario.id;
  let final;
  if (tabela === 'settings') {
    cache.settings = { ...cache.settings, ...linha };
    final = cache.settings;
  } else {
    const k = chaveFila(tabela, linha);
    const lista = cache[tabela];
    const i = lista.findIndex((l) => chaveFila(tabela, l) === k);
    if (i >= 0) lista[i] = { ...lista[i], ...linha }; else lista.push({ ...linha });
    final = i >= 0 ? lista[i] : lista[lista.length - 1];
  }
  gravarCache();
  enfileirarUpsert(tabela, final);
  return final;
}

function apagarLinha(tabela, id) {
  const lista = cache[tabela];
  const i = lista.findIndex((l) => l.id === id);
  if (i < 0) return null;
  const [linha] = lista.splice(i, 1);
  gravarCache();
  enfileirarDelete(tabela, id);
  return linha;
}

/** Registro do dia: envia só as colunas alteradas, para não apagar o que a api/ gravou. */
function salvarDia(data, campos) {
  let log = cache.daily_logs.find((l) => l.date === data);
  if (!log) {
    log = { id: novoId(), user_id: usuario.id, date: data, tags: [] };
    cache.daily_logs.push(log);
  }
  Object.assign(log, campos);
  gravarCache();
  enfileirarUpsert('daily_logs', { id: log.id, user_id: usuario.id, date: data, ...campos });
  processarFila();
  return log;
}

function salvarSettings(campos) {
  gravarLinha('settings', campos);
  processarFila();
}

/* ---------- Dados iniciais (seed) ---------- */

const SEMENTE_ALIMENTOS = [
  // nome, kcal, P, C, G (por 100 g), usos, unidade (g), rótulo da unidade, última vez (g)
  ['Arroz branco cozido', 128, 2.5, 28.1, 0.2, 41, null, null, 220],
  ['Aveia em flocos', 394, 13.9, 66.6, 8.5, 35, null, null, 50],
  ['Azeite de oliva', 884, 0, 0, 100, 44, 8, 'colher', 10],
  ['Banana prata', 98, 1.3, 26.0, 0.1, 52, null, null, 120],
  ['Batata-doce cozida', 77, 0.6, 18.4, 0.1, 22, null, null, 250],
  ['Brócolis cozido', 25, 2.1, 4.4, 0.5, 21, null, null, 80],
  ['Feijão carioca cozido', 76, 4.8, 13.6, 0.5, 30, null, null, 160],
  ['Iogurte natural', 51, 4.1, 1.9, 3.0, 15, 170, 'pote', 170],
  ['Mel', 309, 0, 84.0, 0, 24, null, null, 15],
  ['Ovo inteiro cozido', 146, 13.3, 0.6, 9.5, 40, 50, 'un', 150],
  ['Pão de forma integral', 253, 9.4, 49.9, 3.7, 31, 25, 'fatia', 75],
  ['Pasta de amendoim', 588, 25.1, 20.0, 50.4, 20, null, null, 20],
  ['Patinho grelhado', 219, 35.9, 0, 7.3, 18, null, null, 150],
  ['Peito de frango grelhado', 159, 32.0, 0, 2.5, 38, null, null, 150],
  ['Queijo minas frescal', 264, 17.4, 3.2, 20.2, 19, null, null, 30],
  ['Whey protein', 400, 80, 8, 6, 39, 30, 'scoop', 30],
];

function criarSemente(uid) {
  const inicio = '2026-10-28';
  const refeicoes = [
    ['Café da manhã', '07:00', true], ['Lanche da manhã', '10:00', false], ['Almoço', '12:30', true],
    ['Lanche pré-treino', '16:30', true], ['Pós-treino', '18:30', false], ['Jantar', '19:00', true],
    ['Ceia', '22:00', true],
  ];
  return {
    settings: {
      user_id: uid, display_name: 'Rafael', start_date: inicio, start_weight_kg: 74.0, target_weight_kg: 80.0,
      gain_min_kg: 0.10, gain_ideal_kg: 0.25, gain_max_kg: 0.40, kcal_adjust: 175, skinfold_limit_mm: 1.0,
      surplus_band_min: 200, surplus_band_max: 300, summary_time: '22:00', weigh_reminder_time: '08:00',
      manual_burn_fallback: true, remind_weigh: true, remind_checkin: true, remind_summary: true, remind_meals: true,
      timezone: 'America/Sao_Paulo',
    },
    kcal_targets: [{ id: novoId(), user_id: uid, effective_from: inicio, kcal: 2900, reason: 'Plano inicial' }],
    macro_goals: [
      { id: novoId(), user_id: uid, macro: 'protein', target_g: 166, rule: 'min', low_g: null, high_g: null },
      { id: novoId(), user_id: uid, macro: 'carb', target_g: 400, rule: 'range', low_g: 360, high_g: 440 },
      { id: novoId(), user_id: uid, macro: 'fat', target_g: 90, rule: 'max', low_g: null, high_g: 100 },
    ],
    meal_types: refeicoes.map(([name, default_time, active], i) => ({
      id: novoId(), user_id: uid, name, default_time, active, sort: i + 1,
    })),
    foods: SEMENTE_ALIMENTOS.map(([name, k, p, c, g, uso, un, unLabel, ultima]) => ({
      id: novoId(), user_id: uid, name, kcal_100g: k, protein_100g: p, carb_100g: c, fat_100g: g,
      label_basis: '100g', portion_g: null, unit_g: un, unit_label: unLabel,
      last_grams: ultima, use_count: uso, archived: false,
    })),
    daily_logs: [], meal_entries: [], weekly_checkins: [], diets: [], diet_days: [],
  };
}


/* =====================================================================
   3. ESTADO E UTILIDADES
   ===================================================================== */

const estado = {
  tela: 'hoje',
  data: R.hojeSP(),     // dia escolhido no Hoje (tira dos últimos 7 dias)
  refeicao: null,       // { mealId, data } — tela Refeição
  planoAba: 0,          // aba Plano: 0 Planos · 1 Semana
  semana: null,         // semana escolhida no Resumo da semana
  evoPeriodo: 1,        // PERIODOS: 0 7 dias · 1 30 dias · 2 90 dias · 3 tudo
  alimentos: { busca: '', ordem: 0 },
  alimento: null,       // rascunho do formulário Novo/Editar alimento
  metas: null,          // rascunho das metas de macros
  checkin: null,        // rascunho do check-in
  add: null,            // sheet Adicionar alimento
  peso: null,           // sheet Peso e gasto
  editor: null,         // sheet genérico de Ajustes
  login: { modo: 'entrar', email: '', erro: '', aviso: '', enviando: false },
  resumoData: null,
  giro: 0,              // ângulo do ícone "Atualizar"
};

const $ = (sel, raiz = document) => raiz.querySelector(sel);
const $$ = (sel, raiz = document) => [...raiz.querySelectorAll(sel)];

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ---------- Números em pt-BR ---------- */

const NF = {};
function nf(min, max) {
  const k = min + '-' + max;
  return NF[k] || (NF[k] = new Intl.NumberFormat('pt-BR', { minimumFractionDigits: min, maximumFractionDigits: max }));
}
const fmt = {
  int: (n) => nf(0, 0).format(Math.round(n) + 0),
  d1: (n) => nf(1, 1).format(n),
  d2: (n) => nf(2, 2).format(n),
  ate1: (n) => nf(0, 1).format(n),
  ate2: (n) => nf(0, 2).format(n),
};
/** Sinal tipográfico: +0,1 · −0,1 · ±0,0 */
function sinal(n, f = fmt.int, eps = 0.0001) {
  if (n === null || n === undefined || Number.isNaN(n)) return '–';
  return (n > eps ? '+' : n < -eps ? '−' : '±') + f(Math.abs(n));
}
const num = (x) => R.numOuNulo(x);
const limparNum = (t, max = 6) => String(t).replace(/[^0-9,.]/g, '').slice(0, max);

/* ---------- Busca na TACO ---------- */

/** Itens da TACO que contêm todas as palavras da busca ("arroz cozido" acha "Arroz, tipo 1, cozido").
    Primeiro os que começam pela busca, depois os que começam pela primeira palavra; dentro de cada grupo, A–Z. */
function buscarNaTaco(busca, limite = 8) {
  if (!taco) return [];
  const q = R.normalizar(busca);
  const palavras = q.split(/[\s,]+/).filter(Boolean);
  if (!palavras.length) return [];
  const nota = (t) => (t.chave.startsWith(q) ? 0 : t.chave.startsWith(palavras[0]) ? 1 : 2);
  return taco.filter((t) => palavras.every((p) => t.chave.includes(p)))
    .sort((a, b) => nota(a) - nota(b) || a.nome.localeCompare(b.nome, 'pt-BR'))
    .slice(0, limite);
}

/** O nome contém todas as palavras da busca (já normalizada)? */
function casaBusca(nome, q) {
  const n = R.normalizar(nome);
  return q.split(/[\s,]+/).filter(Boolean).every((p) => n.includes(p));
}

/** Alimento ativo com o mesmo nome (evita duplicar quem já foi copiado da TACO ou do código de barras). */
function alimentoComNome(nome) {
  const k = R.normalizar(nome);
  return cache.foods.find((f) => !f.archived && R.normalizar(f.name) === k) || null;
}

/** Copia um item (TACO ou código de barras) para "Meus alimentos" e devolve a linha. */
function criarAlimentoDe(base) {
  const linha = {
    id: novoId(), name: base.nome.slice(0, 60),
    kcal_100g: base.kcal, protein_100g: base.p, carb_100g: base.c, fat_100g: base.g,
    label_basis: '100g', portion_g: null, unit_g: null, unit_label: null,
    last_grams: null, use_count: 0, archived: false,
  };
  gravarLinha('foods', linha);
  processarFila();
  return derivados().alimentos.get(linha.id) || linha;
}

/** Texto curto por 100 g de um item da TACO. */
function tacoTexto(t) {
  const v = (x) => fmt.ate1(x || 0);
  return `${fmt.int(t.kcal)} kcal · P ${v(t.p)} · C ${v(t.c)} · G ${v(t.g)}`;
}
const arred = (n, casas = 1) => Math.round(n * 10 ** casas) / 10 ** casas;
/** Valor para um campo de texto: 30 → '30', 2.4 → '2,4'. */
const paraCampo = (n, max = 1) => (n === null || n === undefined || n === '' ? '' : nf(0, max).format(n).replace(/\./g, ''));

/* ---------- Datas em pt-BR ---------- */

const DIAS = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
const DIAS_CURTOS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
const DIAS_PLURAL = ['domingos', 'segundas', 'terças', 'quartas', 'quintas', 'sextas', 'sábados'];
const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const MESES_CURTOS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

function partesData(iso) {
  const [a, m, d] = iso.split('-').map(Number);
  return { a, m, d, dow: R.diaDaSemana(iso) };
}
/** "Quarta, 9 de dezembro" */
function dataLonga(iso) { const p = partesData(iso); return `${DIAS[p.dow]}, ${p.d} de ${MESES[p.m - 1]}`; }
/** "Quarta, 9 dez" */
function dataMedia(iso) { const p = partesData(iso); return `${DIAS[p.dow]}, ${p.d} ${MESES_CURTOS[p.m - 1]}`; }
/** "9 dez" */
function diaMes(iso) { const p = partesData(iso); return `${p.d} ${MESES_CURTOS[p.m - 1]}`; }
/** "4 – 10 nov" ou "25 nov – 1 dez" */
function intervalo(a, b) {
  const pa = partesData(a);
  const pb = partesData(b);
  if (pa.m === pb.m) return `${pa.d} – ${pb.d} ${MESES_CURTOS[pb.m - 1]}`;
  return `${diaMes(a)} – ${diaMes(b)}`;
}
/** "9 dez", com o ano quando não é o atual: "22 fev 2027" */
function dataCurta(iso) {
  if (!iso) return '—';
  const p = partesData(iso);
  return p.a === partesData(R.hojeSP()).a ? diaMes(iso) : `${diaMes(iso)} ${p.a}`;
}
/** Data no formato do Brasil: 28/10/2026 */
function dataBR(iso) { const p = partesData(iso); return `${String(p.d).padStart(2, '0')}/${String(p.m).padStart(2, '0')}/${p.a}`; }
/** Hora de um timestamp em São Paulo. */
function horaDe(ts) { return ts ? R.horaSP(new Date(ts)) : null; }

/* ---------- Toque e vibração ---------- */

/* navigator.vibrate não existe no Safari do iPhone. Lá, ligar um <input switch> pelo rótulo dá o
   toque tátil do sistema (iOS 17.4+): usa um interruptor que nunca aparece. */
const IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
function vibrar(ms = 10) {
  try {
    if (typeof navigator.vibrate === 'function') { navigator.vibrate(ms); return; }
    if (!IOS) return;
    const rotulo = document.createElement('label');
    rotulo.setAttribute('aria-hidden', 'true');
    rotulo.style.display = 'none';
    rotulo.innerHTML = '<input type="checkbox" switch>';
    document.head.appendChild(rotulo);
    rotulo.click();
    rotulo.remove();
  } catch (e) { /* sem suporte */ }
}

/* ---------- Ícones (SVG inline, traço de 1,9 px) ---------- */

const P = {
  mais: '<path d="M12 5v14M5 12h14"/>',
  menos: '<path d="M5 12h14"/>',
  voltar: '<path d="m15 5-7 7 7 7"/>',
  avancar: '<path d="m9 5 7 7-7 7"/>',
  fechar: '<path d="M6 6l12 12M18 6 6 18"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  fogo: '<path d="M12 3c.6 3 4.5 5 4.5 9.5a4.5 4.5 0 0 1-9 0c0-1.8.7-3.1 1.7-4.2.2 1.5 1.1 2.5 2.2 2.6-1.1-2.8-.3-5.6.6-7.9z"/>',
  alvo: '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4"/>',
  balanca: '<rect x="4" y="4" width="16" height="16" rx="4.5"/><path d="M8.3 10.2a5 5 0 0 1 7.4 0"/><path d="M12 10.4l1.5-2.1"/>',
  regua: '<path d="M3.5 15.5 15.5 3.5l5 5-12 12z"/><path d="M8 11l1.6 1.6M10.6 8.4l1.6 1.6M13.2 5.8l1.6 1.6"/>',
  lua: '<path d="M19.5 14.5A8 8 0 0 1 9.5 4.5a8 8 0 1 0 10 10z"/>',
  raio: '<path d="M13 3 5 13.5h6L10 21l8-10.5h-6z"/>',
  atualizar: '<path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 4v4h-4"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
  gota: '<path d="M12 3.5c3 3.6 5.5 6.6 5.5 10a5.5 5.5 0 0 1-11 0c0-3.4 2.5-6.4 5.5-10z"/>',
  evolucao: '<path d="M3.5 15.5 9 10l4 3.5 7-8"/><path d="M15.5 5.5H20V10"/><path d="M3.5 20h17"/>',
  relogio: '<circle cx="12" cy="12" r="6"/><path d="M9 3.5h6M9 20.5h6M12 9.5V12l1.5 1.5"/>',
  importar: '<path d="M12 15V4M7 9l5-5 5 5M5 20h14"/>',
  exportar: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
  lixo: '<path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/>',
  sair: '<path d="M14 5h4a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1h-4M10 16l-4-4 4-4M6 12h9"/>',
  sino: '<path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20.5h4"/>',
  cima: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  baixo: '<path d="M12 5v14M6 13l6 6 6-6"/>',
  espera: '<path d="M12 7v5l3 2M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z"/>',
  bandeira: '<path d="M6 21V4M6 4h11l-2 4 2 4H6"/>',
  exclamacao: '<path d="M12 6v8M12 18h.01"/>',
  atencao: '<path d="M12 7v6M12 17h.01"/>',
  busca: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/>',
  codigo: '<path d="M4 7V5h3M17 5h3v2M20 17v2h-3M7 19H4v-2M8 8v8M11 8v8M14 8v8M17 8v8"/>',
  prato: '<circle cx="12" cy="13" r="7.5"/><circle cx="12" cy="13" r="3.5"/><path d="M12 3v2"/>',
  lista: '<path d="M9 6h11M9 12h11M9 18h11"/><path d="m3.5 6 1.2 1.2L7 5M3.5 12l1.2 1.2L7 11M3.5 18l1.2 1.2L7 17"/>',
  trocar: '<path d="m8 9.5 4-4 4 4M8 14.5l4 4 4-4"/>',
  colar: '<rect x="5" y="5" width="14" height="16" rx="3"/><path d="M9 5V4.2A1.2 1.2 0 0 1 10.2 3h3.6A1.2 1.2 0 0 1 15 4.2V5M12 10v6M9.5 13.5 12 16l2.5-2.5"/>',
  copiar: '<rect x="8" y="8" width="12" height="12" rx="3"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
};
const PONTOS = '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5.5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="18.5" cy="12" r="1.8"/></svg>';

function ic(d, tam = 20, sw = 1.9, extra = '') {
  return `<svg class="ic" width="${tam}" height="${tam}" viewBox="0 0 24 24" stroke-width="${sw}" aria-hidden="true"${extra}>${d}</svg>`;
}

/* Ícones dos macros (bodyevo-macros.html): coxa de frango, trigo e gota de óleo. Coloridos,
   preenchidos, em viewBox 200; as cores vêm de --prot, --carb e --gord (classes .icm-*). */
const ICONE_MACRO = {
  prot: '<line class="icm-claro-l" x1="98" y1="102" x2="62" y2="138" stroke-width="16" stroke-linecap="round"/><circle class="icm-claro" cx="52" cy="136" r="12"/><circle class="icm-claro" cx="64" cy="148" r="12"/><ellipse class="icm-cor" cx="122" cy="80" rx="52" ry="44" transform="rotate(-40 122 80)"/><path class="icm-brilho" d="M104 62 C112 52 124 48 136 50" stroke-width="8" stroke-linecap="round" opacity="0.45"/>',
  carb: '<line class="icm-cor-l" x1="100" y1="172" x2="100" y2="60" stroke-width="8" stroke-linecap="round"/><ellipse class="icm-cor" cx="84" cy="74" rx="11" ry="19" transform="rotate(-35 84 74)"/><ellipse class="icm-cor" cx="116" cy="74" rx="11" ry="19" transform="rotate(35 116 74)"/><ellipse class="icm-cor" cx="84" cy="104" rx="11" ry="19" transform="rotate(-35 84 104)"/><ellipse class="icm-cor" cx="116" cy="104" rx="11" ry="19" transform="rotate(35 116 104)"/><ellipse class="icm-cor" cx="84" cy="134" rx="11" ry="19" transform="rotate(-35 84 134)"/><ellipse class="icm-cor" cx="116" cy="134" rx="11" ry="19" transform="rotate(35 116 134)"/><ellipse class="icm-cor" cx="100" cy="44" rx="10" ry="18"/>',
  gord: '<path class="icm-cor" d="M100 32 C120 68 148 96 148 128 C148 154 126 172 100 172 C74 172 52 154 52 128 C52 96 80 68 100 32 Z"/><path class="icm-brilho" d="M76 132 C76 118 82 108 90 100" stroke-width="9" stroke-linecap="round" opacity="0.5"/>',
};
function icMacro(k, tam = 14) {
  return `<svg class="icm icm-${k}" width="${tam}" height="${tam}" viewBox="0 0 200 200" aria-hidden="true">${ICONE_MACRO[k]}</svg>`;
}

/* ---------- Dados derivados (recalculados só quando o cache muda) ---------- */

let memo = { rev: -1 };

function derivados() {
  if (memo.rev === revisao) return memo;
  const pesos = {};
  const gasto = {};
  const logs = new Map();
  cache.daily_logs.forEach((l) => {
    logs.set(l.date, l);
    if (num(l.weight_kg) !== null) pesos[l.date] = num(l.weight_kg);
    if (num(l.kcal_burned) !== null) gasto[l.date] = num(l.kcal_burned);
  });
  const entradas = new Map();
  cache.meal_entries.forEach((e) => {
    if (!entradas.has(e.date)) entradas.set(e.date, []);
    entradas.get(e.date).push(e);
  });
  entradas.forEach((lista) => lista.sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || ''))));
  const kcal = {};
  const totais = new Map();
  entradas.forEach((lista, data) => {
    const t = R.somarItens(lista);
    totais.set(data, t);
    kcal[data] = t.kcal;
  });
  const medidas = {};
  const checkins = new Map();
  cache.weekly_checkins.forEach((c) => {
    checkins.set(c.week_number, c);
    medidas[c.week_number] = medidasDoCheckin(c);
  });
  const alimentos = new Map(cache.foods.map((f) => [f.id, f]));
  const refeicoes = new Map(cache.meal_types.map((m) => [m.id, m]));
  memo = { rev: revisao, pesos, gasto, kcal, logs, entradas, totais, medidas, checkins, alimentos, refeicoes };
  return memo;
}

const CAMPOS_FITA = {
  braco: 'arm_cm', ombros: 'shoulders_cm', peitoral: 'chest_cm', abdomen: 'abdomen_cm',
  coxa: 'thigh_cm', gluteos: 'glutes_cm', panturrilha: 'calf_cm',
};

function medidasDoCheckin(c) {
  const m = {};
  Object.entries(CAMPOS_FITA).forEach(([k, col]) => { m[k] = num(c[col]); });
  m.dobra = R.media([num(c.skinfold_1_mm), num(c.skinfold_2_mm), num(c.skinfold_3_mm)]);
  return m;
}

/* Objetivo de um plano (goals, jsonb, com os nomes das colunas de settings). O que o plano
   não define vem de settings, que guarda os valores do começo do acompanhamento. */
const CAMPOS_OBJETIVO = {
  pesoInicial: 'start_weight_kg', pesoAlvo: 'target_weight_kg',
  ganhoMin: 'gain_min_kg', ganhoIdeal: 'gain_ideal_kg', ganhoMax: 'gain_max_kg',
  ajusteKcal: 'kcal_adjust', limiteDobra: 'skinfold_limit_mm',
  saldoMin: 'surplus_band_min', saldoMax: 'surplus_band_max',
};

function objetivosDe(d) {
  const s = cache.settings || {};
  const g = (d && d.goals) || {};
  const o = {};
  Object.entries(CAMPOS_OBJETIVO).forEach(([k, col]) => { o[k] = num(g[col] !== undefined && g[col] !== null ? g[col] : s[col]); });
  return o;
}

/**
 * Configuração das regras. O objetivo (alvo, ritmo, dobra, ajuste, saldo) é o do plano de hoje.
 * O início e o peso inicial continuam os do acompanhamento: as semanas e o check-in
 * (weekly_checkins.week_number) contam a partir dele.
 */
function cfg() {
  const s = cache.settings;
  const o = objetivosDe(dietaAtiva());
  return { ...o, inicio: s.start_date, pesoInicial: num(s.start_weight_kg) };
}

const logDo = (data) => derivados().logs.get(data) || null;
const entradasDo = (data) => derivados().entradas.get(data) || [];
const totaisDo = (data) => derivados().totais.get(data) || { kcal: 0, p: 0, c: 0, g: 0 };
const semanaAtual = () => Math.max(1, R.semana(R.hojeSP(), cfg().inicio));

/** Meta de calorias do dia: a da dieta daquele dia; sem dieta, o histórico de kcal_targets. */
function metaKcalEm(iso) {
  const d = dietaDoDia(iso);
  if (d && num(d.kcal)) return num(d.kcal);
  const m = R.metaVigente(cache.kcal_targets, iso);
  if (m) return num(m.kcal);
  const ord = [...cache.kcal_targets].sort((a, b) => a.effective_from.localeCompare(b.effective_from));
  return ord.length ? num(ord[0].kcal) : 2900;
}

/** Metas de macros do dia: as da dieta daquele dia (ou as gerais, sem dieta). */
function metasMacro(iso = R.hojeSP()) {
  const d = dietaDoDia(iso);
  return metasDe(d);
}
function metasDe(d) {
  if (d && d.macros && d.macros.protein) return d.macros;
  const m = {};
  cache.macro_goals.forEach((g) => { m[g.macro] = g; });
  return m;
}

function semanas() {
  const d = derivados();
  const hoje = R.hojeSP();
  if (d.semanas && d.semanasHoje === hoje) return d.semanas;
  d.semanas = R.calcularSemanas(cfg(), { pesos: d.pesos, kcal: d.kcal, gasto: d.gasto, medidas: d.medidas, meta: metaKcalEm }, semanaAtual());
  d.semanasHoje = hoje;
  return d.semanas;
}

/** Status mais recente (a semana em curso ainda não tem ritmo próprio). */
function statusRecente(ate) {
  const s = semanas();
  for (let i = Math.min(ate, s.length) - 1; i >= 0; i--) if (s[i].status) return s[i].status;
  return null;
}

function pesoReferencia() {
  const d = derivados();
  const hoje = R.hojeSP();
  const m = R.mediaPeso7(d.pesos, hoje);
  if (m !== null) return m;
  const ant = R.pesoAnterior(d.pesos, R.somarDias(hoje, 1));
  return ant ? ant.peso : cfg().pesoInicial;
}

/* ---------- Refeições ---------- */

const CURTOS = {
  'café da manhã': 'Café', 'lanche da manhã': 'Lanche m.', 'lanche pré-treino': 'Lanche',
  'pós-treino': 'Pós', 'lanche da tarde': 'Lanche t.',
};
function curto(nome) {
  const k = String(nome || '').toLowerCase();
  if (CURTOS[k]) return CURTOS[k];
  const p = String(nome || '').split(/\s+/)[0];
  return p.length > 8 ? p.slice(0, 7) + '.' : p;
}
/** "ao almoço", "à ceia" */
function artigo(nome) {
  const w = R.normalizar(nome).split(/[\s-]+/)[0];
  return /a$/.test(w) ? 'à' : 'ao';
}
const minuscula = (s) => (s ? s.charAt(0).toLowerCase() + s.slice(1) : s);

const OUTROS = 'outros';   // itens sem refeição (importados da planilha)

/** Refeições do dia: as da dieta do dia (sem dieta, as ligadas) e as outras que tiverem itens naquele dia. */
function refeicoesDoDia(data) {
  const itens = entradasDo(data);
  const comItens = new Set(itens.map((e) => e.meal_type_id || OUTROS));
  const d = dietaDoDia(data);
  const naDieta = d ? new Set(refeicoesNaDieta(d).map((m) => m.id)) : null;
  const lista = cache.meal_types
    .filter((m) => (naDieta ? naDieta.has(m.id) : m.active) || comItens.has(m.id))
    .sort((a, b) => (a.sort - b.sort) || String(a.default_time).localeCompare(String(b.default_time)));
  if (comItens.has(OUTROS) || itens.some((e) => e.meal_type_id && !derivados().refeicoes.has(e.meal_type_id))) {
    lista.push({ id: OUTROS, name: 'Outros', default_time: null, active: false });
  }
  return lista;
}

function itensDaRefeicao(data, mealId) {
  const conhecidas = derivados().refeicoes;
  return entradasDo(data).filter((e) => (mealId === OUTROS
    ? !e.meal_type_id || !conhecidas.has(e.meal_type_id)
    : e.meal_type_id === mealId));
}

/** Refeição do horário atual: a última cujo horário já passou. */
function refeicaoAgora(lista) {
  const agora = R.minutos(R.horaSP());
  const comHora = lista.filter((m) => m.id !== OUTROS && m.default_time);
  let atual = comHora[0] || lista[0] || null;
  comHora.forEach((m) => { if (R.minutos(m.default_time) <= agora) atual = m; });
  return atual;
}

function nomeRefeicao(mealId) {
  if (mealId === OUTROS) return 'Outros';
  const m = derivados().refeicoes.get(mealId);
  return m ? m.name : 'Refeição';
}

/* ---------- Planos (dietas) ----------
   Um plano é um projeto com começo e fim (started_on → ends_on): objetivo (goals), meta de
   calorias, metas de macros e, por refeição, quais alimentos e quantos gramas (meals, jsonb).
   Só um plano vale por dia: os períodos não se sobrepõem. Sem datas, é rascunho.
   A refeição ainda vazia aparece "prevista" e abre com esses alimentos para confirmar. Só a
   confirmação grava em meal_entries, com os valores por 100 g do alimento naquele momento.
   Quando o plano acaba, o resultado (R.resumoPlano) fecha o período. */

const porHorario = (a, b) => String(a.default_time || '99').localeCompare(String(b.default_time || '99')) || (a.sort - b.sort);
const DURACAO_PADRAO = 84;   // 12 semanas

/** Plano de um dia: o que tem o dia no período (havendo dois, o que começou por último). */
function dietaDoDia(iso) {
  let melhor = null;
  cache.diets.forEach((d) => {
    if (!d.started_on || !d.ends_on || d.started_on > iso || d.ends_on < iso) return;
    if (!melhor || d.started_on > melhor.started_on) melhor = d;
  });
  return melhor;
}
function dietaAtiva() { return dietaDoDia(R.hojeSP()); }

/** rascunho (sem datas) · agendado · ativo · encerrado (passou do fim, ou terminou hoje e já fechou). */
function statusPlano(d, hoje = R.hojeSP()) {
  if (!d.started_on || !d.ends_on) return 'rascunho';
  if (d.ends_on < hoje || (d.closed_at && d.ends_on <= hoje)) return 'encerrado';
  if (d.started_on > hoje) return 'agendado';
  return 'ativo';
}

/** Plano em andamento hoje. */
function planoAtual() {
  const d = dietaAtiva();
  return d && statusPlano(d) === 'ativo' ? d : null;
}

/** Dia n de total do plano. */
function diaDoPlano(d, iso) {
  return { n: R.diasEntre(d.started_on, iso) + 1, total: R.diasEntre(d.started_on, d.ends_on) + 1 };
}

/** Planos que acabaram e ainda não tiveram o resultado aberto. */
function planosParaFechar() {
  const h = R.hojeSP();
  return cache.diets.filter((d) => d.ends_on && d.started_on && d.ends_on < h && !d.closed_at);
}

/** "Em andamento · até 22 fev" */
function subPlano(d) {
  const st = statusPlano(d);
  if (st === 'rascunho') return 'Rascunho · sem datas';
  if (st === 'agendado') return `Começa ${dataCurta(d.started_on)} · até ${dataCurta(d.ends_on)}`;
  if (st === 'encerrado') return `Encerrado · ${dataCurta(d.started_on)} – ${dataCurta(d.ends_on)}`;
  return `Em andamento · até ${dataCurta(d.ends_on)}`;
}

/**
 * Põe o plano no período [ini, fim]. Quem cruzar o período cede: o que começou antes termina
 * na véspera; o que começaria dentro dele volta a rascunho. Devolve quem cedeu e o desfazer.
 */
function definirPeriodo(d, ini, fim) {
  const antes = [];
  cache.diets.forEach((x) => {
    if (x.id === d.id || !x.started_on || !x.ends_on || x.ends_on < ini || x.started_on > fim) return;
    antes.push({ ...x });
    if (x.started_on < ini) gravarLinha('diets', { ...x, ends_on: R.somarDias(ini, -1), closed_at: null });
    else gravarLinha('diets', { ...x, started_on: null, ends_on: null, closed_at: null });
  });
  const atual = dietaPorId(d.id) || d;
  const cederam = antes.map((x) => x.name);
  antes.push({ ...atual });
  gravarLinha('diets', { ...atual, started_on: ini, ends_on: fim, closed_at: null, active: false });
  processarFila();
  return { cederam, desfazer: () => { antes.forEach((x) => gravarLinha('diets', x)); processarFila(); } };
}

/** Valida e grava o período, com aviso e desfazer. Devolve o erro (texto) ou null. */
function salvarPeriodo(d, ini, fim) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ini || '') || !/^\d{4}-\d{2}-\d{2}$/.test(fim || '')) return 'Escolha as datas.';
  if (fim < ini) return 'O fim precisa vir depois do início.';
  const { cederam, desfazer } = definirPeriodo(d, ini, fim);
  vibrar(12);
  const extra = cederam.length ? ` · ${cederam.join(', ')} ${cederam.length === 1 ? 'ajustado' : 'ajustados'}` : '';
  aviso(`${d.name}: ${dataCurta(ini)} – ${dataCurta(fim)}${extra}`, { acao: 'Desfazer', fn: () => { desfazer(); renderTelaAtual(); } });
  return null;
}

/**
 * As dietas da versão anterior viram planos: as trocas de diet_days (ou active + started_on, da
 * primeira versão) dão o início e o fim. Uma dieta que estava em uso ganha 12 semanas (ou vai
 * até hoje). Depois disso diet_days não é mais usado e sai do aparelho.
 */
function migrarPlanos() {
  if (!cache.settings) return;
  const trocas = [...(cache.diet_days || [])].sort((a, b) => a.date.localeCompare(b.date));
  const legado = cache.diets.some((d) => !d.ends_on && d.active);
  if (!trocas.length && !legado) return;
  const hoje = R.hojeSP();
  const seg = {};
  trocas.forEach((x, i) => {
    if (!x.diet_id) return;
    const fim = trocas[i + 1] ? R.somarDias(trocas[i + 1].date, -1) : null;
    const g = seg[x.diet_id] || (seg[x.diet_id] = { ini: x.date, fim: x.date, aberto: false });
    if (fim === null) g.aberto = true; else if (fim > g.fim) g.fim = fim;
  });
  cache.diets.forEach((d) => {
    if (d.ends_on) return;
    let g = seg[d.id];
    if (!g && d.active && !trocas.length) g = { ini: d.started_on && d.started_on <= hoje ? d.started_on : hoje, aberto: true };
    if (!g) { if (d.active) gravarLinha('diets', { ...d, active: false }); return; }
    const padrao = R.somarDias(g.ini, DURACAO_PADRAO - 1);
    const fim = g.aberto ? (padrao > hoje ? padrao : hoje) : g.fim;
    gravarLinha('diets', { ...d, started_on: g.ini, ends_on: fim, active: false });
  });
  trocas.forEach((x) => apagarLinha('diet_days', x.id));
  processarFila();
}

/** Refeições que fazem parte da dieta (com ou sem alimentos). */
function refeicoesNaDieta(d) {
  const ids = new Set((Array.isArray(d && d.meals) ? d.meals : []).map((m) => m.meal_type_id));
  return [...cache.meal_types].filter((m) => ids.has(m.id)).sort(porHorario);
}
function dietaPorId(id) { return cache.diets.find((d) => d.id === id) || null; }

/** Itens de uma refeição na dieta (lista crua: { id, food_id, food_name, grams }). Com `dia`, os
    daquele dia: a refeição do plano mudada só ali fica em meals[].days[dia] e o plano não muda. */
function itensDaDieta(d, mealId, dia = null) {
  const r = d && Array.isArray(d.meals) ? d.meals.find((m) => m.meal_type_id === mealId) : null;
  const doDia = dia && r && r.days && r.days[dia];
  if (Array.isArray(doDia)) return doDia;
  return r && Array.isArray(r.items) ? r.items : [];
}

/** Item da dieta com os valores por 100 g do alimento, no formato de meal_entries. */
function itemDietaComValores(it) {
  const f = it.food_id && derivados().alimentos.get(it.food_id);
  if (!f) return null;
  return {
    id: it.id, food_id: f.id, food_name: f.name, grams: num(it.grams) || 0,
    kcal_100g: num(f.kcal_100g), protein_100g: num(f.protein_100g), carb_100g: num(f.carb_100g), fat_100g: num(f.fat_100g),
  };
}
const itensDietaValores = (d, mealId, dia = null) => itensDaDieta(d, mealId, dia).map(itemDietaComValores).filter(Boolean);


function totaisDieta(d) {
  return R.somarItens(refeicoesNaDieta(d).flatMap((m) => itensDietaValores(d, m.id)));
}

/** Plano do dia para uma refeição: só com dieta em uso, no período dela e com a refeição ainda vazia. */
function planoDaRefeicao(data, mealId) {
  const d = dietaDoDia(data);
  if (!d || !mealId || mealId === OUTROS) return null;
  if (itensDaRefeicao(data, mealId).length) return null;
  const itens = itensDietaValores(d, mealId, data);
  return itens.length ? { dieta: d, itens } : null;
}

/** Grava a dieta (linha inteira) e envia. */
function salvarDieta(d, campos) {
  const linha = gravarLinha('diets', { ...d, ...campos });
  processarFila();
  return linha;
}

/** Muda campos do objetivo do plano (goals). */
function salvarObjetivo(d, campos) {
  return salvarDieta(d, { goals: { ...(d.goals || {}), ...campos } });
}

/** Troca os itens de uma refeição da dieta; refeições que ficam vazias saem do plano. */
function mudarItensDieta(dietaId, mealId, fn) {
  const d = dietaPorId(dietaId);
  if (!d) return null;
  const meals = (Array.isArray(d.meals) ? d.meals : []).map((m) => ({ ...m, items: (m.items || []).slice() }));
  let r = meals.find((m) => m.meal_type_id === mealId);
  if (!r) { r = { meal_type_id: mealId, items: [] }; meals.push(r); }
  r.items = fn(r.items);
  return salvarDieta(d, { meals });
}

/** Troca os itens da refeição do plano só num dia (itens = null volta ao plano). Devolve o desfazer. */
function mudarDiaDoPlano(dietaId, mealId, dia, itens) {
  const d = dietaPorId(dietaId);
  const r = d && (d.meals || []).find((m) => m.meal_type_id === mealId);
  if (!r) return () => {};
  const antes = (r.days && r.days[dia]) || null;
  const limite = R.somarDias(R.hojeSP(), -120);   // dias antigos saem para a linha não crescer sem fim
  const days = Object.fromEntries(Object.entries(r.days || {}).filter(([k]) => k !== dia && k >= limite));
  if (itens) days[dia] = itens;
  const { days: _, ...resto } = r;
  const novo = Object.keys(days).length ? { ...resto, days } : resto;
  salvarDieta(d, { meals: d.meals.map((m) => (m === r ? novo : m)) });
  return () => { mudarDiaDoPlano(dietaId, mealId, dia, antes); };
}

/** Apagou os alimentos da refeição: ela fica vazia nesse dia, em vez de voltar a mostrar o plano. */
function deixarVazia(data, mealId) {
  const plano = planoDaRefeicao(data, mealId);
  return plano ? mudarDiaDoPlano(plano.dieta.id, mealId, data, []) : () => {};
}

/** O plano original de uma refeição que foi mudada só nesse dia (null se não foi). */
function planoMudadoNoDia(data, mealId) {
  const d = dietaDoDia(data);
  const r = d && (d.meals || []).find((m) => m.meal_type_id === mealId);
  return r && r.days && Array.isArray(r.days[data]) && itensDietaValores(d, mealId).length ? d : null;
}

/** Último dia (até hoje) em que a refeição teve alimentos registrados. */
function ultimoDiaComRefeicao(mealId) {
  let ult = null;
  cache.meal_entries.forEach((e) => { if (e.meal_type_id === mealId && e.food_id && (!ult || e.date > ult)) ult = e.date; });
  return ult;
}
function ultimoDiaComRegistro() {
  let ult = null;
  cache.meal_entries.forEach((e) => { if (e.food_id && e.meal_type_id && (!ult || e.date > ult)) ult = e.date; });
  return ult;
}
const paraItemDieta = (e) => ({ id: novoId(), food_id: e.food_id, food_name: e.food_name, grams: arred(num(e.grams) || 0, 1) });

/**
 * Confirma a refeição prevista: grava os itens da dieta como comidos. O horário é o sugerido
 * da refeição; se ele ainda não chegou (comeu antes), agora. Devolve as linhas criadas.
 */
function confirmarPlano(data, mealId) {
  const plano = planoDaRefeicao(data, mealId);
  if (!plano) return [];
  const meal = derivados().refeicoes.get(mealId);
  let quando = Date.now();
  const hora = meal && meal.default_time ? meal.default_time : (data === R.hojeSP() ? null : '12:00');
  if (hora) quando = Math.min(quando, new Date(`${data}T${hora}:00-03:00`).getTime());   // São Paulo
  const novas = plano.itens.map((it, i) => ({
    id: novoId(), user_id: usuario.id, date: data, meal_type_id: mealId, food_id: it.food_id, food_name: it.food_name,
    grams: arred(it.grams, 1), kcal_100g: it.kcal_100g, protein_100g: it.protein_100g, carb_100g: it.carb_100g, fat_100g: it.fat_100g,
    created_at: new Date(quando + i * 1000).toISOString(),   // 1 s entre itens mantém a ordem da dieta
  }));
  cache.meal_entries.push(...novas);
  gravarCache();
  novas.forEach((e) => enfileirarUpsert('meal_entries', e));
  novas.forEach((e) => {
    const f = derivados().alimentos.get(e.food_id);
    if (f) gravarLinha('foods', { ...f, use_count: (num(f.use_count) || 0) + 1 });
  });
  processarFila();
  return novas;
}

function desfazerConfirmacao(novas) {
  novas.forEach((e) => apagarLinha('meal_entries', e.id));
  processarFila();
  renderTelaAtual();
}

/* ---------- Avisos (toast) ---------- */

let avisoTimer = null;
function aviso(texto, { acao = null, fn = null, duracao = 4500 } = {}) {
  const el = $('#aviso');
  el.firstChild.textContent = texto;
  const b = el.lastChild;
  b.hidden = !acao;
  b.textContent = acao || '';
  b.onclick = acao ? () => { esconderAviso(); fn(); } : null;
  el.classList.toggle('sem-abas', !ABAS.has(estado.tela) || !!sheetAtual);
  el.classList.add('is-aberto');
  clearTimeout(avisoTimer);
  avisoTimer = setTimeout(esconderAviso, duracao);
}
function esconderAviso() { $('#aviso').classList.remove('is-aberto'); }


/* =====================================================================
   4. TELAS
   Cada renderX() redesenha a tela a partir de cache e estado. Texto
   digitado pelo usuário sempre passa por esc().
   ===================================================================== */

/* ---------- Componentes reaproveitados ---------- */

/** Anel de progresso: pathLength 100, dashoffset = 100 − %. */
function anelHTML({ pct, tam = 104, r = 43, sw = 11, trilho = 'var(--kcal-trilho)', cor = 'var(--kcal)', rotulo, centro }) {
  const off = Math.max(0, 100 - Math.min(100, pct));
  const c = tam / 2;
  return `<div class="anel" role="img" aria-label="${esc(rotulo)}" style="width:${tam}px;height:${tam}px">
    <svg width="${tam}" height="${tam}" viewBox="0 0 ${tam} ${tam}" aria-hidden="true">
      <circle cx="${c}" cy="${c}" r="${r}" fill="none" style="stroke:${trilho}" stroke-width="${sw}"/>
      <circle class="anel-arco" cx="${c}" cy="${c}" r="${r}" fill="none" style="stroke:${cor}" stroke-width="${sw}" stroke-linecap="round"
        pathLength="100" stroke-dasharray="100" stroke-dashoffset="${off.toFixed(1)}" transform="rotate(-90 ${c} ${c})"/>
    </svg>
    <span class="anel-centro">${centro}</span>
  </div>`;
}

const MACROS = [
  { k: 'protein', nome: 'Proteína', curto: 'P', t: 'p', cor: 'var(--prot)', fill: 'bg-prot', chip: 'c-prot', f: 4 },
  { k: 'carb', nome: 'Carboidratos', curto: 'C', t: 'c', cor: 'var(--carb)', fill: 'bg-carb', chip: 'c-carb', f: 4 },
  { k: 'fat', nome: 'Gordura', curto: 'G', t: 'g', cor: 'var(--gord)', fill: 'bg-gord', chip: 'c-gord', f: 9 },
];

/* Escala da barra: a meta fica a 75–83% do trilho e o limite (se houver) também cabe. */
function escalaMacro(meta) {
  const alvo = num(meta.target_g) || 1;
  if (meta.rule === 'max') return (num(meta.high_g) || alvo) * 1.1;
  if (meta.rule === 'range') return Math.max(alvo * 1.2, (num(meta.high_g) || 0) * 1.05);
  return alvo / 0.755;
}

function chipMacro(m, meta, valor) {
  const st = R.statusMacro(meta, valor);
  const ok = (t) => `<span class="chip chip-icone c-ok">${ic(P.check, 12, 3)}${t}</span>`;
  if (meta.rule === 'min') return st.ok ? ok('mínimo batido') : `<span class="chip num ${m.chip}">faltam ${fmt.int(st.falta)} g</span>`;
  if (st.excesso > 0) return `<span class="chip num c-alerta">passou ${fmt.int(st.excesso)} g</span>`;
  if (meta.rule === 'range') return st.ok ? ok('na faixa') : `<span class="chip num ${m.chip}">faltam ${fmt.int(st.falta)} g</span>`;
  return st.falta > 0.5 ? `<span class="chip num ${m.chip}">faltam ${fmt.int(st.falta)} g</span>` : ok('na meta');
}

function barraMacroHTML(m, meta, valor) {
  const escala = escalaMacro(meta);
  const pos = (v) => Math.max(0, Math.min(100, (v / escala) * 100));
  const alvo = num(meta.target_g) || 0;
  const fill = `transform: translateX(${(pos(valor) - 100).toFixed(1)}%)`;
  const marca = `<span class="barra-marca" style="left:${pos(alvo).toFixed(1)}%"></span>`;
  let rot;
  if (meta.rule === 'range') rot = `${m.nome} ${fmt.int(valor)} gramas, meta ${fmt.int(alvo)}, faixa ${fmt.int(num(meta.low_g))} a ${fmt.int(num(meta.high_g))}`;
  else if (meta.rule === 'max') rot = `${m.nome} ${fmt.int(valor)} gramas, meta ${fmt.int(alvo)}, máximo ${fmt.int(num(meta.high_g))}`;
  else rot = `${m.nome} ${fmt.int(valor)} gramas, mínimo ${fmt.int(alvo)}`;

  if (meta.rule === 'max') {
    const lim = pos(num(meta.high_g) || alvo);
    return `<div class="barra gord" role="img" aria-label="${rot}">
      <span class="barra-zona zona-limite" style="left:${lim.toFixed(1)}%"></span>
      <div class="barra-fill ${m.fill}" style="position:absolute;left:0;top:0;${fill}"></div>${marca}</div>`;
  }
  const zona = meta.rule === 'range'
    ? `<span class="barra-zona zona-carb" style="left:${pos(num(meta.low_g)).toFixed(1)}%;width:${(pos(num(meta.high_g)) - pos(num(meta.low_g))).toFixed(1)}%"></span>` : '';
  return `<div class="barra" role="img" aria-label="${rot}">${zona}
    <div class="barra-clip"><div class="barra-fill ${m.fill}" style="${fill}"></div></div>${marca}</div>`;
}

function valorMacroHTML(meta, valor) {
  const alvo = fmt.int(num(meta.target_g) || 0);
  return `${fmt.int(valor)} <span>/ ${alvo} g</span>`;
}

function segmentadoHTML({ acao, opcoes, sel, rotulo, escuro = false }) {
  const n = opcoes.length;
  return `<div class="segmentado${escuro ? ' escuro' : ''}" role="group" aria-label="${esc(rotulo)}">
    <span class="seg-ind" aria-hidden="true" style="width: calc((100% - 6px) / ${n}); transform: translateX(${sel * 100}%)"></span>
    ${opcoes.map((o, i) => `<button type="button" class="seg-btn press" data-acao="${acao}" data-i="${i}" aria-pressed="${i === sel}">${esc(o)}</button>`).join('')}
  </div>`;
}

/* Interruptor: <input switch> nativo do Safari 17.4+ (dá a resposta tátil), com o visual do design. */
function chaveHTML(id, ligado, attrs = '') {
  return `<input type="checkbox" switch role="switch" class="chave" id="${id}" ${ligado ? 'checked' : ''} ${attrs}>`;
}

/** Move a seleção de um segmentado já na tela (o indicador desliza). */
function moverSegmentado(seg, i) {
  $('.seg-ind', seg).style.transform = `translateX(${i * 100}%)`;
  $$('.seg-btn', seg).forEach((b, k) => b.setAttribute('aria-pressed', String(k === i)));
}

function syncHTML() { return '<button type="button" class="sync num" data-acao="sync"></button>'; }

/* ---------- 4a. Entrar ---------- */

const MIN_SENHA = 6;   // mínimo padrão do Supabase Auth

function renderLogin() {
  const l = estado.login;
  const cadastro = l.modo === 'cadastro';
  const erro = l.erro ? `<p class="msg-erro" role="alert">${esc(l.erro)}</p>` : '';
  const aviso = l.aviso ? `<p class="msg-ok" role="status">${esc(l.aviso)}</p>` : '';
  let corpo;
  if (l.modo === 'enviado') {
    corpo = `
      <h2 class="login-sub">Confirme seu e-mail</h2>
      <p class="texto-14">Mandamos um link para <b>${esc(l.email)}</b>. Abra o e-mail, toque no link e depois volte aqui para entrar com sua senha.</p>
      <p class="msg-suave">Não chegou? Veja o spam ou a aba Promoções.</p>
      ${erro}${aviso}
      <button type="button" class="btn-principal press" data-acao="login-reenviar" ${l.enviando ? 'disabled' : ''}>${l.enviando ? 'Enviando…' : 'Reenviar e-mail'}</button>
      <button type="button" class="btn-texto press" data-acao="login-modo" data-modo="entrar">Já confirmei, entrar</button>`;
  } else {
    corpo = `
      <label class="rotulo" for="login-email">E-mail</label>
      <div class="campo-grande"><input id="login-email" type="email" inputmode="email" autocomplete="${cadastro ? 'email' : 'username'}"
        autocapitalize="off" enterkeyhint="next" required value="${esc(l.email)}" placeholder="voce@exemplo.com"></div>
      <label class="rotulo" for="login-senha">Senha</label>
      <div class="campo-grande"><input id="login-senha" type="password" autocomplete="${cadastro ? 'new-password' : 'current-password'}"
        autocapitalize="off" enterkeyhint="${cadastro ? 'next' : 'go'}" ${cadastro ? `minlength="${MIN_SENHA}" placeholder="Pelo menos ${MIN_SENHA} caracteres"` : ''} required></div>
      ${cadastro ? `
      <label class="rotulo" for="login-senha2">Repita a senha</label>
      <div class="campo-grande"><input id="login-senha2" type="password" autocomplete="new-password"
        autocapitalize="off" enterkeyhint="go" required></div>` : ''}
      ${erro}${aviso}
      <button type="submit" class="btn-principal press" ${l.enviando ? 'disabled' : ''}>${
        l.enviando ? (cadastro ? 'Criando…' : 'Entrando…') : (cadastro ? 'Criar conta' : 'Entrar')}</button>
      ${l.naoConfirmado && !cadastro ? '<button type="button" class="btn-texto press" data-acao="login-reenviar">Reenviar e-mail de confirmação</button>' : ''}`;
  }
  const troca = l.modo === 'enviado' ? ''
    : cadastro ? '<p class="msg-suave">Já tem conta? <button type="button" class="link-login press" data-acao="login-modo" data-modo="entrar">Entrar</button></p>'
    : '<p class="msg-suave">Ainda não tem conta? <button type="button" class="link-login press" data-acao="login-modo" data-modo="cadastro">Criar conta</button></p>';
  $('#login').innerHTML = `
    <div class="login-marca">
      <img src="icons/icon-192.png?v=3" alt="" width="72" height="72">
      <h1 id="login-h" class="titulo">BodyEvo</h1>
      <p>${cadastro ? 'Crie sua conta com e-mail e senha. Você vai receber um link para confirmar o e-mail.'
        : 'Bulking leve, um dia de cada vez. Entre com seu e-mail para guardar e sincronizar seus dados.'}</p>
    </div>
    <form class="cartao" data-form="login" novalidate>${corpo}</form>
    ${troca}
    <p class="msg-suave">O app continua funcionando sem internet depois do primeiro acesso.</p>`;
}

function trocarModoLogin(modo) {
  const l = estado.login;
  const campo = $('#login-email');
  if (campo) l.email = campo.value.trim().toLowerCase();
  Object.assign(l, { modo, erro: '', aviso: '', enviando: false, naoConfirmado: false });
  renderLogin();
  const foco = $(l.email ? '#login-senha' : '#login-email');
  if (foco) foco.focus();
}

function mensagemErroAuth(e) {
  const codigo = e && e.code;
  if (!navigator.onLine) return 'Sem conexão. Criar conta e o primeiro acesso precisam de internet.';
  if (codigo === 'email_not_confirmed') return 'E-mail ainda não confirmado. Abra o link que mandamos para você.';
  if (codigo === 'over_email_send_rate_limit') return 'Muitos e-mails enviados em pouco tempo. Espere alguns minutos e tente de novo.';
  if (codigo === 'over_request_rate_limit' || (e && e.status === 429)) return 'Muitas tentativas. Espere alguns minutos e tente de novo.';
  if (codigo === 'weak_password') return `Senha fraca. Use pelo menos ${MIN_SENHA} caracteres, misturando letras e números.`;
  if (codigo === 'user_already_exists' || codigo === 'email_exists') return 'Já existe uma conta com esse e-mail. Entre com sua senha.';
  if (codigo === 'signup_disabled') return 'O cadastro de contas novas está desligado.';
  if (codigo === 'email_address_invalid') return 'Esse e-mail não foi aceito. Confira o endereço.';
  if (codigo === 'invalid_credentials' || (e && e.status === 400)) return 'E-mail ou senha incorretos.';
  return 'Não deu certo. Tente de novo em instantes.';
}

async function enviarLogin() {
  const l = estado.login;
  if (l.enviando) return;
  const cadastro = l.modo === 'cadastro';
  l.erro = ''; l.aviso = '';
  const email = $('#login-email').value.trim().toLowerCase();
  const senha = $('#login-senha').value;
  const senha2 = cadastro ? $('#login-senha2').value : senha;
  l.email = email;
  const falha = (msg, campo) => { l.erro = msg; renderLogin(); const el = $(campo); if (el) el.focus(); };
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return falha('Confira o e-mail.', '#login-email');
  if (!senha) return falha('Digite a senha.', '#login-senha');
  if (cadastro && senha.length < MIN_SENHA) return falha(`A senha precisa ter pelo menos ${MIN_SENHA} caracteres.`, '#login-senha');
  if (cadastro && senha !== senha2) return falha('As senhas não são iguais.', '#login-senha2');
  l.enviando = true; renderLogin();
  try {
    const sessao = cadastro ? await cadastrar(email, senha) : await entrarComSenha(email, senha);
    l.enviando = false;
    if (sessao) { entrar(sessao.user); return; }
    // Conta criada (ou e-mail já cadastrado: o Supabase não diz, para não expor quem tem conta).
    Object.assign(l, { modo: 'enviado', erro: '', aviso: '' });
    renderLogin();
  } catch (e) {
    l.enviando = false;
    l.naoConfirmado = !cadastro && e && e.code === 'email_not_confirmed';
    falha(mensagemErroAuth(e), cadastro ? '#login-email' : '#login-senha');
  }
}

async function reenviarLogin() {
  const l = estado.login;
  if (l.enviando) return;
  const campo = $('#login-email');
  if (campo) l.email = campo.value.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(l.email)) { l.erro = 'Confira o e-mail.'; renderLogin(); return; }
  l.erro = ''; l.aviso = ''; l.enviando = true; renderLogin();
  try {
    await reenviarConfirmacao(l.email);
    l.aviso = 'E-mail reenviado. Confira a caixa de entrada.';
  } catch (e) {
    l.erro = mensagemErroAuth(e);
  }
  l.enviando = false; renderLogin();
}

/** Sessão válida: guarda o usuário (para abrir offline) e carrega os dados. */
function entrar(user) {
  if (usuario && usuario.id !== user.id) {
    cache = cacheVazio(); fila = []; soLocal = {}; gravarCache(); gravarFila(); store.apagar(CHAVES.soLocal);
  }
  usuario = { id: user.id, email: user.email };
  store.gravar(CHAVES.usuario, usuario);
  semSessao = false;
  estado.login = { modo: 'entrar', email: '', erro: '', aviso: '', enviando: false };
  if (estado.tela === 'login') {
    history.replaceState({ tela: 'hoje' }, '', '#hoje');
    mostrar('hoje', { animar: false });
  }
  pushConferido = false;
  sincronizar({ forcar: true }).then(() => { migrarRFM(); verificarRotina(); conferirPush(); });
}

async function sair() {
  if (fila.length && !confirm(`Há ${fila.length} alteração(ões) ainda não enviadas. Se sair agora, elas se perdem. Sair mesmo assim?`)) return;
  if ((soLocal.diets || soLocal.diet_days) && cache.diets.length && !confirm('Suas dietas estão só neste aparelho (falta rodar supabase/003_dietas.sql). Se sair agora, elas se perdem. Sair mesmo assim?')) return;
  await soltarPush();
  await sairDaConta();
  cache = cacheVazio(); fila = []; usuario = null; soLocal = {};
  store.apagar(CHAVES.usuario); store.apagar(CHAVES.soLocal); gravarCache(); gravarFila();
  history.replaceState({ tela: 'login' }, '', '#login');
  mostrar('login', { animar: false });
}

/* ---------- 4b. Hoje ---------- */

function carregandoHTML() {
  return `<header class="cabecalho"><div class="linha-sobretitulo"><p class="sobretitulo">Carregando seus dados…</p>${syncHTML()}</div>
    <h1 class="titulo">BodyEvo</h1></header>
    <div class="cartao"><p class="texto-14">Buscando o que já está salvo. Na primeira vez, o app cria suas metas, refeições e alimentos.</p></div>`;
}

function macroIncompleto(data, macro) {
  return entradasDo(data).some((item) => num(item[macro.k + '_100g']) === null);
}

function renderHoje() {
  const el = $('#hoje');
  if (!cache.settings) { el.innerHTML = carregandoHTML(); atualizarSync(); return; }
  if (lt.arrastando) return;   // com um cartão no ar, a tela é refeita ao soltar
  const c = cfg();
  const hoje = R.hojeSP();
  if (estado.data > hoje) estado.data = hoje;
  const data = estado.data;
  const ehHoje = data === hoje;
  const d = derivados();
  const w = R.semana(data, c.inicio);
  const log = logDo(data);
  const tot = totaisDo(data);
  const meta = metaKcalEm(data);
  const metas = metasMacro(data);
  const gasto = log && num(log.kcal_burned) !== null ? num(log.kcal_burned) : null;
  const pct = meta ? Math.round((tot.kcal / meta) * 100) : 0;
  const falta = meta - tot.kcal;

  // Gasto: Garmin, manual ou pendente (fallback das 21:30)
  const pedirManual = ehHoje && cache.settings.manual_burn_fallback && gasto === null
    && R.minutos(R.horaSP()) >= R.minutos('21:30');
  // Atualizar pelo Garmin: hoje ou ontem (o total de ontem só fecha depois da meia-noite), sem valor manual.
  const mostrarAtualizar = data >= R.somarDias(hoje, -1) && !(log && log.burned_source === 'manual');
  let caixaGasto;
  if (gasto !== null && log.burned_source === 'manual') {
    caixaGasto = `<span class="rotulo-12"><span class="ponto cinza" aria-hidden="true"></span>Manual</span><span class="valor num">${fmt.int(gasto)} <small>gastas</small></span>`;
  } else if (gasto !== null) {
    caixaGasto = `<span class="rotulo-12"><span class="ponto ok" aria-hidden="true"></span>Garmin ${horaDe(log.garmin_synced_at) || ''}</span><span class="valor num">${fmt.int(gasto)} <small>gastas</small></span>`;
  } else {
    caixaGasto = `<span class="rotulo-12">Gastas</span><span class="valor num">— <small>informar</small></span>`;
  }

  const macros = MACROS.map((m) => {
    const meta2 = metas[m.k];
    if (!meta2) return '';
    const v = tot[m.t];
    if (macroIncompleto(data, m)) return `<div class="macro-linha">
      <span class="macro-nome">${icMacro(CLASSE_MACRO[m.t], 16)}${m.nome}</span>
      <span class="macro-val num">${v ? fmt.int(v) + ' g · parcial' : 'Sem dados completos'}</span></div>`;
    return `<div class="macro">
      <div class="macro-linha"><span class="macro-nome">${icMacro(CLASSE_MACRO[m.t], 16)}${m.nome}</span><span class="macro-val num">${valorMacroHTML(meta2, v)}</span>${chipMacro(m, meta2, v)}</div>
      ${barraMacroHTML(m, meta2, v)}</div>`;
  }).join('');

  const alerta = pedirManual ? `<div class="dica alerta">${ic(P.raio, 18)}<span>O Garmin não sincronizou hoje. Informe o gasto do dia.</span>
    <button type="button" class="btn-mini press" data-acao="abrir-peso" data-manual="1">Informar</button></div>` : '';

  // Peso
  const peso = d.pesos[data];
  const ant = R.pesoAnterior(d.pesos, data);
  const media7 = R.mediaPeso7(d.pesos, data);
  let subPeso = 'Toque para registrar · em jejum';
  if (peso !== undefined) {
    const partes = [];
    if (ant) partes.push(`${sinal(peso - ant.peso, fmt.d1)} vs ${ant.data === R.somarDias(data, -1) ? 'ontem' : diaMes(ant.data)}`);
    if (media7 !== null) partes.push(`média 7 dias ${fmt.d2(media7)}`);
    subPeso = partes.join(' · ') || 'Primeira pesagem';
  }
  const st = statusRecente(w);
  const chipSt = !st ? '' : ({
    no_ritmo: `<span class="chip chip-26 chip-icone c-ok">${ic(P.check, 13, 2.8)}No ritmo</span>`,
    adaptacao: '<span class="chip chip-26 c-violeta">Adaptação</span>',
    abaixo: `<span class="chip chip-26 chip-icone c-alerta">${ic(P.cima, 13, 2.8)}Abaixo</span>`,
    rapido: `<span class="chip chip-26 chip-icone c-alerta">${ic(P.baixo, 13, 2.8)}Rápido</span>`,
  })[st.codigo];

  // Lembrete de segunda, mantendo a numeração das semanas do acompanhamento.
  let checkin = '';
  if (w >= 1 && R.diaDaSemana(data) === 1) {
    const ck = d.checkins.get(w);
    const feitas = ck ? contarMedidas(ck) : 0;
    const sub = feitas >= 8 ? 'Check-in feito · toque para revisar'
      : feitas ? `${feitas} de 8 medidas · toque para completar` : '7 medidas com fita + dobra abdominal';
    checkin = `<button type="button" class="banner-checkin press" data-acao="abrir-checkin" data-semana="${w}">
      <span class="icone-44">${ic(P.regua, 22, 1.8)}</span>
      <span class="cl-texto"><span class="cl-titulo">Dia de check-in semanal</span><span class="cl-sub">${sub}</span></span>
      ${ic(P.avancar, 20, 2)}</button>`;
  }

  const fechado = log && log.closed_at;
  const subFechar = fechado ? 'Dia fechado · ver o resumo'
    : ehHoje ? `Resumo na primeira abertura após as 22h` : 'Ver o resumo do dia';

  const dica = MACROS.some((m) => macroIncompleto(data, m)) ? 'Há itens sem macros informados. As calorias já estão no total.' : textoParaFechar(tot, metas);
  const dietaHoje = dietaDoDia(data);
  const titulo = w >= 1 ? `Semana ${w}` : `Começa em ${diaMes(c.inicio)}`;

  const entrada = estado.entradaEnergia || 0;
  estado.entradaEnergia = 0;

  // Guarda os valores do anel e das barras para animar só a mudança (600 ms).
  const antes = el.dataset.data === data ? {
    anel: $('.anel-arco', el) && $('.anel-arco', el).getAttribute('stroke-dashoffset'),
    fills: $$('.macros .barra-fill', el).map((f) => f.style.transform),
  } : null;

  el.innerHTML = `
    <header class="cabecalho">
      <div class="linha-sobretitulo"><p class="sobretitulo">${dataMedia(data)}</p>${syncHTML()}</div>
      <h1 class="titulo">${titulo}</h1>
    </header>
    ${planoHojeHTML(data, dietaHoje)}
    ${ehHoje ? fecharPlanoHTML() : ''}

    <section class="cartao cartao-energia" id="energia" aria-labelledby="energia-h" aria-roledescription="carrossel de dias">
      <div class="energia-topo">
        <div class="energia-titulo"><span class="icone-32 icone-kcal">${ic(P.fogo, 18)}</span>
          <h2 id="energia-h" class="h2-16">${ehHoje ? 'Energia de hoje' : `${DIAS_CURTOS[partesData(data).dow]}, ${diaMes(data)}`}</h2></div>
        <div class="energia-nav">
          ${ehHoje ? '' : '<button type="button" class="btn-chip press hit" data-acao="dia-hoje">Hoje</button>'}
          ${mostrarAtualizar ? `<button type="button" class="mini-atualizar press" data-acao="garmin-atualizar" aria-label="Atualizar calorias gastas pelo Garmin">${ic(P.atualizar, 16, 2.2, ` style="transform: rotate(${estado.giro}deg)"`)}</button>` : ''}
          <div class="nav-dia" role="group" aria-label="Trocar o dia">
            <button type="button" class="nav-dia-btn" data-acao="dia-passo" data-passo="-1" aria-label="Dia anterior">${ic(P.voltar, 16, 2.4)}</button>
            <button type="button" class="nav-dia-btn" data-acao="dia-passo" data-passo="1" aria-label="Próximo dia"${ehHoje ? ' disabled' : ''}>${ic(P.avancar, 16, 2.4)}</button>
          </div>
        </div>
      </div>
      <div class="energia-corpo">
        <div class="energia-esq">
          <div class="col2"><span class="rotulo-12">Consumidas nas refeições</span>
            <p class="numero-grande num"><span class="n">${fmt.int(tot.kcal)}</span><span class="de">/ ${fmt.int(meta)} kcal</span></p></div>
          <div class="mini-caixas">
            <button type="button" class="mini-caixa press${pedirManual ? ' alerta' : ''}" data-acao="abrir-peso"${pedirManual ? ' data-manual="1"' : ''}>${caixaGasto}</button>
            <div class="mini-caixa kcal"><span class="rotulo-12">${falta >= 0 ? 'Faltam' : 'Passou'}</span>
              <span class="valor num">${fmt.int(Math.abs(falta))} <small>kcal</small></span></div>
          </div>
        </div>
        ${anelHTML({ pct, rotulo: `${pct}% da meta de calorias`, centro: `<span class="anel-pct num">${pct}%</span><span class="anel-sub">da meta</span>` })}
      </div>
      <div class="macros">
        <div class="macros-topo"><span class="rotulo-12">Macros</span>
          <button type="button" class="link link-13 hit" data-acao="ir" data-tela="metas">Metas${ic(P.avancar, 13, 2.6)}</button></div>
        ${macros}</div>
      ${alerta}
      <p class="dica dica-leve">${ic(P.alvo, 18)}<span>${dica}</span></p>
    </section>

    ${checkin}
    <div class="grupo-hoje">
      <button type="button" class="linha-hoje" data-acao="abrir-peso">
        <span class="icone-40 icone-violeta">${ic(P.balanca, 20)}</span>
        <span class="cl-texto"><span class="peso-linha"><span class="cl-titulo">${ehHoje ? 'Peso hoje' : 'Peso do dia'}</span>
          <span class="peso-valor num">${peso !== undefined ? fmt.d1(peso) + ' kg' : '—'}</span></span>
          <span class="cl-sub num">${subPeso}</span></span>
        ${chipSt}<span class="chevron">${ic(P.avancar, 18, 2.2)}</span>
      </button>
      <button type="button" class="linha-hoje" data-acao="abrir-resumo">
        <span class="icone-40 icone-neutro">${ic(P.lua, 20)}</span>
        <span class="cl-texto"><span class="cl-titulo">Fechar o dia</span><span class="cl-sub">${subFechar}</span></span>
        <span class="chevron">${ic(P.avancar, 18, 2.2)}</span></button>
    </div>

    ${linhaDoTempoHTML(data)}`;
  el.dataset.data = data;
  ajustarMarcas();
  atualizarSync();
  atualizarPasta();

  if (entrada) entrarEnergia(entrada);
  else if (antes && antes.anel !== null) animarValores(el, antes);
}

/**
 * Plano do dia no topo do Hoje: nome, início e fim, e quanto já passou. Tocar abre o menu com
 * todos os planos (só um vale por vez) e o "Novo plano".
 */
function planoHojeHTML(data, d) {
  const ehHoje = data === R.hojeSP();
  if (!d) {
    const tem = cache.diets.length > 0;
    return `<button type="button" class="seletor-vazio press" data-acao="${tem ? 'seletor-abrir' : 'dieta-nova'}"${tem ? ' aria-haspopup="menu" aria-expanded="false"' : ''}>
      <span class="icone-32 icone-violeta">${ic(P.bandeira, 18)}</span>
      <span class="cl-texto"><span class="dp-titulo">${ehHoje ? 'Nenhum plano em andamento' : 'Sem plano neste dia'}</span>
        <span class="cl-sub">${tem ? 'Toque para escolher ou criar um plano' : 'Início, fim, metas e refeições'}</span></span>
      ${ic(tem ? P.trocar : P.mais, 18, 2.4)}</button>`;
  }
  const { n, total } = diaDoPlano(d, data);
  const restam = R.diasEntre(data, d.ends_on);
  const encerrado = ehHoje && statusPlano(d) === 'encerrado';
  const meio = encerrado ? 'encerrado hoje' : (restam === 0 ? 'último dia' : `faltam ${restam} ${restam === 1 ? 'dia' : 'dias'}`);
  const frac = Math.max(0, Math.min(1, n / total));
  return `<button type="button" class="plano-cartao press" data-acao="seletor-abrir" aria-haspopup="menu" aria-expanded="false"
      aria-label="Plano ${esc(d.name)}, de ${dataCurta(d.started_on)} a ${dataCurta(d.ends_on)}, dia ${n} de ${total}, ${meio}. Toque para ver os planos.">
    <span class="pc-topo"><span class="db-icone">${ic(P.bandeira, 15, 2.2)}</span><span class="pc-nome">${esc(d.name)}</span>
      <span class="pc-dia num">dia ${n} de ${total}</span><span class="db-seta">${ic(P.trocar, 14, 2.4)}</span></span>
    <span class="pc-barra" aria-hidden="true"><span style="transform:scaleX(${frac.toFixed(4)})"></span></span>
    <span class="pc-datas num" aria-hidden="true"><span>${dataCurta(d.started_on)}</span><span class="pc-meio">${meio}</span><span>${dataCurta(d.ends_on)}</span></span>
  </button>`;
}

/** Plano que terminou e ainda não teve o resultado aberto: um cartão no Hoje até abrir. */
function fecharPlanoHTML() {
  return planosParaFechar().map((d) => `<button type="button" class="cartao-linha press plano-fim" data-acao="abrir-resultado" data-id="${d.id}">
      <span class="icone-40 icone-violeta">${ic(P.bandeira, 20)}</span>
      <span class="cl-texto"><span class="cl-titulo">${esc(d.name)} terminou</span>
        <span class="cl-sub num">Veja o resultado de ${dataCurta(d.started_on)} a ${dataCurta(d.ends_on)}</span></span>
      ${ic(P.avancar, 20, 2)}</button>`).join('');
}

/* ---------- Menu de planos ----------
   Menu ancorado no cartão do plano, como os do iOS: nasce dele, some pelo mesmo caminho e fecha
   ao tocar fora. Tocar num plano abre o plano (lá ele começa, muda de datas ou encerra). */

let menuTimer = null;
let menuBotao = null;   // quem abriu o menu: recebe o foco de volta

function abrirSeletorDieta(botao) {
  const data = estado.data;
  const atual = dietaDoDia(data);
  const ordem = { ativo: 0, agendado: 1, rascunho: 2, encerrado: 3 };
  const lista = [...cache.diets].sort((a, b) => (ordem[statusPlano(a)] - ordem[statusPlano(b)])
    || String(b.started_on || '').localeCompare(String(a.started_on || '')) || a.name.localeCompare(b.name, 'pt-BR'));
  const itens = lista.map((d) => `<button type="button" class="menu-item" role="menuitemradio" aria-checked="${!!atual && atual.id === d.id}" data-acao="dieta-escolher" data-id="${d.id}">
      <span class="menu-check" aria-hidden="true">${ic(P.check, 18, 2.8)}</span>
      <span class="menu-texto"><span class="menu-nome">${esc(d.name)}</span>
        <span class="menu-sub num">${subPlano(d)}</span></span></button>`).join('');
  abrirMenu(botao, 'Escolher dieta', `
    <p class="menu-titulo" role="presentation">Planos · só um vale por vez</p>
    <div class="menu-lista" role="none">${itens}</div>
    <div class="menu-acoes" role="none">
      ${atual ? `<button type="button" class="menu-item" role="menuitem" data-acao="menu-resultado" data-id="${atual.id}"><span class="menu-texto"><span class="menu-nome">Resultado de ${esc(atual.name)}</span></span>${ic(P.bandeira, 18, 2)}</button>` : ''}
      <button type="button" class="menu-item" role="menuitem" data-acao="menu-nova-dieta"><span class="menu-texto"><span class="menu-nome">Novo plano</span></span>${ic(P.mais, 18, 2.2)}</button>
    </div>`);
}

/** Menu ancorado em um botão. curto: só opções de uma linha, alinhado pela direita do botão. */
function abrirMenu(botao, rotulo, html, { curto = false } = {}) {
  const raiz = $('#menu-dieta');
  const painel = $('#menu-dieta-painel');
  menuBotao = botao;
  painel.setAttribute('aria-label', rotulo);
  painel.classList.toggle('is-curto', curto);
  painel.innerHTML = html;
  clearTimeout(menuTimer);
  raiz.hidden = false;
  // Abre para baixo do botão; sem espaço, para cima. A origem da escala fica no botão.
  const r = botao.getBoundingClientRect();
  painel.style.maxHeight = '';
  const abaixo = innerHeight - r.bottom - 24;
  const acima = r.top - 24;
  const sobe = painel.offsetHeight > abaixo && acima > abaixo;
  const esq = Math.max(12, Math.min(curto ? r.right - painel.offsetWidth : r.left, innerWidth - painel.offsetWidth - 12));
  painel.style.left = `${esq}px`;
  painel.style.top = sobe ? 'auto' : `${r.bottom + 8}px`;
  painel.style.bottom = sobe ? `${innerHeight - r.top + 8}px` : 'auto';
  painel.style.maxHeight = `${Math.max(180, sobe ? acima : abaixo)}px`;
  painel.style.transformOrigin = `${(curto ? r.right - 28 : r.left + 28) - esq}px ${sobe ? '100%' : '0'}`;
  painel.getBoundingClientRect();   // parte do estado fechado
  raiz.classList.add('is-aberto');
  botao.setAttribute('aria-expanded', 'true');
  $('#palco').inert = true;
  const foco = $('[aria-checked="true"]', painel) || $('.menu-item', painel);
  if (foco) foco.focus({ preventScroll: true });
  vibrar(5);
}

const seletorAberto = () => $('#menu-dieta').classList.contains('is-aberto');

function fecharSeletorDieta({ focar = true } = {}) {
  if (!seletorAberto()) return;
  const raiz = $('#menu-dieta');
  raiz.classList.remove('is-aberto');
  $('#palco').inert = !!sheetAtual;
  // A tela pode ter sido refeita com o menu aberto: aí vale o botão novo.
  const b = menuBotao && (menuBotao.isConnected ? menuBotao : $(`.view:not([hidden]) [data-acao="${menuBotao.dataset.acao}"]`));
  if (b) { b.setAttribute('aria-expanded', 'false'); if (focar) b.focus({ preventScroll: true }); }
  clearTimeout(menuTimer);
  menuTimer = setTimeout(() => { if (!seletorAberto()) raiz.hidden = true; }, 220);
}

/** Setas sobem e descem pelos itens do menu. */
function moverNoSeletor(passo) {
  const itens = $$('#menu-dieta-painel .menu-item');
  const i = itens.indexOf(document.activeElement);
  const alvo = itens[(i + passo + itens.length) % itens.length];
  if (alvo) alvo.focus();
}

/** Horário real da refeição: o do primeiro item salvo (null se ainda não comeu).
    Um registro feito em outro dia não diz a que horas foi: vale o horário da refeição. */
function horaReal(itens) {
  const e = itens[0];
  if (!e || !e.created_at) return null;
  if (R.hojeSP(new Date(e.created_at)) !== e.date) return (derivados().refeicoes.get(e.meal_type_id) || {}).default_time || '12:00';
  return horaDe(e.created_at);
}

/** Momento de um item novo: hoje, agora; em outro dia, junto dos que já estão lá ou no horário da refeição. */
function momentoDoRegistro(data, mealId) {
  if (data === R.hojeSP()) return new Date().toISOString();
  const itens = itensDaRefeicao(data, mealId || OUTROS);
  const ultimo = itens[itens.length - 1];
  if (ultimo && ultimo.created_at) return new Date(new Date(ultimo.created_at).getTime() + 1000).toISOString();
  const m = derivados().refeicoes.get(mealId);
  return new Date(`${data}T${(m && m.default_time) || '12:00'}:00-03:00`).toISOString();   // São Paulo
}

/** Duração em minutos → '45min', '3h', '3h10', '1d 4h'. */
function duracaoCurta(min) {
  min = Math.max(0, Math.round(min));
  if (min < 60) return `${min}min`;
  const h = Math.floor(min / 60), m = min % 60;
  if (h >= 24) return `${Math.floor(h / 24)}d${h % 24 ? ` ${h % 24}h` : ''}`;
  return m ? `${h}h${String(m).padStart(2, '0')}` : `${h}h`;
}

/** Minutos desde a última refeição registrada até agora (procura nos dias anteriores). null se nenhuma. */
function minutosDesdeUltima(hoje) {
  const agora = R.minutos(R.horaSP());
  for (let k = 0; k <= 7; k++) {
    const d = R.somarDias(hoje, -k);
    let ultima = null;
    refeicoesDoDia(d).forEach((m) => {
      const h = horaReal(itensDaRefeicao(d, m.id));
      if (!h) return;
      const mm = R.minutos(h);
      if (k === 0 && mm > agora) return;      // horário marcado para depois de agora
      if (ultima === null || mm > ultima) ultima = mm;
    });
    if (ultima !== null) return k * 24 * 60 + agora - ultima;
  }
  return null;
}

/* ---------- Molas ----------
   Amortecimento e resposta, como na Apple. O movimento sai em quadros para a WAAPI: parte do
   valor de agora, herda a velocidade do dedo e roda fora da thread principal. */

/** Anima de `de` até 0. quadro(x) devolve o estilo de cada instante; v em unidades por segundo. */
function mola(el, { de, v = 0, amort = 1, resp = 0.35, eps = 0.3 }, quadro) {
  const w = (2 * Math.PI) / resp;
  const wd = w * Math.sqrt(Math.max(1e-6, 1 - amort * amort));
  const x = amort >= 1
    ? (t) => (de + (v + w * de) * t) * Math.exp(-w * t)
    : (t) => Math.exp(-amort * w * t) * (de * Math.cos(wd * t) + ((v + amort * w * de) / wd) * Math.sin(wd * t));
  const quadros = [];
  for (let i = 0; i < 90; i++) {
    const t = i / 60;
    quadros.push(quadro(x(t)));
    if (i > 6 && Math.abs(x(t)) < eps && Math.abs(x(t + 1 / 60)) < eps) break;
  }
  quadros.push(quadro(0));
  return el.animate(quadros, { duration: ((quadros.length - 1) * 1000) / 60, easing: 'linear' });
}

/* ---------- Linha do tempo das refeições (vertical) ----------
   Uma escala de horas, com cada refeição no seu horário: registrada (horário real), prevista
   pelo plano ou vazia (horário da refeição). Tocar abre. Segurar levanta o cartão: arrastar muda
   o horário, soltar sem mover abre o menu. Refeições próximas demais viram uma pasta; dentro dela
   o gesto é o mesmo e puxar o cartão tira a refeição do grupo. */

const LT_PPM = 68 / 60;           // 1 hora = 68 px (--lt-ppm em style.css)
const LT_CARTAO = 56;             // altura do cartão de uma linha (--lt-cartao)
const LT_CARTAO_2 = 72;           // com duas linhas de alimentos
const LT_VAO = 4;                 // espaço mínimo entre cartões
const LT_PASSO = 5;               // o arraste encaixa de 5 em 5 minutos
const LT_PERTO = (LT_CARTAO + LT_VAO) / LT_PPM;   // menos que isso (em minutos) não cabe: agrupa
const lt = { arrastando: false, pendente: false };

/** Refeições do dia com o que a linha do tempo mostra. */
function refeicoesNaLinha(data) {
  return refeicoesDoDia(data).map((m) => {
    const itens = itensDaRefeicao(data, m.id);
    const plano = itens.length ? null : planoDaRefeicao(data, m.id);
    const tipo = itens.length ? 'real' : plano ? 'prevista' : 'vazia';
    const hora = (itens.length ? horaReal(itens) : m.default_time) || '12:00';
    const lista = itens.length ? itens : plano ? plano.itens : [];
    return { id: m.id, nome: m.name, tipo, hora, min: R.minutos(hora), kcal: R.somarItens(lista).kcal,
      alimentos: [...new Set(lista.map((e) => nomeCurto(e.food_name) || 'Alimento'))].join(', ') };
  }).sort((a, b) => a.min - b.min);
}

/** Cartão de uma refeição (na linha do tempo e dentro da pasta). */
function cartaoRefeicaoHTML(r, data, { linhas = 1 } = {}) {
  const art = artigo(r.nome);
  const nome = esc(r.nome);
  const estadoTxt = { real: 'registrada', prevista: 'prevista no plano', vazia: 'sem alimentos' }[r.tipo];
  const acao = r.tipo === 'vazia' ? 'abrir-add' : 'abrir-refeicao';
  const entrou = estado.confirmou === r.id || estado.desconfirmou === r.id ? ' entrou' : '';
  return `<div class="lt-cartao is-${r.tipo}${entrou}" data-meal="${r.id}" data-data="${data}">
    <button type="button" class="lt-corpo" data-acao="${acao}" data-meal="${r.id}" data-data="${data}"
      aria-label="${nome}, ${r.hora}, ${estadoTxt}${r.tipo === 'vazia' ? '' : `: ${fmt.int(r.kcal)} kcal. ${esc(r.alimentos)}`}. Segure e arraste para mudar o horário.">
      <span class="lt-l1"><span class="lt-nome">${nome}</span>
        ${r.tipo === 'vazia' ? `<span class="lt-kcal is-add">${ic(P.mais, 13, 2.6)}Adicionar</span>` : `<span class="lt-kcal num">${fmt.int(r.kcal)}<small> kcal</small></span>`}</span>
      <span class="lt-l2"><span class="lt-hora num">${r.hora}</span><span class="lt-alimentos${linhas > 1 ? ' em-duas' : ''}">${r.tipo === 'vazia' ? 'Nada previsto' : esc(r.alimentos)}</span></span>
    </button>
    ${r.tipo === 'prevista' ? `<button type="button" class="lt-ok press hit" data-acao="plano-confirmar" data-meal="${r.id}" data-data="${data}"
      aria-label="Confirmar que comeu ${art} ${esc(minuscula(r.nome))} como no plano"><span>${ic(P.check, 16, 2.8)}</span></button>` : ''}
  </div>`;
}

/** "Almoço e Lanche" · "Café, Lanche e Almoço" */
const juntarNomes = (ns) => (ns.length < 2 ? ns.join('') : `${ns.slice(0, -1).join(', ')} e ${ns[ns.length - 1]}`);

function pastaHTML(g, data) {
  const kcal = g.itens.reduce((t, r) => t + r.kcal, 0);
  const nomes = juntarNomes(g.itens.map((r) => r.nome));
  const ult = g.itens[g.itens.length - 1];
  const horas = ult.hora === g.itens[0].hora ? ult.hora : `${g.itens[0].hora} – ${ult.hora}`;
  const minis = g.itens.slice(0, 4).map((r) => `<span class="is-${r.tipo}">${esc(r.nome.charAt(0).toUpperCase())}</span>`).join('');
  return `<button type="button" class="lt-pasta press" data-acao="pasta-abrir" data-ids="${g.itens.map((r) => r.id).join(',')}" data-data="${data}"
      aria-haspopup="dialog" aria-label="${g.itens.length} refeições próximas, ${horas}: ${esc(nomes)}. Toque para abrir.">
    <span class="lt-minis" aria-hidden="true">${minis}</span>
    <span class="lt-pasta-texto"><span class="lt-l1"><span class="lt-nome">${esc(nomes)}</span><span class="lt-kcal num">${fmt.int(kcal)}<small> kcal</small></span></span>
      <span class="lt-l2"><span class="lt-hora num">${horas}</span></span></span></button>`;
}

/** Cartões e pastas da linha do tempo (o conteúdo de .lt-itens). */
function itensDaLinhaHTML(lista, data) {
  const grupos = R.agruparPorHorario(lista, LT_PERTO);
  return grupos.map((g, i) => {
    const vao = (grupos[i + 1] ? grupos[i + 1].min - g.min : Infinity) * LT_PPM;
    const conteudo = g.itens.length > 1 ? pastaHTML(g, data) : cartaoRefeicaoHTML(g.itens[0], data, { linhas: vao >= LT_CARTAO_2 + LT_VAO ? 2 : 1 });
    return `<li class="lt-item${g.itens.length > 1 ? ' is-grupo' : ''}" data-k="${g.itens.map((r) => r.id).join(',')}" style="--m:${g.min}">${conteudo}</li>`;
  }).join('');
}

function linhaDoTempoHTML(data) {
  const lista = refeicoesNaLinha(data);
  const ehHoje = data === R.hojeSP();
  const agora = ehHoje ? R.minutos(R.horaSP()) : null;
  const { ini, fim } = R.faixaDoDia(lista.map((r) => r.min), agora);
  const itens = itensDaLinhaHTML(lista, data);
  estado.confirmou = null; estado.desconfirmou = null;
  let horas = '';
  for (let h = 0; h <= 24; h++) horas += `<span class="lt-marca num" data-m="${h * 60}" style="--m:${h * 60}"${h * 60 < ini || h * 60 > fim ? ' hidden' : ''}>${String(h % 24).padStart(2, '0')}:00</span>`;
  const desde = ehHoje ? minutosDesdeUltima(data) : null;
  return `<section class="refeicoes-dia" aria-labelledby="refs-h">
    <div class="lt-cabeca"><div class="col2"><h2 class="h2-20" id="refs-h">Refeições</h2>
      ${desde !== null && desde < 24 * 60 ? `<p class="lt-desde num">${duracaoCurta(desde)} desde a última</p>` : ''}</div>
      <button type="button" class="link hit" data-acao="ir" data-tela="alimentos">Meus alimentos</button>
      <button type="button" class="lt-add press hit" data-acao="abrir-add" data-data="${data}" aria-label="Adicionar refeição">${ic(P.mais, 18, 2.4)}</button></div>
    <div class="lt" data-ini="${ini}" style="--ini:${ini};--fim:${fim}">
      <div aria-hidden="true">${horas}</div>
      ${ehHoje ? `<div class="lt-agora" aria-hidden="true" style="--m:${agora}"><span class="num">${R.horaSP()}</span></div>` : ''}
      <div class="lt-guia" aria-hidden="true" hidden><span class="num"></span></div>
      <ol class="lt-itens">${itens}</ol>
      ${lista.length ? '' : '<p class="lt-vazio">Nenhuma refeição neste dia. Toque em + para adicionar.</p>'}
    </div></section>`;
}

/** Esconde a hora cheia que ficaria embaixo do horário de agora. */
function ajustarMarcas(raiz = $('#hoje .lt')) {
  const ag = raiz && $('.lt-agora', raiz);
  if (!raiz) return;
  const m = ag ? Number(ag.style.getPropertyValue('--m')) : -99;
  $$('.lt-marca', raiz).forEach((x) => x.classList.toggle('is-coberta', Math.abs(Number(x.dataset.m) - m) < 13));
}

let relogioTimer = null;
/** O relógio da linha do agora só existe com o app na tela. */
function ligarRelogio() {
  clearInterval(relogioTimer);
  relogioTimer = document.hidden ? null : setInterval(moverAgora, 30000);
}

/** A cada meio minuto a linha do agora anda (sem redesenhar a tela). */
function moverAgora() {
  const ag = $('#hoje .lt-agora');
  if (!ag || lt.arrastando || estado.tela !== 'hoje') return;
  const hora = R.horaSP();
  if (ag.firstChild.textContent === hora) return;
  ag.style.setProperty('--m', R.minutos(hora));
  ag.firstChild.textContent = hora;
  ajustarMarcas();
}

/** Muda o horário de uma refeição. Registrada: só naquele dia. Prevista ou vazia: o horário dela
    (todos os dias), que é também o do lembrete. Devolve o desfazer. */
function definirHorario(data, mealId, hora) {
  const itens = itensDaRefeicao(data, mealId);
  if (itens.length) {
    const antes = itens.map((e) => ({ ...e }));
    moverHoraRefeicao(data, mealId, hora);
    return () => { antes.forEach((e) => gravarLinha('meal_entries', e)); processarFila(); renderTelaAtual(); };
  }
  const meal = derivados().refeicoes.get(mealId);
  if (!meal) return null;
  const antes = { ...meal };
  gravarLinha('meal_types', { ...meal, default_time: hora });
  processarFila();
  return () => { gravarLinha('meal_types', antes); processarFila(); renderTelaAtual(); };
}

function avisarHorario(data, mealId, hora, desfazer) {
  const real = itensDaRefeicao(data, mealId).length > 0;
  const lembra = !real && cache.settings.remind_meals !== false && pushLigado() && refeicoesNaDieta(dietaAtiva()).some((m) => m.id === mealId);
  aviso(`${nomeRefeicao(mealId)} às ${hora}${real ? '' : lembra ? ' · lembrete atualizado' : ' todos os dias'}`, desfazer ? { acao: 'Desfazer', fn: desfazer } : {});
}

/** Onde cada refeição está na tela (as de uma pasta, na pasta). */
function posicoesDaLinha() {
  const pos = new Map();
  $$('#hoje .lt-item').forEach((el) => {
    const topo = el.getBoundingClientRect().top;
    el.dataset.k.split(',').forEach((id) => pos.set(id, topo));
  });
  return pos;
}

/** Os cartões vão de onde estavam para o lugar novo (os que trocaram de lugar, com mola). */
function reorganizarLinha(antes, solto = null) {
  $$('#hoje .lt-item').forEach((el) => {
    const ids = el.dataset.k.split(',');
    const ehSolto = solto && ids.includes(solto.id);
    const de = ehSolto ? solto.topo : antes.get(ids.find((id) => antes.has(id)));
    if (de === undefined) return;
    const dif = de - el.getBoundingClientRect().top;
    if (semMovimento()) { if (Math.abs(dif) > 1) el.animate([{ opacity: 0.4 }, { opacity: 1 }], { duration: 180, easing: 'ease' }); return; }
    if (ehSolto) {
      el.classList.add('is-pousando');
      mola(el, { de: dif, v: solto.v, amort: 0.8, resp: 0.34 }, (x) => ({ transform: `translateY(${x.toFixed(2)}px)` }))
        .finished.then(() => el.classList.remove('is-pousando')).catch(() => {});
    } else if (Math.abs(dif) > 1) mola(el, { de: dif, resp: 0.4 }, (x) => ({ transform: `translateY(${x.toFixed(2)}px)` }));
    // Entrou numa pasta agora: ela nasce de um pouco menor, com o cartão já em cima dela.
    if (ids.length > 1 && antes.size && !antes.has('pasta:' + el.dataset.k)) {
      el.firstElementChild.animate([{ transform: 'scale(0.95)', opacity: 0.6 }, { transform: 'none', opacity: 1 }], { duration: 220, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' });
    }
  });
}

/* Segurar e arrastar. Enquanto o cartão está no ar a escala mostra as 24 horas (a rolagem compensa,
   então nada pula) e perto das bordas a tela rola sozinha. Na pasta aberta, segurar levanta o cartão
   no lugar; ao puxar, a pasta fecha, ele fica no dedo (uma cópia solta, .lt-voo) e a linha do tempo
   se ajeita embaixo para o horário atual da refeição ficar na altura dele. */
const LT_SEGURAR = 360;
const LT_PUXAR = 10;              // px de movimento que tiram o cartão da pasta
function ligarLinhaTempo() {
  const raiz = $('#hoje');
  const view = raiz.closest('.view');
  let g = null;
  let bloquear = false;

  const mostrarFaixa = (faixa, ini, fim) => {
    faixa.style.setProperty('--ini', ini);
    faixa.style.setProperty('--fim', fim);
    $$('.lt-marca', faixa).forEach((x) => { x.hidden = Number(x.dataset.m) < ini || Number(x.dataset.m) > fim; });
  };
  const mover = () => {
    const max = (24 * 60 - LT_PASSO) * LT_PPM;
    let px = g.p0 + (g.y - g.y0) + (view.scrollTop - g.rol0);
    if (px < 0) px = -elastico(-px, 160); else if (px > max) px = max + elastico(px - max, 160);
    const y = g.voo ? g.faixa.getBoundingClientRect().top + px : px - g.m0 * LT_PPM;
    g.item.style.transform = `translateY(${y.toFixed(2)}px)`;
    const min = Math.max(0, Math.min(24 * 60 - LT_PASSO, R.arredondarMinutos(px / LT_PPM, LT_PASSO)));
    if (min === g.min) return;
    if (min % 15 === 0) vibrar(4);
    g.min = min;
    const h = R.horaDeMinutos(min);
    $('.lt-hora', g.item).textContent = h;
    g.guia.style.setProperty('--m', min);
    g.guia.firstChild.textContent = h;
  };
  const rolarNaBorda = () => {
    if (!g || g.fase !== 'arrasta') return;
    const topo = 120; const base = innerHeight - 130;
    const d = g.y < topo ? (g.y - topo) / 7 : g.y > base ? (g.y - base) / 7 : 0;
    if (d) { view.scrollTop += Math.max(-13, Math.min(13, d)); mover(); }
    g.raf = requestAnimationFrame(rolarNaBorda);
  };
  /** O cartão passa a andar pela escala de horas. topo: onde ele está na tela, se veio da pasta. */
  const entrarNaFaixa = (faixa, m0, topo = null) => {
    g.fase = 'arrasta';
    g.faixa = faixa;
    g.guia = $('.lt-guia', faixa);
    g.m0 = g.min = m0;
    g.p0 = m0 * LT_PPM;
    const antes = view.scrollTop;
    mostrarFaixa(faixa, 0, 24 * 60);
    view.scrollTop = antes + Number(faixa.dataset.ini) * LT_PPM;
    if (topo !== null) {
      view.scrollTop += faixa.getBoundingClientRect().top + g.p0 - topo;
      g.p0 = topo - faixa.getBoundingClientRect().top;   // perto do fim da rolagem o horário é o que está embaixo
    }
    g.rol0 = view.scrollTop;
    g.y0 = g.y;
    faixa.classList.add('tem-arraste');
    g.guia.hidden = false;
    g.guia.style.setProperty('--m', g.min);
    g.guia.firstChild.textContent = R.horaDeMinutos(g.min);
    g.hist = [[performance.now(), g.y]];
    g.raf = requestAnimationFrame(rolarNaBorda);
  };
  const erguer = () => {
    if (!g) return;
    bloquear = true;
    lt.arrastando = true;
    g.cartao.classList.remove('is-segurando');
    g.item.classList.add('is-arrastando');
    try { g.base.setPointerCapture(g.id); } catch (e) { /* ponteiro já solto */ }
    vibrar(12);
    if (g.naPasta) { g.fase = 'solta'; g.x0 = g.x; g.y0 = g.y; } else entrarNaFaixa(g.item.closest('.lt'), Number(g.item.style.getPropertyValue('--m')));
  };
  const tirarDaPasta = () => {
    const { meal, data } = g.cartao.dataset;
    const lista = refeicoesNaLinha(data);
    const ref = lista.find((r) => r.id === meal);
    const faixa = $('#hoje .lt');
    if (!ref || !faixa) { largar(true); return; }
    const de = g.item.getBoundingClientRect();
    const voo = document.createElement('div');
    voo.className = 'lt-item lt-voo is-arrastando';
    voo.innerHTML = cartaoRefeicaoHTML(ref, data);
    const coluna = $('.lt-itens', faixa).getBoundingClientRect();
    voo.style.left = `${coluna.left}px`;
    voo.style.width = `${coluna.width}px`;
    document.body.append(voo);
    if (!semMovimento()) voo.animate([{ translate: `${(de.left - coluna.left).toFixed(1)}px 0` }, { translate: '0 0' }], { duration: 220, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' });
    g.item.style.visibility = 'hidden';
    // Os que ficaram: sobrou um, volta a ser cartão; sobraram mais, a pasta diminui.
    const antes = posicoesDaLinha();
    $('.lt-itens', faixa).innerHTML = itensDaLinhaHTML(lista.filter((r) => r !== ref), data);
    reorganizarLinha(antes);
    fecharPasta();
    g.item = voo;
    g.voo = true;
    vibrar(8);
    entrarNaFaixa(faixa, ref.min, de.top);
    mover();
  };
  const largar = (cancelado) => {
    if (!g) return;
    const s = g;
    g = null;
    clearTimeout(s.t);
    s.cartao.classList.remove('is-segurando');
    if (s.fase === 'espera') return;
    cancelAnimationFrame(s.raf);
    lt.arrastando = false;
    setTimeout(() => { bloquear = false; }, 350);
    const { meal, data } = s.cartao.dataset;
    if (s.fase === 'solta') {      // levantou na pasta e não puxou
      if (!cancelado) fecharPasta({ animar: false });
      renderHoje();
      if (!cancelado) abrirMenuRefeicao(meal, data);
      return;
    }
    const mudou = !cancelado && s.min !== s.m0;
    const [t0, y0] = s.hist[0];
    const dt = performance.now() - t0;
    const v = dt > 0 && dt < 160 ? ((s.y - y0) / dt) * 1000 : 0;   // px/s dos últimos movimentos
    const antes = posicoesDaLinha();
    $$('#hoje .lt-item.is-grupo').forEach((el) => antes.set('pasta:' + el.dataset.k, 0));
    const topo = s.item.getBoundingClientRect().top;
    const hora = R.horaDeMinutos(s.min);
    const desfazer = mudou ? definirHorario(data, meal, hora) : null;
    const rol = view.scrollTop;
    renderHoje();
    view.scrollTop = rol - Number($('#hoje .lt').dataset.ini) * LT_PPM;
    if (s.voo) s.item.remove();
    reorganizarLinha(antes, { id: meal, topo, v });
    if (mudou) { vibrar(10); avisarHorario(data, meal, hora, desfazer); }
    else if (!cancelado && !s.voo && Math.abs(s.y - s.y0) < 6) abrirMenuRefeicao(meal, data);
  };

  const ligar = (base, seletor) => {
    base.addEventListener('pointerdown', (e) => {
      if (!g) bloquear = false;
      const cartao = e.target.closest(seletor);
      if (!cartao || g || e.button > 0 || e.target.closest('.lt-ok')) return;
      if (cartao.dataset.meal === OUTROS && !itensDaRefeicao(cartao.dataset.data, OUTROS).length) return;
      const naPasta = base !== raiz;
      g = { fase: 'espera', id: e.pointerId, base, naPasta, cartao, item: cartao.closest(naPasta ? 'li' : '.lt-item'), x: e.clientX, y: e.clientY, y0: e.clientY };
      cartao.classList.add('is-segurando');
      g.t = setTimeout(erguer, LT_SEGURAR);
    });
    // Com o cartão no ar, o dedo não rola a tela (senão o navegador cancelaria o gesto).
    base.addEventListener('touchmove', (e) => { if (g && g.fase !== 'espera') e.preventDefault(); }, { passive: false });
    base.addEventListener('contextmenu', (e) => {
      const c = e.target.closest('.lt-cartao');
      if (!c) return;
      e.preventDefault();
      if (bloquear || g) return;
      fecharPasta({ animar: false });
      abrirMenuRefeicao(c.dataset.meal, c.dataset.data);
    });
    // O toque que levantou o cartão não vale como clique.
    base.addEventListener('touchend', (e) => { if (bloquear && e.cancelable) e.preventDefault(); }, { passive: false });
  };
  ligar(raiz, '.lt-item:not(.is-grupo) .lt-cartao');
  ligar($('#pasta'), '.lt-cartao');
  document.addEventListener('pointermove', (e) => {
    if (!g || e.pointerId !== g.id) return;
    if (g.fase === 'espera') {
      if (Math.hypot(e.clientX - g.x, e.clientY - g.y0) > 8) largar(true);   // está rolando a tela
      else g.y = e.clientY;
      return;
    }
    g.y = e.clientY;
    if (g.fase === 'solta') {
      const dx = e.clientX - g.x0; const dy = e.clientY - g.y0;
      g.item.style.transform = `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px)`;
      if (Math.hypot(dx, dy) > LT_PUXAR) tirarDaPasta();
      return;
    }
    g.hist.push([performance.now(), g.y]);
    while (g.hist.length > 2 && g.hist[g.hist.length - 1][0] - g.hist[0][0] > 90) g.hist.shift();
    mover();
  });
  document.addEventListener('pointerup', (e) => { if (g && e.pointerId === g.id) largar(false); });
  document.addEventListener('pointercancel', (e) => { if (g && e.pointerId === g.id) largar(true); });
  document.addEventListener('click', (e) => { if (bloquear) { bloquear = false; e.stopPropagation(); e.preventDefault(); } }, true);
  ligarRelogio();
}

/* ---------- Pasta de refeições próximas ----------
   Como as pastas do iOS: abre a partir do agrupamento, com o fundo desfocado, e volta para ele. */

let pasta = null;   // { ids, data }

function renderPasta() {
  const lista = refeicoesNaLinha(pasta.data).filter((r) => pasta.ids.includes(r.id));
  $('#pasta-painel').innerHTML = `
    <header class="pasta-topo"><h2 id="pasta-h">${esc(juntarNomes(lista.map((r) => r.nome)))}</h2><p>Segure e puxe uma refeição para outro horário</p></header>
    <ol class="pasta-itens">${lista.map((r) => `<li>${cartaoRefeicaoHTML(r, pasta.data, { linhas: 2 })}
      <button type="button" class="pasta-hora press" data-acao="pasta-hora" data-meal="${r.id}" aria-label="Mudar o horário: ${esc(r.nome)}, ${r.hora}">${ic(P.relogio, 14, 2.2)}Mudar horário</button></li>`).join('')}</ol>`;
}

const botaoDaPasta = () => pasta && $(`#hoje .lt-pasta[data-ids="${pasta.ids.join(',')}"]`);

/** Do agrupamento ao painel (e de volta): 1 = no lugar do agrupamento, 0 = aberta. */
function transformDaPasta(painel, botao) {
  const p = painel.getBoundingClientRect();
  const b = botao.getBoundingClientRect();
  const sx = b.width / p.width; const sy = b.height / p.height;
  return (k) => ({
    transform: `translate(${((b.left - p.left) * k).toFixed(2)}px, ${((b.top - p.top) * k).toFixed(2)}px) scale(${(1 + (sx - 1) * k).toFixed(4)}, ${(1 + (sy - 1) * k).toFixed(4)})`,
    opacity: String(Math.min(1, Math.max(0, (1.02 - k) * 5))),
  });
}

function abrirPasta(botao) {
  pasta = { ids: botao.dataset.ids.split(','), data: botao.dataset.data };
  const raiz = $('#pasta');
  const painel = $('#pasta-painel');
  painel.getAnimations().forEach((a) => a.cancel());
  renderPasta();
  raiz.hidden = false;
  // Perto do agrupamento, sem sair da tela.
  const b = botao.getBoundingClientRect();
  const alt = painel.offsetHeight;
  painel.style.top = `${Math.round(Math.max(70, Math.min(innerHeight - alt - 40, b.top + b.height / 2 - alt / 2)))}px`;
  raiz.getBoundingClientRect();
  raiz.classList.add('is-aberto');
  botao.classList.add('is-aberta');
  $('#palco').inert = true;
  vibrar(8);
  if (semMovimento()) painel.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: 'ease' });
  else {
    mola(painel, { de: 1, amort: 0.86, resp: 0.36, eps: 0.002 }, transformDaPasta(painel, botao));
    $$('.pasta-topo, .pasta-itens > li', painel).forEach((el, i) => el.animate(
      [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }],
      { duration: 220, delay: 70 + i * 35, easing: 'cubic-bezier(0.23, 1, 0.32, 1)', fill: 'backwards' }));
  }
  const foco = $('.lt-corpo', painel);
  if (foco) foco.focus({ preventScroll: true });
}

function fecharPasta({ animar = true } = {}) {
  if (!pasta) return;
  const raiz = $('#pasta');
  const painel = $('#pasta-painel');
  const botao = botaoDaPasta();
  pasta = null;
  raiz.classList.remove('is-aberto');
  $('#palco').inert = !!sheetAtual;
  const fim = () => { if (!pasta) raiz.hidden = true; $$('.lt-pasta.is-aberta').forEach((x) => x.classList.remove('is-aberta')); };
  if (!animar) { fim(); return; }
  if (!botao || semMovimento()) { painel.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, easing: 'ease', fill: 'forwards' }).finished.then(fim, fim); return; }
  const quadro = transformDaPasta(painel, botao);
  const a = mola(painel, { de: 1, resp: 0.26, eps: 0.004 }, (x) => quadro(1 - x));
  a.finished.then(fim, fim);
  botao.focus({ preventScroll: true });
}

/** A tela mudou com a pasta aberta (confirmou, sincronizou): atualiza ou fecha se ela se desfez. */
function atualizarPasta() {
  if (!pasta) return;
  const botao = botaoDaPasta();
  if (!botao) { fecharPasta(); return; }
  botao.classList.add('is-aberta');
  renderPasta();
}

/* ---------- Cartão de energia: deslizar troca o dia ----------
   Segue o dedo 1:1; no limite (hoje) resiste em vez de parar seco.
   Solta: passa de ~30% da largura ou um movimento rápido troca o dia. */

function mudarDia(passo) {
  const hoje = R.hojeSP();
  const novo = R.somarDias(estado.data, passo);
  if (novo > hoje) return false;
  estado.data = novo;
  estado.entradaEnergia = passo;
  vibrar(5);
  renderHoje();
  return true;
}

const semMovimento = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

/** O cartão novo entra pelo lado oposto ao que o antigo saiu. */
function entrarEnergia(passo) {
  const card = $('#energia');
  if (!card) return;
  const de = semMovimento() ? 'none' : `translateX(${passo > 0 ? 24 : -24}%)`;
  card.animate([{ transform: de, opacity: 0 }, { transform: 'none', opacity: 1 }],
    { duration: 240, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' });
}

function elastico(x, dim) { const c = 0.55; return (x * dim * c) / (dim + c * Math.abs(x)); }

function ligarDeslizarEnergia() {
  const raiz = $('#hoje');
  let g = null;
  let bloquearClique = false;
  raiz.addEventListener('pointerdown', (e) => {
    const card = e.target.closest('#energia');
    if (!card || g || e.button > 0) return;
    g = { card, id: e.pointerId, x0: e.clientX, y0: e.clientY, dx: 0, ativo: false, hist: [[e.timeStamp, e.clientX]] };
  });
  raiz.addEventListener('pointermove', (e) => {
    if (!g || e.pointerId !== g.id) return;
    const dx = e.clientX - g.x0;
    const dy = e.clientY - g.y0;
    if (!g.ativo) {
      if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) { g = null; return; }
      if (Math.abs(dx) < 10) return;
      g.ativo = true;
      g.x0 = e.clientX;          // começa do ponto em que o gesto foi reconhecido: sem salto
      g.card.setPointerCapture(e.pointerId);
      g.card.getAnimations().forEach((a) => a.cancel());
      g.card.style.transition = 'none';
    }
    let d = e.clientX - g.x0;
    if (d < 0 && estado.data >= R.hojeSP()) d = elastico(d, g.card.offsetWidth);   // não há amanhã
    g.dx = d;
    g.hist.push([e.timeStamp, e.clientX]);
    if (g.hist.length > 6) g.hist.shift();
    g.card.style.transform = `translateX(${d}px)`;
  });
  const soltar = (e) => {
    if (!g || e.pointerId !== g.id) return;
    const { card, dx, ativo, hist } = g;
    g = null;
    if (!ativo) return;
    bloquearClique = true;
    setTimeout(() => { bloquearClique = false; }, 0);
    const [t0, x0] = hist[0];
    const veloc = (e.clientX - x0) / Math.max(1, e.timeStamp - t0);   // px/ms dos últimos movimentos
    const passo = dx < 0 ? 1 : -1;                                   // dedo para a esquerda = dia seguinte
    const podeIr = passo < 0 || estado.data < R.hojeSP();
    const passou = Math.abs(dx) > card.offsetWidth * 0.3 || (Math.abs(veloc) > 0.4 && Math.sign(veloc) === Math.sign(dx));
    if (podeIr && passou && Math.abs(dx) > 16) {
      card.style.transition = 'transform 180ms var(--ease-out), opacity 180ms var(--ease-out)';
      card.style.transform = semMovimento() ? 'none' : `translateX(${dx < 0 ? -100 : 100}%)`;
      card.style.opacity = '0';
      setTimeout(() => { if (!mudarDia(passo)) { card.style.cssText = ''; } }, 170);
    } else {
      card.style.transition = 'transform 300ms var(--ease-drawer)';
      card.style.transform = '';
    }
  };
  raiz.addEventListener('pointerup', soltar);
  raiz.addEventListener('pointercancel', soltar);
  // Um arraste que termina em cima de um botão do cartão não vale como toque.
  raiz.addEventListener('click', (e) => { if (bloquearClique) { e.stopPropagation(); e.preventDefault(); } }, true);
}

/** Anel e barras partem do valor antigo e vão até o novo (só quando mudou). */
function animarValores(el, antes) {
  const arco = $('.anel-arco', el);
  const fills = $$('.macros .barra-fill', el);
  const novoAnel = arco.getAttribute('stroke-dashoffset');
  const novos = fills.map((f) => f.style.transform);
  if (antes.anel === novoAnel && antes.fills.every((t, i) => t === novos[i])) return;
  arco.style.transition = 'none';
  arco.style.strokeDashoffset = antes.anel;
  fills.forEach((f, i) => { f.style.transition = 'none'; if (antes.fills[i]) f.style.transform = antes.fills[i]; });
  el.getBoundingClientRect();
  requestAnimationFrame(() => {
    arco.style.transition = '';
    arco.style.strokeDashoffset = novoAnel;
    fills.forEach((f, i) => { f.style.transition = ''; f.style.transform = novos[i]; });
  });
}

/** "Para fechar o dia": o que falta de carboidrato e gordura até a meta. */
function textoParaFechar(tot, metas) {
  if (!tot.kcal) return 'Comece pelo café da manhã: toque em + nas refeições, logo abaixo.';
  const fc = metas.carb ? R.statusMacro(metas.carb, tot.c).falta : 0;
  const fg = metas.fat ? R.statusMacro(metas.fat, tot.g).falta : 0;
  const fp = metas.protein ? R.statusMacro(metas.protein, tot.p).falta : 0;
  const c = fc >= 1 ? `${fmt.int(fc)} g de carboidrato` : '';
  const g = fg >= 1 ? `${fmt.int(fg)} g de gordura` : '';
  if (c && g) return `Para fechar o dia: cerca de ${c} e ${g}.`;
  if (c || g) return `Para fechar o dia: cerca de ${c || g}.`;
  if (fp >= 1) return `Falta proteína: cerca de ${fmt.int(fp)} g para o mínimo.`;
  return 'Macros do dia fechados. Agora é só manter.';
}

function contarMedidas(ck) {
  const m = medidasDoCheckin(ck);
  const leituras = [ck.skinfold_1_mm, ck.skinfold_2_mm, ck.skinfold_3_mm].filter((x) => num(x) !== null).length;
  return Object.keys(CAMPOS_FITA).filter((k) => m[k] !== null).length + (leituras === 3 ? 1 : 0);
}

/* ---------- 4c. Sheet: peso e gasto do dia ---------- */

const MARCADORES = [
  ['longao', 'Longão'], ['perna', 'Treino de perna'], ['fora', 'Comi fora'], ['sono', 'Dormi mal'], ['sal', 'Muito sal'],
];

function abrirPeso({ manual = false, manha = false } = {}) {
  if (!cache.settings) return;
  const data = !manha && estado.tela === 'hoje' ? estado.data : R.hojeSP();
  const d = derivados();
  const log = logDo(data);
  const registrado = d.pesos[data];
  const ant = R.pesoAnterior(d.pesos, data);
  const inicial = registrado !== undefined ? registrado : (ant ? ant.peso : cfg().pesoInicial);
  estado.peso = {
    data,
    manha, texto: fmt.d1(inicial),
    tocado: false,
    registrado: registrado !== undefined,
    manual: manual || !!(log && log.burned_source === 'manual'),
    kout: log && log.burned_source === 'manual' && num(log.kcal_burned) !== null ? String(Math.round(log.kcal_burned)) : '',
    tags: new Set((log && log.tags) || []),
    nota: (log && log.note) || '',
  };
  $('#peso-h').textContent = data === R.hojeSP() ? 'Peso e gasto de hoje' : 'Peso e gasto do dia';
  $('#peso-sub').textContent = `${dataMedia(data)} · dia ${R.diasEntre(cfg().inicio, data) + 1}`;
  if (manha) $('#peso-h').textContent = 'Qual é seu peso hoje?';
  $('#sheet-peso').classList.toggle('pesagem', manha);
  renderPeso();
  abrirSheet($('#sheet-peso'));
  posicionarRegua('peso-regua', num(estado.peso.texto));
}

function gastoAtualDoSheet() {
  const p = estado.peso;
  const log = logDo(p.data);
  if (p.manual) return num(p.kout);
  if (log && log.burned_source !== 'manual' && num(log.kcal_burned) !== null) return num(log.kcal_burned);
  return garminTotal(log);
}

function garminTotal(log) {
  if (!log || !log.garmin_synced_at) return null;
  const a = num(log.garmin_active_kcal);
  const b = num(log.garmin_bmr_kcal);
  return a === null && b === null ? null : (a || 0) + (b || 0);
}

function notaPeso() {
  const p = estado.peso;
  const d = derivados();
  const n = num(p.texto);
  if (!p.registrado && !p.tocado) return 'Ainda sem pesagem neste dia · ajuste e salve';
  if (n === null) return 'Digite o peso em kg';
  const ant = R.pesoAnterior(d.pesos, p.data);
  const pesos = { ...d.pesos, [p.data]: n };
  const m7 = R.mediaPeso7(pesos, p.data);
  const vs = ant ? `${sinal(n - ant.peso, fmt.d1)} kg vs ${ant.data === R.somarDias(p.data, -1) ? 'ontem' : diaMes(ant.data)}` : 'primeira pesagem';
  return `${vs} · média 7 dias ${fmt.d2(m7)}`;
}

function renderPeso() {
  const p = estado.peso;
  const log = logDo(p.data);
  const ingeridas = totaisDo(p.data).kcal;
  const gastas = gastoAtualDoSheet();
  const temGarmin = !!(log && log.garmin_synced_at);
  const horaG = temGarmin ? horaDe(log.garmin_synced_at) : null;

  let fonte;
  if (p.manual) fonte = '<span class="chip chip-26 num c-neutro"><span class="ponto cinza" aria-hidden="true"></span>Manual</span>';
  else if (temGarmin) fonte = `<span class="chip chip-26 num c-ok"><span class="ponto ok" aria-hidden="true"></span>Garmin · ${horaG}</span>`;
  else fonte = '<span class="chip chip-26 num c-neutro"><span class="ponto cinza" aria-hidden="true"></span>Sem dado</span>';

  const atualizar = `<button type="button" class="btn-atualizar press hit" data-acao="garmin-atualizar">
    ${ic(P.atualizar, 16, 2.2, ` style="transform: rotate(${estado.giro}deg)"`)}Atualizar</button>`;
  let bloco;
  if (p.manual) {
    bloco = `<div class="manual-campo"><label for="peso-kout">Total do dia</label>
      <input id="peso-kout" class="num" type="text" inputmode="numeric" enterkeyhint="done" autocomplete="off"
        value="${esc(p.kout)}" data-campo="peso-kout" data-seleciona><span class="unidade">kcal</span></div>`;
  } else if (temGarmin) {
    const a = num(log.garmin_active_kcal);
    const b = num(log.garmin_bmr_kcal);
    bloco = `<div class="garmin-linha"><div class="col2">
      <span class="garmin-valor num">${fmt.int(garminTotal(log))} <small>kcal</small></span>
      <span class="cc-hint num">ativas ${fmt.int(a || 0)} + repouso ${fmt.int(b || 0)} · até ${horaG}</span></div>${atualizar}</div>`;
  } else {
    bloco = `<div class="garmin-linha"><div class="col2">
      <span class="garmin-valor num">— <small>kcal</small></span>
      <span class="cc-hint">${API_URL ? 'Ainda sem dados do Garmin neste dia' : 'Garmin ainda não configurado'}</span></div>${atualizar}</div>`;
  }

  const tags = MARCADORES.map(([k, rot]) => `<button type="button" class="marcador press" data-acao="peso-tag" data-tag="${k}" aria-pressed="${p.tags.has(k)}">${rot}</button>`).join('');

  $('#peso-corpo').innerHTML = `
    <div class="cartao-campo">
      <div class="cc-topo"><label for="peso-input" class="cc-titulo">Peso</label><span class="cc-hint">em jejum, depois do banheiro</span></div>
      <div class="stepper-centro"><input id="peso-input" class="num" type="text" inputmode="decimal" enterkeyhint="done"
        autocomplete="off" value="${esc(p.texto)}" data-campo="peso" data-seleciona aria-label="Peso em kg (também dá para digitar)"><span class="unidade">kg</span></div>
      ${reguaPesoHTML(num(p.texto))}
      <p class="stepper-nota num" aria-live="polite" id="peso-nota">${notaPeso()}</p>
    </div>

    ${p.manha ? '' : `<div class="cartao-campo g12">
      <div class="cc-topo"><span class="cc-titulo">${ic(P.raio, 16, 2, ' style="color: var(--azul-icone)"')}Calorias gastas</span>${fonte}</div>
      ${bloco}
      <div class="linha-chave"><label for="peso-manual" id="lbl-manual">Inserir manualmente</label>${chaveHTML('peso-manual', p.manual, 'data-muda="peso-manual"')}</div>
      <div class="linha-saldo" aria-live="polite">
        <div><span class="cc-hint">Ingeridas, das refeições</span><span class="v num">${fmt.int(ingeridas)} kcal</span></div>
        <div><span class="cc-hint">Saldo até agora</span><span class="v num" id="peso-saldo">${gastas === null ? '—' : sinal(ingeridas - gastas)} kcal</span></div>
      </div>
    </div>`}
    <button type="button" class="btn-principal btn-salvar-grande press mt-auto" data-acao="peso-salvar">${p.manha ? 'Registrar peso' : 'Salvar'}</button>`;
  posicionarRegua('peso-regua', num(p.texto));
}

/** Régua do peso: 0,1 kg por tracinho, 20 kg para cada lado do peso inicial. */
function reguaPesoHTML(valor) {
  const base = Math.round(valor || cfg().pesoInicial || 75);
  return reguaHTML('peso-regua', {
    min: Math.max(30, base - 20), max: Math.min(250, base + 20), passo: 0.1, px: 12, maior: 10, rotuloCada: 10,
    valor, rotulo: 'Peso, deslize para os lados', unidade: 'kg', fmtRotulo: (v) => String(Math.round(v)),
    onChange: (v) => {
      const p = estado.peso;
      p.texto = fmt.d1(v);
      p.tocado = true;
      $('#peso-input').value = p.texto;
      $('#peso-nota').textContent = notaPeso();
    },
  });
}

function atualizarSaldoPeso() {
  const ingeridas = totaisDo(estado.peso.data).kcal;
  const g = gastoAtualDoSheet();
  const el = $('#peso-saldo');
  if (el) el.textContent = `${g === null ? '—' : sinal(ingeridas - g)} kcal`;
}

function salvarPeso() {
  const p = estado.peso;
  const log = logDo(p.data);
  const campos = {};
  if (p.manha || p.tocado || p.registrado) {
    const n = num(p.texto);
    if (n === null || n < 30 || n > 250) { aviso('Confira o peso: use kg, por exemplo 75,4.'); $('#peso-input').focus(); return; }
    campos.weight_kg = arred(n, 2);
  }
  if (!p.manha && p.manual) {
    const k = num(p.kout);
    if (k !== null) { campos.kcal_burned = Math.round(k); campos.burned_source = 'manual'; }
  } else if (!p.manha && log && log.burned_source === 'manual') {
    // Voltou para o Garmin: o valor do relógio (se houver) passa a valer.
    campos.burned_source = log.garmin_synced_at ? 'garmin' : null;
    campos.kcal_burned = garminTotal(log);
  }
  salvarDia(p.data, campos);
  vibrar(10);
  fecharSheet();
  renderTelaAtual();
}

let garminBuscando = false;

/** Busca no Garmin o gasto do dia até a última sincronização do relógio (botão "Atualizar"). */
async function atualizarGarmin() {
  if (garminBuscando) return;
  estado.giro += 360;
  $$('.btn-atualizar svg, .mini-atualizar svg').forEach((s) => { s.style.transform = `rotate(${estado.giro}deg)`; });
  if (MODO_LOCAL || !API_URL) { aviso('A sincronização com o Garmin precisa da api/ publicada (veja o README).', { duracao: 6000 }); return; }
  if (!navigator.onLine) { aviso('Sem conexão. O valor manual continua funcionando.'); return; }
  const pesoAberto = sheetAtual === $('#sheet-peso') && estado.peso;
  const data = pesoAberto ? estado.peso.data : (estado.tela === 'hoje' ? estado.data : R.hojeSP());
  garminBuscando = true;
  document.body.classList.add('garmin-buscando');
  aviso('Buscando no Garmin…', { duracao: 60000 });
  try {
    await chamarApi('/garmin/sync', { date: data });
    await processarFila();
    await baixarDoServidor({ forcar: true });
    if (sheetAtual === $('#sheet-peso')) renderPeso();
    else renderTelaAtual();
    const log = logDo(data);
    if (!log || !log.garmin_synced_at) aviso('O Garmin ainda não tem dados deste dia.');
    else if (log.burned_source === 'manual') aviso(`Garmin: ${fmt.int(garminTotal(log))} kcal até ${horaDe(log.garmin_synced_at)}. O valor manual continua valendo.`, { duracao: 6000 });
    else aviso(`${fmt.int(garminTotal(log))} kcal gastas até ${horaDe(log.garmin_synced_at)}, a última sincronização do relógio`, { duracao: 5000 });
  } catch (e) {
    const motivo = e && (e.status === 422 || e.status === 503) ? e.message : 'Não deu para falar com o Garmin agora.';
    aviso(`${motivo} O valor manual continua funcionando.`, { duracao: 7000 });
  } finally {
    garminBuscando = false;
    document.body.classList.remove('garmin-buscando');
  }
}

/* ---------- 4d. Sheet: adicionar alimento ----------
   Busca ao vivo nos seus alimentos e na TACO; tocar num alimento sobe o painel com a régua
   de gramas. Adicionar não fecha o sheet: o item entra em "Nesta refeição" e dá para seguir. */

/** Refeição que o "+" já traz escolhida: a do horário; se ela foi registrada há mais de uma hora,
    a mais próxima ainda sem registro. */
function refeicaoSugerida(lista, dia) {
  const atual = refeicaoAgora(lista);
  const itens = atual ? itensDaRefeicao(dia, atual.id) : [];
  if (!itens.length) return atual;
  const agora = R.minutos(R.horaSP());
  if (dia === R.hojeSP() && agora - R.minutos(horaReal(itens)) < 60) return atual;
  const livres = lista.filter((m) => m.default_time && !itensDaRefeicao(dia, m.id).length)
    .sort((a, b) => Math.abs(R.minutos(a.default_time) - agora) - Math.abs(R.minutos(b.default_time) - agora));
  return livres[0] || atual;
}

function abrirAdd({ mealId = null, data = null, foodId = null, dietaId = null, dia: diaPlano = null } = {}) {
  if (!cache.settings) return;
  if (dietaId) { abrirAddDieta({ dietaId, mealId, foodId, dia: diaPlano }); return; }
  let dia = data;
  if (!dia) dia = estado.tela === 'refeicao' && estado.refeicao ? estado.refeicao.data : (estado.tela === 'hoje' ? estado.data : R.hojeSP());
  const lista = opcoesDoDia(dia);
  let meal = mealId && mealId !== OUTROS ? mealId : null;
  if (!meal && estado.tela === 'refeicao' && estado.refeicao && estado.refeicao.mealId !== OUTROS) meal = estado.refeicao.mealId;
  if (!meal) { const plano = refeicoesNaDieta(dietaDoDia(dia)); const a = refeicaoSugerida(plano.length ? plano : lista, dia); meal = a ? a.id : (lista[0] && lista[0].id); }
  const f = foodId ? derivados().alimentos.get(foodId) : null;
  estado.add = { data: dia, mealId: meal, foodId: f ? f.id : null, gramas: f ? gramasSugeridas(f) : '', busca: '', novoItem: null,
    modo: f ? modoInicial(f, num(gramasSugeridas(f))) : 'g', definindoUn: false, editId: null, dietaId: null };
  mostrarAdd(f);
}

const diaPorExtenso = (dia) => (dia === R.hojeSP() ? 'Hoje' : dataMedia(dia));

/** Sheet de adicionar montando a dieta: o item vai para o plano da refeição, não para o dia.
    Com `dia`, só para a refeição prevista daquele dia. */
function abrirAddDieta({ dietaId, mealId = null, foodId = null, editId = null, gramas = null, dia = null }) {
  const d = dietaPorId(dietaId);
  if (!d) return;
  const lista = refeicoesNaDieta(d);
  const meal = mealId && derivados().refeicoes.has(mealId) ? mealId : (lista[0] && lista[0].id);
  const f = foodId ? derivados().alimentos.get(foodId) : null;
  const g = gramas !== null ? paraCampo(gramas, 1) : (f ? gramasSugeridas(f) : '');
  estado.add = { data: dia || R.hojeSP(), dia, mealId: meal, foodId: f ? f.id : null, gramas: g, busca: '', novoItem: null,
    modo: f ? modoInicial(f, num(g)) : 'g', definindoUn: false, editId, dietaId };
  if (editId) { abrirEditarAdd(f, num(g) || 0, nomeRefeicao(meal), dia ? diaPorExtenso(dia) : `Dieta · ${d.name}`); return; }
  mostrarAdd(f);
}

function mostrarAdd(f) {
  $('#add-busca').value = '';
  $('#sheet-add').classList.remove('is-editando');
  renderAdd();
  abrirSheet($('#sheet-add'));
  $('#add-lista').scrollTop = 0;
  if (f) posicionarRegua('add-regua', valorReguaAdd(num(estado.add.gramas)));
  carregarTaco().catch(() => {});   // já baixa a TACO: a busca fica instantânea
}

function gramasSugeridas(f) {
  const g = num(f.last_grams) || num(f.unit_g) || 100;
  return paraCampo(g, 1);
}

/** Abre em unidades só quando o peso é um número inteiro delas (a régua de unidades não tem meio). */
function modoInicial(f, g) {
  const un = num(f.unit_g);
  return un && g && Math.abs(g / un - Math.round(g / un)) < 0.001 ? 'un' : 'g';
}

/** O alimento do painel: o escolhido ou, ao editar um item, o do item com os valores gravados nele. */
function alimentoDoAdd() {
  const a = estado.add;
  if (!a) return null;
  const f = a.foodId ? derivados().alimentos.get(a.foodId) : null;
  if (!a.editId || a.dietaId) return f || null;
  const e = cache.meal_entries.find((x) => x.id === a.editId);
  if (!e) return null;
  return { ...(f || {}), id: f ? f.id : null, name: e.food_name || (f && f.name) || 'Alimento', last_grams: null,
    kcal_100g: e.kcal_100g, protein_100g: e.protein_100g, carb_100g: e.carb_100g, fat_100g: e.fat_100g };
}

/**
 * Segurar um alimento na refeição abre o mesmo painel de adicionar, já com a quantidade do
 * item: régua, gramas ou unidades, kcal e macros ao vivo. Salvar troca só as gramas do item.
 */
function abrirEditarItem(id) {
  const e = cache.meal_entries.find((x) => x.id === id);
  if (!cache.settings) return;
  if (!e) {                        // ainda prevista: muda o alimento só na refeição deste dia
    const r = estado.refeicao;
    const plano = r && planoDaRefeicao(r.data, r.mealId);
    const it = plano && plano.itens.find((x) => x.id === id);
    if (it) abrirAddDieta({ dietaId: plano.dieta.id, mealId: r.mealId, foodId: it.food_id, editId: id, gramas: it.grams, dia: r.data });
    return;
  }
  const f = e.food_id ? derivados().alimentos.get(e.food_id) : null;
  const g = num(e.grams) || 0;
  estado.add = { data: e.date, mealId: e.meal_type_id, foodId: f ? f.id : null, gramas: paraCampo(g, 1), busca: '', novoItem: null,
    modo: f ? modoInicial(f, g) : 'g', definindoUn: false, editId: e.id, dietaId: null };
  abrirEditarAdd(f, g, nomeRefeicao(e.meal_type_id), e.date === R.hojeSP() ? 'Hoje' : dataMedia(e.date));
}

function abrirEditarAdd(f, g, refeicao, quando) {
  const sheet = $('#sheet-add');
  sheet.classList.add('is-editando');
  $('#add-prato').hidden = $('#add-tipos').hidden = true;
  $('#add-h').textContent = 'Editar alimento';
  $('#add-sub').textContent = `${refeicao} · ${quando}`;
  $('#add-lista').innerHTML = '';
  $('#add-painel').classList.remove('is-aberto');
  renderAddPainel();
  abrirSheet(sheet);
  posicionarRegua('add-regua', valorReguaAdd(g));
}

/** Muda os itens da refeição no plano ou, com `dia`, só na prevista daquele dia. Devolve o desfazer. */
function trocarItensDoPlano({ dietaId, mealId, dia }, fn) {
  const d = dietaPorId(dietaId);
  if (!d) return () => {};
  if (dia) return mudarDiaDoPlano(dietaId, mealId, dia, fn(itensDaDieta(d, mealId, dia).slice()));
  const antes = d.meals;
  mudarItensDieta(dietaId, mealId, fn);
  return () => { const x = dietaPorId(dietaId); if (x) salvarDieta(x, { meals: antes }); };
}

function salvarEdicaoItem() {
  const a = estado.add;
  if (a.dietaId) {
    const g = num(a.gramas);
    if (!g || g <= 0) return;
    const desfazer = trocarItensDoPlano(a, (itens) => itens.map((it) => (it.id === a.editId ? { ...it, grams: arred(g, 1) } : it)));
    vibrar(10);
    fecharSheet();
    renderTelaAtual();
    const f = alimentoDoAdd();
    aviso(`${f ? f.name : 'Alimento'} · ${fmt.ate1(arred(g, 1))} g${a.dia ? '' : ' na dieta'}`, { acao: 'Desfazer', fn: () => { desfazer(); renderTelaAtual(); } });
    return;
  }
  const e = cache.meal_entries.find((x) => x.id === a.editId);
  const g = num(a.gramas);
  if (!e || !g || g <= 0) return;
  const antes = { ...e };
  gravarLinha('meal_entries', { ...e, grams: arred(g, 1) });
  const f = e.food_id && derivados().alimentos.get(e.food_id);
  if (f) gravarLinha('foods', { ...f, last_grams: arred(g, 1) });
  processarFila();
  vibrar(10);
  fecharSheet();
  renderTelaAtual();
  aviso(`${e.food_name || 'Alimento'} · ${fmt.ate1(arred(g, 1))} g`, {
    acao: 'Desfazer',
    fn: () => { gravarLinha('meal_entries', antes); processarFila(); renderTelaAtual(); },
  });
}

function opcoesDoDia(dia) {
  const plano = dietaDoDia(dia);
  const base = plano ? refeicoesNaDieta(plano) : [];
  const ids = new Set(base.map((m) => m.id));
  const usadas = new Set(entradasDo(dia).map((e) => e.meal_type_id));
  const outras = cache.meal_types.filter((m) => !ids.has(m.id) && (m.active || usadas.has(m.id)));
  return [...base, ...outras.sort(porHorario)];
}

function renderPrato(a) {
  const box = $('#add-prato');
  const campo = (nome, label, dica) => `<label>${label}<input name="${nome}" inputmode="${nome === 'nome' ? 'text' : 'decimal'}"
    maxlength="${nome === 'nome' ? 100 : 9}" data-campo="prato" placeholder="${dica}" value="${esc(a.prato?.[nome] ?? '')}"></label>`;
  box.innerHTML = `<form data-form="prato" class="registro">
    <h2>Prato completo</h2><p>Informe o total da porção que você comeu.</p>
    ${campo('nome', 'Nome do prato', 'Ex. Arroz, feijão e frango')}
    <div class="registro-grade">${campo('gramas', 'Peso (g)', '350')}${campo('kcal', 'Calorias (kcal)', '500')}</div>
    <p>Macros em gramas · opcional</p>
    <div class="registro-grade">${campo('proteina', 'Proteína', '–')}${campo('carboidrato', 'Carboidrato', '–')}${campo('gordura', 'Gordura', '–')}</div>
    <button class="btn-principal press" type="submit">Adicionar prato</button>
  </form>`;
}

function salvarPrato(form) {
  const a = estado.add;
  if (a.salvando) return;
  const v = Object.fromEntries(new FormData(form));
  const valores = R.pratoPorCem(v);
  if (!valores) return aviso('Confira o peso, as calorias e os macros do prato.');
  a.salvando = true;
  const e = gravarLinha('meal_entries', {
    id: novoId(), date: a.data, meal_type_id: a.mealId || null, food_id: null,
    food_name: v.nome.trim() || 'Prato completo',
    ...valores, created_at: momentoDoRegistro(a.data, a.mealId),
  });
  processarFila();
  pratoAdicionado(e);
}

function pratoAdicionado(e) {
  vibrar();
  fecharSheet();
  renderTelaAtual();
  aviso(`${nomeRefeicao(e.meal_type_id || OUTROS)} · ${fmt.int(R.macrosDoItem(e.grams, e).kcal)} kcal`, {
    acao: 'Desfazer', fn: () => { apagarLinha('meal_entries', e.id); processarFila(); renderTelaAtual(); },
  });
}

/* Registro por foto, em dois passos: copiar o prompt (já com a refeição escolhida) e colar a
   resposta da IA. O prompt (R.promptFoto) e a leitura (R.lerRespostaFoto) ficam juntos em regras.js. */
const nomeNoAdd = (a) => (a.mealId ? nomeRefeicao(a.mealId) : 'Refeição');

function renderFoto(a) {
  const box = $('#add-prato');
  const reais = itensDaRefeicao(a.data, a.mealId || OUTROS);
  const nome = nomeNoAdd(a);
  box.innerHTML = `<ol class="foto-passos">
      <li class="foto-passo${a.copiado ? ' is-feito' : ''}">
        <span class="fp-num" aria-hidden="true"><b>1</b>${ic(P.check, 15, 3)}</span>
        <div class="fp-corpo"><h2>Copie o prompt</h2>
          <p>Já vem com a refeição escolhida e o formato que o app lê.</p>
          <details class="fp-prompt"><summary>Ver o prompt</summary><pre id="foto-prompt" tabindex="0">${esc(R.promptFoto(nome))}</pre></details>
          <button type="button" class="${a.copiado ? 'btn-claro' : 'btn-principal'} press fp-botao" data-acao="foto-copiar">${ic(a.copiado ? P.check : P.copiar, 18, 2.2)}${a.copiado ? 'Copiado' : 'Copiar prompt'}</button></div></li>
      <li class="foto-passo">
        <span class="fp-num" aria-hidden="true"><b>2</b></span>
        <div class="fp-corpo"><h2>Cole a resposta</h2>
          <p>Na IA que você usa, anexe a foto, cole o prompt e envie. Depois copie a resposta inteira.</p>
          ${reais.length ? `<p class="fp-tem" id="fp-tem">${esc(nome)} já tem ${reais.length} ${reais.length === 1 ? 'alimento' : 'alimentos'}. O que fazer com a resposta?</p>
          <div class="fp-modo" role="radiogroup" aria-labelledby="fp-tem">
            <label><input type="radio" name="foto-modo" value="somar" data-muda="foto-modo"${a.trocar ? '' : ' checked'}><span>Juntar</span></label>
            <label><input type="radio" name="foto-modo" value="trocar" data-muda="foto-modo"${a.trocar ? ' checked' : ''}><span>Substituir</span></label></div>` : ''}
          <div class="fp-manual"${a.manual ? '' : ' hidden'}><textarea id="foto-json" data-campo="foto-json" rows="5" placeholder="Toque e segure aqui para colar" aria-label="Resposta da IA" autocapitalize="off" autocorrect="off" spellcheck="false"></textarea></div>
          <p class="fp-erro" id="foto-erro" role="alert"${a.erroFoto ? '' : ' hidden'}>${esc(a.erroFoto || '')}</p>
          <button type="button" class="${a.copiado ? 'btn-principal' : 'btn-claro'} press fp-botao" data-acao="foto-colar">${ic(P.colar, 18, 2.2)}Colar resposta</button></div></li>
    </ol>`;
}

async function copiarPrompt() {
  const a = estado.add;
  const texto = R.promptFoto(nomeNoAdd(a));
  let ok = true;
  try { await navigator.clipboard.writeText(texto); } catch (e) {
    // Sem permissão de área de transferência: seleciona o texto para a pessoa copiar.
    ok = false;
    const pre = $('#foto-prompt');
    pre.closest('details').open = true;
    getSelection().selectAllChildren(pre);
    aviso('Não deu para copiar sozinho. O prompt está selecionado: escolha Copiar.');
  }
  if (!ok || estado.add !== a) return;
  vibrar(10);
  a.copiado = true;
  a.erroFoto = null;
  renderFoto(a);
}

function erroDaFoto(texto) {
  const a = estado.add;
  a.erroFoto = texto;
  const el = $('#foto-erro');
  if (!el) return;
  el.textContent = texto;
  el.hidden = false;
  if (!semMovimento()) el.animate([{ opacity: 0, transform: 'translateY(-4px)' }, { opacity: 1, transform: 'none' }], { duration: 180, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' });
}

async function colarResposta() {
  const a = estado.add;
  let texto = '';
  const campo = $('#foto-json');
  if (a.manual && campo && campo.value.trim()) texto = campo.value;
  else {
    try { texto = await navigator.clipboard.readText(); } catch (e) { texto = null; }
    if (estado.add !== a) return;
    if (texto === null) {          // o navegador não deixou ler: a pessoa cola no campo
      a.manual = true;
      const caixa = $('.fp-manual');
      caixa.hidden = false;
      $('textarea', caixa).focus();
      erroDaFoto('O navegador não liberou a colagem automática. Cole a resposta no campo acima.');
      return;
    }
  }
  aplicarFoto(texto);
}

/** Interpreta, valida e grava os alimentos na refeição escolhida. Com erro, nada é gravado. */
function aplicarFoto(texto) {
  const a = estado.add;
  if (a.salvando) return;
  const r = R.lerRespostaFoto(texto);
  if (r.erro) { erroDaFoto(r.erro); return; }
  a.salvando = true;
  const chave = a.mealId || OUTROS;
  const antigos = a.trocar ? itensDaRefeicao(a.data, chave).map((e) => ({ ...e })) : [];
  const base = new Date(antigos.length && antigos[0].created_at ? antigos[0].created_at : momentoDoRegistro(a.data, a.mealId)).getTime();
  antigos.forEach((e) => apagarLinha('meal_entries', e.id));
  const novos = r.itens.map((it, i) => gravarLinha('meal_entries', {
    id: novoId(), date: a.data, meal_type_id: a.mealId || null, food_id: null, food_name: it.nome,
    grams: it.grams, kcal_100g: it.kcal_100g, protein_100g: it.protein_100g, carb_100g: it.carb_100g, fat_100g: it.fat_100g,
    created_at: new Date(base + i * 1000).toISOString(),   // 1 s entre itens mantém a ordem da resposta
  }));
  processarFila();
  vibrar(12);
  estado.confirmou = chave;
  fecharSheet();
  renderTelaAtual();
  const kcal = R.somarItens(novos).kcal;
  aviso(`${nomeRefeicao(chave)}: ${novos.length} ${novos.length === 1 ? 'alimento' : 'alimentos'}, ${fmt.int(kcal)} kcal${r.avisos.length ? `. Confira ${r.avisos.join(' e ')}: os macros não batem com as calorias` : ''}`, {
    duracao: r.avisos.length ? 9000 : 6000,
    acao: 'Desfazer',
    fn: () => {
      novos.forEach((e) => apagarLinha('meal_entries', e.id));
      antigos.forEach((e) => gravarLinha('meal_entries', e));
      processarFila();
      renderTelaAtual();
    },
  });
}

/* ----- Seletor da refeição: fichas em ordem de horário; o realce desliza até a escolhida ----- */

function fichasDoAdd(a) {
  const d = a.dietaId && dietaPorId(a.dietaId);
  if (d) {
    return refeicoesNaDieta(d).map((m) => {
      const kcal = R.somarItens(itensDietaValores(d, m.id, a.dia)).kcal;
      return { id: m.id, nome: m.name, hora: m.default_time || '', sub: kcal ? `${fmt.int(kcal)} kcal` : 'vazia', tipo: kcal ? 'prevista' : 'vazia' };
    });
  }
  const info = new Map(refeicoesNaLinha(a.data).map((r) => [r.id, r]));
  const fichas = opcoesDoDia(a.data).map((m) => {
    const r = info.get(m.id);
    const tipo = r ? r.tipo : 'vazia';
    return { id: m.id, nome: m.name, hora: r ? r.hora : m.default_time || '', tipo, sub: tipo === 'real' ? `${fmt.int(r.kcal)} kcal` : tipo === 'prevista' ? 'prevista' : 'vazia' };
  }).sort((x, y) => (R.minutos(x.hora) ?? 1440) - (R.minutos(y.hora) ?? 1440));
  return [...fichas, { id: '', nome: 'Outros', hora: '', sub: 'fora do plano', tipo: 'vazia' }];
}

function renderFichas(a) {
  const box = $('#add-refeicoes');
  const fichas = fichasDoAdd(a);
  const chave = JSON.stringify([a.data, a.dietaId, fichas]);
  const nova = box.dataset.chave !== chave;
  if (nova) {
    box.dataset.chave = chave;
    box.innerHTML = `<span class="ficha-realce" aria-hidden="true"></span>${fichas.map((f) => `<button type="button" class="ficha is-${f.tipo}" role="radio" data-acao="add-refeicao" data-meal="${f.id}">
      <span class="ficha-hora num">${f.hora || '·'}</span><span class="ficha-nome">${esc(f.nome)}</span><span class="ficha-sub num">${f.sub}</span></button>`).join('')}`;
  }
  const i = Math.max(0, fichas.findIndex((f) => f.id === (a.mealId || '')));
  $$('.ficha', box).forEach((b, k) => { b.setAttribute('aria-checked', String(k === i)); b.tabIndex = k === i ? 0 : -1; });
  requestAnimationFrame(() => {
    const alvo = $$('.ficha', box)[i];
    if (!alvo) return;
    const realce = $('.ficha-realce', box);
    if (nova) realce.style.transition = 'none';
    realce.style.transform = `translateX(${alvo.offsetLeft}px)`;
    if (nova) { realce.getBoundingClientRect(); realce.style.transition = ''; }
    box.scrollTo({ left: alvo.offsetLeft - (box.clientWidth - alvo.offsetWidth) / 2, behavior: nova || semMovimento() ? 'auto' : 'smooth' });
  });
}

function renderAdd() {
  const a = estado.add;
  const d = a.dietaId && dietaPorId(a.dietaId);
  const plano = !d && dietaDoDia(a.data);
  const tipo = a.tipo || 0;
  $('#add-tipos').hidden = !!d;
  if (!d) {
    const opcoes = $('#add-tipos');
    if (!opcoes.childElementCount) opcoes.innerHTML = segmentadoHTML({ acao: 'add-tipo', opcoes: ['Alimento', 'Prato', 'Foto'], sel: tipo, rotulo: 'Forma de registro' });
    $('.seg-ind', opcoes).style.transform = `translateX(${tipo * 100}%)`;
    $$('.seg-btn', opcoes).forEach((botao, i) => botao.setAttribute('aria-pressed', String(tipo === i)));
  }
  $('#add-prato').hidden = !tipo;
  $('.busca-add').hidden = $('#add-lista').hidden = !!tipo;
  const meal = derivados().refeicoes.get(a.mealId);
  $('#add-h').textContent = meal ? `Adicionar ${artigo(meal.name)} ${minuscula(meal.name)}` : 'Adicionar em Outros';
  $('#add-refeicoes').hidden = !!a.dia;   // a prevista do dia já diz qual é a refeição
  $('#add-sub').textContent = a.dia ? `${diaPorExtenso(a.dia)} · ${d.name}` : d ? `Dieta · ${d.name}` : (a.data === R.hojeSP() ? 'Hoje' : dataMedia(a.data)) + (plano ? ' · ' + plano.name : '');
  renderFichas(a);
  if (tipo) { renderAddPainel(); if (tipo === 2) renderFoto(a); else renderPrato(a); return; }
  $('#add-prato').replaceChildren();
  renderAddLista();
  renderAddPainel();
}

/** Mais usados na refeição: contagem do histórico; completa com os mais usados no geral. */
function maisUsados(mealId) {
  const d = derivados();
  const cont = new Map();
  cache.meal_entries.forEach((e) => {
    if (e.meal_type_id === mealId && e.food_id) cont.set(e.food_id, (cont.get(e.food_id) || 0) + 1);
  });
  const ativos = (f) => f && !f.archived;
  const lista = [...cont.entries()].sort((x, y) => y[1] - x[1]).map(([id]) => d.alimentos.get(id)).filter(ativos);
  const vistos = new Set(lista.map((f) => f.id));
  cache.foods.filter((f) => ativos(f) && !vistos.has(f.id))
    .sort((x, y) => (num(y.use_count) || 0) - (num(x.use_count) || 0))
    .forEach((f) => lista.push(f));
  return lista.slice(0, 8);
}

function porCemTexto(f, comUnidade = false) {
  const u = comUnidade ? ' g' : '';
  return `${fmt.int(num(f.kcal_100g) || 0)} kcal · P ${fmt.ate1(num(f.protein_100g) || 0)}${u} · C ${fmt.ate1(num(f.carb_100g) || 0)}${u} · G ${fmt.ate1(num(f.fat_100g) || 0)}${u}`;
}

/** Ordem da busca: começa com o termo, depois uma palavra começa com ele, depois o resto. */
function notaBusca(nome, q) {
  const n = R.normalizar(nome);
  const w = q.split(/[\s,]+/)[0];
  return n.startsWith(q) ? 0 : n.split(/[\s,()/-]+/).some((p) => p.startsWith(w)) ? 1 : 2;
}

/** Nome com o trecho buscado em destaque (ignora acentos e maiúsculas). */
function destacar(nome, q) {
  const palavras = q.split(/[\s,]+/).filter(Boolean);
  if (!palavras.length) return esc(nome);
  const chars = [...nome];
  const norm = chars.map((c) => (c === ' ' ? ' ' : R.normalizar(c) || c)).join('');
  const marca = new Array(chars.length).fill(false);
  palavras.forEach((p) => {
    const i = norm.indexOf(p);
    if (i >= 0 && norm.length === chars.length) for (let k = i; k < i + p.length; k++) marca[k] = true;
  });
  let html = ''; let aberto = false;
  chars.forEach((c, k) => {
    if (marca[k] && !aberto) { html += '<mark>'; aberto = true; }
    if (!marca[k] && aberto) { html += '</mark>'; aberto = false; }
    html += esc(c);
  });
  return html + (aberto ? '</mark>' : '');
}

/** Linha de alimento: nome, macros por 100 g coloridos e as kcal em destaque à direita. */
function linhaAlimentoHTML({ acao, dados, nome, q, kcal, p, c, g, origem = '', selecionado = false }) {
  return `<button type="button" class="ali press" data-acao="${acao}" ${dados} aria-pressed="${selecionado}">
    <span class="ali-texto"><span class="ali-nome">${q ? destacar(nome, q) : esc(nome)}</span>
      <span class="ali-macros num">${origem ? `<span class="ali-origem">${origem}</span>` : ''}${macrosIcHTML({ p, c, g })}</span></span>
    <span class="ali-kcal num"><b>${fmt.int(kcal || 0)}</b><small>kcal/100g</small></span>
    <span class="ali-check" aria-hidden="true">${ic(P.check, 14, 3)}</span></button>`;
}

/** "Nesta refeição": o que já foi adicionado, com as kcal de cada item e o total. */
function nestaRefeicaoHTML() {
  const a = estado.add;
  const naDieta = !!a.dietaId;
  const itens = naDieta ? itensDietaValores(dietaPorId(a.dietaId), a.mealId, a.dia) : itensDaRefeicao(a.data, a.mealId);
  if (!itens.length) return naDieta ? '' : naDietaHTML();
  const t = R.somarItens(itens);
  const linhas = itens.map((e) => {
    const v = R.macrosDoItem(e.grams, e);
    return `<li class="nr-item${a.novoItem === e.id ? ' entrou' : ''}">
      <span class="nr-texto"><span class="nr-nome">${esc(e.food_name || 'Alimento')}</span><span class="nr-sub num"><span class="nr-g">${fmt.ate1(num(e.grams))} g</span>${macrosIcHTML(v, { int: true })}</span></span>
      <span class="nr-kcal num">${fmt.int(v.kcal)}<small> kcal</small></span>
      <button type="button" class="nr-tirar press hit" data-acao="${naDieta ? 'dieta-tirar' : 'add-tirar'}" data-id="${e.id}" aria-label="Tirar ${esc(e.food_name || 'item')}">${ic(P.menos, 14, 2.6)}</button></li>`;
  }).join('');
  a.novoItem = null;
  return `<section class="nesta" aria-label="${naDieta && !a.dia ? 'Na dieta' : 'Nesta refeição'}">
    <div class="nesta-topo"><h2>${naDieta && !a.dia ? 'Na dieta' : 'Nesta refeição'}</h2><span class="nesta-total num"><b>${fmt.int(t.kcal)}</b> kcal ${macrosIcHTML(t, { int: true })}</span></div>
    <ol class="nesta-lista">${linhas}</ol></section>${naDieta ? '' : naDietaHTML()}`;
}

/** Adicionando ao dia numa refeição que tem dieta: o que está previsto e ainda não entrou, a um toque. */
function naDietaHTML() {
  const a = estado.add;
  const d = dietaDoDia(a.data);
  if (!d) return '';
  const ja = new Set(itensDaRefeicao(a.data, a.mealId).map((e) => e.food_id));
  const faltam = itensDietaValores(d, a.mealId).filter((it) => !ja.has(it.food_id));
  if (!faltam.length) return '';
  return `<h3 class="lista-sec">Na sua dieta <small>${esc(d.name)}</small></h3>
    ${faltam.map((it) => {
      const v = R.macrosDoItem(it.grams, it);
      return `<button type="button" class="ali press" data-acao="add-da-dieta" data-id="${it.food_id}" data-g="${it.grams}" aria-pressed="${it.food_id === a.foodId}">
        <span class="ali-texto"><span class="ali-nome">${esc(it.food_name)}</span>
          <span class="ali-macros num"><span class="ali-origem">${fmt.ate1(it.grams)} g</span>${macrosIcHTML(v, { int: true })}</span></span>
        <span class="ali-kcal num"><b>${fmt.int(v.kcal)}</b><small>kcal</small></span>
        <span class="ali-check" aria-hidden="true">${ic(P.check, 14, 3)}</span></button>`;
    }).join('')}`;
}

/** Seção "Tabela TACO" abaixo dos resultados de uma busca. */
let tacoMostrados = [];
function tacoNaListaHTML(busca, acao, limite) {
  if (!taco) return '';
  const q = R.normalizar(busca);
  // O que já foi copiado para "Meus alimentos" aparece só lá.
  tacoMostrados = buscarNaTaco(busca, limite + 10).filter((t) => !alimentoComNome(t.nome)).slice(0, limite);
  if (!tacoMostrados.length) return '';
  return `<h3 class="lista-sec">Tabela TACO <small>${tacoMostrados.length} ${tacoMostrados.length === 1 ? 'resultado' : 'resultados'}</small></h3>
    ${tacoMostrados.map((t, i) => linhaAlimentoHTML({ acao, dados: `data-i="${i}"`, nome: t.nome, q, kcal: t.kcal, p: t.p, c: t.c, g: t.g, origem: 'TACO' })).join('')}`;
}

function renderAddLista() {
  const a = estado.add;
  const q = R.normalizar(a.busca);
  let html;
  if (q) {
    const meus = cache.foods.filter((f) => !f.archived && casaBusca(f.name, q))
      .sort((x, y) => notaBusca(x.name, q) - notaBusca(y.name, q) || x.name.localeCompare(y.name, 'pt-BR'));
    const linhas = meus.map((f) => linhaAlimentoHTML({ acao: 'add-escolher', dados: `data-id="${f.id}"`, nome: f.name, q,
      kcal: num(f.kcal_100g), p: num(f.protein_100g), c: num(f.carb_100g), g: num(f.fat_100g), selecionado: f.id === a.foodId })).join('');
    const tacoHTML = tacoNaListaHTML(a.busca, 'add-taco', 40);
    const nada = !meus.length && !tacoHTML;
    html = `${meus.length ? `<h3 class="lista-sec">Seus alimentos</h3>${linhas}` : ''}${tacoHTML}
      ${nada ? `<p class="lista-vazia">${taco ? `Nada com “${esc(a.busca.trim())}”.` : 'Buscando na tabela TACO…'}</p>` : ''}
      <button type="button" class="ali-novo press" data-acao="add-novo">${ic(P.mais, 16, 2.4)}Cadastrar “${esc(a.busca.trim())}”</button>`;
    if (!taco) carregarTaco().then(() => { if (estado.add && estado.add.busca === a.busca) renderAddLista(); }).catch(() => {});
  } else {
    const usados = maisUsados(a.mealId).map((f) => linhaAlimentoHTML({ acao: 'add-escolher', dados: `data-id="${f.id}"`, nome: f.name, q: '',
      kcal: num(f.kcal_100g), p: num(f.protein_100g), c: num(f.carb_100g), g: num(f.fat_100g), selecionado: f.id === a.foodId })).join('');
    html = `${nestaRefeicaoHTML()}
      <div class="lista-sec-linha"><h3 class="lista-sec">Mais usados</h3><button type="button" class="link link-13 hit" data-acao="ver-alimentos">Ver todos</button></div>
      ${usados}
      <button type="button" class="ali-novo press" data-acao="add-novo">${ic(P.mais, 16, 2.4)}Cadastrar novo alimento</button>`;
  }
  $('#add-lista').innerHTML = html;
}

/** Escolhe um alimento no sheet (já existente ou recém-copiado) e sobe o painel. */
function escolherNoAdd(f) {
  const a = estado.add;
  if (a.foodId !== f.id) { a.foodId = f.id; a.gramas = gramasSugeridas(f); a.modo = modoInicial(f, num(a.gramas)); a.definindoUn = false; }
  $$('#add-lista .ali[data-id]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.id === a.foodId)));
  renderAddPainel();
  vibrar(5);
}

function renderAddPainel() {
  const a = estado.add;
  const f = alimentoDoAdd();
  const painel = $('#add-painel');
  const sheet = $('#sheet-add');
  if (!f) {
    painel.classList.remove('is-aberto');
    sheet.classList.remove('com-painel');
    return;
  }
  let g = num(a.gramas) || 0;
  const un = num(f.unit_g);
  const rotUn = esc(f.unit_label || 'un');
  if (!un) a.modo = 'g';
  const emUn = a.modo === 'un';
  // Em unidades a quantidade é sempre inteira: arredonda o peso para o número de unidades mais perto.
  if (emUn && Math.abs(g / un - Math.round(g / un)) >= 0.001) { g = Math.max(1, Math.round(g / un)) * un; a.gramas = paraCampo(arred(g, 1)); }
  const sugestoes = [];
  if (num(f.last_grams)) sugestoes.push([num(f.last_grams), `Última · ${fmt.ate1(num(f.last_grams))} g`]);
  if (un) [1, 2, 3].forEach((n) => { if (n * un !== num(f.last_grams)) sugestoes.push([n * un, `${n} ${rotUn} · ${fmt.ate1(n * un)} g`]); });
  if (!un && !sugestoes.some(([v]) => v === 100)) sugestoes.push([100, '100 g']);
  const unidades = un
    ? `<div class="seg-medida" role="group" aria-label="Medir em">
        <button type="button" class="press" data-acao="add-modo" data-modo="g" aria-pressed="${!emUn}">Gramas</button>
        <button type="button" class="press" data-acao="add-modo" data-modo="un" aria-pressed="${emUn}">Unidades <small>1 ${rotUn} = ${fmt.ate1(un)} g</small></button></div>`
    : !f.id ? ''
    : (a.definindoUn
      ? `<div class="def-un"><span>1</span>
          <input id="add-un-rot" type="text" maxlength="12" placeholder="un" value="un" aria-label="Nome da unidade (ex.: fatia, colher)" autocomplete="off">
          <span>=</span><input id="add-un-g" class="num" type="text" inputmode="decimal" placeholder="50" aria-label="Gramas de uma unidade" autocomplete="off">
          <span>g</span><button type="button" class="btn-mini press" data-acao="add-un-salvar">Salvar</button></div>`
      : '<button type="button" class="link-un press" data-acao="add-un-definir">+ Definir uma unidade (ex.: 1 fatia = 25 g)</button>');
  // Unidades: só setas para tirar ou pôr uma (sempre inteiro). Gramas: a régua.
  const regua = emUn
    ? `<div class="un-passo" role="group" aria-label="Quantidade em ${rotUn}">
        <button type="button" class="stepper-btn press" data-acao="add-un-passo" data-passo="-1" id="add-un-menos" aria-label="Uma ${rotUn} a menos">${ic(P.voltar, 22, 2.4)}</button>
        <p class="un-passo-centro num" aria-live="polite"><span class="n" id="add-un-n"></span><span class="u">${rotUn}</span><span class="g" id="add-un-gt"></span></p>
        <button type="button" class="stepper-btn press" data-acao="add-un-passo" data-passo="1" aria-label="Uma ${rotUn} a mais">${ic(P.avancar, 22, 2.4)}</button>
      </div>`
    : reguaHTML('add-regua', { min: 0, max: 1000, passo: 1, px: 6, maior: 10, rotuloCada: 10, valor: g, rotulo: 'Gramas, deslize para os lados',
      legenda: 'Deslize para escolher as gramas', unidade: 'g', fmtRotulo: (v) => String(v), bolha: (v) => `${fmt.int(v)} g`,
      onChange: (v) => { a.gramas = paraCampo(v); $('#add-gramas').value = a.gramas; atualizarAddResultado(); } });
  const jaAberto = painel.classList.contains('is-aberto');
  painel.innerHTML = `<div class="painel-conteudo">
    <div class="painel-cabeca">
      <div class="col2"><p class="painel-nome">${esc(f.name)}</p><p class="painel-sub num">${fmt.int(num(f.kcal_100g) || 0)} kcal em 100 g</p></div>
      ${a.editId
        ? `<button type="button" class="btn-fechar press" data-acao="editar-apagar" aria-label="Apagar ${esc(f.name)} da refeição">${ic(P.lixo, 18, 2.2)}</button>`
        : `<button type="button" class="btn-fechar press" data-acao="add-soltar" aria-label="Escolher outro alimento">${ic(P.baixo, 18, 2.4)}</button>`}
    </div>
    <div class="painel-numeros">
      <p class="pn-kcal num"><span class="n" id="add-kcal"></span><span class="u">kcal</span></p>
      <label class="pn-gramas" for="add-gramas"><input id="add-gramas" class="num" type="text" inputmode="decimal" enterkeyhint="done" autocomplete="off"
        value="${esc(a.gramas)}" data-campo="add-gramas" data-seleciona aria-label="Gramas (também dá para digitar)"><span class="unidade">g</span></label>
    </div>
    <div class="macro-blocos num">
      <div class="mb mb-prot"><span class="mb-rot">${icMacro('prot', 15)}Proteína</span><span class="mb-v" id="add-p"></span></div>
      <div class="mb mb-carb"><span class="mb-rot">${icMacro('carb', 15)}Carbo</span><span class="mb-v" id="add-c"></span></div>
      <div class="mb mb-gord"><span class="mb-rot">${icMacro('gord', 15)}Gordura</span><span class="mb-v" id="add-g"></span></div>
    </div>
    ${unidades}
    ${regua}
    ${emUn ? '' : `<div class="sugestoes">${sugestoes.map(([v, t]) => `<button type="button" class="btn-sugestao press" data-acao="add-usar" data-g="${v}">${t}</button>`).join('')}</div>`}
    <button type="button" class="btn-confirmar press" data-acao="add-confirmar" id="add-cta">
      <span class="l1" id="add-cta-l1">${a.editId ? 'Salvar' : 'Adicionar'}</span><span class="l2 num" id="add-delta"></span></button>
  </div>`;
  sheet.classList.add('com-painel');
  if (!jaAberto) { painel.getBoundingClientRect(); painel.classList.add('is-aberto'); }
  else if (!semMovimento()) $('.painel-conteudo', painel).animate([{ opacity: 0.4 }, { opacity: 1 }], { duration: 160, easing: 'ease-out' });
  if (!emUn) posicionarRegua('add-regua', g);
  atualizarAddResultado();
}

/** Valor da régua para as gramas do estado (em unidades, se for o modo). */
function valorReguaAdd(g) {
  const a = estado.add;
  const f = alimentoDoAdd();
  const un = f && num(f.unit_g);
  return a && a.modo === 'un' && un ? Math.round(g / un) : g;
}

/** Resultado ao vivo enquanto a régua roda ou o peso é digitado. */
function atualizarAddResultado() {
  const a = estado.add;
  const f = alimentoDoAdd();
  if (!f || !$('#add-kcal')) return;
  const g = Math.max(0, num(a.gramas) || 0);
  const v = R.macrosDoItem(g, f);
  $('#add-kcal').textContent = fmt.int(v.kcal);
  $('#add-p').textContent = `${fmt.ate1(v.p)} g`;
  $('#add-c').textContent = `${fmt.ate1(v.c)} g`;
  $('#add-g').textContent = `${fmt.ate1(v.g)} g`;
  const meal = derivados().refeicoes.get(a.mealId);
  const dieta = a.dietaId && dietaPorId(a.dietaId);
  const antesMeal = R.somarItens(dieta ? itensDietaValores(dieta, a.mealId, a.dia) : itensDaRefeicao(a.data, a.mealId)).kcal;
  const dia = dieta ? totaisDieta(dieta).kcal : totaisDo(a.data).kcal;
  // Ao editar, a diferença é contra o que o item já soma.
  const item = a.editId && !dieta && cache.meal_entries.find((x) => x.id === a.editId);
  const muda = v.kcal - (item ? R.macrosDoItem(item.grams, item).kcal : 0);
  const un = num(f.unit_g);
  const qtd = a.modo === 'un' && un ? `${fmt.int(Math.round(g / un))} ${f.unit_label || 'un'} (${fmt.ate1(g)} g)` : `${fmt.ate1(g)} g`;
  if (a.modo === 'un' && un && $('#add-un-n')) {
    const n = g / un;
    $('#add-un-n').textContent = Math.abs(n - Math.round(n)) < 0.001 ? fmt.int(n) : fmt.ate1(n);
    $('#add-un-gt').textContent = `${fmt.ate1(g)} g`;
    $('#add-un-menos').disabled = n <= 1;
  }
  // Editando: só "Salvar", sem mais nada no botão.
  if (a.editId) { $('#add-cta-l1').textContent = 'Salvar'; $('#add-delta').textContent = ''; $('#add-cta').disabled = !(g > 0); return; }
  $('#add-cta-l1').textContent = `${dieta && !a.dia ? 'Pôr na dieta' : 'Adicionar'} ${qtd} · ${fmt.int(v.kcal)} kcal`;
  $('#add-delta').textContent = `${meal ? curto(meal.name) : nomeRefeicao(a.mealId)} ${fmt.int(antesMeal)} → ${fmt.int(antesMeal + muda)}${a.dia ? ' kcal previstas' : ` · ${dieta ? 'dieta' : 'dia'} ${fmt.int(dia + muda)} de ${fmt.int(metaKcalEm(a.data))} kcal`}`;
  $('#add-cta').disabled = !(g > 0);
}

function confirmarAdd() {
  const a = estado.add;
  if (a.editId) { salvarEdicaoItem(); return; }
  const f = derivados().alimentos.get(a.foodId);
  const g = num(a.gramas);
  if (!f || !g || g <= 0) return;
  if (a.dietaId) { porNaDieta(f, g); return; }
  const entrada = {
    id: novoId(), user_id: usuario.id, date: a.data, meal_type_id: a.mealId, food_id: f.id, food_name: f.name,
    grams: arred(g, 1), kcal_100g: num(f.kcal_100g), protein_100g: num(f.protein_100g),
    carb_100g: num(f.carb_100g), fat_100g: num(f.fat_100g), created_at: momentoDoRegistro(a.data, a.mealId),
  };
  cache.meal_entries.push(entrada);
  gravarCache();
  enfileirarUpsert('meal_entries', entrada);
  gravarLinha('foods', { ...f, last_grams: arred(g, 1), use_count: (num(f.use_count) || 0) + 1 });
  processarFila();
  vibrar(10);
  // Fica no sheet: o item aparece em "Nesta refeição" e a busca volta para o começo.
  a.foodId = null; a.busca = ''; a.novoItem = entrada.id;
  $('#add-busca').value = '';
  renderAddPainel();
  renderAddLista();
  $('#add-lista').scrollTo({ top: 0, behavior: semMovimento() ? 'auto' : 'smooth' });
  renderTelaAtual();
  aviso(`${f.name} · ${fmt.int(R.macrosDoItem(g, f).kcal)} kcal`, {
    acao: 'Desfazer',
    fn: () => { apagarLinha('meal_entries', entrada.id); processarFila(); renderTelaAtual(); if (estado.add && sheetAtual === $('#sheet-add')) renderAddLista(); },
  });
}

function tirarDaDieta(dietaId, mealId, itemId, dia = null) {
  const d = dietaPorId(dietaId);
  const it = d && itensDaDieta(d, mealId, dia).find((x) => x.id === itemId);
  if (!it) return;
  const desfazer = trocarItensDoPlano({ dietaId, mealId, dia }, (itens) => itens.filter((x) => x.id !== itemId));
  vibrar(8);
  renderTelaAtual();
  aviso(`${it.food_name || 'Item'} ${dia ? 'apagado' : 'saiu da dieta'}`, {
    acao: 'Desfazer',
    fn: () => { desfazer(); renderTelaAtual(); if (estado.add && sheetAtual === $('#sheet-add')) renderAddLista(); },
  });
}

/** Adiciona o alimento ao plano da refeição na dieta; o sheet fica aberto para o próximo. */
function porNaDieta(f, g) {
  const a = estado.add;
  const item = { id: novoId(), food_id: f.id, food_name: f.name, grams: arred(g, 1) };
  const alvo = { dietaId: a.dietaId, mealId: a.mealId, dia: a.dia };
  trocarItensDoPlano(alvo, (itens) => [...itens, item]);
  vibrar(10);
  a.foodId = null; a.busca = ''; a.novoItem = item.id;
  if (!a.dia) estado.dietaNovoItem = item.id;
  $('#add-busca').value = '';
  renderAddPainel();
  renderAddLista();
  $('#add-lista').scrollTo({ top: 0, behavior: semMovimento() ? 'auto' : 'smooth' });
  renderTelaAtual();
  aviso(`${f.name} · ${fmt.ate1(arred(g, 1))} g${a.dia ? '' : ' na dieta'}`, {
    acao: 'Desfazer',
    fn: () => { trocarItensDoPlano(alvo, (itens) => itens.filter((x) => x.id !== item.id)); renderTelaAtual(); if (estado.add && sheetAtual === $('#sheet-add')) renderAddLista(); },
  });
}

/* ---------- Régua (rolar com o dedo) ----------
   Rolagem nativa, com inércia; a agulha fica no centro e, ao parar, alinha no tracinho.
   Usada no peso (0,1 kg) e nas gramas do alimento (1 g). */

const REGUAS = {};

function reguaHTML(id, cfg) {
  const r = { ...cfg, prog: false, ultimo: null, timer: 0 };
  REGUAS[id] = r;
  const passos = Math.round((r.max - r.min) / r.passo);
  let rotulos = '';
  for (let i = 0; i <= passos; i += r.rotuloCada) rotulos += `<span class="rp-rotulo num" style="left:${i * r.px}px">${r.fmtRotulo(arred(r.min + i * r.passo, 2))}</span>`;
  const v = cfg.valor;
  return `${r.legenda ? `<p class="rp-legenda">${ic(P.voltar, 12, 2.6)}${r.legenda}${ic(P.avancar, 12, 2.6)}</p>` : ''}
    <div class="regua-peso${r.bolha ? ' com-bolha' : ''}" style="--rp-px:${r.px}px;--rp-maior:${r.maior}">
    ${r.bolha ? `<span class="rp-bolha num" id="${id}-bolha" aria-hidden="true">${r.bolha(v || 0)}</span>` : ''}
    <div class="rp-rolagem" id="${id}" role="slider" tabindex="0" aria-label="${r.rotulo}"
      aria-valuemin="${r.min}" aria-valuemax="${r.max}" aria-valuenow="${v || ''}" aria-valuetext="${v ? fmt.ate1(v) + ' ' + r.unidade : ''}">
      <div class="rp-faixa"><div class="rp-marcas" style="width:${passos * r.px + 1}px">${rotulos}</div></div>
    </div>
    <span class="rp-agulha" aria-hidden="true"></span>
  </div>`;
}

/** Leva a régua até um valor sem contar como mexida do usuário. */
function posicionarRegua(id, valor, suave = false) {
  const rol = document.getElementById(id);
  const r = REGUAS[id];
  if (!rol || !r || valor === null || valor === undefined || Number.isNaN(valor)) return;
  const idx = Math.round((Math.max(r.min, Math.min(r.max, valor)) - r.min) / r.passo);
  r.prog = true;
  r.ultimo = idx;
  rol.scrollTo({ left: idx * r.px, behavior: suave && !semMovimento() ? 'smooth' : 'auto' });
  atualizarBolha(id, arred(r.min + idx * r.passo, 2));
}

function atualizarBolha(id, v) {
  const r = REGUAS[id];
  const b = document.getElementById(id + '-bolha');
  if (r && r.bolha && b) b.textContent = r.bolha(v);
}

function ligarReguas() {
  // Rolagem com o dedo em cima é sempre do usuário. Só a rolagem feita pelo app (posicionarRegua)
  // fica de fora, e só até ela parar; o encaixe no tracinho espera o dedo sair, senão brigava
  // com o dedo parado e travava o valor.
  let tocando = null;   // id da régua sob o dedo
  const comecar = (e) => {
    const rol = e.target.closest && e.target.closest('.rp-rolagem');
    if (!rol || !REGUAS[rol.id]) return;
    REGUAS[rol.id].prog = false;
    if (e.type !== 'wheel') tocando = rol.id;
  };
  const soltar = () => { tocando = null; };
  document.addEventListener('pointerdown', comecar, true);
  document.addEventListener('touchstart', comecar, { capture: true, passive: true });
  document.addEventListener('wheel', comecar, { capture: true, passive: true });
  // pointercancel não entra: no toque ele chega assim que a rolagem nativa assume.
  document.addEventListener('pointerup', (e) => { if (e.pointerType !== 'touch') soltar(); }, true);
  document.addEventListener('touchend', soltar, { capture: true, passive: true });
  document.addEventListener('touchcancel', soltar, { capture: true, passive: true });
  document.addEventListener('scroll', (e) => {
    const rol = e.target;
    const r = rol && rol.id && REGUAS[rol.id];
    if (!r || !rol.classList || !rol.classList.contains('rp-rolagem')) return;
    if (tocando === rol.id) r.prog = false;
    const idx = Math.round(rol.scrollLeft / r.px);
    if (!r.prog && idx !== r.ultimo) {
      r.ultimo = idx;
      const v = arred(r.min + idx * r.passo, 2);
      rol.setAttribute('aria-valuenow', String(v));
      rol.setAttribute('aria-valuetext', `${fmt.ate1(v)} ${r.unidade}`);
      r.onChange(v);
      atualizarBolha(rol.id, v);
      if (idx % (r.maior * (r.vibrarCada || 1)) === 0) vibrar(4);   // só nos tracinhos maiores
    }
    clearTimeout(r.timer);
    r.timer = setTimeout(function parou() {
      if (tocando === rol.id) { r.timer = setTimeout(parou, 120); return; }   // dedo parado em cima: espera
      r.prog = false;   // a rolagem, do app ou do usuário, terminou
      const alvo = Math.round(rol.scrollLeft / r.px) * r.px;   // encaixa no tracinho (mesmo valor, sem onChange)
      if (Math.abs(rol.scrollLeft - alvo) > 0.5) rol.scrollTo({ left: alvo, behavior: 'smooth' });
    }, 120);
  }, { capture: true, passive: true });   // scroll não borbulha: escuta na captura
  document.addEventListener('keydown', (e) => {
    const r = e.target && e.target.id && REGUAS[e.target.id];
    if (!r || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
    e.preventDefault();
    const atual = r.min + (r.ultimo || 0) * r.passo;
    const v = arred(Math.max(r.min, Math.min(r.max, atual + (e.key === 'ArrowRight' ? r.passo : -r.passo))), 2);
    r.onChange(v);
    posicionarRegua(e.target.id, v, true);
  });
}

/* ---------- 4e. Refeição ---------- */

/**
 * A refeição aberta já é editável: tocar num alimento muda a quantidade, a lixeira (ou deslizar)
 * apaga, "Apagar todos" esvazia. Prevista no plano, vale o mesmo, só para este dia, e nada conta
 * nas calorias até confirmar.
 */
function renderRefeicao() {
  const el = $('#refeicao');
  const r = estado.refeicao;
  if (!r || !cache.settings) { el.innerHTML = ''; return; }
  const reais = itensDaRefeicao(r.data, r.mealId);
  const nome = nomeRefeicao(r.mealId);
  const plano = reais.length ? null : planoDaRefeicao(r.data, r.mealId);
  const itens = plano ? plano.itens : reais;
  const real = horaReal(reais);
  const meal = derivados().refeicoes.get(r.mealId);
  const mudado = reais.length ? null : planoMudadoNoDia(r.data, r.mealId);
  const soHoje = r.data === R.hojeSP() ? 'só para hoje' : 'só para este dia';
  const linhas = itens.map((e) => {
    const v = R.macrosDoItem(e.grams, e);
    const nomeItem = esc(e.food_name || 'Alimento');
    const q = quantidadeItem(e);
    return `<div class="item-wrap" data-id="${e.id}">
      <div class="item-apagar-fundo" aria-hidden="true">Apagar</div>
      <div class="item-linha" data-deslizar role="button" tabindex="0" data-id="${e.id}" data-acao="item-editar"
        aria-label="${nomeItem}: ${q.texto}, ${fmt.int(v.kcal)} kcal, proteína ${fmt.ate1(v.p)} g, carboidrato ${fmt.ate1(v.c)} g, gordura ${fmt.ate1(v.g)} g. Toque para editar.">
        <div class="il-texto">
          <span class="il-l1"><span class="il-nome">${nomeItem}</span><span class="il-kcal num">${fmt.int(v.kcal)}<small> kcal</small></span></span>
          <span class="il-qtd num">${q.html}</span>
          <span class="il-macros num">${macrosPilulasHTML(v)}</span>
        </div>
        <button type="button" class="btn-lixo press" data-acao="item-apagar" data-id="${e.id}" aria-label="Apagar ${nomeItem}">${ic(P.lixo, 18)}</button>
      </div></div>`;
  }).join('');
  const n = itens.length;
  const usarPlano = mudado ? `<button type="button" class="btn-texto press" data-acao="refeicao-plano">Usar os alimentos do plano</button>` : '';
  el.innerHTML = `
    <div class="barra-topo">
      <button type="button" class="btn-circ press" data-acao="voltar" aria-label="Voltar">${ic(P.voltar, 20, 2.2)}</button>
      ${plano ? `<button type="button" class="btn-claro press" data-acao="abrir-dieta" data-id="${plano.dieta.id}">${esc(plano.dieta.name)}</button>` : ''}
    </div>
    <header class="cabecalho cabecalho-pilha">
      <p class="sobretitulo num">${dataMedia(r.data)}${real ? ' · ' + real : meal && meal.default_time ? ` · ${plano ? 'prevista às ' : ''}${meal.default_time}` : ''}</p>
      <h1 class="titulo">${esc(nome)}</h1>
    </header>
    <section class="cartao total-refeicao" aria-label="${plano ? 'Total previsto' : 'Total da refeição'}" id="ref-total"></section>
    <div class="itens-titulo"><h2>${n} ${n === 1 ? 'alimento' : 'alimentos'}${plano ? (n === 1 ? ' previsto' : ' previstos') : ''}</h2>
      ${n ? '<button type="button" class="apagar-todos press hit" data-acao="refeicao-esvaziar">Apagar todos</button>' : ''}</div>
    ${n ? `<section class="itens">${linhas}</section>` : '<div class="cartao"><p class="texto-14">Nenhum alimento aqui. Adicione quando quiser.</p></div>'}
    ${r.mealId !== OUTROS ? `<button type="button" class="btn-add-alimento press" data-acao="${plano ? 'previsto-add' : 'abrir-add'}" data-meal="${r.mealId}">${ic(P.mais, 18, 2.4)}Adicionar alimento</button>` : ''}
    ${plano ? `<section class="cartao conferir" aria-labelledby="conferir-h">
      <div class="conferir-topo">
        <h2 id="conferir-h" class="h2-16">Você comeu isso?</h2>
        <p class="texto-14">Ajuste o que mudou e confirme para registrar ${fmt.int(R.somarItens(itens).kcal)} kcal. Sem confirmar, a refeição não conta nas calorias do dia.</p>
      </div>
      <button type="button" class="btn-principal press" data-acao="plano-confirmar" data-meal="${r.mealId}" data-data="${r.data}">${ic(P.check, 20, 2.4)}Sim, comi isso</button>
    </section>` : ''}
    ${usarPlano}
    ${n ? `<p class="nota-rodape">Toque num alimento para mudar a quantidade.${plano ? ` As mudanças valem ${soHoje}; o plano continua igual.` : ' Deslize para a esquerda para apagar.'}</p>` : ''}`;
  atualizarTotalRefeicao(plano ? itens : null);
}

const NOME_MACRO = { p: 'proteína', c: 'carboidrato', g: 'gordura' };
const CLASSE_MACRO = { p: 'prot', c: 'carb', g: 'gord' };

/** Um macro com o seu ícone: <ovo> 31 g. O nome vai só para o leitor de tela. */
function macroIcHTML(k, valor, { g = true, tam = 12 } = {}) {
  return `<span class="mi t-${CLASSE_MACRO[k]}">${icMacro(CLASSE_MACRO[k], tam + 2)}<span class="sr-only">${NOME_MACRO[k]} </span>${valor}${g ? ' g' : ''}</span>`;
}
function macrosIcHTML(v, opcoes) {
  return ['p', 'c', 'g'].map((k) => macroIcHTML(k, opcoes && opcoes.int ? fmt.int(v[k] || 0) : fmt.ate1(v[k] || 0), opcoes)).join('');
}

/** Quantidade do item: em unidades quando o alimento tem uma (2 ovos · 100 g), senão em gramas. */
function quantidadeItem(e) {
  const g = num(e.grams) || 0;
  const f = e.food_id && derivados().alimentos.get(e.food_id);
  const un = f && num(f.unit_g);
  if (un) {
    const n = g / un;
    const rot = esc(f.unit_label || 'un');
    const nTxt = Math.abs(n - Math.round(n)) < 0.001 ? fmt.int(n) : fmt.ate1(n);
    return { html: `<b>${nTxt} ${rot}</b><span>${fmt.ate1(g)} g</span>`, texto: `${nTxt} ${rot}, ${fmt.ate1(g)} gramas` };
  }
  return { html: `<b>${fmt.ate1(g)} g</b>`, texto: `${fmt.ate1(g)} gramas` };
}

/** P, C e G de um item em pílulas coloridas, com ícone. */
function macrosPilulasHTML(v) {
  return ['p', 'c', 'g'].map((k) => `<span class="mp mp-${CLASSE_MACRO[k]}">${icMacro(CLASSE_MACRO[k], 14)}<span class="sr-only">${NOME_MACRO[k]} </span>${fmt.ate1(v[k])} g</span>`).join('');
}

/**
 * Muda o horário real: desloca o created_at de todos os itens da refeição pela mesma
 * diferença, para o primeiro cair no horário escolhido e a ordem dos itens ficar igual.
 */
function moverHoraRefeicao(data, mealId, v) {
  const itens = itensDaRefeicao(data, mealId);
  if (!itens.length || horaReal(itens) === v) return;
  const alvo = new Date(`${data}T${v}:00-03:00`).getTime();   // São Paulo, sem horário de verão
  const delta = alvo - new Date(itens[0].created_at).getTime();
  itens.forEach((e) => gravarLinha('meal_entries', { ...e, created_at: new Date(new Date(e.created_at).getTime() + delta).toISOString() }));
  processarFila();
}

/** Esvazia a refeição no dia, com desfazer: o registrado sai e a prevista fica sem nada (só nesse dia). */
function apagarRefeicao(data, mealId) {
  const itens = itensDaRefeicao(data, mealId).slice();
  itens.forEach((e) => apagarLinha('meal_entries', e.id));
  const tinhaPlano = !!planoDaRefeicao(data, mealId);
  const devolver = deixarVazia(data, mealId);
  if (!itens.length && !tinhaPlano) return;
  processarFila();
  vibrar(10);
  aviso(`${nomeRefeicao(mealId)} sem alimentos`, {
    acao: 'Desfazer',
    fn: () => { devolver(); itens.forEach((e) => gravarLinha('meal_entries', e)); processarFila(); renderTelaAtual(); },
  });
}

/** Volta a mostrar os alimentos do plano numa refeição que foi mudada só neste dia. */
function usarPlanoNoDia(data, mealId) {
  const d = planoMudadoNoDia(data, mealId);
  if (!d) return;
  const desfazer = mudarDiaDoPlano(d.id, mealId, data, null);
  vibrar(8);
  renderTelaAtual();
  aviso(`${nomeRefeicao(mealId)} como no plano`, { acao: 'Desfazer', fn: () => { desfazer(); renderTelaAtual(); } });
}

/** Menu do cartão (segurar): com alimentos, muda o horário real ou apaga; vazio, muda o sugerido. */
function abrirMenuRefeicao(mealId, data) {
  const itens = itensDaRefeicao(data, mealId);
  const meal = derivados().refeicoes.get(mealId);
  const nome = nomeRefeicao(mealId);
  const dia = data === R.hojeSP() ? 'Hoje' : dataMedia(data);
  const abrir = `<button type="button" class="btn-claro press" data-acao="menu-abrir-refeicao" data-meal="${mealId}" data-data="${data}">${itens.length || planoDaRefeicao(data, mealId) ? 'Abrir e editar alimentos' : 'Adicionar alimentos'}</button>`;
  if (itens.length) {
    const t = R.somarItens(itens);
    abrirEditor({
      titulo: nome,
      sub: `${dia} · ${fmt.int(t.kcal)} kcal · ${itens.length} ${itens.length === 1 ? 'alimento' : 'alimentos'}`,
      campos: [{ k: 'hora', rotulo: 'Horário', dica: 'quando você comeu', tipo: 'time', valor: horaReal(itens) }],
      html: abrir,
      salvar: (v) => {
        if (!/^\d{2}:\d{2}/.test(v.hora)) return 'Escolha o horário.';
        const hora = v.hora.slice(0, 5);
        if (hora !== horaReal(itens)) avisarHorario(data, mealId, hora, definirHorario(data, mealId, hora));
        return null;
      },
      apagar: { rotulo: 'Apagar refeição', perigo: true, fn: () => apagarRefeicao(data, mealId) },
    });
  } else if (meal) {
    const plano = planoDaRefeicao(data, mealId);
    const mudado = planoMudadoNoDia(data, mealId);
    abrirEditor({
      titulo: nome,
      sub: plano ? `${dia} · ${fmt.int(R.somarItens(plano.itens).kcal)} kcal previstas` : `${dia} · ainda sem alimentos`,
      campos: [{ k: 'hora', rotulo: 'Horário', dica: 'todos os dias, e o do lembrete', tipo: 'time', valor: meal.default_time }],
      html: abrir + (mudado ? `<button type="button" class="btn-texto press" data-acao="menu-usar-plano" data-meal="${mealId}" data-data="${data}">Usar os alimentos do plano</button>` : ''),
      apagar: plano ? { rotulo: 'Apagar todos os alimentos', perigo: true, fn: () => apagarRefeicao(data, mealId) } : null,
      salvar: (v) => {
        if (!/^\d{2}:\d{2}/.test(v.hora)) return 'Escolha o horário.';
        const hora = v.hora.slice(0, 5);
        if (hora !== meal.default_time) avisarHorario(data, mealId, hora, definirHorario(data, mealId, hora));
        return null;
      },
    });
  }
}

/* Segurar abre o editor (alimentos da refeição).
   Na linha do tempo, segurar levanta o cartão: ligarLinhaTempo.
   O elemento afunda enquanto o dedo segura (o tempo do gesto é deliberado); mexer o dedo
   (rolar a lista, deslizar o item) cancela. */
const SEGURAR_MS = 480;
function ligarSegurar(raiz, seletor, disparar) {
  let s = null;
  let bloquear = false;
  const cancelar = () => {
    if (!s) return;
    clearTimeout(s.t);
    s.c.classList.remove('is-segurando');
    s = null;
  };
  const executar = (c) => {
    bloquear = true;   // até o dedo soltar (o clique vem logo depois do pointerup)
    vibrar(12);
    disparar(c);
  };
  raiz.addEventListener('pointerdown', (e) => {
    const c = e.target.closest(seletor);
    if (!c || e.button > 0 || e.target.closest('input')) return;
    const b = e.target.closest('button');
    if (b && b !== c && c.contains(b)) return;   // botões dentro (lixeira) não afundam o item
    cancelar();
    s = { c, id: e.pointerId, x: e.clientX, y: e.clientY };
    c.classList.add('is-segurando');
    s.t = setTimeout(() => { const alvo = s && s.c; cancelar(); if (alvo) executar(alvo); }, SEGURAR_MS);
  });
  raiz.addEventListener('pointermove', (e) => {
    if (s && e.pointerId === s.id && Math.hypot(e.clientX - s.x, e.clientY - s.y) > 8) cancelar();
  });
  const soltar = () => { cancelar(); if (bloquear) setTimeout(() => { bloquear = false; }, 60); };
  document.addEventListener('pointerup', soltar, true);
  document.addEventListener('pointercancel', soltar, true);
  // Botão direito / toque longo do Android chegam como contextmenu.
  raiz.addEventListener('contextmenu', (e) => {
    const c = e.target.closest(seletor);
    if (!c) return;
    e.preventDefault();
    if (bloquear) return;
    cancelar();
    executar(c);
  });
  // O toque que abriu o menu não vale como clique.
  raiz.addEventListener('click', (e) => { if (bloquear && e.target.closest(seletor)) { e.stopPropagation(); e.preventDefault(); } }, true);
}

function ligarSegurarCartoes() {
  ligarSegurar($('#refeicao'), '.item-linha[data-deslizar]', (c) => abrirEditarItem(c.closest('.item-wrap').dataset.id));
}

/** Total da refeição: kcal, divisão das calorias e os três macros em blocos coloridos. */
function atualizarTotalRefeicao(previstos = null) {
  const r = estado.refeicao;
  const box = $('#ref-total');
  if (!box) return;
  const t = R.somarItens(previstos || itensDaRefeicao(r.data, r.mealId));
  const pk = t.p * 4; const ck = t.c * 4; const gk = t.g * 9;
  const soma = (pk + ck + gk) || 1;
  const pct = (x) => ((x / soma) * 100).toFixed(1) + '%';
  const meta = metaKcalEm(r.data);
  box.innerHTML = `
    <div class="tr-topo" aria-live="polite"><p class="tr-kcal num"><span class="n">${fmt.int(t.kcal)}</span><span class="u">kcal</span></p>
      <span class="tr-share num">${previstos ? 'previsto · ' : ''}${meta ? Math.round((t.kcal / meta) * 100) : 0}% da meta do dia</span></div>
    <div class="divisao" role="img" aria-label="Calorias da refeição: ${Math.round(pk / soma * 100)}% proteína, ${Math.round(ck / soma * 100)}% carboidrato, ${Math.round(gk / soma * 100)}% gordura">
      <span class="bg-prot" style="width:${pct(pk)}"></span><span class="bg-carb" style="width:${pct(ck)}"></span><span class="bg-gord" style="width:${pct(gk)}"></span></div>
    <div class="macro-blocos num">
      <div class="mb mb-prot"><span class="mb-rot">${icMacro('prot', 15)}Proteína</span><span class="mb-v">${fmt.ate1(t.p)} g</span></div>
      <div class="mb mb-carb"><span class="mb-rot">${icMacro('carb', 15)}Carbo</span><span class="mb-v">${fmt.ate1(t.c)} g</span></div>
      <div class="mb mb-gord"><span class="mb-rot">${icMacro('gord', 15)}Gordura</span><span class="mb-v">${fmt.ate1(t.g)} g</span></div>
    </div>`;
}

function apagarItem(id) {
  const r = estado.refeicao;
  if (!cache.meal_entries.some((e) => e.id === id)) {   // ainda prevista: sai só da refeição deste dia
    const plano = r && planoDaRefeicao(r.data, r.mealId);
    if (plano) tirarDaDieta(plano.dieta.id, r.mealId, id, r.data);
    return;
  }
  const e = apagarLinha('meal_entries', id);
  const devolver = deixarVazia(e.date, e.meal_type_id);   // era o último: a refeição fica vazia
  processarFila();
  vibrar(8);
  renderRefeicao();
  aviso(`${e.food_name || 'Item'} apagado`, {
    acao: 'Desfazer',
    fn: () => { devolver(); gravarLinha('meal_entries', e); processarFila(); renderTelaAtual(); },
  });
}

/* Deslizar para a esquerda apaga. Só assume o gesto quando o movimento é claramente horizontal. */
let ultimoArraste = 0;   // o clique que vem logo depois de um arraste não abre o editor
function ligarDeslizarItens() {
  let g = null;
  const raiz = $('#refeicao');
  raiz.addEventListener('pointerdown', (e) => {
    const linha = e.target.closest('[data-deslizar]');
    if (!linha || g || e.button > 0) return;
    g = { linha, id: e.pointerId, x0: e.clientX, y0: e.clientY, dx: 0, ativo: false, t: e.timeStamp };
  });
  raiz.addEventListener('pointermove', (e) => {
    if (!g || e.pointerId !== g.id) return;
    const dx = e.clientX - g.x0;
    const dy = e.clientY - g.y0;
    if (!g.ativo) {
      if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) { g = null; return; }
      if (Math.abs(dx) < 10 || dx > 0) return;
      g.ativo = true;
      g.linha.setPointerCapture(e.pointerId);
      g.linha.classList.add('is-arrastando');
      if (document.activeElement && g.linha.contains(document.activeElement)) document.activeElement.blur();
    }
    g.dx = Math.min(0, dx);
    g.linha.style.transform = `translateX(${g.dx}px)`;
  });
  const soltar = (e) => {
    if (!g || e.pointerId !== g.id) return;
    const { linha, dx, ativo, t } = g;
    g = null;
    if (!ativo) return;
    linha.classList.remove('is-arrastando');
    ultimoArraste = Date.now();
    const veloc = dx / Math.max(1, e.timeStamp - t);
    if (dx < -linha.offsetWidth * 0.35 || (dx < -40 && veloc < -0.5)) {
      linha.style.transform = 'translateX(-100%)';
      const id = linha.closest('.item-wrap').dataset.id;
      setTimeout(() => apagarItem(id), 200);
    } else {
      linha.style.transform = '';
    }
  };
  raiz.addEventListener('pointerup', soltar);
  raiz.addEventListener('pointercancel', soltar);
}

/* ---------- 4f. Meus alimentos ---------- */

function renderAlimentos() {
  const el = $('#alimentos');
  if (!cache.settings) { el.innerHTML = ''; return; }
  const ativos = cache.foods.filter((f) => !f.archived);
  const busca = estado.alimentos.busca;
  if (!$('#alimentos-busca')) {
    el.innerHTML = `
      <div class="barra-topo">
        <button type="button" class="btn-circ press" data-acao="voltar" aria-label="Voltar">${ic(P.voltar, 20, 2.2)}</button>
        <button type="button" class="btn-escuro press" data-acao="novo-alimento">${ic(P.mais, 18, 2.4)}Novo alimento</button>
      </div>
      <header class="cabecalho cabecalho-pilha"><p class="sobretitulo num" id="alimentos-conta"></p><h1 class="titulo">Meus alimentos</h1></header>
      <label class="busca">${ic(P.busca, 18, 2, ' style="color: var(--texto-2)"')}<span class="sr-only">Buscar alimento</span>
        <input type="search" id="alimentos-busca" enterkeyhint="search" autocomplete="off" autocorrect="off" spellcheck="false"
          placeholder="Buscar" value="${esc(busca)}" data-campo="alimentos-busca"></label>
      <div id="alimentos-ordem"></div>
      <section class="lista-alimentos" aria-label="Lista de alimentos" id="alimentos-lista"></section>
      <section class="taco-bloco" aria-label="Tabela TACO" id="alimentos-taco"></section>
      <p class="nota-rodape">Valores por 100 g, como no rótulo. Itens com porção ou unidade (whey, ovo) também podem ser registrados pela quantidade.</p>`;
  }
  $('#alimentos-conta').textContent = `${ativos.length} alimentos · valores por 100 g`;
  $('#alimentos-ordem').innerHTML = segmentadoHTML({ acao: 'alimentos-ordem', opcoes: ['A–Z', 'Mais usados'], sel: estado.alimentos.ordem, rotulo: 'Ordenar', escuro: true });
  renderListaAlimentos();
}

function renderListaAlimentos() {
  const q = R.normalizar(estado.alimentos.busca);
  const porUso = estado.alimentos.ordem === 1;
  let lista = cache.foods.filter((f) => !f.archived && (!q || casaBusca(f.name, q)));
  lista = porUso
    ? lista.sort((a, b) => (num(b.use_count) || 0) - (num(a.use_count) || 0))
    : lista.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  const html = lista.map((f) => {
    const un = num(f.unit_g) ? `1 ${esc(f.unit_label || 'un')} = ${fmt.ate1(num(f.unit_g))} g · ` : '';
    const usos = porUso ? ` · ${num(f.use_count) || 0}×` : '';
    return `<button type="button" class="linha-alimento" data-acao="editar-alimento" data-id="${f.id}">
      <span class="ia-texto"><span class="ia-nome">${esc(f.name)}</span>
        <span class="ia-sub num">${un}<span class="t-prot">P ${fmt.ate1(num(f.protein_100g) || 0)}</span> · <span class="t-carb">C ${fmt.ate1(num(f.carb_100g) || 0)}</span> · <span class="t-gord">G ${fmt.ate1(num(f.fat_100g) || 0)}</span>${usos}</span></span>
      <span class="la-kcal num">${fmt.int(num(f.kcal_100g) || 0)} <small>kcal</small></span>${ic(P.avancar, 16, 2.2, ' class="chevron"')}</button>`;
  }).join('');
  const t = estado.alimentos.busca.trim();
  $('#alimentos-lista').innerHTML = html || `<div class="vazio">
    <p>${t ? `Nenhum alimento seu com “${esc(t)}”.` : 'Nenhum alimento cadastrado.'}</p>
    <button type="button" class="btn-claro press" data-acao="novo-alimento" data-nome="${esc(t)}">${t ? `Cadastrar “${esc(t)}”` : 'Cadastrar alimento'}</button></div>`;
  $('#alimentos-taco').innerHTML = t ? tacoNaListaHTML(t, 'alimentos-taco', 10) : '';
  if (t && !taco) carregarTaco().then(() => { if (estado.alimentos.busca.trim() === t && estado.tela === 'alimentos') renderListaAlimentos(); }).catch(() => {});
}

/* ---------- 4g. Novo / editar alimento ---------- */

/** prefill = { nome, kcal, p, c, g, origem } vindo da TACO ou do código de barras (valores por 100 g). */
function rascunhoAlimento(id, nome = '', voltarAdd = null, prefill = null) {
  const f = id ? derivados().alimentos.get(id) : null;
  if (!f) {
    const r = { id: null, nome, base: 0, porcao: '', kcal: '', p: '', c: '', g: '', unidade: '', voltarAdd, origem: '' };
    return prefill ? preencherRascunho(r, prefill) : r;
  }
  const porcao = f.label_basis === 'portion' && num(f.portion_g) ? num(f.portion_g) : null;
  const k = porcao ? porcao / 100 : 1;
  const v = (x) => (num(x) === null ? '' : paraCampo(arred(num(x) * k, 1)));
  return {
    id: f.id, nome: f.name, base: porcao ? 1 : 0, porcao: porcao ? paraCampo(porcao) : '',
    kcal: v(f.kcal_100g), p: v(f.protein_100g), c: v(f.carb_100g), g: v(f.fat_100g),
    unidade: num(f.unit_g) ? paraCampo(num(f.unit_g)) : '', voltarAdd,
  };
}

function preencherRascunho(r, d) {
  const v = (x) => (x === null || x === undefined ? '' : paraCampo(arred(x, 1)));
  return { ...r, nome: d.nome || r.nome, base: 0, porcao: '', kcal: v(d.kcal), p: v(d.p), c: v(d.c), g: v(d.g), origem: d.origem || '' };
}

const NUTRIENTES = [
  ['kcal', 'Calorias', 'kcal', 'var(--kcal)'], ['p', 'Proteínas', 'g', 'var(--prot)'],
  ['c', 'Carboidratos', 'g', 'var(--carb)'], ['g', 'Gorduras', 'g', 'var(--gord)'],
];

function renderAlimento() {
  const a = estado.alimento;
  const el = $('#alimento');
  if (!a) { el.innerHTML = ''; return; }
  const porc = num(a.porcao) || 100;
  const porcao = a.base === 1 ? `<div class="linha-campo"><label for="al-porcao">Tamanho da porção</label>
      <div class="campo w104"><input id="al-porcao" class="num" type="text" inputmode="decimal" enterkeyhint="next" autocomplete="off"
        value="${esc(a.porcao)}" data-campo="al" data-k="porcao" data-seleciona><span class="unidade">g</span></div></div>` : '';
  el.innerHTML = `
    <div class="topo-form">
      <button type="button" class="acao cancelar press" data-acao="voltar">Cancelar</button>
      <h1>${a.id ? 'Editar alimento' : 'Novo alimento'}</h1>
      <button type="button" class="acao salvar press" data-acao="alimento-salvar">Salvar</button>
    </div>
    ${a.id ? '' : `<button type="button" class="btn-tracejado press" data-acao="al-codigo">${ic(P.codigo, 16, 2.2)}Preencher pelo código de barras</button>`}
    ${a.origem ? `<p class="origem-dados">${esc(a.origem)}</p>` : ''}
    <div class="cartao-20 nome"><label class="rotulo" for="al-nome">Nome</label>
      <input id="al-nome" type="text" enterkeyhint="next" autocomplete="off" autocapitalize="sentences" maxlength="60"
        value="${esc(a.nome)}" placeholder="Ex.: Whey protein baunilha" data-campo="al" data-k="nome"></div>
    <section class="cartao-20"><h2>Valores do rótulo</h2>
      ${segmentadoHTML({ acao: 'al-base', opcoes: ['Por 100 g', 'Por porção'], sel: a.base, rotulo: 'Base dos valores' })}
      ${porcao}</section>
    <section class="cartao-20 nutri" aria-labelledby="nutri-h">
      <h2 id="nutri-h" class="num">Nutrientes ${a.base === 1 ? 'por porção de ' + fmt.ate1(porc) + ' g' : 'por 100 g'}</h2>
      ${NUTRIENTES.map(([k, rot, u, cor]) => `<div class="nutri-linha"><span class="ponto" style="background:${cor}" aria-hidden="true"></span>
        <label for="al-${k}">${rot}</label>
        <div class="campo w120"><input id="al-${k}" class="num" type="text" inputmode="decimal" enterkeyhint="next" autocomplete="off"
          value="${esc(a[k])}" data-campo="al" data-k="${k}" data-seleciona><span class="unidade">${u}</span></div></div>`).join('')}
    </section>
    <section class="conferencia" aria-live="polite" id="al-conf"></section>
    <section class="cartao-20"><div class="linha-campo">
      <div class="col2"><label for="al-unidade">1 unidade pesa</label><span class="li-sub">Opcional · 1 scoop, 1 ovo, 1 fatia</span></div>
      <div class="campo w104"><input id="al-unidade" class="num" type="text" inputmode="decimal" enterkeyhint="done" autocomplete="off"
        placeholder="–" value="${esc(a.unidade)}" data-campo="al" data-k="unidade" data-seleciona><span class="unidade">g</span></div></div></section>
    <button type="button" class="btn-principal press mt4" data-acao="alimento-salvar">Salvar alimento</button>
    ${a.id ? '<button type="button" class="btn-texto press" data-acao="alimento-arquivar">Arquivar alimento</button>' : ''}`;
  atualizarConferencia();
}

/** Confere 4P + 4C + 9G contra o rótulo (diferença acima de 8% → "Confira o rótulo"). */
function atualizarConferencia() {
  const a = estado.alimento;
  const box = $('#al-conf');
  if (!box) return;
  const kcal = num(a.kcal) || 0; const p = num(a.p) || 0; const c = num(a.c) || 0; const g = num(a.g) || 0;
  const chk = R.conferirRotulo(kcal, p, c, g);
  const porc = num(a.porcao) || 100;
  const k = a.base === 1 ? 100 / porc : 1;
  box.className = 'conferencia ' + (chk.ok ? 'ok' : 'alerta');
  const texto = `4 × ${fmt.ate1(p)} + 4 × ${fmt.ate1(c)} + 9 × ${fmt.ate1(g)} = ${fmt.ate1(chk.calc)} kcal pelos macros, contra ${fmt.ate1(kcal)} kcal no rótulo${chk.ok ? '.' : ` (diferença de ${Math.round(chk.diff * 100)}%).`}`;
  box.innerHTML = `<div class="conf-topo"><span class="conf-icone">${ic(chk.ok ? P.check : P.atencao, 14, 3)}</span>
      <span class="conf-titulo">${chk.ok ? 'Bate com o rótulo' : 'Confira o rótulo'}</span></div>
    <p class="num">${texto}</p>
    ${a.base === 1 ? `<p class="num">Por 100 g: ${fmt.ate1(kcal * k)} kcal · P ${fmt.ate1(p * k)} · C ${fmt.ate1(c * k)} · G ${fmt.ate1(g * k)}</p>` : ''}`;
  const h = $('#nutri-h');
  if (h) h.textContent = `Nutrientes ${a.base === 1 ? 'por porção de ' + fmt.ate1(porc) + ' g' : 'por 100 g'}`;
}

function salvarAlimento() {
  const a = estado.alimento;
  const nome = a.nome.trim().replace(/\s+/g, ' ');
  if (!nome) { aviso('Dê um nome ao alimento.'); $('#al-nome').focus(); return; }
  const kcal = num(a.kcal);
  if (!kcal || kcal <= 0) { aviso('Preencha as calorias do rótulo.'); $('#al-kcal').focus(); return; }
  const porc = a.base === 1 ? num(a.porcao) : null;
  if (a.base === 1 && !(porc > 0)) { aviso('Informe o tamanho da porção em gramas.'); $('#al-porcao').focus(); return; }
  const v = R.paraCem({ kcal, p: num(a.p) || 0, c: num(a.c) || 0, g: num(a.g) || 0 }, porc || 100);
  const antigo = a.id ? derivados().alimentos.get(a.id) : null;
  const un = num(a.unidade);
  const linha = {
    ...(antigo || {}),
    id: a.id || novoId(),
    name: nome,
    kcal_100g: arred(v.kcal, 2), protein_100g: arred(v.p, 2), carb_100g: arred(v.c, 2), fat_100g: arred(v.g, 2),
    label_basis: a.base === 1 ? 'portion' : '100g',
    portion_g: porc,
    unit_g: un && un > 0 ? un : null,
    unit_label: un && un > 0 ? ((antigo && antigo.unit_label) || 'un') : null,
    last_grams: antigo ? antigo.last_grams : null,
    use_count: antigo ? antigo.use_count : 0,
    archived: false,
  };
  gravarLinha('foods', linha);
  processarFila();
  vibrar(10);
  const volta = a.voltarAdd;
  if (volta) aposVoltar = () => abrirAdd({ ...volta, foodId: linha.id });
  voltar();
}

function arquivarAlimento() {
  const a = estado.alimento;
  const f = a && a.id && derivados().alimentos.get(a.id);
  if (!f) return;
  gravarLinha('foods', { ...f, archived: true });
  processarFila();
  aviso(`${f.name} arquivado`, { acao: 'Desfazer', fn: () => { gravarLinha('foods', { ...f, archived: false }); processarFila(); renderTelaAtual(); } });
  voltar();
}

/* ---------- 4h. Metas de macros ---------- */

const REGRAS_MACRO = ['min', 'range', 'max'];

/** dietaId: metas dessa dieta; null = metas gerais (dias sem dieta). */
function rascunhoMetas(dietaId = null) {
  const m = metasDe(dietaId ? dietaPorId(dietaId) : null);
  const r = {};
  MACROS.forEach((x) => {
    const g = m[x.k] || { target_g: '', rule: 'min' };
    r[x.k] = {
      meta: paraCampo(num(g.target_g)), regra: Math.max(0, REGRAS_MACRO.indexOf(g.rule)),
      lo: paraCampo(num(g.low_g)), hi: paraCampo(num(g.high_g)),
    };
  });
  return r;
}

function renderMetas() {
  const el = $('#metas');
  if (!cache.settings || !estado.metas) { el.innerHTML = ''; return; }
  const peso = pesoReferencia();
  const cartoes = MACROS.map((x) => {
    const mm = estado.metas[x.k];
    const nomeCurto = x.k === 'carb' ? 'Carboidrato' : x.nome;
    const regras = ['Mínimo', 'Faixa', 'Máximo'].map((rot, i) => `<button type="button" class="press" data-acao="metas-regra" data-k="${x.k}" data-i="${i}" aria-pressed="${i === mm.regra}">${rot}</button>`).join('');
    let extra = '';
    if (mm.regra === 0) extra = `<p class="texto-regra num" id="m-texto-${x.k}">Conta como batida a partir de ${esc(mm.meta || '0')} g. Passar da meta é ok.</p>`;
    if (mm.regra === 1) extra = `<div class="linha-faixa"><span>Aceitável de</span>
        <input class="num campo-curto" type="text" inputmode="decimal" aria-label="Mínimo de ${nomeCurto} em gramas" value="${esc(mm.lo)}" data-campo="metas" data-k="${x.k}" data-c="lo" data-seleciona>
        <span>a</span>
        <input class="num campo-curto" type="text" inputmode="decimal" aria-label="Máximo de ${nomeCurto} em gramas" value="${esc(mm.hi)}" data-campo="metas" data-k="${x.k}" data-c="hi" data-seleciona>
        <span>g</span></div>`;
    if (mm.regra === 2) extra = `<div class="linha-faixa"><span>Não passar de</span>
        <input class="num campo-curto" type="text" inputmode="decimal" aria-label="Limite de ${nomeCurto} em gramas" value="${esc(mm.hi)}" data-campo="metas" data-k="${x.k}" data-c="hi" data-seleciona>
        <span>g por dia</span></div>`;
    return `<section class="cartao-macro">
      <div class="cm-topo"><span class="ponto" style="background:${x.cor}" aria-hidden="true"></span><h2>${nomeCurto}</h2>
        <span class="cm-info num" id="m-info-${x.k}"></span></div>
      <div class="linha-campo"><label for="meta-${x.k}">Meta diária</label>
        <div class="campo w112"><input id="meta-${x.k}" class="num" type="text" inputmode="decimal" enterkeyhint="next" autocomplete="off"
          value="${esc(mm.meta)}" data-campo="metas" data-k="${x.k}" data-c="meta" data-seleciona><span class="unidade">g</span></div></div>
      <div class="grade-opcoes regras" role="group" aria-label="Regra de ${nomeCurto}">${regras}</div>
      ${extra}</section>`;
  }).join('');
  el.innerHTML = `
    <div class="barra-topo">
      <button type="button" class="btn-circ press" data-acao="voltar" aria-label="Voltar">${ic(P.voltar, 20, 2.2)}</button>
      <button type="button" class="btn-escuro so-texto press" data-acao="metas-salvar">Salvar</button>
    </div>
    <header class="cabecalho cabecalho-pilha"><p class="sobretitulo num">${estado.metasDieta && dietaPorId(estado.metasDieta) ? `${esc(dietaPorId(estado.metasDieta).name)} · ` : ''}Peso de referência ${fmt.d1(peso)} kg</p>
      <h1 class="titulo">Metas de macros</h1></header>
    <section class="cartao metas-soma" aria-live="polite" id="metas-soma"></section>
    ${cartoes}`;
  atualizarMetas();
}

/** Calorias da dieta em edição nas metas (sem dieta, a meta de hoje). */
function kcalDasMetas() {
  const d = estado.metasDieta && dietaPorId(estado.metasDieta);
  return d && num(d.kcal) ? num(d.kcal) : metaKcalEm(R.hojeSP());
}

function atualizarMetas() {
  const m = estado.metas;
  const meta = kcalDasMetas();
  const peso = pesoReferencia();
  const kc = (k, f) => (num(m[k].meta) || 0) * f;
  const pk = kc('protein', 4); const ck = kc('carb', 4); const gk = kc('fat', 9);
  const soma = pk + ck + gk;
  const tot = soma || 1;
  const diff = soma - meta;
  const fora = Math.abs(diff) / meta > 0.03;
  const pct = (x) => Math.round((x / tot) * 100) + '%';
  $('#metas-soma').innerHTML = `
    <div class="ms-topo"><div class="col2"><span class="rotulo-12">As metas somam</span>
      <p class="ms-valor num"><span class="n">${fmt.int(soma)}</span><span class="u">de ${fmt.int(meta)} kcal</span></p></div>
      <span class="chip chip-26 num ${fora ? 'c-alerta' : 'c-ok'}">${fora ? sinal(diff) + ' kcal' : 'Fecha com a meta'}</span></div>
    <div class="divisao" role="img" aria-label="Divisão das calorias: proteína ${pct(pk)}, carboidrato ${pct(ck)}, gordura ${pct(gk)}">
      <span class="bg-prot" style="width:${pct(pk)}"></span><span class="bg-carb" style="width:${pct(ck)}"></span><span class="bg-gord" style="width:${pct(gk)}"></span></div>
    <div class="ms-legenda num"><span>Proteína ${pct(pk)}</span><span>Carboidrato ${pct(ck)}</span><span>Gordura ${pct(gk)}</span></div>
    ${fora ? `<button type="button" class="btn-claro press" data-acao="metas-carbo">Ajustar carboidrato para fechar ${fmt.int(meta)}</button>` : ''}`;
  MACROS.forEach((x) => {
    const g = num(m[x.k].meta) || 0;
    const info = $('#m-info-' + x.k);
    if (info) info.textContent = `${fmt.d1(g / peso)} g/kg · ${fmt.int(g * x.f)} kcal`;
    const t = $('#m-texto-' + x.k);
    if (t) t.textContent = `Conta como batida a partir de ${m[x.k].meta || '0'} g. Passar da meta é ok.`;
  });
}

function salvarMetas() {
  const m = estado.metas;
  const dieta = estado.metasDieta ? dietaPorId(estado.metasDieta) : null;
  const atuais = metasDe(dieta);
  const daDieta = {};
  for (const x of MACROS) {
    const mm = m[x.k];
    const alvo = num(mm.meta);
    if (!(alvo > 0)) { aviso(`Preencha a meta de ${x.nome.toLowerCase()}.`); return; }
    const regra = REGRAS_MACRO[mm.regra];
    const lo = num(mm.lo); const hi = num(mm.hi);
    if (regra === 'range' && !(lo !== null && hi !== null && lo <= alvo && alvo <= hi)) { aviso(`A faixa de ${x.nome.toLowerCase()} precisa conter a meta.`); return; }
    if (regra === 'max' && !(hi !== null && hi >= alvo)) { aviso(`O limite de ${x.nome.toLowerCase()} precisa ser maior que a meta.`); return; }
    const linha = { macro: x.k, target_g: alvo, rule: regra, low_g: regra === 'range' ? lo : null, high_g: regra === 'min' ? null : hi };
    if (dieta) daDieta[x.k] = linha;
    else gravarLinha('macro_goals', { id: atuais[x.k] && atuais[x.k].id ? atuais[x.k].id : novoId(), ...linha });
  }
  if (dieta) salvarDieta(dieta, { macros: daDieta });
  processarFila();
  vibrar(10);
  aviso('Metas salvas');
  voltar();
}

/* ---------- 4i. Check-in semanal ---------- */

const FITA = [
  ['braco', 'Braço', 'Contraído, no ponto mais grosso'],
  ['ombros', 'Ombros', 'Maior circunferência, braços relaxados'],
  ['peitoral', 'Peitoral', 'Linha dos mamilos, depois de expirar'],
  ['abdomen', 'Abdômen', 'Altura do umbigo, relaxado'],
  ['coxa', 'Coxa', 'Meio da coxa, perna relaxada'],
  ['gluteos', 'Glúteos', 'Ponto de maior volume, pés juntos'],
  ['panturrilha', 'Panturrilha', 'Parte mais grossa, em pé'],
];

function rascunhoCheckin(w) {
  const ck = derivados().checkins.get(w);
  const v = {};
  FITA.forEach(([k]) => { v[k] = ck ? paraCampo(num(ck[CAMPOS_FITA[k]])) : ''; });
  const r = ck ? [ck.skinfold_1_mm, ck.skinfold_2_mm, ck.skinfold_3_mm].map((x) => paraCampo(num(x))) : ['', '', ''];
  return { w, v, r };
}

/** Semana anterior com check-in (para os "vs sem. 6"). */
function checkinAnterior(w) {
  const d = derivados();
  for (let i = w - 1; i >= 1; i--) if (d.checkins.has(i)) return { n: i, m: d.medidas[i] };
  return null;
}

function renderCheckin() {
  const el = $('#checkin');
  const ck = estado.checkin;
  if (!ck || !cache.settings) { el.innerHTML = ''; return; }
  el.classList.toggle('medidas-popup', !!history.state?.popupMedidas);
  const ant = checkinAnterior(ck.w);
  const leituras = ck.r.map((val, i) => `<div><label class="rotulo" for="dobra-${i}">${i + 1}ª leitura</label>
      <div class="campo-medida${num(val) !== null ? ' cheio' : ''}" id="box-dobra-${i}"><input id="dobra-${i}" class="num" type="text" inputmode="decimal"
        enterkeyhint="next" autocomplete="off" placeholder="–" value="${esc(val)}" data-campo="ck-dobra" data-i="${i}" data-seleciona>
        <span class="unidade">mm</span></div></div>`).join('');
  const fita = FITA.map(([k, nome, hint]) => `<div class="medida-linha">
      <div class="il-texto"><label for="m-${k}">${nome}</label><span class="medida-hint">${hint}</span></div>
      <div class="medida-dir">
        <div class="campo-medida fita-campo${num(ck.v[k]) !== null ? ' cheio' : ''}" id="box-${k}"><input id="m-${k}" class="num" type="text" inputmode="decimal"
          enterkeyhint="next" autocomplete="off" placeholder="–" value="${esc(ck.v[k])}" data-campo="ck-fita" data-k="${k}" data-seleciona>
          <span class="unidade">cm</span></div>
        <span class="medida-delta num" id="delta-${k}"></span></div></div>`).join('');
  el.innerHTML = `
    <div class="barra-topo">
      <button type="button" class="btn-circ press" data-acao="voltar" aria-label="Voltar">${ic(P.voltar, 20, 2.2)}</button>
      <span class="feitas num" id="ck-feitas"></span>
    </div>
    <header class="cabecalho cabecalho-pilha"><h1 class="titulo">Check-in semanal</h1>
      <p class="sobretitulo">Semana ${ck.w} · ${minuscula(dataLonga(derivados().checkins.get(ck.w)?.date || (ck.w === semanaAtual() ? R.hojeSP() : R.inicioDaSemana(ck.w, cfg().inicio))))}</p></header>
    <div class="progresso-8" role="progressbar" aria-label="Medidas preenchidas" aria-valuemin="0" aria-valuemax="8" id="ck-progresso"></div>
    <div class="aviso-violeta">${ic(P.info, 20)}<p>Em jejum, sempre do mesmo lado do corpo e com a fita firme, sem apertar.</p></div>

    <h2 class="h2-15 titulo-bloco">Gordura abdominal</h2>
    <section class="cartao-checkin surgir">
      <div class="ck-topo"><span class="icone-36 icone-violeta">${ic(P.gota, 19)}</span>
        <div class="col2"><span class="cl-titulo t16">Dobra abdominal</span>
        <span class="medida-hint">Adipômetro · 2 cm ao lado do umbigo · 3 leituras</span></div></div>
      <div class="leituras">${leituras}</div>
      <div class="media-dobra" aria-live="polite">
        <div><span class="cc-hint">Média desta semana</span><span class="n num" id="ck-media"></span></div>
        <div><span class="chip chip-26 num" id="ck-chip"></span><span class="cc-hint num">limite +${fmt.d1(cfg().limiteDobra)} mm/semana</span></div>
      </div>
    </section>

    <div class="titulo-bloco"><h2 class="h2-15">Fita métrica</h2><span class="cc-hint">em centímetros</span></div>
    <section class="cartao-checkin fita surgir atraso-60">${fita}</section>

    <button type="button" class="btn-principal press mt12" data-acao="checkin-salvar">Salvar check-in</button>
    <p class="msg-suave">${ant ? '' : 'Primeira medição: ela vira a base para as próximas. '}Pode salvar parcial e completar ao longo do dia.</p>`;
  atualizarCheckin();
}

function atualizarCheckin() {
  const ck = estado.checkin;
  const ant = checkinAnterior(ck.w);
  const lim = cfg().limiteDobra;
  const leituras = ck.r.map(num).filter((x) => x !== null);
  const media = R.media(leituras);
  const feitas = (leituras.length === 3 ? 1 : 0) + FITA.filter(([k]) => num(ck.v[k]) !== null).length;
  $('#ck-feitas').textContent = `${feitas} de 8 medidas`;
  const prog = $('#ck-progresso');
  prog.setAttribute('aria-valuenow', String(feitas));
  prog.innerHTML = Array.from({ length: 8 }, (_, i) => `<span class="${i < feitas ? 'on' : ''}"></span>`).join('');
  $('#ck-media').innerHTML = `${media === null ? '–' : fmt.d1(media)} <small>mm</small>`;
  const chip = $('#ck-chip');
  const dobraAnt = ant ? ant.m.dobra : null;
  if (media !== null && dobraAnt !== null) {
    const d = media - dobraAnt;
    const acima = d > lim + 1e-9;
    chip.className = `chip chip-26 num ${acima ? 'c-alerta' : 'c-ok'}`;
    chip.textContent = acima ? `${sinal(d, fmt.d1, 0.04)} mm · acima do limite` : `${sinal(d, fmt.d1, 0.04)} mm vs sem. ${ant.n}`;
  } else {
    chip.className = 'chip chip-26 num c-neutro';
    chip.textContent = dobraAnt !== null ? `sem. ${ant.n}: ${fmt.d1(dobraAnt)} mm` : 'primeira medição';
  }
  FITA.forEach(([k]) => {
    const n = num(ck.v[k]);
    const box = $('#box-' + k);
    box.classList.toggle('cheio', n !== null);
    const el = $('#delta-' + k);
    const antes = ant ? ant.m[k] : null;
    el.classList.toggle('cheio', n !== null && antes !== null);
    if (n !== null && antes !== null) el.textContent = `${sinal(n - antes, fmt.d1, 0.04)} vs sem. ${ant.n}`;
    else el.textContent = antes !== null ? `sem. ${ant.n}: ${fmt.d1(antes)}` : '';
  });
  ck.r.forEach((v, i) => $('#box-dobra-' + i).classList.toggle('cheio', num(v) !== null));
}

function salvarCheckin() {
  const ck = estado.checkin;
  const atual = derivados().checkins.get(ck.w);
  const linha = {
    id: atual ? atual.id : novoId(), week_number: ck.w, date: atual?.date || (ck.w === semanaAtual() ? R.hojeSP() : R.inicioDaSemana(ck.w, cfg().inicio)),
    skinfold_1_mm: num(ck.r[0]), skinfold_2_mm: num(ck.r[1]), skinfold_3_mm: num(ck.r[2]),
  };
  FITA.forEach(([k]) => { linha[CAMPOS_FITA[k]] = num(ck.v[k]); });
  gravarLinha('weekly_checkins', linha);
  processarFila();
  vibrar(10);
  aviso('Check-in salvo');
  voltar();
}

/* ---------- 4j. Resumo da semana ---------- */

function infoStatus(w, sem) {
  const st = sem.status;
  const aj = fmt.int(cfg().ajusteKcal);
  if (sem.media === null) return { titulo: 'Sem pesagens nesta semana', cls: 'c-neutro', icone: P.bandeira };
  if (!st) return { titulo: 'Semana de base', cls: 'c-violeta', icone: P.bandeira };
  return ({
    adaptacao: { titulo: 'Adaptação — aguarde', cls: 'c-violeta', icone: P.espera },
    abaixo: { titulo: `Abaixo do ritmo — some ${aj} kcal`, cls: 'c-alerta', icone: P.cima },
    rapido: { titulo: `Rápido demais — reduza ${aj} kcal`, cls: 'c-alerta', icone: P.baixo },
    no_ritmo: { titulo: 'No ritmo — mantenha', cls: 'c-ok', icone: P.check },
  })[st.codigo];
}

/** Resumo da semana: o segundo lado da aba Plano. */
function semanaHTML() {
  const c = cfg();
  const lista = semanas();
  const atual = lista.length;
  if (!estado.semana || estado.semana > atual) estado.semana = Math.max(1, atual - 1);
  const w = estado.semana;
  const s = lista[w - 1];
  const info = infoStatus(w, s);

  let verd = s.media === null ? 'Nenhum peso registrado nesta semana.' : `Média de ${fmt.d2(s.media)} kg`;
  if (s.media !== null) {
    if (s.variacao !== null) verd += `, ${sinal(s.variacao, fmt.d2)} kg sobre a semana ${w - 1}.`;
    else verd += w === 1 ? '. O ritmo começa a ser medido na semana 2.' : '. Sem a média da semana anterior para comparar.';
    if (s.status && s.status.codigo === 'adaptacao') verd += ' As primeiras semanas sobem mais por água e glicogênio; avalie a partir da semana 3.';
  }
  if (w === atual) verd += ` Semana em andamento (${R.diasEntre(s.inicio, R.hojeSP()) + 1} de 7 dias).`;

  // Régua de ritmo: 0 a 2× o ideal (0,10 fica a 20%, 0,25 no meio, 0,40 a 80%).
  const escala = 2 * c.ganhoIdeal;
  const pos = (x) => Math.max(0, Math.min(100, (x / escala) * 100));
  const ritmo = s.ritmo !== null ? `
    <div class="ritmo">
      <div class="ritmo-topo"><span>Ritmo das 2 últimas semanas</span><b class="num">${sinal(s.ritmo, fmt.d2)} kg/sem</b></div>
      <div class="regua" role="img" aria-label="Ritmo ${sinal(s.ritmo, fmt.d2)} kg por semana. Faixa saudável de ${fmt.d2(c.ganhoMin)} a ${fmt.d2(c.ganhoMax)}, ideal ${fmt.d2(c.ganhoIdeal)}.">
        <div class="regua-faixas"><span class="lento" style="width:${pos(c.ganhoMin)}%"></span>
          <span class="bom" style="width:${pos(c.ganhoMax) - pos(c.ganhoMin)}%"></span><span class="rapido" style="flex:1"></span></div>
        <span class="regua-ideal" style="left:${pos(c.ganhoIdeal)}%"></span>
        <span class="regua-marcador" aria-hidden="true" style="transform: translateX(${pos(s.ritmo).toFixed(1)}%)"><span></span></span>
      </div>
      <div class="regua-rotulos num"><span class="ponta" style="left:0">lento</span>
        <span class="meio" style="left:${pos(c.ganhoMin)}%">${fmt.d2(c.ganhoMin)}</span>
        <span class="meio ideal" style="left:${pos(c.ganhoIdeal)}%">${fmt.d2(c.ganhoIdeal)} ideal</span>
        <span class="meio" style="left:${pos(c.ganhoMax)}%">${fmt.d2(c.ganhoMax)}</span><span class="ponta" style="right:0">rápido</span></div>
    </div>` : '';

  // Sugestão de calorias (Semanal AA)
  const sug = s.sugestao;
  const prox = R.inicioDaSemana(w + 1, c.inicio);
  const ehRecente = w >= atual - 1;
  let sugHTML;
  if (!sug) {
    sugHTML = `<p class="valor num"><span class="n">—</span></p><p class="porque">Registre o peso e o check-in para ter uma sugestão.</p>`;
  } else {
    const base = sug.usouMeta ? `Meta (${fmt.int(sug.base)})` : `Média real (${fmt.int(sug.base)})`;
    let porque = sug.usouMeta ? 'Sem calorias anotadas na semana: parte da meta vigente, sem ajuste.' : 'Sua média real da semana, sem ajuste.';
    if (sug.motivo === 'abaixo') porque = `${base} + ${fmt.int(sug.ajuste)} — o ritmo ficou abaixo de ${fmt.d2(c.ganhoMin)} kg/sem.`;
    if (sug.motivo === 'rapido') porque = `${base} − ${fmt.int(-sug.ajuste)} — o ritmo passou de ${fmt.d2(c.ganhoMax)} kg/sem.`;
    if (sug.motivo === 'dobra') porque = `${base} − ${fmt.int(-sug.ajuste)} — a dobra abdominal subiu acima do limite.`;
    let acao = '';
    if (ehRecente) {
      const dProx = dietaDoDia(prox);
      const aplicada = dProx ? num(dProx.kcal) === sug.valor : cache.kcal_targets.find((t) => t.effective_from === prox && num(t.kcal) === sug.valor);
      const mesma = Math.abs(sug.valor - metaKcalEm(R.hojeSP())) <= 10;
      const texto = aplicada ? `Meta da semana ${w + 1}: ${fmt.int(sug.valor)} ✓` : (mesma ? `Confirmar meta de ${fmt.int(sug.valor)}` : `Usar ${fmt.int(sug.valor)} como meta`);
      acao = `<button type="button" class="btn-aplicar press" data-acao="aplicar-meta" aria-pressed="${!!aplicada}">${texto}</button>`;
    } else {
      const seguinte = metaKcalEm(prox);
      acao = `<p class="passado num">${Math.abs(seguinte - sug.valor) <= 10 ? `Aplicada na semana ${w + 1} (${fmt.int(seguinte)})` : `Meta da semana ${w + 1} ficou em ${fmt.int(seguinte)}`}</p>`;
    }
    sugHTML = `<p class="valor num"><span class="n">${fmt.int(sug.valor)}</span><span class="u">kcal/dia</span></p><p class="porque num">${porque}</p>${acao}`;
  }

  // Números da semana
  const diasSemana = w === atual ? R.diasEntre(s.inicio, R.hojeSP()) + 1 : 7;
  const fontes = new Set();
  for (let i = 0; i < 7; i++) { const l = logDo(R.somarDias(s.inicio, i)); if (l && num(l.kcal_burned) !== null) fontes.add(l.burned_source || 'garmin'); }
  const fonte = !fontes.size ? 'sem registro' : fontes.size > 1 ? 'relógio + manual' : (fontes.has('manual') ? 'manual' : 'relógio');
  const saldoCls = s.saldoMedio === null ? '' : (s.saldoMedio < c.saldoMin || s.saldoMedio > c.saldoMax ? 'alerta' : 'ok');
  const saldoSub = s.saldoMedio === null ? 'sem gasto registrado' : (s.saldoMedio < c.saldoMin ? `abaixo de +${fmt.int(c.saldoMin)}` : s.saldoMedio > c.saldoMax ? `acima de +${fmt.int(c.saldoMax)}` : `na faixa +${fmt.int(c.saldoMin)} a +${fmt.int(c.saldoMax)}`);
  const blocos = [
    ['Média de peso', s.media === null ? '—' : fmt.d2(s.media), 'kg', `${s.diasPesados} de ${diasSemana} dias pesados`, s.diasPesados < diasSemana ? 'alerta' : ''],
    ['Ganho total', s.ganhoTotal === null ? '—' : sinal(s.ganhoTotal, fmt.d2), 'kg', `esperado ${sinal(c.ganhoIdeal * w, fmt.d2)}`, ''],
    ['Média ingerida', s.mediaKcal === null ? '—' : fmt.int(s.mediaKcal), 'kcal', s.mediaKcal === null ? `meta ${fmt.int(s.metaKcal)}` : `${sinal(s.kcalVsMeta)} vs meta ${fmt.int(s.metaKcal)}`, ''],
    ['Média gasta', s.mediaGasto === null ? '—' : fmt.int(s.mediaGasto), 'kcal', fonte, ''],
    ['Saldo médio', s.saldoMedio === null ? '—' : sinal(s.saldoMedio), 'kcal/dia', saldoSub, saldoCls],
    ['Calorias anotadas', `${s.diasKcal}/${diasSemana}`, 'dias', w === atual ? 'semana em andamento' : (s.diasKcal >= 7 ? 'semana completa' : `faltaram ${7 - s.diasKcal} dias`), ''],
  ].map(([rot, v, u, sub, cls]) => `<div class="bloco"><span class="rotulo-12">${rot}</span>
      <span class="v num">${v} <small>${u}</small></span><span class="s num ${cls}">${sub}</span></div>`).join('');

  // Medidas (Semanal Z)
  const z = s.leitura;
  const zInfo = !z ? { chip: 'Sem check-in', cls: 'c-neutro', texto: 'Faça o check-in semanal para ver a leitura das medidas.' }
    : ({
      dobra_subindo: { chip: 'Atenção', cls: 'c-alerta', texto: 'Dobra subindo rápido — atenção à gordura.' },
      qualidade: { chip: 'Ganho de qualidade', cls: 'c-ok', texto: 'Braço sobe e a dobra abdominal fica controlada.' },
      estavel: { chip: 'Estável', cls: 'c-neutro', texto: 'Estável — continue medindo.' },
    })[z.codigo];
  const dd = (v, f, u) => (v === null ? '—' : `${sinal(v, f, 0.04)} ${u}`);
  const medidas = [
    ['Braço', 'desde a semana 1', dd(s.dBracoS1, fmt.d1, 'cm')],
    ['Abdômen', 'desde a semana 1', dd(s.dAbdomenS1, fmt.d1, 'cm')],
    ['Dobra abdominal', s.dDobraAnt === null ? (w === 1 ? 'base da medição' : 'sem a semana anterior') : `${sinal(s.dDobraAnt, fmt.d1, 0.04)} vs semana anterior · limite ${fmt.d1(c.limiteDobra)}`, dd(s.dDobraS1, fmt.d1, 'mm')],
  ].map(([n, sub, v]) => `<div><dt><b>${n}</b><span class="num">${sub}</span></dt><dd class="num">${v}</dd></div>`).join('');

  return `<div class="nav-semana">
      <button type="button" class="press" data-acao="semana-mudar" data-d="-1" aria-label="Semana anterior" ${w <= 1 ? 'disabled' : ''}>${ic(P.voltar, 18, 2.2)}</button>
      <div class="centro" aria-live="polite"><b class="num">Semana ${w}</b><span class="num">${intervalo(s.inicio, s.fim)}</span></div>
      <button type="button" class="press" data-acao="semana-mudar" data-d="1" aria-label="Próxima semana" ${w >= atual ? 'disabled' : ''}>${ic(P.avancar, 18, 2.2)}</button>
    </div>
    <section class="cartao veredito" aria-labelledby="verdict-h">
      <div class="vd-topo"><span class="icone-44r ${info.cls}">${ic(info.icone, 22, 2.3)}</span>
        <div class="vd-texto"><h2 id="verdict-h">${info.titulo}</h2><p class="num">${verd}</p></div></div>
      ${ritmo}
    </section>
    <section class="sugestao" aria-labelledby="sug-h"><h2 id="sug-h">Calorias para a semana ${w + 1}</h2>${sugHTML}</section>
    <div class="blocos-2">${blocos}</div>
    <section class="cartao medidas-semana" aria-labelledby="med-h">
      <div class="energia-topo"><h2 id="med-h" class="h2-16">Medidas</h2><span class="chip chip-26 ${zInfo.cls}">${zInfo.chip}</span></div>
      <p class="texto-14">${zInfo.texto}</p>
      <dl class="lista-def">${medidas}</dl>
      <button type="button" class="btn-chip press alinhar-inicio" data-acao="abrir-checkin" data-semana="${w}">${derivados().checkins.has(w) ? 'Revisar' : 'Fazer'} o check-in da semana ${w}</button>
    </section>`;
}

/** "Usar como meta": cria a meta da próxima semana (ou desfaz, se já estava aplicada). */
function aplicarMeta() {
  const c = cfg();
  const w = estado.semana;
  const s = semanas()[w - 1];
  if (!s || !s.sugestao) return;
  const prox = R.inicioDaSemana(w + 1, c.inicio);
  // Com dieta, a sugestão vira a meta da dieta (vale para os dias com ela).
  const d = dietaDoDia(prox);
  if (d) {
    if (num(d.kcal) !== s.sugestao.valor) { salvarDieta(d, { kcal: s.sugestao.valor }); vibrar(10); aviso(`${d.name}: meta de ${fmt.int(s.sugestao.valor)} kcal`); }
    renderPlano();
    return;
  }
  const existente = cache.kcal_targets.find((t) => t.effective_from === prox);
  if (existente && num(existente.kcal) === s.sugestao.valor) {
    apagarLinha('kcal_targets', existente.id);
  } else {
    gravarLinha('kcal_targets', {
      id: existente ? existente.id : novoId(), effective_from: prox, kcal: s.sugestao.valor, reason: `Sugestão da semana ${w}`,
    });
    vibrar(10);
  }
  processarFila();
  renderPlano();
}

/* ---------- 4k. Evolução (gráficos em SVG, sem biblioteca) ----------
   Um gráfico = um ou mais painéis empilhados com o mesmo eixo de tempo (nunca dois eixos y no
   mesmo painel). Em repouso, só as linhas. Com o dedo em cima aparecem a linha de referência, um
   ponto em cada curva e a leitura do dia; ao soltar, somem. O que se lê fica em `graficos`. */

const PERIODOS = [7, 30, 90, Infinity];
const PERIODOS_NOMES = ['7 dias', '30 dias', '90 dias', 'Tudo'];
const GRAF_EIXO = 36;             // coluna dos valores, à direita (--graf-eixo)
const graficos = new Map();       // id → { W, x0, x1, leituras }

const grafX = (g, x) => 3 + ((x - g.x0) / ((g.x1 - g.x0) || 1)) * (g.W - 6);

/** Linha: contínua entre registros seguidos, clara onde faltam dias. */
function tracosHTML(c, X, Y) {
  let cheio = ''; let claro = ''; let ant = null;
  c.pts.forEach((p) => {
    const xy = `${X(p.x).toFixed(1)} ${Y(p.y).toFixed(1)}`;
    if (!ant) cheio += `M${xy}`;
    else if (p.x - ant.x > (c.passo || 1)) { claro += `M${X(ant.x).toFixed(1)} ${Y(ant.y).toFixed(1)}L${xy}`; cheio += `M${xy}`; } else cheio += `L${xy}`;
    ant = p;
  });
  const traco = (d, op) => (d ? `<path d="${d}" fill="none" style="stroke:var(--${c.cor})" stroke-width="${c.larg || 2}" stroke-opacity="${op}" stroke-linecap="round" stroke-linejoin="round"${c.trac ? ` stroke-dasharray="${c.trac}"` : ''}/>` : '');
  return traco(claro, 0.3) + traco(cheio, c.op || 1);
}

function barrasHTML(c, X, Y, larg) {
  const zero = Y(0);
  return c.pts.map((p) => {
    const x = X(p.x) - larg / 2; const y = Y(p.y); const alt = Math.max(1.5, Math.abs(y - zero)); const r = Math.min(4, larg / 2, alt);
    const cima = p.y >= 0;
    // Ponta arredondada só do lado do valor; a base fica reta no zero.
    const d = cima ? `M${x} ${zero}v${-(alt - r)}q0 ${-r} ${r} ${-r}h${larg - 2 * r}q${r} 0 ${r} ${r}v${alt - r}z`
      : `M${x} ${zero}v${alt - r}q0 ${r} ${r} ${r}h${larg - 2 * r}q${r} 0 ${r} ${-r}v${-(alt - r)}z`;
    return `<path d="${d}" style="fill:var(--${cima ? c.cor : c.corNeg})"/>`;
  }).join('');
}

/** g: { id, x0, x1, xl: [[x, rótulo]], paineis: [{ h, titulo, camadas }], leituras, rotulo } */
function graficoHTML(g, largura) {
  const W = largura - GRAF_EIXO;
  const reg = { W, x0: g.x0, x1: g.x1, leituras: g.leituras };
  graficos.set(g.id, reg);
  const X = (x) => grafX(reg, x);
  const passoPx = (W - 6) / ((g.x1 - g.x0) || 1);
  const paineis = g.paineis.map((p, i) => {
    const valores = (p.incluir || []).concat(p.camadas.flatMap((c) => (c.tipo === 'faixa' ? [c.de, c.ate] : c.fora ? [] : c.pts.map((q) => q.y))));
    let mn = Math.min(...valores); let mx = Math.max(...valores);
    if (mx - mn < (p.min || 0)) { const meio = (mn + mx) / 2; mn = meio - p.min / 2; mx = meio + p.min / 2; }   // variação mínima: o ruído não vira montanha
    const e = R.escalaBonita(mn, mx, p.h < 90 ? 2 : 3);
    const Y = (v) => 6 + (1 - (v - e.y0) / (e.y1 - e.y0)) * (p.h - 12);
    p.Y = Y;
    const n = nf(e.casas, e.casas);
    const camadas = p.camadas.map((c) => {
      if (c.tipo === 'faixa') return `<rect x="0" width="${W}" y="${Y(c.ate).toFixed(1)}" height="${(Y(c.de) - Y(c.ate)).toFixed(1)}" rx="4" style="fill:var(--graf-faixa)"/>`;
      if (c.tipo === 'barras') return barrasHTML(c, X, Y, Math.max(2, Math.min(28, passoPx * (c.passo || 1) * 0.68)));
      const fim = c.area && c.pts.length > 1 ? `<path d="${c.pts.map((q, k) => `${k ? 'L' : 'M'}${X(q.x).toFixed(1)} ${Y(q.y).toFixed(1)}`).join('')}V${p.h}H${X(c.pts[0].x).toFixed(1)}Z" fill="url(#gr-${g.id}-${i})"/>` : '';
      return fim + tracosHTML(c, X, Y);
    }).join('');
    const area = p.camadas.find((c) => c.area);
    const rot = p.camadas.filter((c) => c.rotulos).flatMap((c) => c.pts.map((q) => `<span class="graf-rot num" style="left:${X(q.x).toFixed(1)}px;top:${(q.y >= 0 ? Y(q.y) - 17 : Y(q.y) + 3).toFixed(1)}px">${sinal(q.y)}</span>`)).join('');
    return `${p.titulo || ''}<div class="graf-painel" style="height:${p.h}px">
      <svg width="${W}" height="${p.h}" viewBox="0 0 ${W} ${p.h}" aria-hidden="true">
        <defs><clipPath id="gc-${g.id}-${i}"><rect x="-4" y="0" width="${W + 8}" height="${p.h}"/></clipPath>
          ${area ? `<linearGradient id="gr-${g.id}-${i}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" style="stop-color:var(--${area.cor})" stop-opacity="0.16"/><stop offset="1" style="stop-color:var(--${area.cor})" stop-opacity="0"/></linearGradient>` : ''}</defs>
        ${e.marcas.map((v) => `<path d="M0 ${Y(v).toFixed(1)}H${W}" style="stroke:var(--${v === 0 && p.zero ? 'graf-zero' : 'grade'})" stroke-width="1"/>`).join('')}
        <g clip-path="url(#gc-${g.id}-${i})">${camadas}</g></svg>
      ${e.marcas.map((v) => `<span class="eixo-y num" style="top:${(Y(v) - 7).toFixed(1)}px">${p.zero && v > 0 ? '+' : ''}${n.format(v).replace('-', '−')}</span>`).join('')}
      ${rot}<span class="graf-cursor"></span></div>`;
  }).join('');
  g.leituras.forEach((l) => l.pontos.forEach((q) => { q.py = g.paineis[q.p].Y(q.y); }));
  const maxPontos = Math.max(0, ...g.leituras.map((l) => l.pontos.length));
  const ult = g.leituras.length - 1;
  return `<div class="graf-plot" data-graf="${g.id}" tabindex="0" role="slider" aria-label="${esc(g.rotulo)}" aria-orientation="horizontal"
      aria-valuemin="0" aria-valuemax="${ult}" aria-valuenow="${ult}" aria-valuetext="${esc(textoLeitura(g.leituras[ult]))}">
      ${paineis}
      <div class="graf-x num" style="width:${W}px">${g.xl.map(([x, t], i) => `<span class="${g.xl.length > 1 && i === 0 && X(x) < 12 ? 'is-ini' : i === g.xl.length - 1 && X(x) > W - 12 ? 'is-fim' : ''}" style="left:${X(x).toFixed(1)}px">${t}</span>`).join('')}</div>
      ${'<span class="graf-ponto" aria-hidden="true"></span>'.repeat(maxPontos)}
      <div class="graf-dica num" aria-hidden="true"></div>${toqueHTML()}
    </div>`;
}

const textoLeitura = (l) => (l ? `${l.titulo}: ${l.itens.map((i) => `${i.rot} ${i.v}${i.u ? ' ' + i.u : ''}`).join(', ')}` : '');

/* ----- O dedo na curva ----- */

/* O toquinho a cada ponto. No Android, navigator.vibrate. No iPhone, desde o iOS 26.5, só um gesto de
   verdade aciona o toque do sistema: arrastar um <input switch> além do meio dele. Por isso cada
   gráfico tem um interruptor invisível embaixo do dedo; quando o ponto muda, ele troca de lado e o
   movimento seguinte cruza o meio. O WebKit começa a acompanhar 200 ms depois do toque e ignora o
   gesto se o touchmove for cancelado (técnica de github.com/ilyassesalama/vibration, MIT). */
const TOQUE_IOS = IOS && 'switch' in HTMLInputElement.prototype;
const TOQUE_LARG = 4000;          // largo o bastante para o dedo nunca chegar às pontas
const TOQUE_ESPERA = 250;
const toqueHTML = () => (TOQUE_IOS ? '<span class="graf-toque" aria-hidden="true"><input type="checkbox" switch tabindex="-1"></span>' : '');
const toque = { d: null, ultimo: 0 };

function tocarPonto(forca = 8) {
  if (TOQUE_IOS) { if (toque.d) toque.d.pede = true; return; }
  const agora = performance.now();
  if (agora - toque.ultimo < 40) return;   // passando rápido, um toque não emenda no outro
  toque.ultimo = agora;
  vibrar(forca);
}

function ligarToqueIOS(raiz) {
  const op = { capture: true, passive: true };
  const dedo = (lista) => [...lista].find((t) => t.identifier === toque.d.id);
  const por = (x) => {
    const { chave, caixa, lado } = toque.d;
    chave.style.cssText = `inset:0 auto auto 0;width:${TOQUE_LARG}px;height:8px;pointer-events:none;left:${x - caixa.getBoundingClientRect().left - TOQUE_LARG * (lado ? 0.75 : 0.25)}px`;
    chave.getBoundingClientRect();   // o WebKit lê a posição logo depois
  };
  raiz.addEventListener('touchstart', (e) => {
    const caixa = e.target.closest('.graf-toque');
    if (!caixa || toque.d || e.targetTouches.length !== 1) return;
    const t = e.changedTouches[0];
    toque.d = { caixa, chave: caixa.firstChild, id: t.identifier, t0: performance.now(), lado: 0, pede: false };
    por(t.clientX);
  }, op);
  raiz.addEventListener('touchmove', (e) => {
    const t = toque.d && dedo(e.changedTouches);
    if (!t) return;
    if (toque.d.pede && performance.now() - toque.d.t0 >= TOQUE_ESPERA) { toque.d.pede = false; toque.d.lado = 1 - toque.d.lado; }
    por(t.clientX);
  }, op);
  const fim = (e) => {
    if (!toque.d || dedo(e.touches)) return;
    const { chave, t0 } = toque.d;
    toque.d = null;
    chave.style.cssText = 'display:none';   // solto antes do touchend chegar nele: sem clique nem toque a mais
    chave.getBoundingClientRect();
    setTimeout(() => { if (!toque.d || toque.d.chave !== chave) chave.style.cssText = ''; }, Math.max(0, t0 + TOQUE_ESPERA + 50 - performance.now()));
  };
  document.addEventListener('touchend', fim, op);
  document.addEventListener('touchcancel', fim, op);
}

/** Mostra a leitura i do gráfico: linha de referência, ponto em cada curva e os valores. */
function lerGrafico(plot, i) {
  const g = graficos.get(plot.dataset.graf);
  const l = g && g.leituras[i];
  if (!l) return;
  const novo = !plot.classList.contains('is-lendo');
  if (!novo && plot.dataset.i === String(i)) return;
  plot.dataset.i = i;
  const x = grafX(g, l.x);
  $$('.graf-cursor', plot).forEach((c) => { c.style.transform = `translateX(${x.toFixed(1)}px)`; });
  const topo = plot.getBoundingClientRect().top;
  const paineis = $$('.graf-painel', plot).map((p) => p.getBoundingClientRect().top - topo);
  $$('.graf-ponto', plot).forEach((b, k) => {
    const q = l.pontos[k];
    b.classList.toggle('is-vazio', !q);
    if (!q) return;
    b.style.transform = `translate(${x.toFixed(1)}px, ${(paineis[q.p] + q.py).toFixed(1)}px)`;
    b.style.setProperty('--cor', `var(--${q.cor})`);
  });
  const dica = $('.graf-dica', plot);
  dica.innerHTML = `<span class="gd-data">${l.titulo}</span><span class="gd-itens">${l.itens.map((it) => `<span class="gd-item"><span class="gd-rot">${it.cor ? `<i style="background:var(--${it.cor})"></i>` : ''}${it.rot}</span><b>${it.v}${it.u ? `<small> ${it.u}</small>` : ''}</b></span>`).join('')}</span>`;
  const larg = dica.offsetWidth;
  const total = plot.clientWidth;
  dica.style.transform = `translateX(${Math.max(-6, Math.min(total - larg + 6, x - larg / 2)).toFixed(1)}px)`;
  plot.setAttribute('aria-valuenow', i);
  plot.setAttribute('aria-valuetext', textoLeitura(l));
  if (novo) {
    plot.classList.add('is-lendo');
    const card = plot.closest('.graf');
    if (card) card.classList.add('is-lendo');
  }
}

function soltarGrafico(plot) {
  if (!plot) return;
  plot.classList.remove('is-lendo');
  const card = plot.closest('.graf');
  if (card) card.classList.remove('is-lendo');
}

/** Medidas: a linha pequena também responde ao dedo (o valor à direita vira o da semana tocada). */
function lerSpark(linha, i) {
  linha.dataset.i = i;
  const { vals, sem, casas } = graficos.get(linha.dataset.spark);
  linha.classList.add('is-lendo');
  $('.graf-cursor', linha).style.transform = `translateX(${sparkX(i, vals.length).toFixed(1)}px)`;
  $('.v', linha).textContent = fmt[casas](vals[i]);
  $('.d', linha).textContent = `S${sem[i]}`;
}
function soltarSpark(linha) {
  if (!linha) return;
  const { vals, casas } = graficos.get(linha.dataset.spark);
  linha.classList.remove('is-lendo');
  $('.v', linha).textContent = fmt[casas](vals[vals.length - 1]);
  $('.d', linha).textContent = sinal(vals[vals.length - 1] - vals[0], fmt.d1, 0.04);
}

/* Deslizar para os lados lê a curva; para cima ou para baixo continua rolando a tela. */
function ligarGraficos() {
  const raiz = $('#evolucao');
  const view = raiz.closest('.view');
  let s = null; let sumir = null;
  const alvoDe = (e) => e.target.closest('.graf-plot, .linha-spark');
  const ler = (el, clientX) => {
    const antes = el.dataset.i;
    const lendo = el.classList.contains('is-lendo');
    if (el.matches('.linha-spark')) {
      const { vals } = graficos.get(el.dataset.spark);
      const r = $('svg', el).getBoundingClientRect();
      lerSpark(el, R.maisPerto(vals.map((_, i) => r.left + sparkX(i, vals.length)), clientX));
    } else {
      const g = graficos.get(el.dataset.graf);
      lerGrafico(el, R.maisPerto(g.leituras.map((l) => grafX(g, l.x)), clientX - el.getBoundingClientRect().left));
    }
    if (!s) return;                                   // só o dedo sente; o mouse passando, não
    if (!lendo) tocarPonto(12); else if (el.dataset.i !== antes) tocarPonto();
  };
  const soltar = (el) => { if (el.isConnected) { if (el.matches('.linha-spark')) soltarSpark(el); else soltarGrafico(el); } };
  const ativar = (x) => {
    if (!s) return;
    clearTimeout(s.t);
    s.ativo = true;
    if (TOQUE_IOS) view.style.overflowY = 'hidden';   // segura a rolagem sem cancelar o touchmove
    ler(s.el, x);
  };
  const fimAgora = () => { if (sumir) { clearTimeout(sumir.t); soltar(sumir.el); sumir = null; } };
  raiz.addEventListener('pointerdown', (e) => {
    const el = alvoDe(e);
    if (!el || s || e.button > 0) return;
    if (sumir && sumir.el !== el) fimAgora();
    if (sumir) { clearTimeout(sumir.t); sumir = null; }
    s = { el, id: e.pointerId, x: e.clientX, y: e.clientY, ativo: false };
    s.t = setTimeout(() => ativar(s ? s.x : 0), 140);
  });
  raiz.addEventListener('pointermove', (e) => {
    if (!s) {
      if (e.pointerType !== 'mouse') return;      // no computador, basta passar o mouse
      const el = alvoDe(e);
      if (sumir && sumir.el !== el) fimAgora();
      if (el) { ler(el, e.clientX); if (sumir) clearTimeout(sumir.t); sumir = { el, t: 0 }; }
      return;
    }
    if (e.pointerId !== s.id) return;
    const dx = Math.abs(e.clientX - s.x); const dy = Math.abs(e.clientY - s.y);
    if (!s.ativo && dx > 4 && dx > dy) ativar(e.clientX);
    else if (!s.ativo && dy > 8) clearTimeout(s.t);          // rolando a tela
    if (s.ativo) ler(s.el, e.clientX);
  });
  const fim = (e) => {
    if (!s || e.pointerId !== s.id) return;
    const { el, ativo, t, x, y } = s;
    clearTimeout(t);
    view.style.overflowY = '';
    if (e.type === 'pointercancel') { s = null; soltar(el); return; }
    const rolou = !ativo && Math.abs(e.clientY - y) > 8;
    if (!ativo && !rolou) ler(el, x);
    s = null;
    if (rolou) return;
    sumir = { el, t: setTimeout(() => { soltar(el); sumir = null; }, ativo ? 250 : 1600) };   // um toque deixa a leitura por um instante
  };
  document.addEventListener('pointerup', fim);
  document.addEventListener('pointercancel', fim);
  raiz.addEventListener('pointerleave', () => { if (!s) fimAgora(); });
  raiz.addEventListener('touchmove', (e) => { if (s && s.ativo && !TOQUE_IOS) e.preventDefault(); }, { passive: false });
  if (TOQUE_IOS) ligarToqueIOS(raiz);
  raiz.addEventListener('keydown', (e) => {
    const el = e.target.closest && e.target.closest('.graf-plot');
    const passo = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageDown: -7, PageUp: 7, Home: -Infinity, End: Infinity }[e.key];
    if (!el || !passo) return;
    e.preventDefault();
    const n = graficos.get(el.dataset.graf).leituras.length;
    const atual = Number(el.getAttribute('aria-valuenow'));
    lerGrafico(el, Math.max(0, Math.min(n - 1, el.classList.contains('is-lendo') ? atual + passo : Math.min(n - 1, atual))));
  });
  raiz.addEventListener('focusout', (e) => { const el = e.target.closest && e.target.closest('.graf-plot'); if (el) soltarGrafico(el); });
}

/* ----- Os dados de cada gráfico ----- */

/** Dias do período escolhido (até hoje, sem passar do primeiro registro) e os do período anterior. */
function janelaEvolucao() {
  const d = derivados();
  const hoje = R.hojeSP();
  const gord = cache.daily_logs.filter((l) => num(l.body_fat_pct) !== null).map((l) => l.date);
  const datas = [cfg().inicio, ...Object.keys(d.pesos), ...Object.keys(d.kcal), ...gord].filter((x) => x && x <= hoje).sort();
  const primeiro = datas[0] || hoje;
  const total = R.diasEntre(primeiro, hoje) + 1;
  const periodo = PERIODOS[estado.evoPeriodo];
  const n = Math.min(periodo, total);
  const dias = Array.from({ length: n }, (_, i) => R.somarDias(hoje, i + 1 - n));
  const antes = Number.isFinite(periodo) ? Array.from({ length: periodo }, (_, i) => R.somarDias(hoje, i + 1 - 2 * periodo)).filter((x) => x >= primeiro) : [];
  return { dias, n, hoje, periodo, antes: antes.length >= periodo / 2 ? antes : [] };
}

/** Rótulos do eixo do tempo: os dias da semana em 7 dias; quatro datas nos outros. */
function rotulosTempo(dias) {
  const n = dias.length;
  if (n <= 7) return dias.map((iso, i) => [i, DIAS[partesData(iso).dow].slice(0, 3).toLowerCase()]);
  return [0, 1, 2, 3].map((k) => Math.round(((n - 1) * k) / 3)).map((i) => [i, diaMes(dias[i])]);
}

/** Um dia ainda aberto (hoje, sem fechar) só entra nos gráficos de consumo quando fecha. */
const diaAberto = (iso) => iso === R.hojeSP() && !(logDo(iso) || {}).closed_at;

/** Série de consumo (kcal ou gramas) do período: por dia ou, em históricos longos, por semana. */
function serieConsumo(j, valorEm, metaEm) {
  const valores = j.dias.map((iso) => (diaAberto(iso) ? null : valorEm(iso)));
  const fechados = valores.filter((v) => v !== null);
  const pts = j.n > 100
    ? R.agruparSerie(valores, 7).map((b) => ({ x: (b.de + b.ate) / 2, y: b.media, titulo: `${intervalo(j.dias[b.de], j.dias[b.ate])} · média`, i: b.ate }))
    : valores.map((v, i) => ({ x: i, y: v, titulo: dataMedia(j.dias[i]), i })).filter((p) => p.y !== null);
  const meta = [];
  j.dias.forEach((iso, i) => {
    const m = metaEm(iso);
    if (m === null) return;
    if (meta.length && meta[meta.length - 1].y !== m) meta.push({ x: i - 0.5, y: meta[meta.length - 1].y }, { x: i - 0.5, y: m });
    if (!meta.length || i === j.n - 1) meta.push({ x: i, y: m });
  });
  const antes = R.media(j.antes.map(valorEm));
  const media = R.media(fechados);
  return { pts, meta, media, registros: fechados.length, dif: antes === null || media === null ? null : media - antes, passo: j.n > 100 ? 7.5 : 1, metaEm: (i) => metaEm(j.dias[i]) };
}

const chipDif = (dif, texto, hint, eps = 0.5) => (dif === null || dif === undefined ? '' : `<div class="evo-dir"><span class="chip chip-26 chip-icone num c-neutro">${Math.abs(dif) < eps ? '' : ic(dif > 0 ? P.cima : P.baixo, 13, 2.6)}${texto}</span><span class="cc-hint">${hint}</span></div>`);

function topoGrafico({ id, titulo, valor, unidade, sub, chip = '' }) {
  return `<div class="graf-topo"><div class="col2"><h2 id="g-${id}-h">${titulo}</h2>
      <p class="evo-valor num"><span class="n">${valor}</span>${unidade ? `<span class="u">${unidade}</span>` : ''}</p>${sub ? `<p class="graf-sub num">${sub}</p>` : ''}</div>${chip}</div>`;
}
const cartaoGrafico = (id, miolo) => `<section class="cartao graf" aria-labelledby="g-${id}-h">${miolo}</section>`;
const vazioGrafico = (t) => `<div class="vazio-grafico">${t}</div>`;
const leg = (cls, cor, rot) => `<li><span class="${cls}" style="--cor:var(--${cor})" aria-hidden="true"></span>${rot}</li>`;

function graficoPeso(j, largura) {
  const c = cfg();
  const d = derivados();
  const bruto = []; const media = [];
  j.dias.forEach((iso, x) => {
    if (d.pesos[iso] !== undefined) bruto.push({ x, y: d.pesos[iso] });
    const m = R.mediaPeso7(d.pesos, iso);
    if (m !== null) media.push({ x, y: m });
  });
  const ultM = media[media.length - 1];
  const dif = media.length > 1 ? ultM.y - media[0].y : null;
  const topo = topoGrafico({ id: 'peso', titulo: 'Peso · média de 7 dias', valor: ultM ? fmt.d2(ultM.y) : '—', unidade: 'kg',
    chip: chipDif(dif, dif === null ? '' : `${fmt.d2(Math.abs(dif))} kg`, 'no período', 0.005) });
  if (media.length < 2) return cartaoGrafico('peso', topo + vazioGrafico('Registre o peso por alguns dias para ver a curva.'));
  const ideal = (iso) => c.pesoInicial + (c.ganhoIdeal * R.diasEntre(c.inicio, iso)) / 7;
  const ini = Math.max(0, R.diasEntre(j.dias[0], c.inicio));
  const linhaIdeal = [{ x: ini, y: ideal(j.dias[ini] || j.hoje) }, { x: j.n - 1, y: ideal(j.hoje) }];
  const perto = linhaIdeal.every((p, k) => Math.abs(p.y - (k ? ultM : media[0]).y) < 1.5);
  const porDia = new Map(bruto.map((p) => [p.x, p.y]));
  return cartaoGrafico('peso', topo + graficoHTML({
    id: 'peso', x0: 0, x1: j.n - 1, xl: rotulosTempo(j.dias), rotulo: 'Evolução do peso',
    paineis: [{ h: 168, min: 1, camadas: [
      { cor: 'graf-ref', pts: linhaIdeal, trac: '3 5', larg: 1.6, passo: Infinity, fora: !perto },
      { cor: 'graf-peso-claro', pts: bruto, larg: 1.5, passo: Infinity },
      { cor: 'graf-peso', pts: media, larg: 2.4, passo: Infinity, area: true }] }],
    leituras: media.map((p) => ({ x: p.x, titulo: dataMedia(j.dias[p.x]),
      itens: [...(porDia.has(p.x) ? [{ rot: 'Pesagem', v: fmt.d1(porDia.get(p.x)), u: 'kg', cor: 'graf-peso-claro' }] : []), { rot: 'Média 7 dias', v: fmt.d2(p.y), u: 'kg', cor: 'graf-peso' }],
      pontos: [{ p: 0, y: p.y, cor: 'graf-peso' }] })),
  }, largura) + `<ul class="legenda" aria-label="Legenda">${leg('leg-linha', 'graf-peso', 'Média 7 dias')}${leg('leg-linha', 'graf-peso-claro', 'Pesagem')}${leg('leg-trac', 'graf-ref', 'Ritmo ideal')}</ul>`);
}

/** Peso e saldo de calorias: dois painéis, um cursor. */
function graficoPesoSaldo(j, largura) {
  const c = cfg();
  const d = derivados();
  const pesoEm = j.dias.map((iso) => R.mediaPeso7(d.pesos, iso));
  const saldos = j.dias.map((iso) => (diaAberto(iso) ? null : R.saldoDia(d.kcal[iso] ?? null, d.gasto[iso] ?? null)));
  const comPeso = pesoEm.map((y, x) => ({ x, y })).filter((p) => p.y !== null);
  const validos = saldos.filter((v) => v !== null);
  const media = R.media(validos);
  const difPeso = comPeso.length > 1 ? comPeso[comPeso.length - 1].y - comPeso[0].y : null;
  const titulo = '<h2 id="g-saldo-h">Peso e saldo de calorias</h2>';
  if (validos.length < 2 || comPeso.length < 2) return cartaoGrafico('saldo', `<div class="graf-topo"><div class="col2">${titulo}</div></div>${vazioGrafico('A comparação aparece quando houver peso, refeições e gasto registrados.')}`);
  const semanal = j.n > 45;
  const barras = semanal
    ? R.agruparSerie(saldos, 7).map((b) => ({ x: (b.de + b.ate) / 2, y: b.media, titulo: `${intervalo(j.dias[b.de], j.dias[b.ate])} · média`, i: b.ate }))
    : saldos.map((y, x) => ({ x, y, titulo: dataMedia(j.dias[x]), i: x })).filter((p) => p.y !== null);
  const leituras = (semanal ? barras : j.dias.map((iso, x) => ({ x, y: saldos[x], titulo: dataMedia(iso), i: x })).filter((p) => p.y !== null || pesoEm[p.i] !== null))
    .map((b) => {
      const p = pesoEm[b.i];
      const yPeso = p === null ? null : (semanal ? pesoEm[Math.round(b.x)] ?? p : p);
      return { x: b.x, titulo: b.titulo,
        itens: [{ rot: 'Peso', v: yPeso === null ? '—' : fmt.d2(yPeso), u: 'kg', cor: 'graf-peso' }, { rot: b.y === null ? 'Saldo' : b.y >= 0 ? 'Superávit' : 'Déficit', v: b.y === null ? '—' : sinal(b.y), u: 'kcal', cor: b.y !== null && b.y < 0 ? 'graf-deficit' : 'graf-superavit' }],
        pontos: yPeso === null ? [] : [{ p: 0, y: yPeso, cor: 'graf-peso' }] };
    });
  const pos = validos.filter((v) => v > 0).length;
  const nota = `${pos} de ${validos.length} dias em superávit. No período, o peso ${Math.abs(difPeso) < 0.05 ? 'ficou estável' : `${difPeso > 0 ? 'subiu' : 'desceu'} ${fmt.d1(Math.abs(difPeso))} kg`}.`;
  return cartaoGrafico('saldo', `<div class="graf-topo"><div class="col2">${titulo}
      <p class="evo-valor num"><span class="n">${sinal(media)}</span><span class="u">kcal/dia</span></p></div>
      ${chipDif(difPeso, `${fmt.d2(Math.abs(difPeso))} kg`, 'de peso', 0.005)}</div>` + graficoHTML({
    id: 'saldo', x0: -0.5, x1: j.n - 0.5, xl: rotulosTempo(j.dias), rotulo: 'Peso e saldo de calorias, dia a dia',
    paineis: [
      { h: 92, min: 0.6, titulo: '<h3 class="graf-nome">Peso</h3>', camadas: [{ cor: 'graf-peso', pts: comPeso, larg: 2.4, passo: Infinity }] },
      { h: 112, zero: true, incluir: [0], titulo: `<h3 class="graf-nome">Saldo ${semanal ? 'médio por semana' : 'do dia'}</h3>`,
        camadas: [{ tipo: 'faixa', de: c.saldoMin, ate: c.saldoMax }, { tipo: 'barras', pts: barras, cor: 'graf-superavit', corNeg: 'graf-deficit', passo: semanal ? 7 : 1 }] }],
    leituras,
  }, largura) + `<ul class="legenda" aria-label="Legenda">${leg('leg-bloco', 'graf-superavit', 'Superávit')}${leg('leg-bloco', 'graf-deficit', 'Déficit')}${leg('leg-bloco', 'graf-faixa', `Faixa do plano, +${fmt.int(c.saldoMin)} a +${fmt.int(c.saldoMax)}`)}</ul>
    <p class="nota-caixa">${nota}</p>`);
}

function graficoCalorias(j, largura) {
  const d = derivados();
  const s = serieConsumo(j, (iso) => d.kcal[iso] ?? null, metaKcalEm);
  const topo = topoGrafico({ id: 'kcal', titulo: 'Calorias por dia', valor: s.media === null ? '—' : fmt.int(s.media), unidade: 'kcal',
    sub: `média de ${s.registros} ${s.registros === 1 ? 'dia' : 'dias'} · meta ${fmt.int(metaKcalEm(j.hoje))}`,
    chip: chipDif(s.dif, s.dif === null ? '' : `${fmt.int(Math.abs(s.dif))} kcal`, `vs. ${j.periodo} dias antes`) });
  if (s.pts.length < 2) return cartaoGrafico('kcal', topo + vazioGrafico('Registre as refeições por alguns dias para ver a curva.'));
  return cartaoGrafico('kcal', topo + graficoHTML({
    id: 'kcal', x0: 0, x1: j.n - 1, xl: rotulosTempo(j.dias), rotulo: 'Evolução das calorias ingeridas',
    paineis: [{ h: 140, camadas: [{ cor: 'graf-ref', pts: s.meta, trac: '3 5', larg: 1.6, passo: Infinity }, { cor: 'graf-kcal', pts: s.pts, larg: 2.2, passo: s.passo }] }],
    leituras: s.pts.map((p) => ({ x: p.x, titulo: p.titulo, itens: [{ rot: 'Ingeridas', v: fmt.int(p.y), u: 'kcal', cor: 'graf-kcal' }, { rot: 'Meta', v: fmt.int(s.metaEm(p.i)), u: 'kcal', cor: 'graf-ref' }], pontos: [{ p: 0, y: p.y, cor: 'graf-kcal' }] })),
  }, largura) + `<ul class="legenda" aria-label="Legenda">${leg('leg-linha', 'graf-kcal', 'Ingeridas')}${leg('leg-trac', 'graf-ref', 'Meta do plano')}</ul>`);
}

/** Um cartão por macro: proteína, carboidratos e gorduras, em gramas. */
function graficoMacro(j, m, largura) {
  const d = derivados();
  const { icone, nome } = { p: { icone: 'prot', nome: 'Proteínas' }, c: { icone: 'carb', nome: 'Carboidratos' }, g: { icone: 'gord', nome: 'Gorduras' } }[m.t];
  const cor = `graf-${icone}`;
  const id = m.k;
  const alvo = (iso) => { const g = metasMacro(iso)[m.k]; return g ? num(g.target_g) : null; };
  const s = serieConsumo(j, (iso) => (macroIncompleto(iso, m) ? null : (d.totais.get(iso) || {})[m.t] ?? null), alvo);
  const g = metasMacro(j.hoje)[m.k];
  const regra = !g ? '' : g.rule === 'range' && num(g.low_g) !== null ? `faixa ${fmt.int(num(g.low_g))}–${fmt.int(num(g.high_g))} g` : g.rule === 'max' ? `máximo ${fmt.int(num(g.high_g) ?? num(g.target_g))} g` : `mínimo ${fmt.int(num(g.target_g))} g`;
  const topo = topoGrafico({ id, titulo: `<span class="graf-ic">${icMacro(icone, 15)}${nome} por dia</span>`, valor: s.media === null ? '—' : fmt.int(s.media), unidade: 'g', sub: `média${regra ? ' · ' + regra : ''}`,
    chip: chipDif(s.dif, s.dif === null ? '' : `${fmt.int(Math.abs(s.dif))} g`, `vs. ${j.periodo} dias antes`) });
  if (s.pts.length < 2) return cartaoGrafico(id, topo + vazioGrafico('A curva aparece com alguns dias de macros completos.'));
  return cartaoGrafico(id, topo + graficoHTML({
    id, x0: 0, x1: j.n - 1, xl: rotulosTempo(j.dias), rotulo: `Evolução de ${nome.toLowerCase()} em gramas`,
    paineis: [{ h: 112, camadas: [...(s.meta.length ? [{ cor: 'graf-ref', pts: s.meta, trac: '3 5', larg: 1.6, passo: Infinity }] : []), { cor, pts: s.pts, larg: 2.2, passo: s.passo }] }],
    leituras: s.pts.map((p) => ({ x: p.x, titulo: p.titulo, itens: [{ rot: nome, v: fmt.int(p.y), u: 'g', cor }, ...(s.metaEm(p.i) === null ? [] : [{ rot: 'Meta', v: fmt.int(s.metaEm(p.i)), u: 'g', cor: 'graf-ref' }])], pontos: [{ p: 0, y: p.y, cor }] })),
  }, largura));
}

/** Percentual de gordura: medido ou estimado pela cintura (RFM), guardado no dia (daily_logs). */
function graficoGordura(j, largura) {
  const todos = cache.daily_logs.filter((l) => num(l.body_fat_pct) !== null).map((l) => ({ data: l.date, y: num(l.body_fat_pct), cintura: num(l.waist_cm) })).sort((a, b) => a.data.localeCompare(b.data));
  const pts = todos.filter((p) => p.data >= j.dias[0] && p.data <= j.hoje).map((p) => ({ ...p, x: R.diasEntre(j.dias[0], p.data) }));
  const ult = todos[todos.length - 1];
  const dif = pts.length > 1 ? pts[pts.length - 1].y - pts[0].y : null;
  const topo = topoGrafico({ id: 'gordura', titulo: 'Gordura corporal', valor: ult ? fmt.d1(ult.y) : '—', unidade: '%', sub: ult ? `medida de ${diaMes(ult.data)}` : '',
    chip: chipDif(dif, dif === null ? '' : `${fmt.d1(Math.abs(dif))} p.p.`, 'no período', 0.05) });
  const corpo = pts.length > 1 ? graficoHTML({
    id: 'gordura', x0: 0, x1: Math.max(1, j.n - 1), xl: rotulosTempo(j.dias), rotulo: 'Evolução do percentual de gordura corporal',
    paineis: [{ h: 128, min: 1.5, camadas: [{ cor: 'graf-gordura', pts, larg: 2.4, passo: Infinity, area: true }] }],
    leituras: pts.map((p) => ({ x: p.x, titulo: dataMedia(p.data), itens: [{ rot: 'Gordura', v: fmt.d1(p.y), u: '%', cor: 'graf-gordura' }, ...(p.cintura === null ? [] : [{ rot: 'Cintura', v: fmt.d1(p.cintura), u: 'cm' }])], pontos: [{ p: 0, y: p.y, cor: 'graf-gordura' }] })),
  }, largura) : vazioGrafico(!todos.length ? 'Anote a cintura ou o percentual medido. Duas medidas já formam a curva.'
    : pts.length ? 'Uma medida neste período. A segunda já forma a curva.' : 'Nenhuma medida neste período. Escolha um período maior.');
  return cartaoGrafico('gordura', `${topo}${corpo}
    <button type="button" class="btn-claro press graf-acao" data-acao="gordura-registrar">${ic(P.mais, 16, 2.4)}Registrar medida</button>`);
}

/** Do começo até o alvo: média de cada semana, ritmo ideal e a projeção no ritmo atual. */
function graficoMeta(largura) {
  const c = cfg();
  const lista = semanas();
  const fechadas = (lista.length > 1 ? lista.slice(0, -1) : lista).filter((s) => s.media !== null);
  const ultSem = fechadas[fechadas.length - 1];
  const comRitmo = [...fechadas].reverse().find((s) => s.ritmo !== null);
  const proj = ultSem && comRitmo ? R.projecaoAlvo(c, ultSem.n, ultSem.media, comRitmo.ritmo) : null;
  const topo = topoGrafico({ id: 'meta', titulo: `Até ${fmt.ate1(c.pesoAlvo)} kg`, valor: proj ? `≈ ${diaMes(proj.data)}` : '—', sub: proj ? `no ritmo atual, ${sinal(comRitmo.ritmo, fmt.d2)} kg por semana` : 'a projeção aparece com duas semanas de ritmo' });
  if (!ultSem) return cartaoGrafico('meta', topo + vazioGrafico('A projeção começa depois da primeira semana de pesagens.'));
  const xIdeal = (c.pesoAlvo - c.pesoInicial) / c.ganhoIdeal;
  const ideal = (x) => c.pesoInicial + c.ganhoIdeal * x;
  const x1 = Math.max(xIdeal > 0 ? xIdeal : 0, proj ? proj.x : 0, ultSem.n) + 0.5;
  const real = [{ x: 0, y: c.pesoInicial }, ...fechadas.map((s) => ({ x: s.n, y: s.media }))];
  const linhaProj = proj ? [{ x: ultSem.n, y: ultSem.media }, { x: proj.x, y: c.pesoAlvo }] : [];
  const noDia = (x) => diaMes(R.somarDias(c.inicio, Math.round(x * 7)));
  const futuras = [];
  if (proj) for (let x = ultSem.n + 1; x < proj.x + 0.5; x++) futuras.push(Math.min(x, proj.x));
  const itemIdeal = (x) => (x <= xIdeal ? [{ rot: 'Ideal', v: fmt.d1(ideal(x)), u: 'kg', cor: 'graf-ref' }] : []);
  return cartaoGrafico('meta', topo + graficoHTML({
    id: 'meta', x0: 0, x1, xl: [0, 1, 2, 3].map((k) => (x1 * k) / 3).map((x) => [x, noDia(x)]), rotulo: 'Média semanal do peso e projeção até a meta',
    paineis: [{ h: 150, camadas: [
      ...(xIdeal > 0 ? [{ cor: 'graf-ref', pts: [{ x: 0, y: c.pesoInicial }, { x: xIdeal, y: c.pesoAlvo }], trac: '3 5', larg: 1.6, passo: Infinity }] : []),
      ...(proj ? [{ cor: 'graf-peso', pts: linhaProj, trac: '6 6', larg: 2, passo: Infinity, op: 0.6 }] : []),
      { cor: 'graf-peso', pts: real, larg: 2.4, passo: Infinity }] }],
    leituras: [
      ...real.map((p) => ({ x: p.x, titulo: p.x ? `Semana ${p.x} · ${noDia(p.x)}` : `Início · ${noDia(0)}`, itens: [{ rot: 'Média', v: fmt.d2(p.y), u: 'kg', cor: 'graf-peso' }, ...itemIdeal(p.x)], pontos: [{ p: 0, y: p.y, cor: 'graf-peso' }] })),
      ...futuras.map((x) => { const y = ultSem.media + ((c.pesoAlvo - ultSem.media) * (x - ultSem.n)) / (proj.x - ultSem.n); return { x, titulo: `${noDia(x)} · projeção`, itens: [{ rot: 'Projeção', v: fmt.d1(y), u: 'kg', cor: 'graf-peso' }, ...itemIdeal(x)], pontos: [{ p: 0, y, cor: 'graf-peso' }] }; })],
  }, largura) + `<ul class="legenda" aria-label="Legenda">${leg('leg-linha', 'graf-peso', 'Média semanal')}${proj ? leg('leg-trac', 'graf-peso', 'Projeção') : ''}${leg('leg-trac', 'graf-ref', 'Ritmo ideal')}</ul>`);
}

/** Superávit médio de cada semana (Semanal AC), com a faixa do plano. */
function graficoSuperavit(largura) {
  const c = cfg();
  const comSaldo = semanas().filter((s) => s.saldoMedio !== null).slice(-8);
  const titulo = '<div class="graf-topo"><div class="col2"><h2 id="g-semanal-h" class="h2-16">Superávit médio por semana</h2><p class="p13">Ingeridas − gastas, em kcal/dia</p></div></div>';
  if (!comSaldo.length) return cartaoGrafico('semanal', `${titulo}<p class="texto-14">O superávit aparece quando houver refeições e gasto registrados no mesmo dia.</p>`);
  const abaixo = comSaldo.filter((s) => s.saldoMedio < c.saldoMin).map((s) => s.n);
  const acima = comSaldo.filter((s) => s.saldoMedio > c.saldoMax).map((s) => s.n);
  const juntar = (ns) => (ns.length === 1 ? `Semana ${ns[0]}` : `Semanas ${ns.slice(0, -1).join(', ')} e ${ns[ns.length - 1]}`);
  const partes = [];
  if (abaixo.length) partes.push(`${juntar(abaixo)} abaixo da faixa`);
  if (acima.length) partes.push(`${juntar(acima)} acima da faixa`);
  let nota = partes.length ? partes.join(' · ') : `Todas as semanas dentro da faixa de +${fmt.int(c.saldoMin)} a +${fmt.int(c.saldoMax)}`;
  const metasOrd = [...cache.kcal_targets].sort((a, b) => a.effective_from.localeCompare(b.effective_from));
  if (metasOrd.length > 1) {
    const ult = metasOrd[metasOrd.length - 1]; const pen = metasOrd[metasOrd.length - 2];
    const dif = num(ult.kcal) - num(pen.kcal);
    if (dif) nota += ` → meta ${dif > 0 ? 'subiu' : 'desceu'} ${fmt.int(Math.abs(dif))} kcal, para ${fmt.int(num(ult.kcal))}, na semana ${R.semana(ult.effective_from, c.inicio)}`;
  }
  return cartaoGrafico('semanal', titulo + graficoHTML({
    id: 'semanal', x0: -0.5, x1: comSaldo.length - 0.5, xl: comSaldo.map((s, i) => [i, `S${s.n}`]), rotulo: 'Superávit médio por semana',
    paineis: [{ h: 150, zero: true, incluir: [0, Math.max(...comSaldo.map((s) => s.saldoMedio)) * 1.18], camadas: [{ tipo: 'faixa', de: c.saldoMin, ate: c.saldoMax },
      { tipo: 'barras', pts: comSaldo.map((s, x) => ({ x, y: s.saldoMedio })), cor: 'graf-superavit', corNeg: 'graf-deficit', rotulos: true }] }],
    leituras: comSaldo.map((s, x) => ({ x, titulo: `Semana ${s.n}`, itens: [{ rot: s.saldoMedio < 0 ? 'Déficit' : 'Superávit', v: sinal(s.saldoMedio), u: 'kcal/dia', cor: s.saldoMedio < 0 ? 'graf-deficit' : 'graf-superavit' }, ...(s.media === null ? [] : [{ rot: 'Peso médio', v: fmt.d2(s.media), u: 'kg', cor: 'graf-peso' }])], pontos: [] })),
  }, largura) + `<ul class="legenda" aria-label="Legenda">${leg('leg-bloco', 'graf-faixa', `Faixa do plano, +${fmt.int(c.saldoMin)} a +${fmt.int(c.saldoMax)}`)}</ul><p class="nota-caixa">${nota}.</p>`);
}

const SPARK_W = 92;
const sparkX = (i, n) => (n === 1 ? SPARK_W / 2 : 2 + (i / (n - 1)) * (SPARK_W - 4));
function sparkHTML(vals, cls) {
  const mn = Math.min(...vals); const r = (Math.max(...vals) - mn) || 1;
  const pts = vals.length === 1 ? `M8 14H${SPARK_W - 8}` : vals.map((v, i) => `${i ? 'L' : 'M'}${sparkX(i, vals.length).toFixed(1)} ${(23 - ((v - mn) / r) * 18).toFixed(1)}`).join('');
  return `<span class="spark"><svg width="${SPARK_W}" height="28" viewBox="0 0 ${SPARK_W} 28" aria-hidden="true" class="${cls}"><path d="${pts}" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg><span class="graf-cursor"></span></span>`;
}

function medidasEvolucaoHTML() {
  const c = cfg();
  const d = derivados();
  const semanasCk = [...d.checkins.keys()].sort((a, b) => a - b);
  const cab = `<div class="col2 pb6"><h2 id="med-evo-h" class="h2-16">Medidas</h2>
      <p class="p13">${semanasCk.length ? `Semana ${semanasCk[semanasCk.length - 1]} · variação desde a semana ${semanasCk[0]}` : 'Check-in semanal'}</p></div>`;
  if (!semanasCk.length) return `<section class="cartao cartao-6" aria-labelledby="med-evo-h">${cab}<p class="texto-14">As medidas aparecem aqui depois do primeiro check-in semanal.</p></section>`;
  const linha = (nome, chave, cls, gord) => {
    const sem = semanasCk.filter((w) => d.medidas[w][chave] !== null);
    const vals = sem.map((w) => d.medidas[w][chave]);
    if (!vals.length) return '';
    graficos.set('spark-' + chave, { vals, sem, casas: 'd1' });
    return `<div class="linha-spark${gord ? ' gord' : ''}" data-spark="spark-${chave}"><span class="nome">${nome}</span>${sparkHTML(vals, cls)}
      <span class="v num">${fmt.d1(vals[vals.length - 1])}</span><span class="d num">${sinal(vals[vals.length - 1] - vals[0], fmt.d1, 0.04)}</span>${toqueHTML()}</div>`;
  };
  const musculo = [['Braço', 'braco'], ['Ombros', 'ombros'], ['Peitoral', 'peitoral'], ['Coxa', 'coxa'], ['Glúteos', 'gluteos'], ['Panturrilha', 'panturrilha']]
    .map(([n, k]) => linha(n, k, 'spark-musculo', false)).join('');
  const gordura = linha('Abdômen (cm)', 'abdomen', 'spark-gord', true) + linha('Dobra (mm)', 'dobra', 'spark-gord', true);
  const ultCk = [...semanas()].reverse().find((s) => s.leitura);
  const leitura = ultCk ? ({ qualidade: ['ok', P.check], dobra_subindo: ['alerta', P.atencao], estavel: ['neutro', P.info] })[ultCk.leitura.codigo] : null;
  return `<section class="cartao cartao-6" aria-labelledby="med-evo-h">${cab}
      <div class="subtitulo-medidas"><h3>Músculo · cm</h3><span>${semanasCk.length} ${semanasCk.length === 1 ? 'semana' : 'semanas'} · atual · Δ</span></div>
      <div>${musculo}</div>
      <div class="subtitulo-medidas gord"><h3>Gordura</h3><span>limite da dobra: +${fmt.d1(c.limiteDobra)} mm/sem</span></div>
      <div>${gordura}</div>
      ${leitura ? `<div class="leitura-caixa ${leitura[0]}">${ic(leitura[1], 18, 2.4)}<p>${esc(ultCk.leitura.texto)}.</p></div>` : ''}</section>`;
}

const larguraGrafico = () => Math.min(480, $('#evolucao').clientWidth || window.innerWidth) - 76;

function graficosPeriodoHTML() {
  const j = janelaEvolucao();
  const L = larguraGrafico();
  return `<h2 class="titulo-grupo">Peso</h2>${graficoPeso(j, L)}${graficoPesoSaldo(j, L)}
    <h2 class="titulo-grupo">Alimentação${diaAberto(j.hoje) ? ' · até ontem' : ''}</h2>${graficoCalorias(j, L)}${MACROS.map((m) => graficoMacro(j, m, L)).join('')}
    <h2 class="titulo-grupo">Composição corporal</h2>${graficoGordura(j, L)}`;
}

function renderEvolucao() {
  const el = $('#evolucao');
  if (!cache.settings) { el.innerHTML = carregandoHTML(); return; }
  const c = cfg();
  const hoje = R.hojeSP();
  const lista = semanas();
  const total = Math.max(0, R.diasEntre(c.inicio, hoje));
  // A semana em andamento ainda está incompleta: os números usam a última semana fechada.
  const fechadas = lista.length > 1 ? lista.slice(0, -1) : lista;
  const comRitmo = [...fechadas].reverse().find((s) => s.ritmo !== null);
  const comMedia = [...fechadas].reverse().find((s) => s.media !== null);
  const rotSt = comRitmo && comRitmo.status ? ({
    no_ritmo: ['no ritmo', 'ok'], abaixo: ['abaixo do ritmo', 'alerta'], rapido: ['rápido demais', 'alerta'], adaptacao: ['adaptação', ''],
  })[comRitmo.status.codigo] : ['', ''];
  graficos.clear();
  el.innerHTML = `
    <div class="evo-periodo">
      <header class="cabecalho"><p class="sobretitulo num">${diaMes(c.inicio)} – ${diaMes(hoje)} · ${total + 1} ${total ? 'dias' : 'dia'}</p>
        <h1 class="titulo">Evolução</h1></header>
      <button type="button" class="evo-filtro num press" data-acao="evo-periodo-abrir" aria-haspopup="menu" aria-expanded="false" aria-label="${rotuloPeriodo()}">
        <span>${PERIODOS_NOMES[estado.evoPeriodo]}</span>${ic(P.trocar, 16, 2.4)}</button>
      <div id="evo-graficos" class="evo-lista">${graficosPeriodoHTML()}</div>
    </div>
    <h2 class="titulo-grupo">Desde o início</h2>
    <div class="blocos-2">
      <div class="bloco-p"><span class="rotulo-12">Ritmo em 2 semanas</span><span class="v num">${comRitmo ? sinal(comRitmo.ritmo, fmt.d2) : '—'}<small> kg/sem</small></span>
        <span class="s ${rotSt[1]}">${rotSt[0] || 'sem ritmo ainda'}</span></div>
      <div class="bloco-p"><span class="rotulo-12">Em relação ao esperado</span><span class="v num">${comMedia ? sinal(comMedia.media - comMedia.esperado, fmt.d2) : '—'}<small> kg</small></span>
        <span class="s">${comMedia ? 'semana ' + comMedia.n : 'sem médias ainda'}</span></div>
    </div>
    ${graficoMeta(larguraGrafico())}
    ${graficoSuperavit(larguraGrafico())}
    ${medidasEvolucaoHTML()}`;
}

const rotuloPeriodo = () => `Período dos gráficos: ${PERIODOS_NOMES[estado.evoPeriodo]}`;

function abrirPeriodos(botao) {
  abrirMenu(botao, 'Período dos gráficos', `<div class="menu-lista" role="none">${PERIODOS_NOMES.map((nome, i) => `
    <button type="button" class="menu-item" role="menuitemradio" aria-checked="${i === estado.evoPeriodo}" data-acao="evo-periodo" data-i="${i}">
      <span class="menu-check" aria-hidden="true">${ic(P.check, 18, 2.8)}</span><span class="menu-texto"><span class="menu-nome num">${nome}</span></span></button>`).join('')}</div>`, { curto: true });
}

/** Troca o período sem refazer a tela: muda o texto do filtro e as curvas novas aparecem. */
function mudarPeriodo(i) {
  fecharSeletorDieta();
  if (i === estado.evoPeriodo) return;
  estado.evoPeriodo = i;
  const filtro = $('.evo-filtro');
  filtro.firstElementChild.textContent = PERIODOS_NOMES[i];
  filtro.setAttribute('aria-label', rotuloPeriodo());
  vibrar(5);
  const alvo = $('#evo-graficos');
  alvo.innerHTML = graficosPeriodoHTML();
  $$('.graf-painel svg', alvo).forEach((s) => s.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' }));
}

/** Registrar o percentual de gordura: medido, ou estimado pela cintura (RFM). */
function registrarGordura() {
  const hoje = R.hojeSP();
  const s = cache.settings;
  const ult = cache.daily_logs.filter((l) => num(l.waist_cm) !== null).sort((a, b) => b.date.localeCompare(a.date))[0];
  abrirEditor({
    titulo: 'Gordura corporal',
    sub: 'Anote o percentual medido ou só a cintura, logo acima do osso do quadril: o app estima o resto (fórmula RFM, para adultos).',
    campos: [
      { k: 'dia', rotulo: 'Data', tipo: 'date', valor: hoje },
      { k: 'pct', rotulo: 'Percentual medido', dica: 'opcional', tipo: 'decimal', valor: '', sufixo: '%' },
      { k: 'cintura', rotulo: 'Cintura', dica: ult ? `última: ${fmt.d1(num(ult.waist_cm))} cm` : '', tipo: 'decimal', valor: '', sufixo: 'cm' },
      { k: 'altura', rotulo: 'Altura', tipo: 'decimal', valor: num(s.height_cm) === null ? '' : paraCampo(num(s.height_cm), 1), sufixo: 'cm' },
      { k: 'sexo', rotulo: 'Sexo na fórmula', tipo: 'opcoes', valor: s.sex || '', opcoes: [['M', 'Masc.'], ['F', 'Fem.']] },
    ],
    salvar: (v) => {
      const pct = num(v.pct); const cintura = num(v.cintura); const altura = num(v.altura);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v.dia) || v.dia > hoje) return 'Escolha uma data até hoje.';
      if (pct === null && cintura === null) return 'Anote o percentual ou a cintura.';
      if (pct !== null && (pct < 2 || pct > 70)) return 'Confira o percentual: ele fica entre 2 e 70%.';
      if (cintura !== null && (cintura < 35 || cintura > 250)) return 'Confira a cintura, em centímetros.';
      const valor = pct !== null ? pct : R.gorduraRFM(altura, cintura, v.sexo);
      if (valor === null) return 'Para estimar pela cintura, preencha também a altura e o sexo.';
      const perfil = {};
      if (altura !== null && altura >= 100 && altura <= 250 && altura !== num(s.height_cm)) perfil.height_cm = altura;
      if (v.sexo && v.sexo !== s.sex) perfil.sex = v.sexo;
      if (Object.keys(perfil).length) salvarSettings(perfil);
      salvarDia(v.dia, { body_fat_pct: arred(valor, 1), ...(cintura === null ? {} : { waist_cm: cintura }) });
      aviso(`${fmt.d1(valor)}% de gordura em ${diaMes(v.dia)}${pct === null ? ' · estimativa' : ''}`);
      return null;
    },
  });
}

/** Estimativas que versões anteriores guardavam só no aparelho: passam para a conta, uma vez. */
function migrarRFM() {
  if (!usuario || !cache.settings) return;
  const chave = 'rumo.rfm.' + usuario.id;
  const antigo = store.ler(chave, null);
  if (!antigo) return;
  Object.entries(antigo.medidas || {}).forEach(([dia, m]) => {
    const log = logDo(dia);
    if (num(m.valor) === null || (log && num(log.body_fat_pct) !== null)) return;
    salvarDia(dia, { body_fat_pct: arred(num(m.valor), 1), waist_cm: num(m.cintura) });
  });
  const perfil = {};
  if (num(cache.settings.height_cm) === null && num(antigo.altura) !== null) perfil.height_cm = num(antigo.altura);
  if (!cache.settings.sex && antigo.sexo) perfil.sex = antigo.sexo;
  if (Object.keys(perfil).length) salvarSettings(perfil);
  store.apagar(chave);
}

/* ---------- 4l. Ajustes ---------- */

function linhaAjuste({ acao, titulo, sub = '', valor = '', alta = false, dados = '' }) {
  return `<button type="button" class="linha-item${alta || sub ? ' alta' : ''}" data-acao="${acao}" ${dados}>
    <span class="li-texto"><span class="li-titulo">${titulo}</span>${sub ? `<span class="li-sub">${sub}</span>` : ''}</span>
    ${valor ? `<span class="li-valor num">${valor}</span>` : ''}${ic(P.avancar, 16, 2.2, ' class="chevron"')}</button>`;
}

function linhaChave({ id, titulo, sub = '', hora = '', ligado, muda, dados = '', editar = '' }) {
  const texto = hora
    ? `<span class="lca-texto"><span class="li-titulo" id="lbl-${id}">${titulo}</span><span class="lca-hora num">${hora}</span></span>`
    : `<span class="lca-texto col"><span class="li-titulo" id="lbl-${id}">${titulo}</span>${sub ? `<span class="li-sub">${sub}</span>` : ''}</span>`;
  return `<div class="linha-chave-ajuste${sub ? ' alta' : ''}">
    ${editar ? `<button type="button" class="lca-botao press" ${editar}>${texto}</button>` : texto}
    ${chaveHTML(id, ligado, `aria-labelledby="lbl-${id}" data-muda="${muda}" ${dados}`)}</div>`;
}

function ultimaSincGarmin() {
  let ult = null;
  cache.daily_logs.forEach((l) => { if (l.garmin_synced_at && (!ult || l.garmin_synced_at > ult)) ult = l.garmin_synced_at; });
  return ult;
}

function renderAjustes() {
  const el = $('#ajustes');
  if (!cache.settings) { el.innerHTML = carregandoHTML(); return; }
  const s = cache.settings;
  const c = cfg();
  const plano = planoAtual();
  const ultG = ultimaSincGarmin();
  let chipG = '<span class="chip chip-26 c-neutro">Não configurado</span>';
  if (API_URL && ultG && Date.now() - new Date(ultG).getTime() < 26 * 3600000) chipG = '<span class="chip chip-26 c-ok"><span class="ponto ok" aria-hidden="true"></span>Conectado</span>';
  else if (API_URL && ultG) chipG = '<span class="chip chip-26 c-alerta">Sem sincronizar</span>';
  else if (API_URL) chipG = '<span class="chip chip-26 c-neutro">Aguardando</span>';
  const pushAtivo = pushLigado();
  const pushNegado = typeof Notification !== 'undefined' && Notification.permission === 'denied';
  const diaCk = DIAS_PLURAL[1];

  el.innerHTML = `
    <header class="cabecalho"><p class="sobretitulo">${esc(s.display_name || 'Você')} · ${plano ? `plano ${esc(plano.name)} até ${dataCurta(plano.ends_on)}` : 'nenhum plano em andamento'}</p>
      <h1 class="titulo">Ajustes</h1></header>
    <p class="nota-grupo">Objetivo, metas e refeições ficam na aba Plano.</p>

    <h2 class="titulo-grupo">Calorias gastas</h2>
    <div class="grupo">
      <button type="button" class="linha-item alta" data-acao="garmin-atualizar">
        <span class="icone-36b">${ic(P.relogio, 18, 2)}</span>
        <span class="li-texto"><span class="li-titulo">Garmin Connect</span><span class="li-sub">total do dia: ativas + repouso${ultG ? ' · ' + horaDe(ultG) : ''}</span></span>
        ${chipG}</button>
      ${linhaChave({ id: 'fallback', titulo: 'Pedir valor manual', sub: 'se o Garmin não sincronizar até 21:30', ligado: s.manual_burn_fallback, muda: 'ajuste-bool', dados: 'data-k="manual_burn_fallback"' })}
    </div>

    <h2 class="titulo-grupo">Lembretes</h2>
    <div class="grupo">
      ${linhaChave({ id: 'lemb-peso', titulo: 'Pesagem diária', sub: `todo dia às ${s.weigh_reminder_time}, se ainda não pesou`, ligado: s.remind_weigh, muda: 'lembrete', dados: 'data-k="remind_weigh"' })}
      ${linhaChave({ id: 'lemb-ck', titulo: 'Check-in semanal', sub: `${diaCk}, junto com a pesagem`, ligado: s.remind_checkin, muda: 'lembrete', dados: 'data-k="remind_checkin"' })}
      ${linhaChave({ id: 'lemb-refs', titulo: 'Refeições do plano', sub: 'no horário de cada uma, com o que está previsto', ligado: s.remind_meals !== false, muda: 'lembrete', dados: 'data-k="remind_meals"' })}
      ${linhaChave({ id: 'lemb-resumo', titulo: 'Calorias do dia', sub: `todo dia às ${s.summary_time}, se o dia não foi fechado`, ligado: s.remind_summary, muda: 'lembrete', dados: 'data-k="remind_summary"' })}
      ${linhaAjuste({ acao: 'editar', dados: 'data-ed="horarios"', titulo: 'Horários de peso e calorias', valor: `${s.weigh_reminder_time} · ${s.summary_time}` })}
      ${linhaAjuste({ acao: pushAtivo ? 'push-opcoes' : 'ativar-push', titulo: 'Notificações neste aparelho', sub: pushAtivo ? 'toque para testar ou desligar' : pushNegado ? 'libere em Ajustes do iPhone › Notificações' : 'no iPhone, só com o BodyEvo na Tela de Início', valor: pushAtivo ? 'Ativas' : pushNegado ? 'Bloqueadas' : 'Ativar' })}
    </div>

    <h2 class="titulo-grupo">Dados</h2>
    <div class="grupo">
      <button type="button" class="linha-item" data-acao="importar">${ic(P.importar, 20, 1.9, ' class="dados"')}<span class="li-titulo flex1">Importar planilha (.xlsx)</span></button>
      <button type="button" class="linha-item" data-acao="editar" data-ed="exportar">${ic(P.exportar, 20, 1.9, ' class="dados"')}<span class="li-titulo flex1">Exportar planilha</span><span class="li-valor">.xlsx · .csv</span></button>
    </div>
    <p class="nota-grupo">${MODO_LOCAL ? 'Modo local: os dados ficam só neste aparelho. Exporte de vez em quando como backup.'
      : 'Os dados ficam no seu Supabase, com uma cópia neste aparelho para funcionar sem internet. Exporte de vez em quando como backup.'}</p>

    <h2 class="titulo-grupo">Conta</h2>
    <div class="grupo">
      ${linhaAjuste({ acao: 'editar', dados: 'data-ed="nome"', titulo: 'Nome', valor: esc(s.display_name || '—') })}
      ${MODO_LOCAL ? '<div class="linha-item"><span class="li-texto"><span class="li-titulo">Modo local</span><span class="li-sub">Configure o Supabase em app.js para sincronizar</span></span></div>'
        : `<button type="button" class="linha-item" data-acao="sair">${ic(P.sair, 20, 1.9, ' class="dados"')}<span class="li-texto"><span class="li-titulo">Sair da conta</span><span class="li-sub">${esc(usuario && usuario.email)}</span></span></button>`}
    </div>
    <p class="nota-grupo num" id="versao">BodyEvo</p>`;
  pedirVersao();
}

/* ---------- Editor genérico (sheet de Ajustes) ---------- */

function abrirEditor(cfgEditor) {
  estado.editor = cfgEditor;
  $('#editor-h').textContent = cfgEditor.titulo;
  const campos = (cfgEditor.campos || []).map((f) => {
    if (f.tipo === 'opcoes') {
      return `<div class="linha-campo" role="radiogroup" aria-label="${f.rotulo}"><div class="col2"><span class="lc-rotulo">${f.rotulo}</span></div>
        <div class="ed-opcoes">${f.opcoes.map(([v, t]) => `<label><input type="radio" name="${f.k}" value="${v}"${f.valor === v ? ' checked' : ''}><span>${t}</span></label>`).join('')}</div></div>`;
    }
    const tipo = f.tipo === 'date' || f.tipo === 'time' || f.tipo === 'text' ? f.tipo : 'text';
    const modo = f.tipo === 'decimal' ? 'inputmode="decimal"' : f.tipo === 'int' ? 'inputmode="numeric"' : '';
    const largo = f.tipo === 'text' ? ' largo' : (f.tipo === 'date' ? ' medio data' : f.tipo === 'time' ? ' medio' : '');
    return `<div class="linha-campo"><div class="col2"><label for="ed-${f.k}">${f.rotulo}</label>${f.dica ? `<span class="li-sub">${f.dica}</span>` : ''}</div>
      <div class="campo${largo}"><input id="ed-${f.k}" name="${f.k}" class="num" type="${tipo}" ${modo} autocomplete="off" enterkeyhint="done"
        value="${esc(f.valor == null ? '' : f.valor)}" ${f.tipo === 'decimal' || f.tipo === 'int' ? 'data-seleciona' : ''}>${f.sufixo ? `<span class="unidade">${f.sufixo}</span>` : ''}</div></div>`;
  }).join('');
  $('#editor-corpo').innerHTML = `
    ${cfgEditor.sub ? `<p class="editor-sub num">${cfgEditor.sub}</p>` : ''}
    ${campos ? `<div class="cartao-20">${campos}</div>` : ''}
    ${cfgEditor.html || ''}
    ${cfgEditor.salvar ? '<button type="submit" class="btn-principal press">Salvar</button>' : ''}
    ${cfgEditor.apagar ? `<button type="button" class="btn-texto press${cfgEditor.apagar.perigo ? ' is-perigo' : ''}" data-acao="editor-apagar">${cfgEditor.apagar.rotulo}</button>` : ''}`;
  abrirSheet($('#sheet-editor'));
}

function valoresEditor() {
  const v = {};
  $$('#editor-corpo input[name]').forEach((i) => {
    if (i.type !== 'radio') v[i.name] = i.value.trim();
    else if (i.checked || !(i.name in v)) v[i.name] = i.checked ? i.value : '';
  });
  return v;
}

const EDITORES = {
  pesos: (id) => {
    const d = dietaPorId(id);
    const o = objetivosDe(d);
    return {
      titulo: 'Peso inicial e alvo',
      sub: d ? `Plano ${esc(d.name)}` : '',
      campos: [
        { k: 'start_weight_kg', rotulo: 'Peso inicial', tipo: 'decimal', valor: paraCampo(o.pesoInicial, 2), sufixo: 'kg', dica: 'no começo do plano' },
        { k: 'target_weight_kg', rotulo: 'Peso alvo', tipo: 'decimal', valor: paraCampo(o.pesoAlvo, 2), sufixo: 'kg' },
      ],
      salvar: (v) => {
        const a = num(v.start_weight_kg); const b = num(v.target_weight_kg);
        if (!d) return 'Esse plano não existe mais.';
        if (!(a > 30 && b > 30)) return 'Confira os pesos.';
        salvarObjetivo(d, { start_weight_kg: a, target_weight_kg: b });
        return null;
      },
    };
  },
  ganho: (id) => {
    const d = dietaPorId(id);
    const o = objetivosDe(d);
    return {
      titulo: 'Ganho semanal',
      sub: d ? `Plano ${esc(d.name)}` : '',
      campos: [
        { k: 'gain_min_kg', rotulo: 'Mínimo', tipo: 'decimal', valor: paraCampo(o.ganhoMin, 2), sufixo: 'kg', dica: 'abaixo disso, some calorias' },
        { k: 'gain_ideal_kg', rotulo: 'Ideal', tipo: 'decimal', valor: paraCampo(o.ganhoIdeal, 2), sufixo: 'kg' },
        { k: 'gain_max_kg', rotulo: 'Máximo', tipo: 'decimal', valor: paraCampo(o.ganhoMax, 2), sufixo: 'kg', dica: 'acima disso, reduza calorias' },
      ],
      salvar: (v) => {
        const a = num(v.gain_min_kg); const b = num(v.gain_ideal_kg); const c = num(v.gain_max_kg);
        if (!d) return 'Esse plano não existe mais.';
        if (!(a !== null && b !== null && c !== null && a <= b && b <= c && b > 0)) return 'Use mínimo ≤ ideal ≤ máximo.';
        salvarObjetivo(d, { gain_min_kg: a, gain_ideal_kg: b, gain_max_kg: c });
        return null;
      },
    };
  },
  dobra: (id) => {
    const d = dietaPorId(id);
    return {
      titulo: 'Limite da dobra',
      sub: d ? `Plano ${esc(d.name)}` : '',
      campos: [{ k: 'skinfold_limit_mm', rotulo: 'Subida máxima por semana', tipo: 'decimal', valor: paraCampo(objetivosDe(d).limiteDobra, 2), sufixo: 'mm' }],
      salvar: (v) => {
        const a = num(v.skinfold_limit_mm);
        if (!d) return 'Esse plano não existe mais.';
        if (!(a > 0)) return 'Confira o limite.';
        salvarObjetivo(d, { skinfold_limit_mm: a });
        return null;
      },
    };
  },
  kcal: (id) => {
    const d = dietaPorId(id);
    const o = objetivosDe(d);
    return {
      titulo: 'Meta de calorias',
      sub: d ? `Plano ${esc(d.name)}` : '',
      campos: [
        { k: 'kcal', rotulo: 'Meta por dia', tipo: 'int', valor: String(d ? metaDaDieta(d) : metaKcalEm(R.hojeSP())), sufixo: 'kcal' },
        { k: 'kcal_adjust', rotulo: 'Ajuste quando fora do ritmo', tipo: 'int', valor: String(o.ajusteKcal), sufixo: 'kcal' },
        { k: 'surplus_band_min', rotulo: 'Saldo diário ideal: de', tipo: 'int', valor: String(o.saldoMin), sufixo: 'kcal' },
        { k: 'surplus_band_max', rotulo: 'até', tipo: 'int', valor: String(o.saldoMax), sufixo: 'kcal' },
      ],
      salvar: (v) => {
        const k = num(v.kcal); const aj = num(v.kcal_adjust); const a = num(v.surplus_band_min); const b = num(v.surplus_band_max);
        if (!d) return 'Esse plano não existe mais.';
        if (!(k > 800) || aj === null || a === null || b === null || a > b) return 'Confira os valores.';
        salvarDieta(d, { kcal: Math.round(k), goals: { ...(d.goals || {}), kcal_adjust: Math.round(aj), surplus_band_min: Math.round(a), surplus_band_max: Math.round(b) } });
        return null;
      },
    };
  },
  horarios: () => ({
    titulo: 'Horários',
    campos: [
      { k: 'weigh_reminder_time', rotulo: 'Lembrete de pesagem', tipo: 'time', valor: cache.settings.weigh_reminder_time },
      { k: 'summary_time', rotulo: 'Registro das calorias', tipo: 'time', valor: cache.settings.summary_time },
    ],
    salvar: (v) => {
      if (!/^\d{2}:\d{2}/.test(v.weigh_reminder_time) || !/^\d{2}:\d{2}/.test(v.summary_time)) return 'Escolha os horários.';
      salvarSettings({ weigh_reminder_time: v.weigh_reminder_time.slice(0, 5), summary_time: v.summary_time.slice(0, 5) });
      return null;
    },
  }),
  nome: () => ({
    titulo: 'Seu nome',
    campos: [{ k: 'display_name', rotulo: 'Nome', tipo: 'text', valor: cache.settings.display_name || '' }],
    salvar: (v) => { salvarSettings({ display_name: v.display_name.slice(0, 40) || null }); return null; },
  }),
  refeicao: (id, planoId) => {
    const m = id ? derivados().refeicoes.get(id) : null;
    return {
      titulo: m ? 'Editar refeição' : 'Nova refeição',
      campos: [
        { k: 'name', rotulo: 'Nome', tipo: 'text', valor: m ? m.name : '' },
        { k: 'default_time', rotulo: 'Horário', tipo: 'time', valor: m ? m.default_time : '15:00' },
      ],
      salvar: (v) => {
        if (!v.name) return 'Dê um nome à refeição.';
        if (!/^\d{2}:\d{2}/.test(v.default_time)) return 'Escolha o horário.';
        const hora = v.default_time.slice(0, 5);
        // A ordem segue o horário.
        const todas = cache.meal_types.filter((x) => !m || x.id !== m.id).concat([{ id: m ? m.id : null, default_time: hora }]);
        todas.sort((a, b) => String(a.default_time).localeCompare(String(b.default_time)));
        const novoIdRef = m ? m.id : novoId();
        todas.forEach((x, i) => {
          if (x.id === null || x.id === novoIdRef) return;
          if (x.sort !== i + 1) gravarLinha('meal_types', { ...x, sort: i + 1 });
        });
        const pos = todas.findIndex((x) => x.id === (m ? m.id : null)) + 1;
        gravarLinha('meal_types', { ...(m || {}), id: novoIdRef, name: v.name.slice(0, 40), default_time: hora, active: m ? m.active : true, sort: pos });
        // Criada dentro de um plano: já entra nele.
        const plano = !m && planoId && dietaPorId(planoId);
        if (plano) salvarDieta(plano, { meals: [...(plano.meals || []), { meal_type_id: novoIdRef, items: [] }] });
        processarFila();
        return null;
      },
      apagar: m ? {
        rotulo: 'Apagar refeição',
        fn: () => {
          if (cache.meal_entries.some((e) => e.meal_type_id === m.id)) {
            aviso('Essa refeição tem itens registrados. Desligue-a em vez de apagar, para não perder o histórico.', { duracao: 6000 });
            return false;
          }
          apagarLinha('meal_types', m.id); processarFila();
          return true;
        },
      } : null,
    };
  },
  exportar: () => {
    carregarXLSX().catch(() => {});   // já carrega, para o toque em "Baixar" abrir o compartilhamento na hora
    return {
      titulo: 'Exportar planilha',
      html: `<p class="texto-14">Mesmo formato de colunas da planilha AcompanhamentoPeso (abas Configuracao, Diario e Semanal).</p>
        <button type="button" class="btn-principal press" data-acao="exportar" data-tipo="xlsx">${ic(P.exportar, 20, 2)}Baixar .xlsx</button>
        <button type="button" class="btn-claro press" data-acao="exportar" data-tipo="csv">Baixar o diário em .csv</button>`,
    };
  },
};

function enviarEditor() {
  const ed = estado.editor;
  if (!ed || !ed.salvar) return;
  const erro = ed.salvar(valoresEditor());
  if (erro) { aviso(erro); return; }
  vibrar(10);
  fecharSheet();
  renderTelaAtual();
}

/* ---------- Lembretes e Web Push ---------- */

function b64urlParaBytes(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const bin = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

const pushSuportado = () => !MODO_LOCAL && 'serviceWorker' in navigator && 'PushManager' in window && typeof Notification !== 'undefined';
const pushLigado = () => pushSuportado() && !!store.ler(CHAVES.push, false) && Notification.permission === 'granted';

/** Inscrição deste aparelho. Uma feita com outra chave VAPID não recebe mais nada: refaz. */
async function inscricaoPush({ criar }) {
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  const chave = b64urlParaBytes(VAPID_PUBLICA);
  const usada = sub && sub.options && sub.options.applicationServerKey;
  if (usada && String(new Uint8Array(usada)) !== String(chave)) {
    await apagarPush(sub.endpoint).catch(() => {});
    await sub.unsubscribe();
    sub = null;
  }
  if (!sub && criar) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: chave });
  return sub;
}

/* O iOS só entrega push para PWA na Tela de Início (16.4+), e a permissão precisa vir de um toque. */
async function ativarNotificacoes() {
  if (MODO_LOCAL) { aviso('As notificações precisam do Supabase configurado.'); return false; }
  if (!pushSuportado()) {
    aviso('No iPhone, as notificações só funcionam com o BodyEvo na Tela de Início (Compartilhar › Adicionar à Tela de Início).', { duracao: 7000 });
    return false;
  }
  try {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { aviso('Notificações bloqueadas. Libere em Ajustes do iPhone › Notificações › BodyEvo.', { duracao: 6000 }); return false; }
    await registrarPush(await inscricaoPush({ criar: true }));
    store.gravar(CHAVES.push, true);
    salvarFuso();
    vibrar(10);
    aviso('Notificações ativas neste aparelho');
    return true;
  } catch (e) {
    console.warn('Push', e);
    aviso(navigator.onLine ? 'Não deu para ativar as notificações agora. Tente de novo.' : 'Sem conexão. Ative as notificações quando a internet voltar.');
    return false;
  }
}

/* Uma vez por abertura: o iOS pode trocar a inscrição, e a conta pode ter mudado. */
let pushConferido = false;
async function conferirPush() {
  if (pushConferido || !usuario || !pushLigado() || !navigator.onLine) return;
  pushConferido = true;
  try {
    const sub = await inscricaoPush({ criar: true });
    if (sub) await registrarPush(sub);
    salvarFuso();
  } catch (e) { pushConferido = false; console.warn('Push: inscrição não confirmada', e); }
}

/** Os lembretes seguem o relógio do aparelho: viajou, o fuso vai junto. */
function salvarFuso() {
  const fuso = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (fuso && cache.settings && cache.settings.timezone && cache.settings.timezone !== fuso) salvarSettings({ timezone: fuso });
}

/** Saiu da conta: este aparelho deixa de receber os lembretes dela (volta ao entrar de novo). */
async function soltarPush() {
  if (!pushLigado()) return;
  try {
    const sub = await inscricaoPush({ criar: false });
    if (sub) await apagarPush(sub.endpoint);
  } catch (e) { console.warn('Push: inscrição não apagada', e); }
}

function opcoesPush() {
  abrirEditor({
    titulo: 'Notificações',
    sub: 'Os lembretes chegam na tela de bloqueio, mesmo com o app fechado.',
    html: '<button type="button" class="btn-principal press" data-acao="push-testar">Enviar uma de teste</button>',
    apagar: {
      rotulo: 'Desligar neste aparelho', perigo: true,
      fn: () => {
        soltarPush().then(async () => { const sub = await inscricaoPush({ criar: false }); if (sub) await sub.unsubscribe(); })
          .catch((e) => console.warn('Push', e)).finally(() => { store.gravar(CHAVES.push, false); if (estado.tela === 'ajustes') renderAjustes(); });
        aviso('Notificações desligadas neste aparelho');
        return true;
      },
    },
  });
}

async function enviarTestePush() {
  try {
    pushConferido = false;
    await conferirPush();
    const n = await testarPush();
    fecharSheet();
    aviso(n ? 'Enviada. Bloqueie a tela: ela chega em alguns segundos.' : 'Nenhum aparelho inscrito. Ative as notificações de novo.', { duracao: 6000 });
  } catch (e) {
    console.warn('Push', e);
    aviso(navigator.onLine ? 'Não deu para enviar o teste agora.' : 'Sem conexão para enviar o teste.');
  }
}

async function mudarLembrete(input) {
  const k = input.dataset.k;
  const ligado = input.checked;
  if (ligado && !pushLigado()) {
    const ok = await ativarNotificacoes();
    if (!ok) { input.checked = false; return; }
  }
  salvarSettings({ [k]: ligado });
  vibrar(5);
}

/* ---------- 4m. Resumo do dia (pop-up) ---------- */

const ICONE_RESUMO = { check: 'M5 12.5 9.5 17 19 7.5', down: 'M12 5v14M6 13l6 6 6-6', up: 'M12 19V5M6 11l6-6 6 6', bang: 'M12 6v8M12 18h.01' };

function renderResumo() {
  const data = estado.resumoData;
  const c = cfg();
  const s = cache.settings;
  const d = derivados();
  const tot = totaisDo(data);
  const meta = metaKcalEm(data);
  const metas = metasMacro(data);
  const log = logDo(data);
  const gasto = log && num(log.kcal_burned) !== null ? num(log.kcal_burned) : null;
  const saldo = R.saldoDia(tot.kcal, gasto);
  const faixa = R.faixaSaldo(saldo, c);
  const variante = R.varianteDoDia(tot.kcal, meta);
  const pct = meta ? Math.round((tot.kcal / meta) * 100) : 0;
  const dif = Math.abs(meta - tot.kcal);

  const v = {
    na_meta: { titulo: 'Dia na meta', icone: ICONE_RESUMO.check, selo: 'c-ok', cor: 'var(--kcal)' },
    abaixo: { titulo: `Faltaram ${fmt.int(dif)} kcal`, icone: ICONE_RESUMO.down, selo: 'c-alerta', cor: 'var(--kcal)' },
    acima: { titulo: `${fmt.int(dif)} kcal acima da meta`, icone: ICONE_RESUMO.up, selo: 'c-alerta', cor: 'var(--kcal-forte)' },
  }[variante];

  const tagSaldo = { faixa: ['na faixa', 'c-ok'], abaixo: ['abaixo da faixa', 'c-alerta'], deficit: ['déficit', 'c-alerta'], acima: ['acima da faixa', 'c-alerta'] }[faixa];
  let rotGasto = 'Gastas · sem registro';
  if (gasto !== null) rotGasto = log.burned_source === 'manual' ? 'Gastas · manual' : `Gastas · Garmin, ${data === R.hojeSP() ? 'até ' + (horaDe(log.garmin_synced_at) || 'agora') : 'dia inteiro'}`;

  const st = {};
  const macros = MACROS.map((m, i) => {
    const meta2 = metas[m.k];
    if (!meta2) return '';
    const val = tot[m.t];
    if (macroIncompleto(data, m)) return `<li><span class="nome">${m.nome}</span><span class="regra">Incompleto</span></li>`;
    const r = R.statusMacro(meta2, val);
    st[m.k] = r;
    const regra = meta2.rule === 'min' ? `mín. ${fmt.int(num(meta2.target_g))}`
      : meta2.rule === 'range' ? `${fmt.int(num(meta2.low_g))}–${fmt.int(num(meta2.high_g))}` : `máx. ${fmt.int(num(meta2.high_g))}`;
    const nome = m.k === 'carb' ? 'Carboidrato' : m.nome;
    return `<li style="animation-delay:${i * 30}ms"><span class="ponto" style="background:${m.cor}" aria-hidden="true"></span>
      <span class="nome">${nome}</span><span class="v num">${fmt.int(val)} g</span><span class="regra num">${regra}</span>
      <span class="rs-ok ${r.ok ? 'c-ok' : 'c-alerta'}" role="img" aria-label="${nome}: ${r.ok ? 'dentro da meta' : 'fora da meta'}">${ic(`<path d="${r.ok ? ICONE_RESUMO.check : ICONE_RESUMO.bang}"/>`, 13, 3)}</span></li>`;
  }).join('');

  // Progresso até o alvo
  const m7 = R.mediaPeso7(d.pesos, data);
  const atualPeso = m7 !== null ? m7 : c.pesoInicial;
  const caminhoKg = c.pesoAlvo - c.pesoInicial;
  const feito = caminhoKg ? Math.max(0, Math.min(1, (atualPeso - c.pesoInicial) / caminhoKg)) : 0;
  const nSem = Math.max(1, R.semana(data, c.inicio) - 1);

  // Sequências
  const diasRegistro = new Set([...d.entradas.keys(), ...Object.keys(d.pesos)]);
  const seguidos = R.diasSeguidos(diasRegistro, data);
  const protOk = new Set();
  if (metas.protein) d.totais.forEach((t, dia) => { if (R.statusMacro(metas.protein, t.p).ok) protOk.add(dia); });
  // Só celebra a sequência de proteína se ela foi batida neste dia.
  const protSeguidos = protOk.has(data) ? R.diasSeguidos(protOk, data) : 0;

  // Mensagem: muda conforme o dia, sempre encorajadora.
  const amanha = R.somarDias(data, 1);
  const lembrete = R.diaDaSemana(amanha) === 1
    ? `Amanhã é dia de check-in: pesagem às ${s.weigh_reminder_time}, em jejum, e as medidas.`
    : `Amanhã: pesagem às ${s.weigh_reminder_time}, em jejum.`;
  const nomes = { protein: 'proteína', carb: 'carboidrato', fat: 'gordura' };
  let msg;
  if (variante === 'na_meta') {
    const todos = Object.values(st).every((x) => x.ok);
    msg = (todos ? 'Calorias e os três macros dentro do plano. ' : 'Calorias dentro do plano. ')
      + 'É a proteína acima do mínimo, dia após dia, que faz o superávit virar músculo. ' + lembrete;
  } else if (variante === 'abaixo') {
    const k = R.macroQueMaisPesou(tot, metas, 'abaixo');
    msg = `${k ? `Quase tudo que faltou foi ${nomes[k]}. ` : ''}Um dia assim não muda nada: o que conta é a média da semana. Para amanhã, deixe a ceia separada, que fica mais fácil fechar.`;
  } else {
    const k = R.macroQueMaisPesou(tot, metas, 'acima');
    msg = `${k ? `A maior parte do extra veio de ${nomes[k]}. ` : ''}Sem culpa e sem compensar cortando amanhã: é só voltar ao plano normal. Um dia fora não aparece na média da semana.`;
  }

  if (MACROS.some((m) => macroIncompleto(data, m))) msg = 'Há itens sem macros informados. O total de calorias inclui esses itens.';
  if (!entradasDo(data).length) { v.titulo = 'Sem refeições registradas'; msg = 'Você pode registrar o gasto agora e completar as refeições depois.'; }
  const fechado = log && log.closed_at;
  $('#resumo-cartao').innerHTML = `
    <div class="rs-topo"><span class="rs-data num">${dataLonga(data)} · ${R.horaSP()}</span>
      <button type="button" class="rs-fechar press" data-acao="resumo-revisar" aria-label="Fechar resumo">${ic(P.fechar, 16, 2.4)}</button></div>
    <div class="rs-titulo"><span class="rs-selo ${v.selo}">${ic(`<path class="desenhar" d="${v.icone}" pathLength="1" stroke-dasharray="1" stroke-dashoffset="0"/>`, 26, 2.6)}</span>
      <div class="col2"><span class="rs-data">Resumo do dia</span><h1 id="resumo-h">${v.titulo}</h1></div></div>
    <div class="rs-numeros">
      ${anelHTML({ pct, tam: 112, r: 47, trilho: 'var(--kcal-trilho-2)', cor: v.cor, rotulo: `${fmt.int(tot.kcal)} de ${fmt.int(meta)} kcal, ${pct}% da meta`,
        centro: `<span class="anel-pct num">${fmt.int(tot.kcal)}</span><span class="anel-sub num">de ${fmt.int(meta)} kcal</span>` })}
      <dl>
        <div class="col2"><dt>${gasto !== null && log.burned_source !== 'manual' ? '<span class="ponto ok" aria-hidden="true"></span>' : ''}${rotGasto}</dt>
          <dd class="num">${gasto === null ? '—' : fmt.int(gasto) + ' kcal'}</dd></div>
        <div class="col2"><dt>Saldo</dt><dd class="rs-saldo num"><span>${saldo === null ? '—' : sinal(saldo)}</span>
          ${tagSaldo ? `<span class="chip ${tagSaldo[1]}">${tagSaldo[0]}</span>` : ''}</dd></div>
      </dl>
    </div>
    <label class="manual-campo gasto-resumo">Gasto manual
      <input id="gasto-resumo" inputmode="numeric" class="num" maxlength="5" placeholder="${gasto === null ? 'Informar' : fmt.int(gasto)}"
        value="${esc(estado.gastoResumo)}" data-campo="gasto-resumo" data-seleciona><span class="unidade">kcal</span></label>
    <ul class="rs-macros" aria-label="Macros do dia">${macros}</ul>
    <div class="rs-progresso">
      <div class="topo"><b>Rumo aos ${fmt.int(c.pesoAlvo)} kg</b><span class="num">${fmt.d2(atualPeso)} kg · ${sinal(atualPeso - c.pesoInicial, fmt.d2)} kg em ${nSem} ${nSem === 1 ? 'semana' : 'semanas'}</span></div>
      <div class="barra" role="img" aria-label="${Math.round(feito * 100)}% do caminho de ${fmt.int(c.pesoInicial)} a ${fmt.int(c.pesoAlvo)} kg">
        <div class="barra-clip"><div class="barra-fill bg-acento deslizar-x" style="transform: translateX(${(feito * 100 - 100).toFixed(1)}%)"></div></div></div>
      <div class="rs-chips num">
        ${seguidos > 0 ? `<span class="chip chip-26 c-violeta-forte">${seguidos} ${seguidos === 1 ? 'dia' : 'dias seguidos'} registrando</span>` : ''}
        ${protSeguidos > 1 ? `<span class="chip chip-26 c-violeta-forte">Proteína batida há ${protSeguidos} dias</span>` : ''}
      </div>
    </div>
    <p class="rs-msg ${variante === 'na_meta' ? 'ok' : 'alerta'}">${msg}</p>
    <div class="rs-botoes">
      <button type="button" class="claro press" data-acao="resumo-revisar">Revisar o dia</button>
      <button type="button" class="escuro press" data-acao="resumo-fechar-dia">${fechado ? 'Pronto' : 'Fechar o dia'}</button>
    </div>`;
}

/* ---------- 4n. Importar e exportar planilha (SheetJS, no navegador) ---------- */

function carregarXLSX() {
  if (window.XLSX) return Promise.resolve();
  return new Promise((ok, falha) => {
    const s = document.createElement('script');
    s.src = 'vendor/xlsx.full.min.js';
    s.onload = ok;
    s.onerror = falha;
    document.head.appendChild(s);
  });
}

/* Datas do Excel são dias desde 30/12/1899 (25569 = 01/01/1970). */
const isoDeSerial = (n) => R.isoDeNum(Math.floor(n) - 25569);
const serialDeIso = (iso) => R.diaNum(iso) + 25569;

const IMPORTADO = 'Importado da planilha';

async function importarPlanilha(arquivo) {
  try {
    await carregarXLSX();
  } catch (e) { aviso('Não deu para carregar o leitor de planilhas.'); return; }
  let wb;
  try {
    wb = XLSX.read(await arquivo.arrayBuffer(), { cellDates: false });
  } catch (e) { aviso('Arquivo inválido. Use o .xlsx da planilha AcompanhamentoPeso.'); return; }
  const conf = wb.Sheets.Configuracao;
  const diario = wb.Sheets.Diario;
  if (!conf || !diario) { aviso('A planilha precisa das abas Configuracao e Diario.'); return; }
  const v = (ws, ref) => (ws[ref] ? ws[ref].v : null);
  const data = (x) => (typeof x === 'number' ? isoDeSerial(x) : (typeof x === 'string' && /^\d{4}-\d{2}-\d{2}/.test(x) ? x.slice(0, 10) : null));

  // Aba Configuracao → settings (e a meta de kcal do início)
  const inicio = data(v(conf, 'B4')) || cache.settings.start_date;
  const ajustes = { start_date: inicio };
  [['B5', 'start_weight_kg'], ['B6', 'target_weight_kg'], ['B7', 'gain_min_kg'], ['B8', 'gain_ideal_kg'],
    ['B9', 'gain_max_kg'], ['B11', 'skinfold_limit_mm'], ['B12', 'kcal_adjust']].forEach(([ref, k]) => {
    const n = num(v(conf, ref));
    if (n !== null) ajustes[k] = n;
  });

  // Aba Diario: uma linha por dia
  const faixa = XLSX.utils.decode_range(diario['!ref'] || 'A1:P1');
  const dias = [];
  for (let r = 1; r <= faixa.e.r; r++) {
    const cel = (col) => v(diario, col + (r + 1));
    const d = data(cel('A')) || R.somarDias(inicio, r - 1);
    const linha = {
      data: d, peso: num(cel('C')), kcal: num(cel('K')), gasto: num(cel('M')), dobra: num(cel('O')),
      nota: cel('P') != null && String(cel('P')).trim() ? String(cel('P')).trim().slice(0, 200) : null,
      fita: {},
    };
    [['D', 'braco'], ['E', 'ombros'], ['F', 'peitoral'], ['G', 'abdomen'], ['H', 'coxa'], ['I', 'gluteos'], ['J', 'panturrilha']]
      .forEach(([col, k]) => { const n = num(cel(col)); if (n !== null) linha.fita[k] = n; });
    if (linha.peso !== null || linha.kcal !== null || linha.gasto !== null || linha.dobra !== null || linha.nota || Object.keys(linha.fita).length) dias.push(linha);
  }
  if (!confirm(`Importar ${dias.length} ${dias.length === 1 ? 'dia' : 'dias'} da planilha? Nos mesmos dias, os valores da planilha substituem os do app.`)) return;

  salvarSettings(ajustes);
  const kcalIni = num(v(conf, 'B10'));
  if (kcalIni) {
    const ex = cache.kcal_targets.find((t) => t.effective_from === inicio);
    gravarLinha('kcal_targets', { id: ex ? ex.id : novoId(), effective_from: inicio, kcal: Math.round(kcalIni), reason: 'Importado da planilha' });
  }

  const porSemana = {};
  dias.forEach((d) => {
    const campos = {};
    if (d.peso !== null) campos.weight_kg = arred(d.peso, 2);
    if (d.gasto !== null) { campos.kcal_burned = Math.round(d.gasto); campos.burned_source = 'manual'; }
    if (d.nota) campos.note = d.nota;
    if (Object.keys(campos).length) salvarDia(d.data, campos);
    // As kcal ingeridas viram um item "Importado da planilha" por dia (100 g × kcal/100 g).
    if (d.kcal !== null) {
      const ex = cache.meal_entries.find((e) => e.date === d.data && e.food_name === IMPORTADO);
      gravarLinha('meal_entries', {
        id: ex ? ex.id : novoId(), date: d.data, meal_type_id: null, food_id: null, food_name: IMPORTADO, grams: 100,
        kcal_100g: Math.round(d.kcal), protein_100g: null, carb_100g: null, fat_100g: null,
        created_at: ex ? ex.created_at : new Date(`${d.data}T12:00:00-03:00`).toISOString(),
      });
    }
    const w = R.semana(d.data, inicio);
    if (w < 1) return;
    const sem = porSemana[w] || (porSemana[w] = { dobra: [] });
    Object.entries(d.fita).forEach(([k, n]) => { (sem[k] = sem[k] || []).push(n); });
    if (d.dobra !== null) sem.dobra.push(d.dobra);
  });

  // Medidas diárias → média semanal no check-in
  Object.entries(porSemana).forEach(([w, m]) => {
    const campos = {};
    Object.keys(CAMPOS_FITA).forEach((k) => { if (m[k] && m[k].length) campos[CAMPOS_FITA[k]] = arred(R.media(m[k]), 2); });
    if (m.dobra.length) Object.assign(campos, { skinfold_1_mm: arred(R.media(m.dobra), 2), skinfold_2_mm: null, skinfold_3_mm: null });
    if (!Object.keys(campos).length) return;
    const ex = derivados().checkins.get(Number(w));
    gravarLinha('weekly_checkins', { ...(ex || {}), id: ex ? ex.id : novoId(), week_number: Number(w), date: R.inicioDaSemana(Number(w), inicio), ...campos });
  });
  processarFila();
  renderTelaAtual();
  aviso(`${dias.length} ${dias.length === 1 ? 'dia importado' : 'dias importados'}`);
}

const COLUNAS_DIARIO = ['Data', 'Semana', 'Peso (kg)', 'Braço (cm)', 'Ombros (cm)', 'Peitoral (cm)', 'Abdômen (cm)', 'Perna/coxa (cm)',
  'Glúteos (cm)', 'Panturrilha (cm)', 'Calorias (kcal)', 'Calorias vs meta (kcal)', 'Calorias gastas (kcal)', 'Saldo calórico (kcal)',
  'Dobra abdominal (mm)', 'Observação (ex.: dia de longão, comeu fora)'];

/** Linhas da aba Diario, do início até hoje. */
function linhasDiario() {
  const c = cfg();
  const d = derivados();
  const hoje = R.hojeSP();
  const rot = Object.fromEntries(MARCADORES);
  const linhas = [];
  for (let iso = c.inicio; iso <= hoje; iso = R.somarDias(iso, 1)) {
    const w = R.semana(iso, c.inicio);
    const ck = d.checkins.get(w)?.date === iso ? d.medidas[w] : null;
    const kcal = d.kcal[iso] !== undefined ? Math.round(d.kcal[iso]) : null;
    const gasto = d.gasto[iso] !== undefined ? Math.round(d.gasto[iso]) : null;
    const log = d.logs.get(iso);
    const obs = [log && log.note, ...((log && log.tags) || []).map((t) => rot[t] || t)].filter(Boolean).join(' · ');
    linhas.push([
      iso, w, d.pesos[iso] !== undefined ? d.pesos[iso] : null,
      ...['braco', 'ombros', 'peitoral', 'abdomen', 'coxa', 'gluteos', 'panturrilha'].map((k) => (ck ? ck[k] : null)),
      kcal, kcal === null ? null : kcal - metaKcalEm(iso), gasto, kcal !== null && gasto !== null ? kcal - gasto : null,
      ck && ck.dobra !== null ? arred(ck.dobra, 2) : null, obs || null,
    ]);
  }
  return linhas;
}

function exportarXlsx() {
  const c = cfg();
  const s = cache.settings;
  const dataCel = (iso) => ({ t: 'n', v: serialDeIso(iso), z: 'dd/mm/yyyy' });
  const r3 = (x) => (x === null || x === undefined ? null : arred(x, 3));
  const conf = [
    ['Acompanhamento de Bulking Leve'], [], ['Parâmetros'],
    ['Data de início', dataCel(c.inicio)], ['Peso inicial (kg)', c.pesoInicial], ['Peso alvo (kg)', c.pesoAlvo],
    ['Ganho semanal mínimo (kg)', c.ganhoMin], ['Ganho semanal ideal (kg)', c.ganhoIdeal], ['Ganho semanal máximo (kg)', c.ganhoMax],
    ['Calorias atuais (kcal/dia)', metaKcalEm(R.hojeSP())], ['Limite dobra abdominal (mm/semana)', c.limiteDobra],
    ['Ajuste calórico (kcal/dia)', c.ajusteKcal], [], ['Exportado do BodyEvo em', dataCel(R.hojeSP())],
    ['Nome', s.display_name || ''],
  ];
  const diario = [COLUNAS_DIARIO, ...linhasDiario().map((l) => [dataCel(l[0]), ...l.slice(1)])];
  const semanal = [['Semana', 'Início', 'Fim', 'Dias pesados', 'Média peso (kg)', 'Peso esperado (kg)', 'Variação semana (kg)',
    'Ritmo 2 sem. (kg/sem)', 'Ganho total (kg)', 'Média calorias (kcal/dia)', 'Status / ajuste', 'Média braço (cm)', 'Média ombros (cm)',
    'Média peitoral (cm)', 'Média abdômen (cm)', 'Média perna (cm)', 'Média glúteos (cm)', 'Média panturrilha (cm)',
    'Dias c/ calorias anotadas', 'Média dobra abd. (mm)', 'Δ braço vs sem.1 (cm)', 'Δ abdômen vs sem.1 (cm)', 'Δ dobra vs sem.1 (mm)',
    'Δ dobra vs sem. anterior (mm)', 'Calorias reais − meta (kcal)', 'Leitura das medidas', 'Calorias sugeridas próx. semana (kcal/dia)',
    'Média calorias gastas (kcal/dia)', 'Saldo calórico médio (kcal/dia)']];
  semanas().forEach((w) => {
    const m = w.medidas;
    semanal.push([w.n, dataCel(w.inicio), dataCel(w.fim), w.diasPesados, r3(w.media), r3(w.esperado), r3(w.variacao), r3(w.ritmo),
      r3(w.ganhoTotal), w.mediaKcal === null ? null : Math.round(w.mediaKcal), w.status ? w.status.texto : null,
      m.braco, m.ombros, m.peitoral, m.abdomen, m.coxa, m.gluteos, m.panturrilha, w.diasKcal, r3(m.dobra),
      r3(w.dBracoS1), r3(w.dAbdomenS1), r3(w.dDobraS1), r3(w.dDobraAnt), w.kcalVsMeta === null ? null : Math.round(w.kcalVsMeta),
      w.leitura ? w.leitura.texto : null, w.sugestao ? w.sugestao.valor : null,
      w.mediaGasto === null ? null : Math.round(w.mediaGasto), w.saldoMedio === null ? null : Math.round(w.saldoMedio)]);
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(conf), 'Configuracao');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(diario), 'Diario');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(semanal), 'Semanal');
  const bytes = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
  return new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}

/** CSV no padrão do Excel brasileiro: ponto e vírgula e vírgula decimal. */
function exportarCsv() {
  const cel = (x) => {
    if (x === null || x === undefined) return '';
    if (typeof x === 'number') return String(arred(x, 3)).replace('.', ',');
    const t = String(x);
    return /[;"\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const linhas = [COLUNAS_DIARIO, ...linhasDiario().map((l) => [dataBR(l[0]), ...l.slice(1)])];
  return new Blob(['﻿' + linhas.map((l) => l.map(cel).join(';')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
}

async function compartilharArquivo(blob, nome) {
  const arquivo = new File([blob], nome, { type: blob.type });
  if (navigator.canShare && navigator.canShare({ files: [arquivo] })) {
    try { await navigator.share({ files: [arquivo], title: nome }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = nome;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function exportar(tipo) {
  if (!window.XLSX && tipo === 'xlsx') { aviso('Carregando o gerador de planilhas… toque de novo.'); carregarXLSX(); return; }
  const nome = `BodyEvo-${R.hojeSP()}.${tipo}`;
  compartilharArquivo(tipo === 'xlsx' ? exportarXlsx() : exportarCsv(), nome);
}


/* ---------- 4o. Leitor de código de barras ---------- */

/* Câmera traseira em tela cheia. Usa o BarcodeDetector do navegador quando existe (Android/Chrome);
   no iPhone carrega a ZXing (vendor/zxing.min.js) só na primeira leitura. Sempre dá para digitar o número. */
const FORMATOS = ['ean_13', 'ean_8', 'upc_a', 'upc_e'];
let leitor = null;   // { fim, stream, zxing, timer }

function carregarScript(src) {
  return new Promise((ok, erro) => {
    const s = document.createElement('script');
    s.src = src; s.onload = ok; s.onerror = () => { s.remove(); erro(new Error('falhou ' + src)); };
    document.head.appendChild(s);
  });
}

function lerCodigoDeBarras() {
  fecharLeitor(null);
  esconderAviso();
  return new Promise((fim) => {
    const el = document.createElement('div');
    el.id = 'leitor';
    el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-labelledby', 'leitor-h');
    el.innerHTML = `
      <video id="leitor-video" playsinline muted autoplay aria-hidden="true"></video>
      <div class="leitor-topo"><h1 id="leitor-h">Código de barras</h1>
        <button type="button" class="btn-fechar press" data-acao="leitor-fechar" aria-label="Fechar">${ic(P.fechar, 18, 2.4)}</button></div>
      <div class="leitor-mira" aria-hidden="true"></div>
      <p class="leitor-dica" id="leitor-dica" aria-live="polite">Abrindo a câmera…</p>
      <form class="leitor-manual" data-form="leitor" novalidate>
        <label class="sr-only" for="leitor-num">Número do código de barras</label>
        <input id="leitor-num" class="num" type="text" inputmode="numeric" autocomplete="off" enterkeyhint="search" maxlength="14" placeholder="Ou digite o número">
        <button type="submit" class="press">Buscar</button>
      </form>`;
    document.body.appendChild(el);
    leitor = { fim, el, stream: null, zxing: null, timer: null };
    iniciarCamera(leitor);
  });
}

async function iniciarCamera(l) {
  const dica = (t) => { const d = $('#leitor-dica'); if (d) d.textContent = t; };
  const video = $('#leitor-video');
  const restricoes = { video: { facingMode: { ideal: 'environment' } }, audio: false };
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('sem câmera');
    let nativo = null;
    if ('BarcodeDetector' in window) {
      const suportados = await window.BarcodeDetector.getSupportedFormats().catch(() => []);
      const formatos = FORMATOS.filter((f) => suportados.includes(f));
      if (formatos.length) nativo = new window.BarcodeDetector({ formats: formatos });
    }
    if (nativo) {
      l.stream = await navigator.mediaDevices.getUserMedia(restricoes);
      if (leitor !== l) { pararCamera(l); return; }
      video.srcObject = l.stream;
      await video.play().catch(() => {});
      dica('Aponte para o código de barras do rótulo');
      const tentar = async () => {
        if (leitor !== l) return;
        try {
          const achados = await nativo.detect(video);
          if (achados.length) { fecharLeitor(achados[0].rawValue); return; }
        } catch (e) { /* quadro ainda não pronto */ }
        l.timer = setTimeout(tentar, 200);
      };
      tentar();
      return;
    }
    if (!window.ZXing) { dica('Carregando o leitor…'); await carregarScript('vendor/zxing.min.js'); }
    if (leitor !== l) return;
    const Z = window.ZXing;
    const dicas = new Map([[Z.DecodeHintType.POSSIBLE_FORMATS, [Z.BarcodeFormat.EAN_13, Z.BarcodeFormat.EAN_8, Z.BarcodeFormat.UPC_A, Z.BarcodeFormat.UPC_E]]]);
    l.zxing = new Z.BrowserMultiFormatReader(dicas, 200);
    const promessa = l.zxing.decodeFromConstraints(restricoes, video, (res) => { if (res && leitor === l) fecharLeitor(res.getText()); });
    dica('Aponte para o código de barras do rótulo');
    await promessa;
  } catch (e) {
    if (leitor !== l) return;
    pararCamera(l);
    const negado = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
    dica(negado ? 'Sem permissão para a câmera. Libere em Ajustes do iPhone ou digite o número abaixo.'
      : 'Não deu para abrir a câmera. Digite o número abaixo.');
    const campo = $('#leitor-num'); if (campo) campo.focus();
  }
}

function pararCamera(l) {
  clearTimeout(l.timer);
  if (l.zxing) { try { l.zxing.reset(); } catch (e) { /* já parado */ } l.zxing = null; }
  if (l.stream) { l.stream.getTracks().forEach((t) => t.stop()); l.stream = null; }
}

/** Fecha o leitor e entrega o código lido (ou null se cancelou). */
function fecharLeitor(codigo) {
  const l = leitor;
  if (!l) return;
  leitor = null;
  pararCamera(l);
  l.el.remove();
  if (codigo) vibrar(15);
  l.fim(codigo ? String(codigo).replace(/\D/g, '') : null);
}

function enviarLeitorManual() {
  const v = ($('#leitor-num').value || '').replace(/\D/g, '');
  if (v.length < 8) { const d = $('#leitor-dica'); if (d) d.textContent = 'O código de barras tem de 8 a 14 dígitos.'; return; }
  fecharLeitor(v);
}

/** Lê o código, consulta o Open Food Facts e preenche (destino 'add' = sheet; 'form' = Novo alimento). */
async function codigoDeBarras(destino) {
  const codigo = await lerCodigoDeBarras();
  if (!codigo) return;
  if (!navigator.onLine) { aviso('Sem conexão: a busca pelo código de barras precisa de internet.'); return; }
  aviso('Buscando o produto…', { duracao: 12000 });
  let d;
  try { d = await buscarCodigoBarras(codigo); } catch (e) { aviso('Não deu para consultar o Open Food Facts. Tente de novo.'); return; }
  const noAdd = destino === 'add' && estado.add && sheetAtual === $('#sheet-add');
  if (!d) {
    aviso(`Produto ${codigo} não encontrado. Preencha pelo rótulo.`, { duracao: 6000 });
    if (noAdd) trocarSheetPorTela('alimento', { id: null, nome: '', voltarAdd: { mealId: estado.add.mealId, data: estado.add.data, dietaId: estado.add.dietaId } });
    return;
  }
  const prefill = { ...d, origem: `Open Food Facts · código ${codigo}. Dados da comunidade: confira com o rótulo.` };
  if (noAdd) {
    const existente = alimentoComNome(d.nome);
    if (existente) { escolherNoAdd(existente); aviso(`${existente.name} já está nos seus alimentos`); return; }
    trocarSheetPorTela('alimento', { id: null, nome: d.nome, voltarAdd: { mealId: estado.add.mealId, data: estado.add.data, dietaId: estado.add.dietaId }, prefill });
    aviso('Produto encontrado. Confira os valores e salve.');
    return;
  }
  if (destino === 'form' && estado.tela === 'alimento' && estado.alimento) {
    estado.alimento = preencherRascunho(estado.alimento, prefill);
    renderAlimento();
    aviso('Produto encontrado. Confira os valores e salve.');
  }
}

/* ---------- 4p. Planos ----------
   Lista dos planos e, em cada um, período, objetivo, metas e as refeições com os alimentos
   previstos. No plano em andamento, cada refeição vazia do dia abre "prevista", para confirmar
   ou ajustar. Quando o plano acaba, o resultado (4q) fecha o período. */

function resumoMacrosTexto(t) {
  return `P ${fmt.int(t.p)} · C ${fmt.int(t.c)} · G ${fmt.int(t.g)}`;
}

function avisoSoLocal() {
  return (soLocal.diets || soLocal.diet_days) && !MODO_LOCAL
    ? `<p class="dica alerta">${ic(P.atencao, 18)}<span>Os planos estão só neste aparelho. Para guardar no Supabase, rode <b>supabase/003_dietas.sql</b> no SQL Editor (de novo, se já tinha rodado: ele ganhou colunas); o app envia sozinho depois.</span></p>` : '';
}

/** Aba Plano: o plano em andamento e os outros, ou o resumo da semana. */
function renderPlano() {
  const el = $('#plano');
  if (!cache.settings) { el.innerHTML = carregandoHTML(); return; }
  const hoje = dietaAtiva();
  el.innerHTML = `
    <header class="cabecalho"><p class="sobretitulo num">${hoje ? `${esc(hoje.name)} · ${minuscula(subPlano(hoje))}` : 'Nenhum plano em andamento'}</p>
      <h1 class="titulo">Plano</h1></header>
    ${segmentadoHTML({ acao: 'plano-aba', opcoes: ['Planos', 'Semana'], sel: estado.planoAba, rotulo: 'Ver' })}
    <div id="plano-corpo" class="plano-corpo"></div>`;
  renderPlanoCorpo();
}

function renderPlanoCorpo(animar = false) {
  const corpo = $('#plano-corpo');
  corpo.innerHTML = estado.planoAba ? semanaHTML() : planosHTML();
  if (animar) corpo.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: 'ease' });
}

function planosHTML() {
  const hoje = dietaAtiva();
  const lista = cache.diets.filter((d) => !hoje || d.id !== hoje.id)
    .sort((a, b) => (a.sort - b.sort) || a.name.localeCompare(b.name, 'pt-BR'));
  const cartoes = lista.map((d) => {
    const n = refeicoesNaDieta(d).length;
    return `<button type="button" class="linha-item alta" data-acao="abrir-dieta" data-id="${d.id}">
      <span class="li-texto"><span class="li-titulo">${esc(d.name)}</span><span class="li-sub num">${subPlano(d)} · ${n} ${n === 1 ? 'refeição' : 'refeições'}</span></span>
      <span class="li-valor num">${fmt.int(metaDaDieta(d))} kcal</span>${ic(P.avancar, 16, 2.2, ' class="chevron"')}</button>`;
  }).join('');
  if (!cache.diets.length) {
    return `<div class="cartao vazio-dieta">
      <span class="icone-44 icone-violeta">${ic(P.prato, 24, 1.8)}</span>
      <h2 class="h2-16">Monte seu primeiro plano</h2>
      <p class="texto-14">Início e fim, objetivo, metas e as refeições com os alimentos. Quando acaba, você vê o resultado do período.</p>
      <button type="button" class="btn-principal press" data-acao="dieta-nova">${ic(P.mais, 18, 2.4)}Criar plano</button></div>`;
  }
  return `${avisoSoLocal()}
    ${hoje ? planoEmAndamentoHTML(hoje) : ''}
    ${lista.length ? `<h2 class="titulo-grupo">${hoje ? 'Outros planos' : 'Seus planos'}</h2><div class="grupo">${cartoes}</div>` : ''}
    <button type="button" class="btn-fantasma press" data-acao="dieta-nova">${ic(P.mais, 18, 2.2)}Novo plano</button>
    <p class="nota-rodape">Só um plano vale por vez. Começar outro encerra o atual na véspera.</p>`;
}

/** Plano de hoje: período, metas e as refeições com o horário (que é também o do lembrete). */
function planoEmAndamentoHTML(d) {
  const hoje = R.hojeSP();
  const { n, total } = diaDoPlano(d, hoje);
  const restam = R.diasEntre(hoje, d.ends_on);
  const metas = metasDe(d);
  const g = (k) => (metas[k] ? fmt.int(num(metas[k].target_g)) : '–');
  const avisa = cache.settings.remind_meals !== false && pushLigado();
  const refs = refeicoesNaDieta(d).map((m) => {
    const itens = itensDietaValores(d, m.id);
    return `<button type="button" class="linha-item alta" data-acao="plano-refeicao" data-id="${d.id}" data-meal="${m.id}" aria-label="${esc(m.name)}, ${m.default_time || 'sem horário'}. Toque para editar os alimentos.">
      <span class="pr-hora num">${m.default_time || '—'}</span>
      <span class="li-texto"><span class="li-titulo">${esc(m.name)}</span><span class="li-sub reticencias">${itens.length ? esc(itens.map((e) => nomeCurto(e.food_name)).join(', ')) : 'Sem alimentos'}</span></span>
      <span class="li-valor num">${fmt.int(R.somarItens(itens).kcal)}</span>${ic(P.avancar, 16, 2.2, ' class="chevron"')}</button>`;
  }).join('');
  return `<section class="cartao plano-atual" aria-labelledby="pa-h">
      <button type="button" class="pa-topo press" data-acao="abrir-dieta" data-id="${d.id}">
        <span class="li-texto"><span class="rotulo-12 num">Dia ${n} de ${total} · ${restam === 0 ? 'último dia' : `faltam ${restam} ${restam === 1 ? 'dia' : 'dias'}`}</span>
          <span class="pa-nome" id="pa-h">${esc(d.name)}</span></span>
        <span class="pa-abrir">Abrir${ic(P.avancar, 14, 2.4)}</span></button>
      <span class="pc-barra" aria-hidden="true"><span style="transform:scaleX(${Math.max(0, Math.min(1, n / total)).toFixed(4)})"></span></span>
      <dl class="pa-metas num">
        <div><dt>Meta</dt><dd>${fmt.int(metaDaDieta(d))}<small> kcal</small></dd></div>
        <div><dt>${icMacro('prot', 13)}Prot.</dt><dd>${g('protein')}<small> g</small></dd></div>
        <div><dt>${icMacro('carb', 13)}Carbo</dt><dd>${g('carb')}<small> g</small></dd></div>
        <div><dt>${icMacro('gord', 13)}Gord.</dt><dd>${g('fat')}<small> g</small></dd></div>
      </dl></section>
    ${refs ? `<h2 class="titulo-grupo">Refeições</h2><div class="grupo">${refs}</div>
      <p class="nota-grupo">${avisa ? 'Cada refeição avisa no horário dela. Mudou o horário, mudou o aviso.' : 'Ative as notificações em Ajustes para ser avisado no horário de cada refeição.'}</p>` : ''}`;
}

/** "Batata, inglesa, cozida" → "Batata": os nomes da TACO sem os qualificadores. */
const nomeCurto = (nome) => String(nome || '').split(',')[0].trim();

/** Meta de calorias da dieta (dietas antigas sem meta usam a geral de hoje). */
function metaDaDieta(d) {
  return num(d.kcal) || (() => { const m = R.metaVigente(cache.kcal_targets, R.hojeSP()); return m ? num(m.kcal) : 2900; })();
}

function renderDieta() {
  const el = $('#dieta');
  const d = estado.dieta && dietaPorId(estado.dieta.id);
  if (!cache.settings || !d) {
    el.innerHTML = `<div class="barra-topo"><button type="button" class="btn-circ press" data-acao="voltar" aria-label="Voltar">${ic(P.voltar, 20, 2.2)}</button></div>
      ${cache.settings ? '<div class="cartao"><p class="texto-14">Esse plano não existe mais.</p></div>' : ''}`;
    return;
  }
  const hoje = R.hojeSP();
  const st = statusPlano(d);
  const t = totaisDieta(d);
  const meta = metaDaDieta(d);
  const metas = metasDe(d);
  const o = objetivosDe(d);
  const dif = t.kcal - meta;
  const vazia = t.kcal === 0;
  const ultimoDia = vazia ? ultimoDiaComRegistro() : null;
  const novo = estado.dietaNovoItem;
  estado.dietaNovoItem = null;
  const incluidas = refeicoesNaDieta(d);
  const ids = new Set(incluidas.map((m) => m.id));
  const fora = [...cache.meal_types].filter((m) => !ids.has(m.id)).sort(porHorario);

  const blocoMacro = (k, nomeM, rot) => {
    const g = metas[k] ? num(metas[k].target_g) : null;
    const key = { protein: 'p', carb: 'c', fat: 'g' }[k];
    return `<div class="mb mb-${rot}"><span class="mb-rot">${icMacro(rot, 15)}${nomeM}</span><span class="mb-v">${fmt.int(t[key])} g</span>${g ? `<span class="mb-meta">meta ${fmt.int(g)}</span>` : ''}</div>`;
  };

  const secoes = incluidas.map((m) => {
    const itens = itensDietaValores(d, m.id);
    const tm = R.somarItens(itens);
    const linhas = itens.map((e) => {
      const v = R.macrosDoItem(e.grams, e);
      const q = quantidadeItem(e);
      return `<li class="nr-item dr-item${novo === e.id ? ' entrou' : ''}">
        <button type="button" class="dr-corpo press" data-acao="dieta-item" data-meal="${m.id}" data-id="${e.id}"
          aria-label="${esc(e.food_name)}: ${q.texto}, ${fmt.int(v.kcal)} kcal. Toque para mudar a quantidade.">
          <span class="nr-texto"><span class="nr-nome">${esc(e.food_name)}</span><span class="nr-sub num"><span class="dr-qtd">${q.html}</span>${macrosIcHTML(v, { int: true })}</span></span>
          <span class="nr-kcal num">${fmt.int(v.kcal)}<small> kcal</small></span></button>
        <button type="button" class="nr-tirar press hit" data-acao="dieta-item-tirar" data-meal="${m.id}" data-id="${e.id}" aria-label="Tirar ${esc(e.food_name)} do plano">${ic(P.menos, 14, 2.6)}</button></li>`;
    }).join('');
    const ultimo = !itens.length ? ultimoDiaComRefeicao(m.id) : null;
    const copiar = ultimo ? `<button type="button" class="dr-copiar press" data-acao="dieta-copiar" data-meal="${m.id}" data-data="${ultimo}">${ic(P.copiar, 16, 2)}Copiar de ${ultimo === hoje ? 'hoje' : diaMes(ultimo)}</button>` : '';
    return `<section class="dieta-ref" aria-labelledby="dr-${m.id}">
      <div class="dr-topo"><h2 id="dr-${m.id}"><button type="button" class="dr-editar press" data-acao="editar" data-ed="refeicao" data-id="${m.id}"
          aria-label="${esc(m.name)}, às ${m.default_time || 'sem horário'}. Toque para mudar o nome ou o horário.">
          <span class="dr-hora num">${m.default_time || '—'}</span><span class="dr-nome">${esc(m.name)}</span></button></h2>
        ${itens.length ? `<span class="dr-kcal num">${fmt.int(tm.kcal)}<small> kcal</small></span>` : ''}</div>
      ${itens.length ? `<ol class="nesta-lista dr-lista">${linhas}</ol>` : ''}
      <div class="dr-acoes">
        <button type="button" class="dr-add press" data-acao="dieta-add" data-meal="${m.id}">${ic(P.mais, 16, 2.4)}${itens.length ? 'Alimento' : 'Adicionar alimentos'}</button>
        ${copiar}
        ${itens.length ? `<button type="button" class="apagar-todos press" data-acao="dieta-esvaziar" data-meal="${m.id}" aria-label="Apagar todos os alimentos: ${esc(m.name)}">Apagar todos</button>` : ''}
        <button type="button" class="dr-tirar-ref press" data-acao="dieta-ref-tirar" data-meal="${m.id}" aria-label="Tirar ${esc(m.name)} deste plano">Tirar do plano</button></div>
    </section>`;
  }).join('');

  // Período: datas, quanto já passou e o que dá para fazer agora.
  let periodo;
  if (st === 'rascunho') {
    periodo = `<section class="cartao plano-periodo" aria-label="Período">
      <p class="texto-14">Sem datas ainda. Comece o plano para ele valer no Hoje: só um plano vale por vez.</p>
      <button type="button" class="btn-principal press" data-acao="plano-comecar">${ic(P.bandeira, 20, 2.2)}Começar este plano</button></section>`;
  } else {
    const ate = st === 'agendado' ? d.started_on : (d.ends_on < hoje ? d.ends_on : hoje);
    const { n, total } = diaDoPlano(d, ate);
    const frac = st === 'agendado' ? 0 : Math.max(0, Math.min(1, n / total));
    const restam = R.diasEntre(hoje, d.ends_on);
    const linha = st === 'agendado' ? `Começa em ${R.diasEntre(hoje, d.started_on)} ${R.diasEntre(hoje, d.started_on) === 1 ? 'dia' : 'dias'} · ${total} dias`
      : st === 'encerrado' ? `${total} dias · encerrado`
        : `Dia ${n} de ${total} · ${restam === 0 ? 'último dia' : `faltam ${restam} ${restam === 1 ? 'dia' : 'dias'}`}`;
    const acoes = st === 'ativo'
      ? `<div class="pp-acoes"><button type="button" class="btn-claro press" data-acao="abrir-resultado">Ver resultado até agora</button>
          <button type="button" class="btn-texto is-perigo press" data-acao="plano-encerrar">Encerrar hoje</button></div>`
      : st === 'agendado'
        ? `<button type="button" class="btn-principal press" data-acao="plano-comecar">${ic(P.bandeira, 20, 2.2)}Começar agora</button>`
        : `<button type="button" class="btn-principal press" data-acao="abrir-resultado">${ic(P.bandeira, 20, 2.2)}Ver o resultado</button>`;
    periodo = `<section class="cartao plano-periodo" aria-label="Período">
      <button type="button" class="pp-datas press" data-acao="plano-periodo" aria-label="Período: de ${dataCurta(d.started_on)} a ${dataCurta(d.ends_on)}. Toque para mudar as datas.">
        <span class="pp-data"><span class="rotulo-12">Início</span><b class="num">${dataCurta(d.started_on)}</b></span>
        <span class="pp-seta" aria-hidden="true">${ic(P.avancar, 18, 2.2)}</span>
        <span class="pp-data fim"><span class="rotulo-12">Fim</span><b class="num">${dataCurta(d.ends_on)}</b></span></button>
      <span class="pc-barra" aria-hidden="true"><span style="transform:scaleX(${frac.toFixed(4)})"></span></span>
      <p class="pp-linha num">${linha}</p>
      ${acoes}</section>`;
  }

  const ritmoPlano = st === 'ativo' || st === 'encerrado' ? resumoDoPlano(d).ritmo : null;
  const regra = (k) => { const g = metas[k]; return g ? fmt.int(num(g.target_g)) : '–'; };
  const STATUS = { rascunho: 'Rascunho', agendado: 'Plano agendado', ativo: 'Plano em andamento', encerrado: 'Plano encerrado' };
  el.innerHTML = `
    <div class="barra-topo">
      <button type="button" class="btn-circ press" data-acao="voltar" aria-label="Voltar">${ic(P.voltar, 20, 2.2)}</button>
      <button type="button" class="btn-circ press" data-acao="dieta-menu" aria-label="Renomear, duplicar ou apagar">${PONTOS}</button>
    </div>
    <header class="cabecalho cabecalho-pilha">
      <p class="sobretitulo num">${STATUS[st]}</p>
      <h1 class="titulo">${esc(d.name)}</h1></header>
    ${avisoSoLocal()}
    ${periodo}
    ${st === 'ativo' || st === 'encerrado' ? `<button type="button" class="cartao-linha hov press" data-acao="aba" data-aba="evolucao">
      <span class="icone-40 icone-violeta">${ic(P.evolucao, 20)}</span>
      <span class="cl-texto"><span class="cl-titulo">Ver a evolução</span><span class="cl-sub num">${ritmoPlano === null ? 'Peso, calorias, macros e medidas' : `${sinal(ritmoPlano, fmt.d2)} kg por semana neste plano`}</span></span>
      ${ic(P.avancar, 18, 2.2)}</button>` : ''}
    <h2 class="titulo-grupo">Objetivo</h2>
    <div class="grupo">
      ${linhaAjuste({ acao: 'editar', dados: `data-ed="pesos" data-id="${d.id}"`, titulo: 'Peso inicial → alvo', valor: `${fmt.d1(o.pesoInicial)} → ${fmt.d1(o.pesoAlvo)} kg` })}
      ${linhaAjuste({ acao: 'editar', dados: `data-ed="ganho" data-id="${d.id}"`, titulo: 'Ganho semanal', sub: `ideal ${fmt.d2(o.ganhoIdeal)} · média das 2 últimas semanas`, valor: `${fmt.d2(o.ganhoMin)}–${fmt.d2(o.ganhoMax)} kg` })}
      ${linhaAjuste({ acao: 'editar', dados: `data-ed="dobra" data-id="${d.id}"`, titulo: 'Limite da dobra abdominal', sub: `acima disso, alerta e −${fmt.int(o.ajusteKcal)} kcal`, valor: `${fmt.d1(o.limiteDobra)} mm/sem` })}
    </div>
    <h2 class="titulo-grupo">Metas</h2>
    <div class="grupo">
      ${linhaAjuste({ acao: 'editar', dados: `data-ed="kcal" data-id="${d.id}"`, titulo: 'Meta de calorias', sub: `±${fmt.int(o.ajusteKcal)} quando fora do ritmo · saldo +${fmt.int(o.saldoMin)} a +${fmt.int(o.saldoMax)}`, valor: `${fmt.int(meta)} kcal` })}
      ${linhaAjuste({ acao: 'dieta-macros', titulo: 'Metas de macros', valor: `P ${regra('protein')} · C ${regra('carb')} · G ${regra('fat')}` })}
    </div>
    <h2 class="titulo-grupo">Refeições</h2>
    <section class="cartao" aria-label="Previsto pelo plano">
      <div class="tr-topo"><p class="tr-kcal num"><span class="n">${fmt.int(t.kcal)}</span><span class="u">kcal previstas</span></p>
        <span class="tr-share num">${vazia ? '' : (Math.abs(dif) < 1 ? 'na meta' : `${sinal(dif)} vs. meta`)}</span></div>
      <div class="macro-blocos num">${blocoMacro('protein', 'Proteína', 'prot')}${blocoMacro('carb', 'Carbo', 'carb')}${blocoMacro('fat', 'Gordura', 'gord')}</div>
    </section>
    ${ultimoDia ? `<button type="button" class="cartao-linha press" data-acao="dieta-copiar-dia" data-data="${ultimoDia}">
      <span class="icone-40 icone-violeta">${ic(P.copiar, 20)}</span>
      <span class="cl-texto"><span class="cl-titulo">Começar pelo que comi em ${ultimoDia === hoje ? 'hoje' : diaMes(ultimoDia)}</span>
        <span class="cl-sub">Copia as refeições desse dia; depois é só ajustar</span></span>${ic(P.avancar, 20, 2)}</button>` : ''}
    <div class="dieta-refs">${secoes || '<div class="cartao"><p class="texto-14">Nenhuma refeição neste plano. Inclua abaixo.</p></div>'}</div>
    <div class="dr-fora">${fora.length ? '<span class="li-sub">Fora deste plano</span>' : ''}
      ${fora.map((m) => `<button type="button" class="chip-ref press" data-acao="dieta-ref-incluir" data-meal="${m.id}">${ic(P.mais, 14, 2.6)} ${esc(m.name)}</button>`).join('')}
      <button type="button" class="chip-ref press" data-acao="editar" data-ed="refeicao" data-plano="${d.id}">${ic(P.mais, 14, 2.6)} Nova refeição</button></div>
    <p class="nota-rodape">Os valores vêm de Meus alimentos: corrigir um alimento corrige o plano. O nome e o horário de uma refeição valem para todos os planos.</p>`;
}

/** Novo plano: nome e período; começa com as metas, o objetivo e as refeições do plano de hoje. */
function novaDieta() {
  const n = cache.diets.length;
  const hoje = R.hojeSP();
  const atual = planoAtual();
  abrirEditor({
    titulo: 'Novo plano',
    sub: atual ? `Começa com o objetivo, as metas e as refeições de ${esc(atual.name)}. Se as datas cruzarem, ${esc(atual.name)} termina na véspera.`
      : 'Começa com as metas e as refeições de hoje; depois é só ajustar.',
    campos: [
      { k: 'name', rotulo: 'Nome', tipo: 'text', valor: n ? '' : 'Bulking', dica: 'ex.: Bulking, Cutting' },
      { k: 'ini', rotulo: 'Início', tipo: 'date', valor: hoje },
      { k: 'fim', rotulo: 'Fim', tipo: 'date', valor: R.somarDias(hoje, DURACAO_PADRAO - 1), dica: '12 semanas por padrão' },
    ],
    salvar: (v) => {
      if (!v.name) return 'Dê um nome ao plano.';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v.ini) || !/^\d{4}-\d{2}-\d{2}$/.test(v.fim)) return 'Escolha as datas.';
      if (v.fim < v.ini) return 'O fim precisa vir depois do início.';
      const base = dietaDoDia(hoje);
      const meals = base ? (base.meals || []).map((m) => ({ meal_type_id: m.meal_type_id, items: [] }))
        : refeicoesDoDia(hoje).filter((m) => m.id !== OUTROS).map((m) => ({ meal_type_id: m.id, items: [] }));
      const macros = {};
      const atuais = metasMacro(hoje);
      MACROS.forEach((x) => { const g = atuais[x.k]; if (g) macros[x.k] = { macro: x.k, target_g: num(g.target_g), rule: g.rule, low_g: num(g.low_g), high_g: num(g.high_g) }; });
      const goals = { ...((base && base.goals) || {}) };
      const peso = pesoReferencia();
      if (peso) goals.start_weight_kg = arred(peso, 2);
      const d = salvarDieta({ id: novoId(), name: v.name.slice(0, 40), active: false, started_on: null, ends_on: null, closed_at: null,
        kcal: metaKcalEm(hoje), macros, meals, goals, sort: n }, {});
      salvarPeriodo(d, v.ini, v.fim);
      aposVoltar = () => { if (['plano', 'hoje', 'dieta'].includes(estado.tela)) irPara('dieta', { id: d.id }); };
      return null;
    },
  });
}

/** Começar (rascunho ou agendado) ou mudar as datas do plano. */
function periodoPlano(d, { comecar = false } = {}) {
  const hoje = R.hojeSP();
  const dur = d.started_on && d.ends_on ? R.diasEntre(d.started_on, d.ends_on) + 1 : DURACAO_PADRAO;
  const ini = comecar ? hoje : (d.started_on || hoje);
  const fim = comecar ? R.somarDias(hoje, dur - 1) : (d.ends_on || R.somarDias(ini, dur - 1));
  const atual = planoAtual();
  const outro = atual && atual.id !== d.id ? atual : null;
  abrirEditor({
    titulo: comecar ? `Começar ${esc(d.name)}` : 'Período do plano',
    sub: outro ? `Só um plano vale por vez: ${esc(outro.name)} termina na véspera do início.` : 'Só um plano vale por vez.',
    campos: [
      { k: 'ini', rotulo: 'Início', tipo: 'date', valor: ini },
      { k: 'fim', rotulo: 'Fim', tipo: 'date', valor: fim, dica: comecar ? `${Math.round(dur / 7)} semanas` : '' },
    ],
    salvar: (v) => salvarPeriodo(d, v.ini, v.fim),
  });
}

/** Encerrar hoje: hoje vira o último dia e o resultado abre. */
function encerrarPlano(d) {
  abrirEditor({
    titulo: `Encerrar ${esc(d.name)}?`,
    html: `<p class="texto-14">Hoje passa a ser o último dia do plano (era ${dataCurta(d.ends_on)}). O resultado fica guardado e você pode começar outro plano.</p>`,
    apagar: {
      rotulo: 'Encerrar hoje', perigo: true,
      fn: () => {
        const antes = { ...d };
        salvarDieta(d, { ends_on: R.hojeSP() });
        vibrar(12);
        aviso(`${d.name} encerrado`, { acao: 'Desfazer', fn: () => { gravarLinha('diets', antes); processarFila(); renderTelaAtual(); } });
        aposVoltar = () => { if (estado.tela === 'dieta') irPara('resultado', { id: d.id }); };
        return true;
      },
    },
  });
}

function menuDieta(d) {
  abrirEditor({
    titulo: d.name,
    campos: [{ k: 'name', rotulo: 'Nome', tipo: 'text', valor: d.name }],
    html: `<button type="button" class="btn-claro press" data-acao="dieta-duplicar">${ic(P.copiar, 18, 2)}&nbsp;Duplicar plano</button>`,
    salvar: (v) => {
      if (!v.name) return 'Dê um nome ao plano.';
      salvarDieta(d, { name: v.name.slice(0, 40) });
      return null;
    },
    apagar: {
      rotulo: 'Apagar plano', perigo: true,
      fn: () => {
        const antes = { ...d };
        apagarLinha('diets', d.id);
        processarFila();
        aposVoltar = () => { if (estado.tela === 'dieta') voltar(); };
        aviso(`${d.name} apagado`, { acao: 'Desfazer', fn: () => { gravarLinha('diets', antes); processarFila(); renderTelaAtual(); } });
        return true;
      },
    },
  });
}

/* ---------- 4q. Resultado do plano ----------
   O fechamento do período: peso (média da primeira semana contra a da última), ritmo, alvo,
   calorias, proteína, pesagens e medidas (primeiro e último check-in). Abre sozinho como
   cartão no Hoje quando o plano acaba; no plano em andamento, é parcial (até ontem). */

function resumoDoPlano(d) {
  const hoje = R.hojeSP();
  const ontem = R.somarDias(hoje, -1);
  // Em andamento: até ontem (hoje ainda está pela metade); no primeiro dia, só hoje.
  const fim = d.ends_on < hoje ? d.ends_on : (d.started_on <= ontem ? ontem : hoje);
  const dv = derivados();
  const macros = {};
  dv.totais.forEach((t, iso) => { if (!MACROS.some((m) => macroIncompleto(iso, m))) macros[iso] = t; });
  const checkins = cache.weekly_checkins.map((c) => ({ date: c.date, medidas: dv.medidas[c.week_number] || medidasDoCheckin(c) }));
  return R.resumoPlano({
    ini: d.started_on, fim, fimPlanejado: d.ends_on,
    pesos: dv.pesos, kcal: dv.kcal, gasto: dv.gasto, macros,
    metaKcal: metaKcalEm, metas: metasDe(d), checkins, objetivo: objetivosDe(d),
  });
}

function renderResultado() {
  const el = $('#resultado');
  const d = estado.resultado && dietaPorId(estado.resultado.id);
  const topo = `<div class="barra-topo"><button type="button" class="btn-circ press" data-acao="voltar" aria-label="Voltar">${ic(P.voltar, 20, 2.2)}</button></div>`;
  if (!cache.settings || !d) { el.innerHTML = topo + (cache.settings ? '<div class="cartao"><p class="texto-14">Esse plano não existe mais.</p></div>' : ''); return; }
  const st = statusPlano(d);
  if (st === 'rascunho' || st === 'agendado') {
    el.innerHTML = `${topo}<header class="cabecalho cabecalho-pilha"><p class="sobretitulo">Resultado</p><h1 class="titulo">${esc(d.name)}</h1></header>
      <div class="cartao"><p class="texto-14">O plano ainda não começou. O resultado aparece a partir do primeiro dia.</p></div>`;
    return;
  }
  const hoje = R.hojeSP();
  // Abrir o resultado de um plano que acabou fecha o plano (o cartão some do Hoje).
  if (d.ends_on <= hoje && !d.closed_at) salvarDieta(d, { closed_at: new Date().toISOString() });
  const o = objetivosDe(d);
  const r = resumoDoPlano(d);
  const parcial = st === 'ativo';

  // Veredito: o alvo, ou quanto o peso andou.
  let titulo;
  let icone = P.balanca;
  let cls = 'c-violeta';
  if (r.alcancouAlvo) { titulo = `Alvo de ${fmt.d1(r.alvo)} kg alcançado`; icone = P.check; cls = 'c-ok'; }
  else if (r.variacao !== null) titulo = `${sinal(r.variacao, fmt.d2)} kg em ${r.dias} dias`;
  else titulo = r.pesagens ? 'Poucas pesagens para medir o peso' : 'Nenhuma pesagem no período';
  const frases = [];
  if (r.pesoIni !== null && r.pesoFim !== null && r.variacao !== null) frases.push(`Média de ${fmt.d2(r.pesoIni)} kg na primeira semana e ${fmt.d2(r.pesoFim)} kg na última.`);
  if (r.ritmo !== null) {
    const txt = { abaixo: 'abaixo da faixa', rapido: 'acima da faixa', no_ritmo: 'dentro da faixa' }[r.ritmoStatus] || '';
    frases.push(`Ritmo de ${sinal(r.ritmo, fmt.d2)} kg/semana, ${txt} de ${fmt.d2(o.ganhoMin)} a ${fmt.d2(o.ganhoMax)}.`);
    if (r.ritmoStatus === 'no_ritmo') { icone = P.check; cls = 'c-ok'; } else if (!r.alcancouAlvo) { icone = P.atencao; cls = 'c-alerta'; }
  } else if (r.dias < 14) frases.push('O ritmo semanal aparece a partir de 14 dias de plano.');
  if (r.faltaAlvo !== null && !r.alcancouAlvo) frases.push(`Faltam ${fmt.d1(r.faltaAlvo)} kg para os ${fmt.d1(r.alvo)} kg do alvo.`);
  if (parcial) frases.push(`Parcial: dia ${diaDoPlano(d, hoje).n} de ${r.diasPlanejados}.`);

  const de = (x, f, u) => (x === null ? '—' : `${f(x)} <small>${u}</small>`);
  const blocos = [
    ['Peso no começo', de(r.pesoIni, fmt.d2, 'kg'), 'média da 1ª semana', ''],
    ['Peso no fim', de(r.pesoFim, fmt.d2, 'kg'), parcial ? 'média dos últimos 7 dias' : 'média da última semana', ''],
    ['Variação', r.variacao === null ? '—' : `${sinal(r.variacao, fmt.d2)} <small>kg</small>`, o.pesoAlvo ? `alvo ${fmt.d1(o.pesoAlvo)} kg` : '', ''],
    ['Ritmo médio', r.ritmo === null ? '—' : `${sinal(r.ritmo, fmt.d2)} <small>kg/sem</small>`, `ideal ${fmt.d2(o.ganhoIdeal)}`, r.ritmoStatus && r.ritmoStatus !== 'no_ritmo' ? 'alerta' : (r.ritmoStatus ? 'ok' : '')],
    ['Média ingerida', de(r.mediaKcal, fmt.int, 'kcal'), r.mediaMeta === null ? '' : `meta média ${fmt.int(r.mediaMeta)}`, ''],
    ['Dias na meta', `${r.diasNaMeta}<small> de ${r.diasKcal}</small>`, 'até 5% da meta de kcal', ''],
    ['Saldo médio', r.saldoMedio === null ? '—' : `${sinal(r.saldoMedio)} <small>kcal/dia</small>`, r.saldoMedio === null ? 'sem gasto registrado' : `faixa +${fmt.int(o.saldoMin)} a +${fmt.int(o.saldoMax)}`,
      r.saldoMedio === null ? '' : (r.saldoMedio < o.saldoMin || r.saldoMedio > o.saldoMax ? 'alerta' : 'ok')],
    ['Proteína média', r.macros ? `${fmt.int(r.macros.p)} <small>g/dia</small>` : '—', r.diasProteina === null ? '' : `meta batida em ${r.diasProteina} de ${r.diasKcal} dias`, ''],
    ['Pesagens', `${r.pesagens}<small> de ${r.dias}</small>`, 'dias com peso', r.pesagens < r.dias ? 'alerta' : ''],
    ['Calorias anotadas', `${r.diasKcal}<small> de ${r.dias}</small>`, 'dias com refeições', r.diasKcal < r.dias ? 'alerta' : ''],
  ].map(([rot, v, sub, c]) => `<div class="bloco"><span class="rotulo-12">${rot}</span>
      <span class="v num">${v}</span><span class="s num ${c}">${sub}</span></div>`).join('');

  const NOMES = { braco: 'Braço', ombros: 'Ombros', peitoral: 'Peitoral', abdomen: 'Abdômen', coxa: 'Coxa', gluteos: 'Glúteos', panturrilha: 'Panturrilha', dobra: 'Dobra abdominal' };
  let medidas = '<p class="texto-14">Nenhum check-in no período.</p>';
  if (r.medidas) {
    const linhas = R.MEDIDAS.filter((k) => r.medidas.inicio[k] !== null || r.medidas.fim[k] !== null).map((k) => {
      const u = k === 'dobra' ? 'mm' : 'cm';
      const a = r.medidas.inicio[k];
      const b = r.medidas.fim[k];
      const sub = r.medidas.checkins > 1 && a !== null && b !== null ? `${fmt.d1(a)} → ${fmt.d1(b)} ${u}` : `${fmt.d1(a !== null ? a : b)} ${u}`;
      const dl = r.medidas.delta[k];
      return `<div><dt><b>${NOMES[k]}</b><span class="num">${sub}</span></dt><dd class="num">${dl === null ? '—' : `${sinal(dl, fmt.d1, 0.04)} ${u}`}</dd></div>`;
    }).join('');
    const quando = r.medidas.checkins > 1 ? `${r.medidas.checkins} check-ins, de ${dataCurta(r.medidas.de)} a ${dataCurta(r.medidas.ate)}.` : `Um check-in, em ${dataCurta(r.medidas.de)}: a comparação precisa de dois.`;
    medidas = `<p class="texto-14 num">${quando}</p><dl class="lista-def">${linhas}</dl>`;
  }

  const semanasHTML = r.semanas.map((w) => `<div><dt><b>Semana ${w.n}</b><span class="num">${intervalo(w.inicio, w.fim)}${w.dias < 7 ? ` · ${w.dias} ${w.dias === 1 ? 'dia' : 'dias'}` : ''}</span></dt>
      <dd class="num">${w.media === null ? '—' : `${fmt.d2(w.media)} kg`}<small class="res-kcal">${w.mediaKcal === null ? '' : ` · ${fmt.int(w.mediaKcal)} kcal`}</small></dd></div>`).join('');

  el.innerHTML = `${topo}
    <header class="cabecalho cabecalho-pilha">
      <p class="sobretitulo num">${parcial ? 'Resultado até agora' : 'Resultado do plano'} · ${dataCurta(d.started_on)} – ${dataCurta(d.ends_on)}</p>
      <h1 class="titulo">${esc(d.name)}</h1></header>
    <section class="cartao veredito" aria-labelledby="res-h">
      <div class="vd-topo"><span class="icone-44r ${cls}">${ic(icone, 22, 2.3)}</span>
        <div class="vd-texto"><h2 id="res-h" class="num">${titulo}</h2><p class="num">${frases.join(' ')}</p></div></div>
    </section>
    <div class="blocos-2">${blocos}</div>
    <section class="cartao medidas-semana" aria-labelledby="res-med-h">
      <h2 id="res-med-h" class="h2-16">Medidas</h2>
      ${medidas}
    </section>
    ${r.semanas.length ? `<section class="cartao medidas-semana" aria-labelledby="res-sem-h">
      <h2 id="res-sem-h" class="h2-16">Semana a semana</h2>
      <p class="texto-14">Média de peso e de calorias de cada semana do plano.</p>
      <dl class="lista-def">${semanasHTML}</dl></section>` : ''}
    <p class="nota-rodape">Peso: média dos 7 primeiros dias contra a dos 7 últimos. Calorias e proteína contam só os dias com refeições anotadas.</p>`;
}

/** Copia para a dieta o que foi comido numa refeição (ou no dia todo) de uma data. */
function copiarParaDieta(d, data, mealId = null) {
  const refs = mealId ? [mealId] : [...new Set(entradasDo(data).map((e) => e.meal_type_id).filter((id) => id && derivados().refeicoes.has(id)))];
  let n = 0;
  const antes = d.meals;
  refs.forEach((id) => {
    const novos = itensDaRefeicao(data, id).filter((e) => e.food_id && derivados().alimentos.has(e.food_id)).map(paraItemDieta);
    n += novos.length;
    if (novos.length) mudarItensDieta(d.id, id, (itens) => [...itens, ...novos]);
  });
  if (!n) { aviso('Nada para copiar desse dia.'); return; }
  vibrar(10);
  renderTelaAtual();
  aviso(`${n} ${n === 1 ? 'alimento copiado' : 'alimentos copiados'}`, {
    acao: 'Desfazer', fn: () => { const x = dietaPorId(d.id); if (x) salvarDieta(x, { meals: antes }); renderTelaAtual(); },
  });
}

/* =====================================================================
   5. NAVEGAÇÃO, EVENTOS GLOBAIS E SERVICE WORKER
   ===================================================================== */

const PROFUNDIDADE = { login: 0, hoje: 0, plano: 1, evolucao: 1, ajustes: 1, refeicao: 2, alimentos: 2, metas: 2, checkin: 2, dieta: 3, resultado: 4, alimento: 4 };
const ABAS = new Set(['hoje', 'plano', 'evolucao', 'ajustes']);
const RENDER = {
  login: renderLogin, hoje: renderHoje, plano: renderPlano, evolucao: renderEvolucao, ajustes: renderAjustes,
  refeicao: renderRefeicao, alimentos: renderAlimentos, alimento: renderAlimento, metas: renderMetas, checkin: renderCheckin,
  dieta: renderDieta, resultado: renderResultado,
};
const rolagens = {};     // posição de rolagem de cada tela
let aposVoltar = null;   // ação para depois de um history.back()

function hashDe(s) {
  if (s.tela === 'refeicao') return `#refeicao/${s.mealId}/${s.data}`;
  if (s.tela === 'alimento') return `#alimento/${s.id || 'novo'}`;
  if (s.tela === 'checkin') return `#checkin/${s.semana}`;
  if (s.tela === 'dieta') return `#dieta/${s.id}`;
  if (s.tela === 'resultado') return `#resultado/${s.id}`;
  return '#' + s.tela;
}

function estadoDoHash(hash) {
  const [tela, a, b] = String(hash || '').replace(/^#/, '').split('/');
  // Endereços antigos: a Semana e a lista de planos agora ficam na aba Plano.
  if (tela === 'semana' || tela === 'dietas') { estado.planoAba = tela === 'semana' ? 1 : 0; return { tela: 'plano' }; }
  if (!RENDER[tela] || tela === 'login') return null;
  if (tela === 'refeicao') return a && /^\d{4}-\d{2}-\d{2}$/.test(b || '') ? { tela, mealId: a, data: b } : null;
  if (tela === 'alimento') return { tela, id: a && a !== 'novo' ? a : null };
  if (tela === 'checkin') return { tela, semana: Number(a) || null };
  if (tela === 'dieta' || tela === 'resultado') return a ? { tela, id: a } : null;
  return { tela };
}

/**
 * Prepara o contexto de uma tela empilhada a partir do estado do histórico.
 * novo = navegação nova (rascunhos recomeçam); no voltar/avançar o rascunho é mantido.
 */
function aplicarParams(s, novo = false) {
  if (s.tela === 'refeicao') { estado.refeicao = { mealId: s.mealId, data: s.data }; }
  if (s.tela === 'alimento' && (novo || !estado.alimento || estado.alimento.id !== (s.id || null))) estado.alimento = rascunhoAlimento(s.id, s.nome || '', s.voltarAdd || null, s.prefill || null);
  if (s.tela === 'metas' && (novo || !estado.metas)) {
    // Sem dieta escolhida, edita as metas da dieta de hoje (se houver).
    estado.metasDieta = s.dietaId !== undefined ? s.dietaId : ((dietaAtiva() || {}).id || null);
    estado.metas = rascunhoMetas(estado.metasDieta);
  }
  if (s.tela === 'dieta') estado.dieta = { id: s.id };
  if (s.tela === 'resultado') estado.resultado = { id: s.id };
  if (s.tela === 'checkin' && (novo || !estado.checkin || estado.checkin.w !== (s.semana || semanaAtual()))) estado.checkin = rascunhoCheckin(s.semana || semanaAtual());
}

function mostrar(tela, { animar = true } = {}) {
  const views = $$('.view');
  const saindo = views.find((v) => v.dataset.view === estado.tela);
  const entrando = views.find((v) => v.dataset.view === tela);
  const voltando = (PROFUNDIDADE[tela] || 0) < (PROFUNDIDADE[estado.tela] || 0);
  const entreAbas = ABAS.has(tela) && ABAS.has(estado.tela);   // trocar de aba é imediato

  if (saindo && !saindo.hidden) rolagens[estado.tela] = saindo.scrollTop;

  // Uma troca no meio de outra continua da posição em que as telas estão agora.
  const posicoes = new Map();
  views.forEach((v) => {
    const anims = v.getAnimations ? v.getAnimations() : [];
    if (anims.length) {
      const cs = getComputedStyle(v);
      posicoes.set(v, { transform: cs.transform, opacity: cs.opacity });
    }
    anims.forEach((a) => a.cancel());
    v.classList.remove('is-saindo', 'is-topo');
    v.inert = false;
    v.hidden = v !== entrando && v !== saindo;
  });

  const anterior = estado.tela;
  estado.tela = tela;
  entrando.hidden = false;
  // Voltando de outra aba, o Hoje mostra hoje; voltando de uma refeição, mantém o dia escolhido.
  if (tela === 'hoje' && PROFUNDIDADE[anterior] === 1) estado.data = R.hojeSP();
  if (RENDER[tela]) RENDER[tela]();
  atualizarSync();

  const comAbas = ABAS.has(tela);
  $('#aviso').classList.toggle('sem-abas', !comAbas || !!sheetAtual);
  $('#abas').classList.toggle('is-off', !comAbas);
  $('#abas').inert = !comAbas;
  $('.desbotar').classList.toggle('is-off', !comAbas);
  $$('.aba').forEach((a) => {
    if (a.dataset.aba === tela) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });

  entrando.scrollTop = voltando || entreAbas ? (rolagens[tela] || 0) : 0;
  atualizarNav(entrando);

  if (!saindo || saindo === entrando) return;
  if (animar && !entreAbas) animarTroca(saindo, entrando, voltando, posicoes);
  else saindo.hidden = true;
}

/* ---------- Barra compacta (título grande que vira barra, como no iOS) ----------
   No topo, a tela mostra o título grande sobre o fundo. Quando ele passa por baixo da barra,
   o material translúcido acende e o título aparece pequeno no centro. Nas telas empilhadas,
   os botões do topo (voltar, ações) ficam presos na barra (.barra-topo é sticky). */

function ligarNavCompacta() {
  $$('.view').forEach((v) => {
    if (v.dataset.view === 'login') return;
    const nav = document.createElement('div');
    nav.className = 'nav-compacta';
    nav.setAttribute('aria-hidden', 'true');
    nav.innerHTML = '<span class="nav-titulo"></span>';
    v.prepend(nav);
    v.addEventListener('scroll', () => atualizarNav(v), { passive: true });
  });
}

function atualizarNav(v) {
  const nav = v && v.firstElementChild;
  if (!nav || !nav.classList.contains('nav-compacta')) return;
  const t = $('.cabecalho .titulo', v);
  // Passou quando a base do título grande entra por baixo da barra.
  const rolada = t ? t.getBoundingClientRect().bottom < nav.getBoundingClientRect().bottom : v.scrollTop > 8;
  if (rolada && t && !v.classList.contains('is-rolada')) {
    nav.firstChild.textContent = t.textContent;
    // O título fica centrado no espaço que os botões do topo deixam livre (some se não couber).
    const bt = $('.barra-topo', v);
    if (bt && bt.children.length) {
      const n = nav.getBoundingClientRect();
      const esq = bt.firstElementChild.getBoundingClientRect().right - n.left;
      const dir = bt.children.length > 1 ? n.right - bt.lastElementChild.getBoundingClientRect().left : 0;
      const lado = Math.round(Math.max(esq, dir) + 12);
      nav.style.setProperty('--nav-lado', `${lado}px`);
      if (n.width - 2 * lado < 96) nav.firstChild.textContent = '';
    }
  }
  v.classList.toggle('is-rolada', rolada);
}

/* Como no iOS: avançar entra pela direita e voltar sai por onde entrou.
   A tela nova já responde ao toque durante a animação. */
function animarTroca(saindo, entrando, voltando, posicoes) {
  const opcoes = { duration: 380, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' };
  const atras = { transform: 'translateX(-25%)', opacity: 0.6 };
  const fora = { transform: 'translateX(100%)', opacity: 1 };
  const parado = { transform: 'none', opacity: 1 };
  saindo.classList.add('is-saindo');
  saindo.classList.toggle('is-topo', voltando);
  saindo.inert = true;
  const reduzido = matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduzido) {
    opcoes.duration = 180; opcoes.easing = 'ease';
    entrando.animate([{ opacity: 0 }, { opacity: 1 }], opcoes);
  } else {
    entrando.animate([posicoes.get(entrando) || (voltando ? atras : fora), parado], opcoes);
  }
  const fim = reduzido ? { opacity: 0 } : (voltando ? fora : atras);
  saindo.animate([posicoes.get(saindo) || parado, fim], opcoes).finished.then(() => {
    saindo.hidden = true;
    saindo.classList.remove('is-saindo', 'is-topo');
    saindo.inert = false;
  }).catch(() => { /* interrompida por outra troca */ });
}

function irPara(tela, params = {}) {
  const s = { tela, ...params };
  aplicarParams(s, true);
  history.pushState(s, '', hashDe(s));
  mostrar(tela);
}

function voltar() {
  if (history.state && history.state.tela !== 'hoje' && history.length > 1) history.back();
  else { history.replaceState({ tela: 'hoje' }, '', '#hoje'); mostrar('hoje'); const fn = aposVoltar; aposVoltar = null; if (fn) fn(); }
}

/* As abas não empilham: do Hoje entra uma vez no histórico; entre as outras, troca a entrada atual. */
function trocarAba(aba) {
  if (aba === estado.tela) { const v = $(`.view[data-view="${aba}"]`); v.scrollTo({ top: 0, behavior: 'smooth' }); return; }
  vibrar(5);
  if (aba === 'hoje') { voltar(); return; }
  if (estado.tela === 'hoje') irPara(aba);
  else { history.replaceState({ tela: aba }, '', '#' + aba); mostrar(aba); }
}

window.addEventListener('popstate', (e) => {
  if (leitor) fecharLeitor(null);
  fecharSeletorDieta({ focar: false });
  fecharPasta({ animar: false });
  const s = e.state || estadoDoHash(location.hash) || { tela: 'hoje' };
  if (sheetAtual && !s.sheet) fecharSheetAgora();
  if (!$('#resumo').hidden && !s.popup) fecharResumoAgora();
  if (s.sheet || s.popup) {
    // Avançar de volta para um sheet já fechado: só limpa a entrada.
    if ((s.sheet && !sheetAtual) || (s.popup && $('#resumo').hidden)) history.replaceState({ ...s, sheet: undefined, popup: undefined }, '');
  }
  if (s.tela !== estado.tela) {
    aplicarParams(s);
    mostrar(s.tela, { animar: !e.hasUAVisualTransition });
  }
  const fn = aposVoltar; aposVoltar = null;
  if (fn) setTimeout(fn, 60);
});

/* ---------- Sheets ---------- */

let sheetAtual = null;

function abrirSheet(el) {
  if (sheetAtual === el) return;
  if (sheetAtual) fecharSheetAgora();
  sheetAtual = el;
  esconderAviso();
  history.pushState({ ...(history.state || { tela: estado.tela }), sheet: el.id }, '');
  const scrim = $('#scrim');
  el.hidden = false; scrim.hidden = false;
  el.style.bottom = '';
  el.getBoundingClientRect();   // parte de translateY(100%)
  el.classList.add('is-aberto'); scrim.classList.add('is-aberto');
  document.body.classList.add('com-sheet');
  $('#palco').inert = true;
  const f = $('.btn-fechar', el);
  if (f) f.focus({ preventScroll: true });
}

/** Fechar pela interface: passa pelo histórico para o "voltar" ficar coerente. */
function fecharSheet() {
  if (!sheetAtual) return;
  if (history.state && history.state.sheet) history.back(); else fecharSheetAgora();
}

function fecharSheetAgora() {
  const el = sheetAtual;
  if (!el) return;
  sheetAtual = null;
  $('#aviso').classList.toggle('sem-abas', !ABAS.has(estado.tela));
  depoisDaRotina();
  const scrim = $('#scrim');
  if (document.activeElement && el.contains(document.activeElement)) document.activeElement.blur();
  el.classList.remove('is-aberto', 'is-arrastando');
  el.style.transform = '';
  scrim.style.opacity = '';
  scrim.classList.remove('is-aberto');
  document.body.classList.remove('com-sheet');
  $('#palco').inert = false;
  const fim = () => {
    if (sheetAtual !== el) el.hidden = true;
    if (!sheetAtual) scrim.hidden = true;
  };
  el.addEventListener('transitionend', fim, { once: true });
  setTimeout(fim, 520);
}

/* Arrastar para baixo acompanha o dedo 1:1. Fecha com um gesto rápido (> 0,11 px/ms) ou depois
   de 25% da altura; para cima, resistência progressiva; se soltar antes, volta sem quique. */
function ligarArraste(sheet) {
  const zona = $('.sheet-arraste', sheet);
  let a = null;
  zona.addEventListener('pointerdown', (e) => {
    if (a || e.button > 0 || e.target.closest('button, input, a, label')) return;
    const base = new DOMMatrix(getComputedStyle(sheet).transform).m42;
    a = { id: e.pointerId, y0: e.clientY, base, y: base, amostraY: base, amostraT: e.timeStamp, v: 0 };
    e.preventDefault();   // sem seleção de texto nem arrastar nativo, que cancelariam o gesto
    zona.setPointerCapture(e.pointerId);
    sheet.classList.add('is-arrastando');
    sheet.style.transform = `translate3d(0, ${base}px, 0)`;
  });
  zona.addEventListener('pointermove', (e) => {
    if (!a || e.pointerId !== a.id) return;
    const bruto = a.base + e.clientY - a.y0;
    a.y = bruto >= 0 ? bruto : -(Math.abs(bruto) * 120) / (120 + Math.abs(bruto));
    const dt = e.timeStamp - a.amostraT;
    if (dt > 16) {
      a.v = (a.y - a.amostraY) / dt;
      a.amostraY = a.y; a.amostraT = e.timeStamp;
    }
    sheet.style.transform = `translate3d(0, ${a.y}px, 0)`;
    $('#scrim').style.opacity = String(1 - Math.max(0, a.y) / sheet.offsetHeight);
  });
  const soltar = (e, cancelado) => {
    if (!a || e.pointerId !== a.id) return;
    const { y } = a;
    // Dedo parado antes de soltar não conta como gesto rápido.
    const v = e.timeStamp - a.amostraT > 100 ? 0 : a.v;
    a = null;
    sheet.classList.remove('is-arrastando');
    if (!cancelado && (y > sheet.offsetHeight * 0.25 || (y > 10 && v > 0.11))) {
      vibrar(8);
      fecharSheet();
    } else {
      sheet.style.transform = '';
      $('#scrim').style.opacity = '';
    }
  };
  zona.addEventListener('pointerup', (e) => soltar(e, false));
  zona.addEventListener('pointercancel', (e) => soltar(e, true));
}

/* No iOS o teclado cobre elementos fixos: o sheet sobe junto com ele. */
function ajustarAoTeclado() {
  const vv = window.visualViewport;
  if (!vv || !sheetAtual) return;
  const encoberto = window.innerHeight - vv.height - vv.offsetTop;
  sheetAtual.style.bottom = encoberto > 40 ? `${encoberto}px` : '';
}

/* ---------- Pop-up do resumo ---------- */

function abrirResumo(data) {
  fecharSeletorDieta({ focar: false });
  if (!cache.settings) return;
  if (sheetAtual) fecharSheetAgora();
  estado.resumoData = data || (estado.tela === 'hoje' ? estado.data : R.hojeSP());
  estado.rotGasto = null;
  estado.gastoResumo = '';
  renderResumo();
  const r = $('#resumo');
  r.classList.remove('is-fechando', 'is-aberto');
  r.hidden = false;
  r.getBoundingClientRect();
  r.classList.add('is-aberto');
  history.pushState({ ...(history.state || { tela: estado.tela }), popup: 'resumo' }, '');
  $('#palco').inert = true;
  $('.rs-fechar', r).focus({ preventScroll: true });
}

function fecharResumo() {
  if (history.state && history.state.popup) history.back(); else fecharResumoAgora();
}

function fecharResumoAgora() {
  const r = $('#resumo');
  if (r.hidden) return;
  r.classList.remove('is-aberto');
  r.classList.add('is-fechando');
  depoisDaRotina();
  $('#palco').inert = false;
  setTimeout(() => { r.hidden = true; r.classList.remove('is-fechando'); }, 200);
}

// Um lembrete por conta, aparelho e dia em São Paulo. Só prossegue para
// as medidas de segunda ao dispensar o primeiro diálogo da mesma abertura.
let destinoPush = null;
let refeicaoPush = null;   // refeição tocada na notificação
let segundaPendente = null;
function verificarRotina() {
  if (abrirRefeicaoDoPush()) return;
  if (!usuario || !cache.settings || document.hidden || estado.tela === 'login' || sheetAtual ||
      !$('#resumo').hidden || seletorAberto() || leitor || estado.tela === 'checkin') return;
  const { data, hora } = R.agoraSP();
  const chave = 'rumo.rotina.' + usuario.id;
  const visto = store.ler(chave, {});
  const pedido = destinoPush;
  destinoPush = null;
  const log = logDo(data);
  const proxima = R.rotinaDia(data, hora, visto, log, pedido);
  const segunda = R.diaDaSemana(data) === 1 && data >= cfg().inicio && visto.checkin !== data &&
    contarMedidas(derivados().checkins.get(semanaAtual()) || {}) < 8;
  if (proxima) {
    if (estado.tela === 'hoje' && estado.data !== data && pedido) { estado.data = data; renderHoje(); }
    visto[proxima] = data;
    store.gravar(chave, visto);
    segundaPendente = segunda ? data : null;
    if (proxima === 'pesagem') abrirPeso({ manha: true });
    else abrirResumo(data);
  } else if (segunda) {
    store.gravar(chave, { ...visto, checkin: data });
    irPara('checkin', { semana: semanaAtual(), popupMedidas: true });
  }
}

function depoisDaRotina() {
  if (segundaPendente === R.hojeSP() || destinoPush) {
    segundaPendente = null;
    setTimeout(verificarRotina, 220);
  }
}

/** Tocou no lembrete de uma refeição: abre a refeição de hoje (prevista, para confirmar ou ajustar). */
function abrirRefeicaoDoPush() {
  if (!refeicaoPush || !usuario || !cache.settings || estado.tela === 'login') return false;
  const mealId = refeicaoPush;
  refeicaoPush = null;
  if (!derivados().refeicoes.has(mealId)) return false;
  const params = { mealId, data: R.hojeSP() };
  estado.data = params.data;
  if (leitor) fecharLeitor(null);
  if (!$('#resumo').hidden) fecharResumoAgora();
  if (sheetAtual) trocarSheetPorTela('refeicao', params);
  else if (estado.tela === 'refeicao') { aplicarParams({ tela: 'refeicao', ...params }); history.replaceState({ tela: 'refeicao', ...params }, '', hashDe({ tela: 'refeicao', ...params })); renderTelaAtual(); }
  else irPara('refeicao', params);
  return true;
}

function receberPush(tipo, ref = null) {
  if (tipo === 'refeicao') { refeicaoPush = ref; abrirRefeicaoDoPush(); return; }
  if (!['pesagem', 'resumo'].includes(tipo)) return;
  if ((tipo === 'pesagem' && sheetAtual === $('#sheet-peso')) ||
      (tipo === 'resumo' && !$('#resumo').hidden)) return;
  destinoPush = tipo;
  verificarRotina();
}

/* ---------- Ações (delegação de eventos) ---------- */

function renderTelaAtual() {
  const f = RENDER[estado.tela];
  if (f) f();
  atualizarNav($(`.view[data-view="${estado.tela}"]`));
}

/* Dados novos do servidor: redesenha, menos uma tela em que você está digitando. */
function atualizarTelaComDados() {
  const view = $(`.view[data-view="${estado.tela}"]`);
  const digitando = document.activeElement && document.activeElement.matches('input') && view && view.contains(document.activeElement);
  const medindo = estado.tela === 'dieta' && $('#dieta details[open]');
  if (!digitando && !medindo && !['alimento', 'metas', 'checkin'].includes(estado.tela)) renderTelaAtual();
  if (sheetAtual === $('#sheet-peso') && estado.peso && !$('#sheet-peso').contains(document.activeElement)) renderPeso();
  if (estado.tela !== 'login' && !$('#resumo').hidden && !estado.gastoResumo && document.activeElement !== $('#gasto-resumo')) renderResumo();
  atualizarSync();
}

const ACOES = {
  aba: (el) => trocarAba(el.dataset.aba),
  ir: (el) => {
    irPara(el.dataset.tela);
  },
  voltar: () => voltar(),
  'menu-abrir-refeicao': (el) => {
    const { meal, data } = el.dataset;
    trocarSheetPorTela('refeicao', { mealId: meal, data });
  },
  'login-modo': (el) => trocarModoLogin(el.dataset.modo),
  'login-reenviar': () => reenviarLogin(),
  sync: () => {
    if (semSessao && !MODO_LOCAL) { history.replaceState({ tela: 'login' }, '', '#login'); mostrar('login', { animar: false }); return; }
    sincronizar({ forcar: true });
  },
  'escolher-dia': (el) => { estado.data = el.dataset.data; vibrar(5); renderHoje(); },
  'abrir-peso': (el) => abrirPeso({ manual: el.dataset.manual === '1' }),
  'abrir-add': (el) => {
    const { meal, data } = el.dataset;
    fecharPasta({ animar: false });
    abrirAdd({ mealId: meal || null, data: data || null });
  },
  'abrir-refeicao': (el) => {
    const { meal, data } = el.dataset;
    fecharPasta({ animar: false });
    irPara('refeicao', { mealId: meal, data: data || estado.data });
  },
  'pasta-abrir': (el) => abrirPasta(el),
  'pasta-fechar': () => fecharPasta(),
  'pasta-hora': (el) => {
    const { data } = pasta;
    fecharPasta({ animar: false });
    abrirMenuRefeicao(el.dataset.meal, data);
  },
  'dia-passo': (el) => mudarDia(Number(el.dataset.passo)),
  'dia-hoje': () => { const h = R.hojeSP(); if (estado.data !== h) mudarDia(R.diasEntre(estado.data, h)); },
  'abrir-checkin': (el) => irPara('checkin', { semana: Number(el.dataset.semana) || semanaAtual() }),
  'abrir-resumo': () => abrirResumo(estado.data),
  'fechar-sheet': () => fecharSheet(),

  'peso-passo': (el) => {
    const p = estado.peso;
    const n = num(p.texto) || 0;
    p.texto = fmt.d1(Math.max(0, arred(n + Number(el.dataset.passo), 1)));
    p.tocado = true;
    $('#peso-input').value = p.texto;
    $('#peso-nota').textContent = notaPeso();
    vibrar(5);
  },
  'peso-tag': (el) => {
    const t = el.dataset.tag;
    if (estado.peso.tags.has(t)) estado.peso.tags.delete(t); else estado.peso.tags.add(t);
    el.setAttribute('aria-pressed', String(estado.peso.tags.has(t)));
    vibrar(5);
  },
  'peso-salvar': () => salvarPeso(),
  'garmin-atualizar': () => atualizarGarmin(),

  'foto-copiar': () => copiarPrompt(),
  'foto-colar': () => colarResposta(),
  'add-tipo': (el) => {
    const a = estado.add;
    if ((a.tipo || 0) === +el.dataset.i) return;
    Object.assign(a, { tipo: +el.dataset.i, foodId: null, erroFoto: null });
    vibrar(5);
    renderAdd();
  },
  'add-refeicao': (el) => {
    const a = estado.add;
    if ((a.mealId || '') === el.dataset.meal) return;
    // O prompt cita a refeição: trocou, precisa copiar de novo.
    Object.assign(a, { mealId: el.dataset.meal || null, copiado: false, trocar: false, erroFoto: null });
    vibrar(5);
    renderAdd();
  },
  'add-escolher': (el) => {
    const f = derivados().alimentos.get(el.dataset.id);
    if (f) escolherNoAdd(f);
  },
  'add-soltar': () => { estado.add.foodId = null; renderAddPainel(); $$('#add-lista .ali[data-id]').forEach((b) => b.setAttribute('aria-pressed', 'false')); },
  'add-usar': (el) => {
    const g = Number(el.dataset.g);
    estado.add.gramas = paraCampo(g);
    $('#add-gramas').value = estado.add.gramas;
    atualizarAddResultado();
    posicionarRegua('add-regua', valorReguaAdd(g), true);
  },
  'add-un-passo': (el) => {
    const a = estado.add;
    const f = alimentoDoAdd();
    const un = f && num(f.unit_g);
    if (!un) return;
    const n = Math.max(1, Math.min(99, Math.round((num(a.gramas) || 0) / un) + Number(el.dataset.passo)));
    a.gramas = paraCampo(arred(n * un, 1));
    $('#add-gramas').value = a.gramas;
    atualizarAddResultado();
    vibrar(5);
  },
  'add-modo': (el) => { estado.add.modo = el.dataset.modo; renderAddPainel(); vibrar(5); },
  'add-un-definir': () => { estado.add.definindoUn = true; renderAddPainel(); const i = $('#add-un-g'); if (i) i.focus(); },
  'add-un-salvar': () => {
    const a = estado.add;
    const f = derivados().alimentos.get(a.foodId);
    const g = num($('#add-un-g').value);
    if (!f || !g || g <= 0) { aviso('Diga quantos gramas tem uma unidade.'); return; }
    const rot = ($('#add-un-rot').value || 'un').trim().slice(0, 12) || 'un';
    gravarLinha('foods', { ...f, unit_g: arred(g, 1), unit_label: rot });
    processarFila();
    a.definindoUn = false; a.modo = 'un';
    a.gramas = paraCampo(arred(g, 1));
    renderAddPainel();
    aviso(`1 ${rot} = ${fmt.ate1(g)} g salvo em ${f.name}`);
  },
  'add-tirar': (el) => {
    const e = apagarLinha('meal_entries', el.dataset.id);
    if (!e) return;
    processarFila();
    vibrar(8);
    renderAddLista();
    renderTelaAtual();
    aviso(`${e.food_name || 'Item'} tirado`, {
      acao: 'Desfazer',
      fn: () => { gravarLinha('meal_entries', e); processarFila(); renderTelaAtual(); if (sheetAtual === $('#sheet-add')) renderAddLista(); },
    });
  },
  'add-confirmar': () => confirmarAdd(),
  'editar-apagar': () => {
    const a = estado.add;
    const id = a && a.editId;
    fecharSheet();
    if (id && a.dietaId) tirarDaDieta(a.dietaId, a.mealId, id, a.dia);
    else if (id) apagarItem(id);
  },
  'dieta-tirar': (el) => {
    const a = estado.add;
    tirarDaDieta(a.dietaId, a.mealId, el.dataset.id, a.dia);
    renderAddLista();
  },
  'add-da-dieta': (el) => {
    const f = derivados().alimentos.get(el.dataset.id);
    if (!f) return;
    // Já com as gramas da dieta: escolherNoAdd só sugere gramas quando o alimento muda.
    const g = Number(el.dataset.g);
    Object.assign(estado.add, { foodId: f.id, gramas: paraCampo(g), modo: modoInicial(f, g), definindoUn: false });
    escolherNoAdd(f);
  },
  'add-novo': () => {
    const a = estado.add;
    const nome = a.busca.trim();
    trocarSheetPorTela('alimento', { id: null, nome, voltarAdd: { mealId: a.mealId, data: a.data, dietaId: a.dietaId, dia: a.dia } });
  },
  'ver-alimentos': () => trocarSheetPorTela('alimentos', {}),
  'add-taco': (el) => {
    const t = tacoMostrados[Number(el.dataset.i)];
    if (!t) return;
    const existente = alimentoComNome(t.nome);
    escolherNoAdd(existente || criarAlimentoDe(t));
    if (!existente) aviso(`Copiado da TACO para seus alimentos`);
  },
  'add-codigo': () => codigoDeBarras('add'),
  'alimentos-taco': (el) => {
    const t = tacoMostrados[Number(el.dataset.i)];
    if (!t) return;
    const existente = alimentoComNome(t.nome);
    if (existente) { irPara('alimento', { id: existente.id }); return; }
    irPara('alimento', { id: null, nome: t.nome, prefill: { nome: t.nome, kcal: t.kcal, p: t.p, c: t.c, g: t.g, origem: 'Valores da TACO (4ª ed., NEPA/UNICAMP), por 100 g.' } });
  },
  'al-codigo': () => codigoDeBarras('form'),
  'leitor-fechar': () => fecharLeitor(null),

  'abrir-dieta': (el) => {
    if (sheetAtual) { trocarSheetPorTela('dieta', { id: el.dataset.id }); return; }
    irPara('dieta', { id: el.dataset.id });
  },
  'dieta-nova': () => novaDieta(),
  'dieta-menu': () => { const d = dietaPorId(estado.dieta.id); if (d) menuDieta(d); },
  'dieta-duplicar': () => {
    const d = dietaPorId(estado.dieta.id);
    if (!d) return;
    const meals = (d.meals || []).map((m) => ({ meal_type_id: m.meal_type_id, items: (m.items || []).map((it) => ({ ...it, id: novoId() })) }));
    const { updated_at, ...resto } = d;
    const copia = salvarDieta({ ...resto, id: novoId(), name: `${d.name} (cópia)`.slice(0, 40), active: false, started_on: null, ends_on: null, closed_at: null, meals, sort: cache.diets.length }, {});
    aposVoltar = () => { if (estado.tela === 'dieta') { history.replaceState({ tela: 'dieta', id: copia.id }, '', hashDe({ tela: 'dieta', id: copia.id })); estado.dieta = { id: copia.id }; renderDieta(); } };
    fecharSheet();
    aviso('Plano duplicado. Esta é a cópia, ainda sem datas.');
  },
  'plano-comecar': () => { const d = dietaPorId(estado.dieta.id); if (d) periodoPlano(d, { comecar: true }); },
  'plano-periodo': () => { const d = dietaPorId(estado.dieta.id); if (d) periodoPlano(d); },
  'plano-encerrar': () => { const d = dietaPorId(estado.dieta.id); if (d) encerrarPlano(d); },
  'abrir-resultado': (el) => irPara('resultado', { id: el.dataset.id || estado.dieta.id }),
  'seletor-abrir': (el) => abrirSeletorDieta(el),
  'seletor-fechar': () => fecharSeletorDieta(),
  'menu-resultado': (el) => { fecharSeletorDieta({ focar: false }); irPara('resultado', { id: el.dataset.id }); },
  'menu-nova-dieta': () => { fecharSeletorDieta({ focar: false }); novaDieta(); },
  'dieta-escolher': (el) => { fecharSeletorDieta({ focar: false }); irPara('dieta', { id: el.dataset.id }); },
  'dieta-macros': () => irPara('metas', { dietaId: estado.dieta.id }),
  'dieta-esvaziar': (el) => {
    const { meal } = el.dataset;
    const desfazer = trocarItensDoPlano({ dietaId: estado.dieta.id, mealId: meal }, () => []);
    vibrar(10);
    renderDieta();
    aviso(`${nomeRefeicao(meal)} sem alimentos no plano`, { acao: 'Desfazer', fn: () => { desfazer(); renderTelaAtual(); } });
  },
  'plano-refeicao': (el) => {
    const { id, meal } = el.dataset;
    irPara('dieta', { id });
    // Já na refeição tocada, logo abaixo da barra do topo.
    const alvo = document.getElementById('dr-' + meal);
    const view = alvo && alvo.closest('.view');
    if (view) view.scrollTop += alvo.closest('.dieta-ref').getBoundingClientRect().top - view.getBoundingClientRect().top - 76;
  },
  'dieta-ref-tirar': (el) => {
    const d = dietaPorId(estado.dieta.id);
    if (!d) return;
    const antes = d.meals;
    salvarDieta(d, { meals: (d.meals || []).filter((m) => m.meal_type_id !== el.dataset.meal) });
    vibrar(8);
    renderDieta();
    aviso(`${nomeRefeicao(el.dataset.meal)} fora desta dieta`, { acao: 'Desfazer', fn: () => { const x = dietaPorId(d.id); if (x) salvarDieta(x, { meals: antes }); renderTelaAtual(); } });
  },
  'dieta-ref-incluir': (el) => {
    const d = dietaPorId(estado.dieta.id);
    if (!d) return;
    salvarDieta(d, { meals: [...(d.meals || []), { meal_type_id: el.dataset.meal, items: [] }] });
    vibrar(8);
    renderDieta();
  },
  'dieta-add': (el) => abrirAdd({ dietaId: estado.dieta.id, mealId: el.dataset.meal }),
  'dieta-item': (el) => {
    const d = dietaPorId(estado.dieta.id);
    const it = d && itensDaDieta(d, el.dataset.meal).find((x) => x.id === el.dataset.id);
    if (it) abrirAddDieta({ dietaId: d.id, mealId: el.dataset.meal, foodId: it.food_id, editId: it.id, gramas: num(it.grams) || 0 });
  },
  'dieta-item-tirar': (el) => tirarDaDieta(estado.dieta.id, el.dataset.meal, el.dataset.id),
  'dieta-copiar': (el) => { const d = dietaPorId(estado.dieta.id); if (d) copiarParaDieta(d, el.dataset.data, el.dataset.meal); },
  'dieta-copiar-dia': (el) => { const d = dietaPorId(estado.dieta.id); if (d) copiarParaDieta(d, el.dataset.data); },

  'refeicao-esvaziar': () => { const { data, mealId } = estado.refeicao; apagarRefeicao(data, mealId); renderRefeicao(); },
  'refeicao-plano': () => usarPlanoNoDia(estado.refeicao.data, estado.refeicao.mealId),
  'menu-usar-plano': (el) => { const { meal, data } = el.dataset; fecharSheet(); usarPlanoNoDia(data, meal); },
  'previsto-add': (el) => {
    const { data } = estado.refeicao;
    const plano = planoDaRefeicao(data, el.dataset.meal);
    if (plano) abrirAddDieta({ dietaId: plano.dieta.id, mealId: el.dataset.meal, dia: data });
  },
  'item-editar': (el) => { if (Date.now() - ultimoArraste < 350) return; abrirEditarItem(el.dataset.id); },
  'plano-confirmar': (el) => {
    const { meal, data } = el.dataset;
    const novas = confirmarPlano(data, meal);
    if (!novas.length) return;
    vibrar(12);
    estado.confirmou = meal;
    const t = R.somarItens(novas);
    // Confirmou de dentro da refeição: volta para o dia, onde a refeição aparece registrada.
    if (estado.tela === 'refeicao') voltar(); else renderTelaAtual();
    aviso(`${nomeRefeicao(meal)} · ${fmt.int(t.kcal)} kcal registradas`, {
      acao: 'Desfazer', fn: () => { estado.desconfirmou = meal; desfazerConfirmacao(novas); },
    });
  },
  'item-apagar': (el) => apagarItem(el.dataset.id),

  'alimentos-ordem': (el) => {
    estado.alimentos.ordem = Number(el.dataset.i);
    $('#alimentos-ordem').innerHTML = segmentadoHTML({ acao: 'alimentos-ordem', opcoes: ['A–Z', 'Mais usados'], sel: estado.alimentos.ordem, rotulo: 'Ordenar', escuro: true });
    renderListaAlimentos();
  },
  'novo-alimento': (el) => irPara('alimento', { id: null, nome: el.dataset.nome || '' }),
  'editar-alimento': (el) => irPara('alimento', { id: el.dataset.id }),
  'al-base': (el) => { estado.alimento.base = Number(el.dataset.i); renderAlimento(); },
  'alimento-salvar': () => salvarAlimento(),
  'alimento-arquivar': () => arquivarAlimento(),

  'metas-regra': (el) => { estado.metas[el.dataset.k].regra = Number(el.dataset.i); renderMetas(); },
  'metas-carbo': () => {
    const m = estado.metas;
    m.carb.meta = String(R.carboParaFechar(kcalDasMetas(), num(m.protein.meta), num(m.fat.meta)));
    renderMetas();
  },
  'metas-salvar': () => salvarMetas(),

  'checkin-salvar': () => salvarCheckin(),
  'semana-mudar': (el) => { estado.semana += Number(el.dataset.d); vibrar(5); renderPlano(); },
  'plano-aba': (el) => {
    const i = Number(el.dataset.i);
    if (i === estado.planoAba) return;
    estado.planoAba = i;
    moverSegmentado(el.closest('.segmentado'), i);
    vibrar(5);
    renderPlanoCorpo(true);
  },
  'aplicar-meta': () => aplicarMeta(),
  'evo-periodo-abrir': (el) => abrirPeriodos(el),
  'evo-periodo': (el) => mudarPeriodo(Number(el.dataset.i)),
  'gordura-registrar': () => registrarGordura(),

  editar: (el) => abrirEditor(EDITORES[el.dataset.ed](el.dataset.id, el.dataset.plano)),
  'editor-apagar': () => { const ed = estado.editor; if (ed && ed.apagar && ed.apagar.fn() !== false) { fecharSheet(); renderTelaAtual(); } },
  'ativar-push': async () => { await ativarNotificacoes(); renderAjustes(); },
  'push-opcoes': () => opcoesPush(),
  'push-testar': () => enviarTestePush(),
  importar: () => { carregarXLSX().catch(() => {}); $('#arquivo-importar').click(); },
  exportar: (el) => exportar(el.dataset.tipo),
  sair: () => sair(),

  'resumo-revisar': fecharResumo,
  'resumo-fechar-dia': () => {
    const log = logDo(estado.resumoData);
    const campos = {};
    if (!log?.closed_at) campos.closed_at = new Date().toISOString();
    if (estado.gastoResumo) {
      if (Number(estado.gastoResumo) <= 0) return aviso('Confira o gasto em kcal.');
      Object.assign(campos, { kcal_burned: Number(estado.gastoResumo), burned_source: 'manual' });
    }
    if (Object.keys(campos).length) { salvarDia(estado.resumoData, campos); vibrar(15); }
    fecharResumo();
    renderTelaAtual();
  },
};

/* Do sheet para uma tela empilhada: a entrada do sheet no histórico vira a da tela. */
function trocarSheetPorTela(tela, params) {
  const s = { tela, ...params };
  aplicarParams(s, true);
  history.replaceState(s, '', hashDe(s));
  fecharSheetAgora();
  mostrar(tela);
}

/* Campos: cada tecla atualiza só o que depende dela (sem redesenhar a tela e perder o foco). */
const CAMPOS = {
  prato: (el) => { (estado.add.prato ||= {})[el.name] = el.value; },
  // Colou no campo: se já dá para ler, aplica sem outro toque.
  'foto-json': (el) => { if (!R.lerRespostaFoto(el.value).erro) aplicarFoto(el.value); },
  'gasto-resumo': (el) => {
    estado.gastoResumo = el.value = el.value.replace(/\D/g, '');
    const gasto = num(el.value) ?? num(logDo(estado.resumoData)?.kcal_burned);
    if (!estado.rotGasto) estado.rotGasto = $('.rs-numeros dt').innerHTML;
    $('.rs-numeros dt').innerHTML = el.value ? 'Gastas · manual' : estado.rotGasto;
    $('.rs-numeros dd').textContent = gasto === null ? '—' : fmt.int(gasto) + ' kcal';
    $('.rs-saldo').textContent = gasto === null ? '—' : sinal(totaisDo(estado.resumoData).kcal - gasto) + ' kcal';
  },
  peso: (el) => {
    el.value = limparNum(el.value, 5);
    estado.peso.texto = el.value;
    estado.peso.tocado = true;
    $('#peso-nota').textContent = notaPeso();
    const n = num(el.value);
    const r = REGUAS['peso-regua'];
    if (n !== null && r && n >= r.min && n <= r.max) posicionarRegua('peso-regua', n, true);   // meio-digitado ("7") não puxa a régua
  },
  'peso-kout': (el) => {
    el.value = el.value.replace(/\D/g, '').slice(0, 5);
    estado.peso.kout = el.value;
    atualizarSaldoPeso();
  },
  'peso-nota': (el) => { estado.peso.nota = el.value; },
  'add-busca': (el) => { estado.add.busca = el.value.slice(0, 40); renderAddLista(); },
  'add-gramas': (el) => { el.value = limparNum(el.value, 5); estado.add.gramas = el.value; atualizarAddResultado(); const n = num(el.value); if (n !== null) posicionarRegua('add-regua', valorReguaAdd(n), true); },
  'alimentos-busca': (el) => { estado.alimentos.busca = el.value.slice(0, 40); renderListaAlimentos(); },
  al: (el) => {
    const k = el.dataset.k;
    if (k === 'nome') estado.alimento.nome = el.value.slice(0, 60);
    else { el.value = limparNum(el.value); estado.alimento[k] = el.value; }
    if (k !== 'nome' && k !== 'unidade') atualizarConferencia();
  },
  metas: (el) => {
    el.value = limparNum(el.value, 5);
    estado.metas[el.dataset.k][el.dataset.c] = el.value;
    atualizarMetas();
  },
  'ck-fita': (el) => { el.value = limparNum(el.value, 5); estado.checkin.v[el.dataset.k] = el.value; atualizarCheckin(); },
  'ck-dobra': (el) => { el.value = limparNum(el.value, 5); estado.checkin.r[Number(el.dataset.i)] = el.value; atualizarCheckin(); },
};

const MUDANCAS = {
  'foto-modo': (el) => { estado.add.trocar = el.value === 'trocar'; vibrar(5); },
  'peso-manual': (el) => {
    estado.peso.manual = el.checked;
    if (el.checked && !estado.peso.kout) { const g = garminTotal(logDo(estado.peso.data)); if (g) estado.peso.kout = String(Math.round(g)); }
    renderPeso();
    if (el.checked) setTimeout(() => { const k = $('#peso-kout'); if (k) k.focus(); }, 50);
  },
  'refeicao-ativa': (el) => {
    const m = derivados().refeicoes.get(el.dataset.id);
    if (m) { gravarLinha('meal_types', { ...m, active: el.checked }); processarFila(); }
    renderAjustes();
  },
  'ajuste-bool': (el) => salvarSettings({ [el.dataset.k]: el.checked }),
  lembrete: (el) => mudarLembrete(el),
};

function ligarEventos() {
  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-acao]');
    if (!el || el.disabled) return;
    const fn = ACOES[el.dataset.acao];
    if (!fn) return;
    if (el.tagName === 'A') e.preventDefault();
    fn(el, e);
  });
  // Links das abas (href="#…" serve de alternativa sem JS)
  $$('.aba').forEach((a) => a.addEventListener('click', (e) => { e.preventDefault(); trocarAba(a.dataset.aba); }));
  document.addEventListener('input', (e) => {
    const el = e.target.closest('[data-campo]');
    if (el && CAMPOS[el.dataset.campo]) CAMPOS[el.dataset.campo](el, e);
  });
  document.addEventListener('change', (e) => {
    const el = e.target.closest('[data-muda]');
    if (el && MUDANCAS[el.dataset.muda]) MUDANCAS[el.dataset.muda](el, e);
  });
  // Campos numéricos selecionam o valor ao tocar, para só digitar o novo.
  document.addEventListener('focusin', (e) => {
    const el = e.target;
    if (el.matches && el.matches('input[data-seleciona]')) setTimeout(() => { try { el.setSelectionRange(0, el.value.length); } catch (err) { /* tipo sem seleção */ } }, 0);
  });
  document.addEventListener('submit', (e) => {
    e.preventDefault();
    if (e.target.dataset.form === 'prato') salvarPrato(e.target);
    if (e.target.dataset.form === 'login') enviarLogin();
    if (e.target.id === 'editor-corpo') enviarEditor();
    if (e.target.dataset.form === 'leitor') enviarLeitorManual();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (leitor) fecharLeitor(null);
      else if (seletorAberto()) fecharSeletorDieta();
      else if (pasta) fecharPasta();
      else if (!$('#resumo').hidden) fecharResumo();
      else if (sheetAtual) fecharSheet();
    }
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && seletorAberto()) { e.preventDefault(); moverNoSeletor(e.key === 'ArrowDown' ? 1 : -1); }
    // Enter num campo do sheet de adicionar confirma.
    if (e.key === 'Enter' && e.target.id === 'add-gramas') { e.preventDefault(); confirmarAdd(); }
    // Item da refeição pelo teclado: Enter ou espaço abre o editor (no toque, segurar).
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches && e.target.matches('.item-linha[data-id]')) { e.preventDefault(); abrirEditarItem(e.target.dataset.id); }
  });
  $('#arquivo-importar').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (f) importarPlanilha(f);
  });
  ['#sheet-peso', '#sheet-add', '#sheet-editor'].forEach((s) => ligarArraste($(s)));
  ligarDeslizarItens();
  ligarDeslizarEnergia();
  ligarNavCompacta();
  ligarReguas();
  ligarSegurarCartoes();
  ligarLinhaTempo();
  ligarGraficos();
  if (window.visualViewport) {
    visualViewport.addEventListener('resize', ajustarAoTeclado);
    visualViewport.addEventListener('scroll', ajustarAoTeclado);
  }

  // Girar o aparelho ou redimensionar solta o menu do botão: fecha.
  let larg = window.innerWidth;
  window.addEventListener('resize', () => {
    fecharSeletorDieta({ focar: false });
    fecharPasta({ animar: false });
    if (larg !== window.innerWidth && estado.tela === 'evolucao') renderEvolucao();   // os gráficos têm largura em px
    larg = window.innerWidth;
  });

  // Conexão: reenvia a fila quando volta e quando o app volta para a frente.
  window.addEventListener('online', () => { if (!document.hidden) sincronizar({ forcar: true }); });
  window.addEventListener('offline', atualizarSync);
  let diaAoAbrir = R.hojeSP();
  document.addEventListener('visibilitychange', () => {
    ligarRelogio();
    if (document.hidden) {
      // Escondido, o app fica parado: sem relógio, sem novas tentativas de envio e sem câmera.
      // Um envio que já começou termina, para não perder o que foi registrado.
      clearTimeout(retryTimer);
      fecharLeitor(null);
      return;
    }
    const hoje = R.hojeSP();
    if (estado.tela === 'hoje' && (estado.data === diaAoAbrir || R.diasEntre(estado.data, hoje) > 6)) estado.data = hoje;
    diaAoAbrir = hoje;
    sincronizar();
    if (estado.tela === 'hoje') renderHoje();   // a data pode ter mudado
    verificarRotina();
    if ('serviceWorker' in navigator) navigator.serviceWorker.getRegistration().then((r) => r && r.update()).catch(() => {});
  });
}

/* ---------- Service worker e versão ---------- */

function pedirVersao() {
  const ctrl = navigator.serviceWorker && navigator.serviceWorker.controller;
  if (ctrl) ctrl.postMessage({ tipo: 'versao' });
}

function registrarServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  // Versão nova assumiu o controle: recarrega para usar o código novo (não na primeira instalação).
  if (navigator.serviceWorker.controller) {
    let recarregando = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (recarregando || sheetAtual || !$('#resumo').hidden || estado.tela === 'checkin' || fila.length && !navigator.onLine) return;
      recarregando = true;
      location.reload();
    });
  }
  navigator.serviceWorker.addEventListener('message', (e) => {
    const m = e.data || {};
    if (m.tipo === 'versao') { const el = $('#versao'); if (el) el.textContent = `BodyEvo · ${m.versao}`; }
    if (m.tipo === 'abrir') receberPush(m.abrir, m.ref);
  });
  navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('Service worker não registrado', e));
}

/* ---------- Início ---------- */

function iniciar() {
  // Sem um listener de toque, o Safari do iPhone não aplica :active.
  document.addEventListener('touchstart', () => {}, { passive: true });
  ligarEventos();

  // A notificação do resumo abre ./?abrir=resumo#hoje
  const params = new URLSearchParams(location.search);
  const abrir = params.get('abrir');
  if (['pesagem', 'resumo'].includes(abrir)) destinoPush = abrir;
  if (abrir === 'refeicao') refeicaoPush = params.get('ref');
  if (abrir) history.replaceState(history.state, '', location.pathname + location.hash);

  if (!MODO_LOCAL) {
    sb.auth.onAuthStateChange((evento, sessao) => {
      if (sessao && sessao.user && (!usuario || usuario.id !== sessao.user.id || estado.tela === 'login')) setTimeout(() => entrar(sessao.user), 0);
      if (sessao) { semSessao = false; atualizarSync(); }
      if (evento === 'SIGNED_OUT' && usuario) { semSessao = true; atualizarSync(); }
    });
  }

  if (!usuario) {
    history.replaceState({ tela: 'login' }, '', '#login');
    mostrar('login', { animar: false });
    if (!MODO_LOCAL) retornoDoEmail().then((r) => {
      if (!r || estado.tela !== 'login') return;
      const l = estado.login;
      Object.assign(l, { modo: 'entrar', erro: '', aviso: '' });
      if (r === 'confirmado') l.aviso = 'E-mail confirmado. Entre com sua senha.';
      else l.erro = r === 'expirado' ? 'O link expirou. Entre com sua senha e peça outro e-mail.' : 'Link inválido ou já usado. Tente entrar com sua senha.';
      renderLogin();
    });
  } else {
    if (MODO_LOCAL && !cache.settings) { cache = criarSemente(usuario.id); gravarCache(); }
    migrarPlanos();
    const alvo = estadoDoHash(location.hash) || { tela: 'hoje' };
    history.replaceState({ tela: 'hoje' }, '', '#hoje');
    mostrar('hoje', { animar: false });
    if (alvo.tela !== 'hoje' && cache.settings) {
      if (ABAS.has(alvo.tela)) { history.pushState({ tela: alvo.tela }, '', '#' + alvo.tela); mostrar(alvo.tela, { animar: false }); }
      else {
        aplicarParams(alvo);
        history.pushState(alvo, '', hashDe(alvo));
        mostrar(alvo.tela, { animar: false });
      }
    }
    if (cache.settings) {
      sincronizar({ forcar: true });
      setTimeout(verificarRotina, 250);
      setTimeout(conferirPush, 3000);
    } else sincronizar({ forcar: true }).then(() => { migrarRFM(); verificarRotina(); conferirPush(); });
  }
  registrarServiceWorker();
}

iniciar();
