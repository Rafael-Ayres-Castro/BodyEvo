'use strict';

/* =====================================================================
   BodyEvo — regras de negócio (funções puras, sem DOM e sem rede)
   ---------------------------------------------------------------------
   Vêm da planilha referencia/AcompanhamentoPeso.xlsx. Quando a regra
   sai de uma coluna, o comentário cita a aba e a coluna.

   Datas são sempre texto 'AAAA-MM-DD' (dia civil em São Paulo). As
   contas de dias usam Date.UTC para não depender do fuso do aparelho:
   new Date('2026-10-28') seria meia-noite UTC, que em São Paulo ainda
   é o dia 27.

   cfg (parâmetros, aba Configuracao):
     { inicio, pesoInicial, pesoAlvo, ganhoMin, ganhoIdeal, ganhoMax,
       ajusteKcal, limiteDobra, saldoMin, saldoMax }
   ===================================================================== */

const FUSO = 'America/Sao_Paulo';
const DIA_MS = 86400000;

/* ---------- Datas ---------- */

function diaNum(iso) {
  const [a, m, d] = iso.split('-').map(Number);
  return Math.round(Date.UTC(a, m - 1, d) / DIA_MS);
}

function isoDeNum(n) {
  return new Date(n * DIA_MS).toISOString().slice(0, 10);
}

function somarDias(iso, n) { return isoDeNum(diaNum(iso) + n); }

function diasEntre(de, ate) { return diaNum(ate) - diaNum(de); }

/** 0 = domingo … 6 = sábado. */
function diaDaSemana(iso) { return new Date(diaNum(iso) * DIA_MS).getUTCDay(); }

