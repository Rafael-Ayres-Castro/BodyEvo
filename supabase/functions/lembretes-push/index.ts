// BodyEvo: envia as notificações (peso, calorias do dia, refeições do plano e teste).
// Chamada pelo Supabase Cron (bodyevo_disparar_push, supabase/004_push.sql) com os ids já separados
// em notifications_sent. Marca a entrega antes de enviar, para duas chamadas não duplicarem o aviso.
// Sem verificação de JWT: só age sobre linhas que o banco separou há pouco e ainda não entregues.

import { rest, UUID } from './servidor.js';
import { enviarPush } from './webpush.js';

const CONTATO = 'https://rafael-ayres-castro.github.io/BodyEvo/';
const VALIDADE = 3 * 3600; // celular sem internet: depois disso o lembrete perde o sentido

let chaves: { publicKey: string; privateJwk: JsonWebKey } | null = null;
async function chavesVapid() {
  if (!chaves) chaves = JSON.parse(await rest('rpc/bodyevo_vapid', { method: 'POST', body: {} }));
  if (!chaves) throw new Error('Sem chaves VAPID no Vault');
  return chaves;
}

async function processar(id: string) {
  const vapid = await chavesVapid();
  const desde = new Date(Date.now() - 15 * 60_000).toISOString();
  const [aviso] = await rest(`notifications_sent?id=eq.${id}&entregue_em=is.null&mensagem=not.is.null&sent_at=gt.${desde}`, {
    method: 'PATCH', body: { entregue_em: new Date().toISOString() }, prefer: 'return=representation',
  });
  if (!aviso) return { id, resultado: 'ja-entregue' };

  const inscricoes = await rest(`push_subscriptions?user_id=eq.${aviso.user_id}&select=id,endpoint,p256dh,auth`);
  const envios = await Promise.all(inscricoes.map(async (i: { id: string }) => {
    try {
      const r = await enviarPush(i, aviso.mensagem, vapid, { contato: CONTATO, ttl: VALIDADE });
      // Inscrição que não existe mais (app removido, permissão retirada): sai da lista.
      if (r.status === 404 || r.status === 410) await rest(`push_subscriptions?id=eq.${i.id}`, { method: 'DELETE' });
      return r.status < 300 ? r.status : `${r.status} ${r.texto}`;
    } catch (e) {
      return String((e as Error).message || e);
    }
  }));
  await rest(`notifications_sent?id=eq.${id}`, { method: 'PATCH', body: { resultado: envios } });
  return { id, tipo: aviso.kind.split(':')[0], envios };
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('ok');
  let ids: string[] = [];
  try {
    ids = ((await req.json()).ids || []).filter((x: string) => UUID.test(x)).slice(0, 50);
  } catch (_) { /* corpo inválido */ }
  if (!ids.length) return Response.json({ resultados: [] });
  const resultados = await Promise.all(ids.map((id) => processar(id).catch((e) => ({ id, erro: String(e.message || e) }))));
  console.log(JSON.stringify(resultados));
  return Response.json({ resultados: resultados.length });
});
