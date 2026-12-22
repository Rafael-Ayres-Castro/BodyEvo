/* Acesso ao banco pelas Edge Functions com a chave secreta do projeto (ignora RLS: só código do servidor). */

const URL_BASE = Deno.env.get('SUPABASE_URL');

function chaveServidor() {
  try {
    const k = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') ?? '{}').default;
    if (k) return k;
  } catch (_) { /* sem as chaves novas: usa a antiga */ }
  return Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
}
const CHAVE = chaveServidor();

/** PostgREST: devolve o JSON da resposta (ou null) e lança erro com a mensagem do banco. */
export async function rest(caminho, { method = 'GET', body, prefer } = {}) {
  const headers = { apikey: CHAVE, 'Content-Type': 'application/json' };
  // As chaves novas (sb_secret_...) não são JWT: vão só no apikey.
  if (!CHAVE.startsWith('sb_')) headers.Authorization = `Bearer ${CHAVE}`;
  if (prefer) headers.Prefer = prefer;
  const r = await fetch(`${URL_BASE}/rest/v1/${caminho}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const texto = await r.text();
  if (!r.ok) throw new Error(`${r.status} ${texto.slice(0, 300)}`);
  return texto ? JSON.parse(texto) : null;
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