const FORMATO_SP = new Intl.DateTimeFormat('en-CA', {
  timeZone: FUSO, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/** Data e hora de agora no fuso de São Paulo: { data: 'AAAA-MM-DD', hora: 'HH:MM' }. */
function agoraSP(agora = new Date()) {
  const p = {};
  FORMATO_SP.formatToParts(agora).forEach((x) => { p[x.type] = x.value; });
  return { data: `${p.year}-${p.month}-${p.day}`, hora: `${p.hour}:${p.minute}` };
}

function hojeSP(agora) { return agoraSP(agora).data; }
function horaSP(agora) { return agoraSP(agora).hora; }

/** 'HH:MM' ou 'HH:MM:SS' → minutos desde a meia-noite. */
function minutos(hora) {
  if (!hora) return null;
  const [h, m] = String(hora).split(':').map(Number);
  return h * 60 + (m || 0);
}

/* ---------- Semana do bulking ---------- */

/** Diario B: INT((data − início)/7) + 1. As semanas começam no dia de início, não na segunda. */
function semana(iso, inicio) { return Math.floor(diasEntre(inicio, iso) / 7) + 1; }

/** Semanal B e C. */
function inicioDaSemana(w, inicio) { return somarDias(inicio, (w - 1) * 7); }
function fimDaSemana(w, inicio) { return somarDias(inicio, (w - 1) * 7 + 6); }

/** O check-in semanal é no 1º dia de cada semana. */
function ehDiaDeCheckin(iso, inicio) {
  const d = diasEntre(inicio, iso);
  return d >= 0 && d % 7 === 0;
}

/* ---------- Números ---------- */

/* Variações como 74,4 − 74,3 dão 0,0999999… em ponto flutuante; a comparação com os
   limites usa o valor arredondado para não errar o status por um bit. */
function q(x) { return Math.round(x * 1e9) / 1e9; }

function media(valores) {
  const v = valores.filter((x) => x !== null && x !== undefined && !Number.isNaN(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

function numOuNulo(x) {
  if (x === null || x === undefined || x === '') return null;
  const n = typeof x === 'number' ? x : parseFloat(String(x).replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

/** Busca sem diferenciar maiúsculas e acentos. */
function normalizar(texto) {
  return String(texto || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
}

/* ---------- Status da semana (Semanal K) ---------- */

const TEXTO_STATUS = {
  adaptacao: 'Adaptação (água/glicogênio) — aguarde',
  abaixo: 'Abaixo do ritmo — some 150–200 kcal (carbo)',
  rapido: 'Rápido demais — reduza 150–200 kcal',
  no_ritmo: 'No ritmo — mantenha',
};

function statusSemana(w, ritmo, cfg) {
  let codigo;
  if (ritmo === null || ritmo === undefined) return null;   // "Semana de base"
  if (w < 3) codigo = 'adaptacao';
  else if (q(ritmo) < q(cfg.ganhoMin)) codigo = 'abaixo';
  else if (q(ritmo) > q(cfg.ganhoMax)) codigo = 'rapido';
  else codigo = 'no_ritmo';
  return { codigo, texto: TEXTO_STATUS[codigo] };
}

/* ---------- Leitura das medidas (Semanal Z) ---------- */

const TEXTO_LEITURA = {
  dobra_subindo: 'Dobra subindo rápido — atenção à gordura',
  qualidade: 'Ganho de qualidade — braço sobe, dobra controlada',
  estavel: 'Estável — continue medindo',
};

/**
 * dobra: média da dobra na semana (T); dBracoS1 (U); dDobraS1 (W); dDobraAnt (X).
 * =IF(T="","",IF(AND(X<>"",X>lim),subindo,IF(AND(U<>"",U>0,OR(W="",W<=lim)),qualidade,estável)))
 */
function leituraMedidas({ dobra, dBracoS1, dDobraS1, dDobraAnt }, cfg) {
  let codigo;
  if (dobra === null || dobra === undefined) return null;
  if (dDobraAnt !== null && dDobraAnt !== undefined && q(dDobraAnt) > q(cfg.limiteDobra)) codigo = 'dobra_subindo';
  else if (dBracoS1 !== null && dBracoS1 !== undefined && q(dBracoS1) > 0
    && (dDobraS1 === null || dDobraS1 === undefined || q(dDobraS1) <= q(cfg.limiteDobra))) codigo = 'qualidade';
  else codigo = 'estavel';
  return { codigo, texto: TEXTO_LEITURA[codigo] };
}

/* ---------- Calorias sugeridas para a próxima semana (Semanal AA) ---------- */

/**
 * =IF(AND(K="",Z=""),"", IF(J="",meta,J) + IF(OR(reduza, dobra subindo), −ajuste, IF(some, +ajuste, 0)))
 * mediaKcal: média das kcal ingeridas na semana (J) ou null; meta: meta vigente.
 */
function sugestaoKcal(status, leitura, mediaKcal, meta, cfg) {
  if (!status && !leitura) return null;
  const base = mediaKcal === null || mediaKcal === undefined ? meta : mediaKcal;
  let ajuste = 0;
  let motivo = null;
  if ((status && status.codigo === 'rapido') || (leitura && leitura.codigo === 'dobra_subindo')) {
    ajuste = -cfg.ajusteKcal;
    motivo = status && status.codigo === 'rapido' ? 'rapido' : 'dobra';
  } else if (status && status.codigo === 'abaixo') {
    ajuste = cfg.ajusteKcal;
    motivo = 'abaixo';
  }
  return { base, ajuste, motivo, valor: Math.round(base + ajuste), usouMeta: mediaKcal === null || mediaKcal === undefined };
}

/* ---------- Aba Semanal inteira ---------- */

const MEDIDAS = ['braco', 'ombros', 'peitoral', 'abdomen', 'coxa', 'gluteos', 'panturrilha', 'dobra'];

/**
 * Calcula as semanas 1..ateSemana, como a aba Semanal.
 * dados = {
 *   pesos:  { 'AAAA-MM-DD': kg },           dias sem pesagem ficam de fora
 *   kcal:   { 'AAAA-MM-DD': kcal },         ingeridas, só dias com registro
 *   gasto:  { 'AAAA-MM-DD': kcal },
 *   medidas:{ w: { braco, ombros, …, dobra } },
 *   meta:   (iso) => kcal da meta vigente nesse dia
 * }
 */
function calcularSemanas(cfg, dados, ateSemana) {
  const semanas = [];
  const pesos = dados.pesos || {};
  const kcal = dados.kcal || {};
  const gasto = dados.gasto || {};
  const medidas = dados.medidas || {};
  const meta = dados.meta || (() => null);

  for (let w = 1; w <= ateSemana; w++) {
    const ini = inicioDaSemana(w, cfg.inicio);
    const fim = fimDaSemana(w, cfg.inicio);
    const dias = Array.from({ length: 7 }, (_, i) => somarDias(ini, i));

    const pesosSemana = dias.map((d) => numOuNulo(pesos[d])).filter((x) => x !== null);
    const mediaPeso = media(pesosSemana);                                 // E
    const anterior = semanas[w - 2] || null;
    const variacao = mediaPeso !== null && anterior && anterior.media !== null
      ? mediaPeso - anterior.media : null;                                // G
    let ritmo = null;                                                     // H
    if (variacao !== null) {
      ritmo = anterior && anterior.variacao !== null ? (variacao + anterior.variacao) / 2 : variacao;
    }

    const kcalSemana = dias.map((d) => numOuNulo(kcal[d])).filter((x) => x !== null);
    const mediaKcal = media(kcalSemana);                                  // J
    const gastoSemana = dias.map((d) => numOuNulo(gasto[d])).filter((x) => x !== null);
    const saldos = dias.map((d) => {
      const k = numOuNulo(kcal[d]);
      const g = numOuNulo(gasto[d]);
      return k !== null && g !== null ? k - g : null;
    }).filter((x) => x !== null);
    const metaSemana = meta(fim);

    const m = {};
    MEDIDAS.forEach((k) => { m[k] = medidas[w] ? numOuNulo(medidas[w][k]) : null; });
    const s1 = semanas[0] ? semanas[0].medidas : (w === 1 ? m : {});
    const delta = (a, b) => (a !== null && a !== undefined && b !== null && b !== undefined ? a - b : null);
    const dBracoS1 = delta(m.braco, s1.braco);                            // U
    const dAbdomenS1 = delta(m.abdomen, s1.abdomen);                      // V
    const dDobraS1 = delta(m.dobra, s1.dobra);                            // W
    const dDobraAnt = anterior ? delta(m.dobra, anterior.medidas.dobra) : null; // X

    const status = statusSemana(w, ritmo, cfg);                           // K
    const leitura = leituraMedidas({ dobra: m.dobra, dBracoS1, dDobraS1, dDobraAnt }, cfg); // Z
    const sugestao = sugestaoKcal(status, leitura, mediaKcal, metaSemana, cfg); // AA

    semanas.push({
      n: w,
      inicio: ini,
      fim,
      diasPesados: pesosSemana.length,                                    // D
      media: mediaPeso,
      esperado: cfg.pesoInicial + cfg.ganhoIdeal * w,                     // F
      variacao,
      ritmo,
      ganhoTotal: mediaPeso === null ? null : mediaPeso - cfg.pesoInicial, // I
      mediaKcal,
      diasKcal: kcalSemana.length,                                        // S
      metaKcal: metaSemana,
      kcalVsMeta: mediaKcal === null || metaSemana === null ? null : mediaKcal - metaSemana, // Y
      status,
      medidas: m,                                                         // L–R, T
      dBracoS1,
      dAbdomenS1,
      dDobraS1,
      dDobraAnt,
      leitura,
      sugestao,
      mediaGasto: media(gastoSemana),                                     // AB
      diasGasto: gastoSemana.length,
      saldoMedio: media(saldos),                                          // AC
      diasSaldo: saldos.length,
    });
  }
  return semanas;
}

/* ---------- Peso ---------- */

/** Média dos pesos registrados nos 7 dias que terminam em iso (inclusive). */
function mediaPeso7(pesos, iso) {
  const v = [];
  for (let i = 0; i < 7; i++) {
    const p = numOuNulo(pesos[somarDias(iso, -i)]);
    if (p !== null) v.push(p);
  }
  return media(v);
}

/** Último peso registrado antes de iso (exclusive), olhando até 30 dias para trás. */
function pesoAnterior(pesos, iso) {
  for (let i = 1; i <= 30; i++) {
    const d = somarDias(iso, -i);
    const p = numOuNulo(pesos[d]);
    if (p !== null) return { data: d, peso: p };
  }
  return null;
}

/**
 * Projeção até o alvo no ritmo atual. A média da semana n fica no fim da semana n,
 * então a semana "contínua" x corresponde à data início + 7x.
 */
function projecaoAlvo(cfg, n, mediaPeso, ritmo) {
  if (mediaPeso === null || ritmo === null || ritmo === undefined || q(ritmo) <= 0) return null;
  if (mediaPeso >= cfg.pesoAlvo) return { semanas: n, x: n, data: somarDias(cfg.inicio, n * 7) };
  const faltam = (cfg.pesoAlvo - mediaPeso) / ritmo;
  const x = n + faltam;
  return { semanas: faltam, x, data: somarDias(cfg.inicio, Math.round(x * 7)) };
}

/* ---------- Alimentação ---------- */

/** Valores de um item: gramas/100 × valor por 100 g. */
function macrosDoItem(gramas, por100) {
  const r = (numOuNulo(gramas) || 0) / 100;
  return {
    kcal: r * (numOuNulo(por100.kcal_100g) || 0),
    p: r * (numOuNulo(por100.protein_100g) || 0),
    c: r * (numOuNulo(por100.carb_100g) || 0),
    g: r * (numOuNulo(por100.fat_100g) || 0),
  };
}

/** Soma de itens (meal_entries). Sem itens, tudo zero. */
function somarItens(itens) {
  const t = { kcal: 0, p: 0, c: 0, g: 0 };
  (itens || []).forEach((it) => {
    const v = macrosDoItem(it.grams, it);
    t.kcal += v.kcal; t.p += v.p; t.c += v.c; t.g += v.g;
  });
  return t;
}

/** Saldo do dia = ingeridas − gastas (Diario N). */
function saldoDia(ingeridas, gastas) {
  if (ingeridas === null || ingeridas === undefined || gastas === null || gastas === undefined) return null;
  return ingeridas - gastas;
}

function faixaSaldo(saldo, cfg) {
  if (saldo === null || saldo === undefined) return null;
  if (saldo < 0) return 'deficit';
  if (saldo < cfg.saldoMin) return 'abaixo';
  if (saldo > cfg.saldoMax) return 'acima';
  return 'faixa';
}

function kcalDosMacros(p, c, g) { return 4 * (p || 0) + 4 * (c || 0) + 9 * (g || 0); }

/**
 * Status de um macro no dia.
 *   min   → ok se valor ≥ meta
 *   range → ok se mínimo ≤ valor ≤ máximo
 *   max   → ok se valor ≤ máximo
 * falta: quanto falta até a meta (≥ 0). excesso: quanto passou do limite (≥ 0).
 */
function statusMacro(meta, valor) {
  const alvo = numOuNulo(meta.target_g) || 0;
  const lo = numOuNulo(meta.low_g);
  const hi = numOuNulo(meta.high_g);
  let ok;
  let excesso = 0;
  if (meta.rule === 'range') {
    ok = (lo === null || valor >= lo) && (hi === null || valor <= hi);
    if (hi !== null && valor > hi) excesso = valor - hi;
  } else if (meta.rule === 'max') {
    const lim = hi === null ? alvo : hi;
    ok = valor <= lim;
    if (valor > lim) excesso = valor - lim;
  } else {
    ok = valor >= alvo;
  }
  return { ok, falta: Math.max(0, alvo - valor), excesso };
}

/** Novo alimento: confere 4P + 4C + 9G contra as kcal do rótulo. */
function conferirRotulo(kcal, p, c, g, tolerancia = 0.08) {
  const calc = kcalDosMacros(p, c, g);
  const diff = kcal > 0 ? Math.abs(calc - kcal) / kcal : 1;
  return { calc, diff, ok: kcal > 0 && diff <= tolerancia };
}

/** Rótulo "por porção" → valores por 100 g. */
function paraCem(valores, porcaoG) {
  const k = porcaoG > 0 ? 100 / porcaoG : 1;
  const r = {};
  Object.keys(valores).forEach((key) => {
    const v = numOuNulo(valores[key]);
    r[key] = v === null ? null : v * k;
  });
  return r;
}

/** Carboidrato que fecha a meta de kcal mantendo proteína e gordura. */
function carboParaFechar(metaKcal, p, g) {
  return Math.max(0, Math.round((metaKcal - 4 * (p || 0) - 9 * (g || 0)) / 4));
}

/** Meta de kcal vigente numa data: a última com effective_from ≤ data. */
function metaVigente(metas, iso) {
  let melhor = null;
  (metas || []).forEach((m) => {
    if (m.effective_from <= iso && (!melhor || m.effective_from > melhor.effective_from)) melhor = m;
  });
  return melhor;
}

/* ---------- Resumo do dia ---------- */

/** "Na meta" se ficar a até 5% da meta de kcal. */
function varianteDoDia(ingeridas, meta, tolerancia = 0.05) {
  if (!meta) return 'na_meta';
  if (Math.abs(ingeridas - meta) <= meta * tolerancia) return 'na_meta';
  return ingeridas < meta ? 'abaixo' : 'acima';
}

/**
 * Qual macro explica a maior parte da diferença de kcal em relação às metas.
 * sentido: 'abaixo' procura o que faltou; 'acima' o que passou.
 */
function macroQueMaisPesou(totais, metas, sentido) {
  const fatores = { protein: 4, carb: 4, fat: 9 };
  const valores = { protein: totais.p, carb: totais.c, fat: totais.g };
  let melhor = null;
  let maior = 0;
  Object.keys(fatores).forEach((k) => {
    const meta = metas[k];
    if (!meta) return;
    const diff = (valores[k] - (numOuNulo(meta.target_g) || 0)) * fatores[k];
    const peso = sentido === 'abaixo' ? -diff : diff;
    if (peso > maior) { maior = peso; melhor = k; }
  });
  return melhor;
}

/** Dias seguidos com registro até hoje (se hoje ainda não tem, conta a partir de ontem). */
function diasSeguidos(datas, hoje) {
  const set = datas instanceof Set ? datas : new Set(datas);
  let d = set.has(hoje) ? hoje : somarDias(hoje, -1);
  let n = 0;
  while (set.has(d)) { n++; d = somarDias(d, -1); }
  return n;
}

/* ---------- Resultado de um plano ----------
   Não vem da planilha (ela não tem planos): é o fechamento de um período com início e fim. */

/**
 * Resumo de um plano no período [ini, fim] (fim = o último dia que já passou).
 * dados = {
 *   ini, fim, fimPlanejado,                 'AAAA-MM-DD'
 *   pesos, kcal, gasto: { iso: número },    como em calcularSemanas
 *   macros: { iso: { p, c, g } },           totais do dia (só dias com registro)
 *   metaKcal: (iso) => kcal,                meta vigente no dia
 *   metas: { protein: { target_g } },       metas de macros do plano
 *   checkins: [{ date, medidas: { braco, …, dobra } }],
 *   objetivo: { pesoInicial, pesoAlvo, ganhoMin, ganhoIdeal, ganhoMax },
 * }
 * Peso: média dos 7 primeiros dias contra a dos 7 últimos (só com 14 dias ou mais dá ritmo).
 */
function resumoPlano(dados) {
  const { ini, fim } = dados;
  const pesos = dados.pesos || {};
  const kcal = dados.kcal || {};
  const gasto = dados.gasto || {};
  const macros = dados.macros || {};
  const obj = dados.objetivo || {};
  const metaKcal = dados.metaKcal || (() => null);
  const nDias = Math.max(0, diasEntre(ini, fim) + 1);
  const dias = Array.from({ length: nDias }, (_, i) => somarDias(ini, i));
  const nPlanejados = dados.fimPlanejado ? diasEntre(ini, dados.fimPlanejado) + 1 : nDias;

  const mediaEm = (lista) => media(lista.map((d) => numOuNulo(pesos[d])).filter((x) => x !== null));
  const pesoIni = mediaEm(dias.slice(0, 7));
  const pesoFim = mediaEm(dias.slice(-7));
  const variacao = pesoIni !== null && pesoFim !== null && nDias >= 8 ? pesoFim - pesoIni : null;
  const ritmo = variacao !== null && nDias >= 14 ? variacao / ((nDias - 7) / 7) : null;
  let ritmoStatus = null;
  if (ritmo !== null && obj.ganhoMin !== undefined && obj.ganhoMax !== undefined) {
    ritmoStatus = q(ritmo) < q(obj.ganhoMin) ? 'abaixo' : (q(ritmo) > q(obj.ganhoMax) ? 'rapido' : 'no_ritmo');
  }
  const pesoAtual = pesoFim;
  const alvo = numOuNulo(obj.pesoAlvo);
  const faltaAlvo = alvo !== null && pesoAtual !== null ? alvo - pesoAtual : null;

  const comKcal = dias.filter((d) => numOuNulo(kcal[d]) !== null);
  const mediaKcal = media(comKcal.map((d) => kcal[d]));
  const mediaMeta = media(dias.map((d) => numOuNulo(metaKcal(d))).filter((x) => x !== null));
  const diasNaMeta = comKcal.filter((d) => varianteDoDia(kcal[d], metaKcal(d)) === 'na_meta').length;
  const comGasto = dias.filter((d) => numOuNulo(gasto[d]) !== null);
  const saldos = dias.map((d) => saldoDia(numOuNulo(kcal[d]), numOuNulo(gasto[d]))).filter((x) => x !== null);

  const comMacros = dias.filter((d) => macros[d]);
  const mediaMacro = (k) => media(comMacros.map((d) => macros[d][k] || 0));
  const metaP = dados.metas && dados.metas.protein ? numOuNulo(dados.metas.protein.target_g) : null;
  const diasProteina = metaP === null ? null : comMacros.filter((d) => (macros[d].p || 0) >= metaP).length;

  // Medidas: primeiro e último check-in dentro do período.
  const cks = (dados.checkins || []).filter((c) => c.date >= ini && c.date <= fim).sort((a, b) => a.date.localeCompare(b.date));
  let medidas = null;
  if (cks.length) {
    const a = cks[0].medidas || {};
    const b = cks[cks.length - 1].medidas || {};
    medidas = { checkins: cks.length, de: cks[0].date, ate: cks[cks.length - 1].date, inicio: {}, fim: {}, delta: {} };
    MEDIDAS.forEach((k) => {
      const x = numOuNulo(a[k]);
      const y = numOuNulo(b[k]);
      medidas.inicio[k] = x;
      medidas.fim[k] = y;
      medidas.delta[k] = cks.length > 1 && x !== null && y !== null ? y - x : null;
    });
  }

  // Semanas do plano (contadas do início dele).
  const semanasPlano = [];
  for (let k = 0; k * 7 < nDias; k++) {
    const sd = dias.slice(k * 7, k * 7 + 7);
    const ks = sd.map((d) => numOuNulo(kcal[d])).filter((x) => x !== null);
    semanasPlano.push({ n: k + 1, inicio: sd[0], fim: sd[sd.length - 1], dias: sd.length, media: mediaEm(sd), mediaKcal: media(ks), diasKcal: ks.length });
  }

  return {
    dias: nDias,
    diasPlanejados: nPlanejados,
    pesoIni, pesoFim, variacao, ritmo, ritmoStatus,
    pesoInicialPlano: numOuNulo(obj.pesoInicial),
    alvo, faltaAlvo, alcancouAlvo: faltaAlvo !== null && q(faltaAlvo) <= 0,
    pesagens: dias.filter((d) => numOuNulo(pesos[d]) !== null).length,
    diasKcal: comKcal.length,
    mediaKcal, mediaMeta, diasNaMeta,
    mediaGasto: media(comGasto.map((d) => gasto[d])),
    saldoMedio: media(saldos),
    macros: comMacros.length ? { p: mediaMacro('p'), c: mediaMacro('c'), g: mediaMacro('g') } : null,
    diasProteina,
    medidas,
    semanas: semanasPlano,
  };
}

// Fluxos do app, independentes das fórmulas da planilha.
function rotinaDia(data, hora, visto, log, pedido) {
  if (pedido === 'pesagem' || pedido === 'resumo') return pedido;
  if (hora >= '22:00') return visto.resumo !== data && !log?.closed_at ? 'resumo' : null;
  if (hora >= '07:00' && visto.pesagem !== data && log?.weight_kg == null) return 'pesagem';
  return null;
}

/* ---------- Registro por foto: o pedido e a resposta da IA ---------- */

const MARCA_PROMPT = 'PEDIDO DO BODYEVO';

/** O texto que vai para a IA junto com a foto. O exemplo tem de passar em lerRespostaFoto (há teste). */
function promptFoto(refeicao) {
  const nome = JSON.stringify(String(refeicao || 'Refeição'));
  return `${MARCA_PROMPT}
Olhe a foto que enviei e estime o que há para comer e beber nela. Refeição: ${nome}.

Um aplicativo vai ler a sua resposta, então ela precisa ter sempre o mesmo formato: um único bloco de código JSON, sem nenhum texto antes ou depois, sem tabela, sem comentários e sem perguntas.

Siga este modelo, trocando só os valores e repetindo o item para cada alimento:

\`\`\`json
{
  "refeicao": ${nome},
  "alimentos": [
    {
      "nome": "Arroz branco cozido",
      "quantidade_g": 150,
      "calorias": 195,
      "proteinas_g": 3.8,
      "carboidratos_g": 42.3,
      "gorduras_g": 0.4
    }
  ]
}
\`\`\`

Regras:
1. Use exatamente esses nomes de campo, em português, sem acento. Não crie, traduza, agrupe nem remova campos.
2. Os seis campos são obrigatórios em todos os itens. Se não tiver certeza, dê a sua melhor estimativa. Nunca use null, texto ou faixa como "100-150".
3. Só números, com ponto decimal e sem unidade: 150, e não "150 g".
4. "quantidade_g" é o peso em gramas do que aparece na foto, já pronto (para líquidos, use ml como g).
5. Calorias e macros são da quantidade estimada, não de 100 g. As calorias devem ficar perto de 4 x proteínas + 4 x carboidratos + 9 x gorduras.
6. Um item por alimento: separe arroz, feijão e carne. Inclua óleo, molhos e bebidas com calorias. Não inclua uma linha de total.
7. Se não houver comida na foto, responda só {"erro": "o motivo"}.`;
}

/** "150", "150 g", "cerca de 150 g (1 concha)", "100-150", "1.250,5" ou 150 → número; sem número, null. */
function numeroDaResposta(x) {
  if (typeof x === 'number') return Number.isFinite(x) ? x : null;
  if (typeof x !== 'string') return null;
  const ler = (s) => {
    let t = s;
    if (t.includes(',')) t = t.replace(/\./g, '').replace(',', '.');
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  };
  const t = x.replace(/\*/g, '').replace(/\([^)]*\)/g, ' ').trim();
  const N = '\\d[\\d.,]*';
  const U = '\\s*(?:g|gr|gramas?|ml|kcal|cal|calorias)?';
  const antes = '^(?:[~≈±]|aprox(?:\\.|imadamente)?|cerca de|por volta de)?\\s*';
  const faixa = t.match(new RegExp(`${antes}(${N})${U}\\s*(?:-|–|—|a|até)\\s*(${N})${U}\\.?$`, 'i'));
  if (faixa) {
    const a = ler(faixa[1]); const b = ler(faixa[2]);
    return a === null || b === null ? null : (a + b) / 2;
  }
  const um = t.match(new RegExp(`${antes}(-?${N})${U}\\.?$`, 'i'));
  return um ? ler(um[1]) : null;
}

/** Blocos { … } ou [ … ] completos do texto, em ordem (ignora chaves dentro de aspas). */
function blocosJSON(texto) {
  const blocos = [];
  let aberto = false;
  for (let ini = 0; ini < texto.length; ini++) {
    if (texto[ini] !== '{' && texto[ini] !== '[') continue;
    let nivel = 0; let aspas = false; let fim = -1;
    for (let i = ini; i < texto.length && fim < 0; i++) {
      const c = texto[i];
      if (aspas) { if (c === '\\') i++; else if (c === '"') aspas = false; continue; }
      if (c === '"') aspas = true;
      else if (c === '{' || c === '[') nivel++;
      else if ((c === '}' || c === ']') && --nivel === 0) fim = i;
    }
    if (fim < 0) { aberto = true; break; }
    blocos.push(texto.slice(ini, fim + 1));
    ini = fim;
  }
  return { blocos, aberto };
}

const CAMPOS_FOTO = [
  { k: 'grams', nomes: ['quantidade', 'gramas', 'peso', 'porcao', 'qtd', 'qtde', 'quantity', 'weight', 'grams', 'amount', 'portion', 'serving'], falta: 'a quantidade em gramas (quantidade_g)' },
  { k: 'kcal', nomes: ['calorias', 'kcal', 'caloria', 'energia', 'valor energetico', 'calories', 'energy'], falta: 'as calorias (calorias)' },
  { k: 'p', nomes: ['proteinas', 'proteina', 'prot', 'protein', 'proteins', 'p'], falta: 'as proteínas (proteinas_g)' },
  { k: 'c', nomes: ['carboidratos', 'carboidrato', 'carbo', 'carbos', 'carb', 'carbs', 'carbohydrates', 'carbohydrate', 'c'], falta: 'os carboidratos (carboidratos_g)' },
  { k: 'g', nomes: ['gorduras', 'gordura', 'gorduras totais', 'gordura total', 'gord', 'lipidios', 'fat', 'fats', 'g'], falta: 'as gorduras (gorduras_g)' },
];
const NOMES_ALIMENTO = ['nome', 'alimento', 'item', 'descricao', 'name', 'food'];
const NOMES_LISTA = ['alimentos', 'itens', 'items', 'foods', 'ingredientes', 'componentes', 'refeicao', 'meal'];
const objetoSimples = (x) => !!x && typeof x === 'object' && !Array.isArray(x);

/** "Proteínas (g)", "proteinas_g" e "proteinG" → "proteinas": o campo sem acento e sem unidade. */
function nomeDoCampo(chave) {
  const t = String(chave).replace(/\*/g, '').replace(/([a-z])([A-Z])/g, '$1 $2').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z]+/g, ' ').trim();
  const curto = t.replace(/ (?:em )?(?:g|gr|gramas|grams|ml|kcal|estimadas?|estimados?|aprox)(?= |$)/g, '').trim();
  return curto || t;
}

/** Campos de um alimento pelo nome padronizado; grupos como "macros": { … } entram no mesmo nível. */
function camposDoItem(a) {
  const campos = {};
  Object.entries(a).forEach(([k, v]) => {
    if (objetoSimples(v)) Object.entries(camposDoItem(v)).forEach(([kk, vv]) => { if (!(kk in campos)) campos[kk] = vv; });
    else if (v !== undefined && v !== null && v !== '') campos[nomeDoCampo(k)] = { v, k };
  });
  return campos;
}

/** A lista de alimentos dentro da resposta, mesmo com outro nome ou dentro de outro objeto. */
function acharAlimentos(o, nivel = 0) {
  if (Array.isArray(o)) return o;
  if (!objetoSimples(o) || nivel > 3) return null;
  const entradas = Object.entries(o);
  for (const nome of NOMES_LISTA) {
    const e = entradas.find(([k]) => nomeDoCampo(k) === nome);
    const lista = e && (Array.isArray(e[1]) || objetoSimples(e[1])) ? acharAlimentos(e[1], nivel + 1) : null;
    if (lista) return lista;
  }
  for (const [, v] of entradas) {
    const lista = Array.isArray(v) ? (v.some(objetoSimples) ? v : null) : acharAlimentos(v, nivel + 1);
    if (lista) return lista;
  }
  return null;
}

/** Tabela da resposta (com | ou com tabulação, como sai ao copiar do ChatGPT) → lista de alimentos. */
function alimentosDaTabela(texto) {
  const linhas = texto.split(/\r?\n/).map((l) => (l.includes('|') ? l.trim().replace(/^\||\|$/g, '').split('|') : l.split('\t')).map((c) => c.replace(/\*/g, '').trim()));
  const ini = linhas.findIndex((l) => {
    const n = l.map(nomeDoCampo);
    return n.some((x) => NOMES_ALIMENTO.includes(x)) && CAMPOS_FOTO.filter((c) => n.some((x) => c.nomes.includes(x))).length >= 3;
  });
  if (ini < 0) return null;
  const lista = [];
  for (const l of linhas.slice(ini + 1)) {
    if (l.every((c) => /^[\s:-]*$/.test(c))) { if (l.length > 1) continue; break; }
    if (l.length !== linhas[ini].length) break;
    lista.push(Object.fromEntries(linhas[ini].map((k, i) => [k, l[i]])));
  }
  return lista.length ? lista : null;
}

/**
 * Lê a resposta da IA (formato de promptFoto) e valida antes de qualquer gravação. O padrão é o do
 * prompt; o que as IAs costumam trocar (nome dos campos, unidade no número, tabela) também é entendido.
 * Devolve { itens, avisos } prontos para meal_entries (valores por 100 g) ou { erro } com o que corrigir.
 */
function lerRespostaFoto(texto) {
  const t = String(texto || '').replace(/[\u201C\u201D]/g, '"').replace(/[\u00A0\u202F]/g, ' ').replace(/[\u200B\uFEFF]/g, '').trim();
  if (!t) return { erro: 'Não há nada copiado. Copie a resposta da IA e toque em Colar resposta.' };
  if (t.includes(MARCA_PROMPT) || /Responda somente com um JSON/i.test(t)) return { erro: 'Isso é o próprio prompt. Envie-o com a foto para a IA e copie a resposta dela.' };
  const { blocos, aberto } = blocosJSON(t);
  const objetos = [];
  blocos.forEach((b) => { try { objetos.push(JSON.parse(b.replace(/,(\s*[}\]])/g, '$1'))); } catch (e) { /* não é JSON */ } });
  const falha = objetos.find((o) => objetoSimples(o) && typeof o.erro === 'string' && o.erro.trim());
  let lista = null;
  for (const o of objetos) {
    const l = acharAlimentos(o);
    if (l && (!lista || l.length > lista.length)) lista = l;
  }
  // Alimentos soltos, um { … } por linha, sem a lista em volta.
  if (!lista) {
    const soltos = objetos.filter((o) => objetoSimples(o) && NOMES_ALIMENTO.some((n) => n in camposDoItem(o)));
    if (soltos.length) lista = soltos;
  }
  if (!lista) lista = alimentosDaTabela(t);
  if (!lista) {
    if (falha) return { erro: `A IA não conseguiu analisar a foto: ${falha.erro.trim().slice(0, 140)}` };
    if (objetos.length) return { erro: 'A resposta não traz a lista "alimentos". Use o prompt do app para a IA seguir o formato.' };
    if (aberto) return { erro: 'A resposta veio cortada. Copie o JSON inteiro, até a última chave.' };
    if (blocos.length) return { erro: 'O JSON da resposta tem um erro de formato. Peça à IA para enviar de novo, só com o JSON.' };
    return { erro: 'Não achei o JSON na resposta. Confira se a foto foi junto e peça à IA para responder só com o JSON do prompt.' };
  }
  lista = lista.filter((a) => !objetoSimples(a) || !NOMES_ALIMENTO.some((n) => /^(sub)?tota(l|is)\b/i.test(String((camposDoItem(a)[n] || {}).v || '').trim())));
  if (!lista.length) return { erro: 'A lista de alimentos veio vazia. Tente outra foto ou peça uma nova análise.' };
  if (lista.length > 40) return { erro: 'A resposta tem alimentos demais (o limite é 40). Confira se ela é de uma refeição só.' };

  const itens = []; const avisos = [];
  for (let i = 0; i < lista.length; i++) {
    const a = lista[i];
    if (!objetoSimples(a)) return { erro: `O item ${i + 1} da lista não é um alimento.` };
    const campos = camposDoItem(a);
    const chaveNome = NOMES_ALIMENTO.find((n) => campos[n] && typeof campos[n].v === 'string' && campos[n].v.trim());
    const nome = chaveNome ? campos[chaveNome].v.trim().replace(/\s+/g, ' ').slice(0, 100) : '';
    if (!nome) return { erro: `O item ${i + 1} está sem nome.` };
    const v = {};
    for (const campo of CAMPOS_FOTO) {
      const achado = campo.nomes.map((n) => campos[n]).find(Boolean);
      if (!achado) return { erro: `${nome}: falta informar ${campo.falta}.` };
      v[campo.k] = numeroDaResposta(achado.v);
      if (v[campo.k] === null) return { erro: `${nome}: "${achado.k}" precisa ser um número.` };
      if (v[campo.k] < 0) return { erro: `${nome}: "${achado.k}" não pode ser negativo.` };
    }
    if (!(v.grams > 0) || v.grams > 5000) return { erro: `${nome}: a quantidade precisa ficar entre 1 e 5.000 g.` };
    if (v.kcal > v.grams * 9.5 + 5) return { erro: `${nome}: ${Math.round(v.kcal)} kcal não cabem em ${Math.round(v.grams)} g. Peça à IA para conferir.` };
    if (v.p + v.c + v.g > v.grams * 1.05 + 1) return { erro: `${nome}: os macros somam mais do que o peso do alimento. Peça à IA para conferir.` };
    const dosMacros = 4 * v.p + 4 * v.c + 9 * v.g;
    if (Math.abs(dosMacros - v.kcal) > Math.max(60, v.kcal * 0.35)) avisos.push(nome);
    const cem = paraCem({ kcal_100g: v.kcal, protein_100g: v.p, carb_100g: v.c, fat_100g: v.g }, v.grams);
    Object.keys(cem).forEach((k) => { cem[k] = Math.round(cem[k] * 1000) / 1000; });
    itens.push({ nome, grams: Math.round(v.grams * 10) / 10, ...cem });
  }
  return { itens, avisos };
}

/* ---------- Gráficos ---------- */

/** Escala do eixo: domínio com folga e marcas em passos de 1, 2, 2,5 ou 5 × 10^k. */
function escalaBonita(min, max, alvo = 3) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { y0: 0, y1: 1, marcas: [], casas: 0 };
  let faixa = max - min;
  if (faixa < 1e-9) { faixa = Math.max(1, Math.abs(max) * 0.02); min -= faixa / 2; max += faixa / 2; }
  const bruto = faixa / alvo;
  const pot = 10 ** Math.floor(Math.log10(bruto));
  const passo = [1, 2, 2.5, 5, 10].map((m) => m * pot).find((p) => p >= bruto - 1e-12);
  const y0 = min - faixa * 0.06; const y1 = max + faixa * 0.06;
  const marcas = [];
  for (let k = Math.ceil(y0 / passo - 1e-9); k * passo <= y1 + 1e-9; k++) marcas.push(Number((k * passo).toFixed(6)));
  const casas = [0, 1, 2].find((c) => Math.abs(passo * 10 ** c - Math.round(passo * 10 ** c)) < 1e-9);
  return { y0, y1, marcas, casas: casas === undefined ? 2 : casas };
}

/** Médias em blocos de `passo` valores, contados do fim (o mais recente fica inteiro); blocos vazios saem. */
function agruparSerie(valores, passo) {
  const blocos = [];
  for (let ate = valores.length - 1; ate >= 0; ate -= passo) {
    const de = Math.max(0, ate - passo + 1);
    const m = media(valores.slice(de, ate + 1));
    if (m !== null) blocos.unshift({ de, ate, media: m });
  }
  return blocos;
}

/** Índice do valor mais perto de x (lista em ordem crescente). */
function maisPerto(xs, x) {
  let m = 0;
  xs.forEach((v, i) => { if (Math.abs(v - x) < Math.abs(xs[m] - x)) m = i; });
  return m;
}

/* ---------- Linha do tempo das refeições ---------- */

/** 805 → '13:25' */
function horaDeMinutos(min) {
  const m = Math.max(0, Math.min(1439, Math.round(min)));
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

const arredondarMinutos = (min, passo) => Math.round(min / passo) * passo;

/**
 * Junta refeições que não cabem separadas: a que começa a menos de `perto` minutos da primeira
 * do grupo entra nele. Recebe e devolve em ordem de horário: [{ min, itens }].
 */
function agruparPorHorario(lista, perto) {
  const grupos = [];
  [...lista].sort((a, b) => a.min - b.min).forEach((r) => {
    const g = grupos[grupos.length - 1];
    if (g && r.min - g.min < perto) g.itens.push(r); else grupos.push({ min: r.min, itens: [r] });
  });
  return grupos;
}

/** Trecho do dia a mostrar, em horas cheias: das refeições (e de agora), com folga; no mínimo 6 h. */
function faixaDoDia(minutos, agora = null) {
  const m = agora === null ? minutos : [...minutos, agora];
  if (!m.length) return { ini: 7 * 60, fim: 13 * 60 };
  let ini = Math.max(0, Math.floor((Math.min(...m) - 20) / 60) * 60);
  let fim = Math.min(24 * 60, Math.ceil((Math.max(...m) + 60) / 60) * 60);
  if (fim - ini < 360) { fim = Math.min(24 * 60, ini + 360); ini = Math.max(0, fim - 360); }
  return { ini, fim };
}

// RFM para adultos (Woolcott e Bergman, 2018, PMID 30030479).
function gorduraRFM(altura, cintura, sexo) {
  if (!(altura >= 100 && altura <= 250 && cintura >= 35 && cintura <= 250) ||
      !['M', 'F'].includes(sexo)) return null;
  const valor = (sexo === 'F' ? 76 : 64) - 20 * altura / cintura;
  return valor > 0 && valor < 100 ? valor : null;
}

function pratoPorCem(prato) {
  const numero = (x) => /^\d{1,5}([.,]\d{1,3})?$/.test(String(x)) ? numOuNulo(x) : null;
  const grams = numero(prato.gramas);
  const kcal = numero(prato.kcal);
  if (!grams || grams > 10000 || !kcal || kcal > 30000) return null;
  const valores = { kcal_100g: kcal };
  for (const [k, col] of [['proteina', 'protein'], ['carboidrato', 'carb'], ['gordura', 'fat']]) {
    const v = prato[k];
    const n = numero(v);
    if (v != null && v !== '' && (n === null || n > grams)) return null;
    valores[col + '_100g'] = n;
  }
  return { grams, ...paraCem(valores, grams) };
}

const REGRAS = {
  rotinaDia, gorduraRFM, pratoPorCem, promptFoto, lerRespostaFoto,
  escalaBonita, agruparSerie, maisPerto,
  horaDeMinutos, arredondarMinutos, agruparPorHorario, faixaDoDia,
  FUSO, diaNum, isoDeNum, somarDias, diasEntre, diaDaSemana, agoraSP, hojeSP, horaSP, minutos,
  semana, inicioDaSemana, fimDaSemana, ehDiaDeCheckin,
  media, numOuNulo, normalizar,
  TEXTO_STATUS, TEXTO_LEITURA, MEDIDAS,
  statusSemana, leituraMedidas, sugestaoKcal, calcularSemanas,
  mediaPeso7, pesoAnterior, projecaoAlvo,
  macrosDoItem, somarItens, saldoDia, faixaSaldo, kcalDosMacros, statusMacro,
  conferirRotulo, paraCem, carboParaFechar, metaVigente,
  varianteDoDia, macroQueMaisPesou, diasSeguidos, resumoPlano,
};

if (typeof window !== 'undefined') window.REGRAS = REGRAS;
if (typeof module !== 'undefined') module.exports = REGRAS;
