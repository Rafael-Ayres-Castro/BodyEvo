-- BodyEvo: notificações push (Web Push) enviadas só pelo Supabase.
-- Já aplicado no projeto pelo conector. Pode rodar de novo sem problema.
--
-- Como funciona (o mesmo desenho do FastRep)
--   A cada minuto o Supabase Cron chama bodyevo_disparar_push(). Ela calcula, no fuso de cada
--   usuário, os lembretes do dia (bodyevo_lembretes_do_dia), separa em notifications_sent os que
--   venceram e chama a Edge Function lembretes-push com os ids. A função marca a entrega e envia
--   a todos os aparelhos da conta (push_subscriptions).
--   Os horários são lidos na hora: mudou meal_types.default_time ou settings, mudou o lembrete.
--   Não duplica: a chave (user_id, kind, date) é única, e o kind da refeição leva o horário
--   (mudar o jantar para mais tarde volta a avisar, no horário novo).
--   As chaves VAPID ficam no Vault (segredo 'bodyevo_vapid'), criadas à parte.

create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

-- ---------- Colunas novas ----------
alter table public.settings add column if not exists timezone text not null default 'America/Sao_Paulo';
alter table public.settings add column if not exists remind_meals boolean not null default true;
alter table public.settings alter column weigh_reminder_time set default '08:00';
alter table public.settings alter column summary_time set default '22:00';

-- notifications_sent passa a guardar a mensagem e o resultado da entrega.
alter table public.notifications_sent add column if not exists id uuid not null default gen_random_uuid();
alter table public.notifications_sent add column if not exists mensagem jsonb;
alter table public.notifications_sent add column if not exists entregue_em timestamptz;
alter table public.notifications_sent add column if not exists resultado jsonb;
create unique index if not exists notifications_sent_id on public.notifications_sent (id);
create index if not exists notifications_sent_pendentes on public.notifications_sent (sent_at) where entregue_em is null;

-- ---------- Lembretes de um dia ----------
-- alterado: quando o horário foi definido. Um horário posto no passado não avisa na mesma hora.
create or replace function public.bodyevo_lembretes_do_dia(p_user uuid, p_dia date)
returns table (kind text, hora time, alterado timestamptz, mensagem jsonb)
language sql stable security definer set search_path = '' as $$
  with s as (select * from public.settings where user_id = p_user),
  dia as (select * from public.daily_logs where user_id = p_user and date = p_dia),
  checkin as (
    select s.remind_checkin and p_dia >= s.start_date and extract(isodow from p_dia) = 1
      and not exists (select 1 from public.weekly_checkins c
                      where c.user_id = p_user and c.date between p_dia - 3 and p_dia) as hoje
    from s
  ),
  plano as (
    select d.* from public.diets d
    where d.user_id = p_user and d.started_on <= p_dia and d.ends_on >= p_dia
      and not (d.closed_at is not null and d.ends_on <= p_dia)
    order by d.started_on desc limit 1
  ),
  refeicoes as (
    select m.id, m.name, m.default_time, m.updated_at, itens.nomes, itens.kcal
    from plano p
    cross join lateral jsonb_array_elements(p.meals) r
    join public.meal_types m on m.user_id = p_user and m.id::text = r ->> 'meal_type_id'
    left join lateral (
      select string_agg(split_part(coalesce(f.name, i ->> 'food_name'), ',', 1), ', ' order by n) as nomes,
             sum((i ->> 'grams')::numeric * f.kcal_100g / 100) as kcal
      from jsonb_array_elements(case when jsonb_typeof(r -> 'items') = 'array' then r -> 'items' else '[]'::jsonb end)
           with ordinality as x(i, n)
      left join public.foods f on f.user_id = p_user and f.id::text = i ->> 'food_id'
    ) itens on true
    where m.default_time is not null
      -- Refeição já registrada não precisa de lembrete.
      and not exists (select 1 from public.meal_entries e
                      where e.user_id = p_user and e.date = p_dia and e.meal_type_id = m.id)
  )
  -- Peso (na segunda, junto com o check-in)
  select 'pesagem', s.weigh_reminder_time, s.updated_at,
    case when checkin.hoje
      then jsonb_build_object('title', 'Pesagem e check-in',
        'body', 'Peso em jejum, medidas com a fita e a dobra abdominal.',
        'tag', 'pesagem', 'abrir', 'pesagem', 'url', './?abrir=pesagem#hoje')
      else jsonb_build_object('title', 'Hora de se pesar',
        'body', 'Em jejum, depois do banheiro. Toque para registrar o peso.',
        'tag', 'pesagem', 'abrir', 'pesagem', 'url', './?abrir=pesagem#hoje')
    end
  from s cross join checkin
  where checkin.hoje or (s.remind_weigh and not exists (select 1 from dia where weight_kg is not null))
  union all
  -- Calorias do dia
  select 'resumo', s.summary_time, s.updated_at,
    jsonb_build_object('title', 'Registre as calorias de hoje',
      'body', case when total.kcal > 0
        then replace(to_char(round(total.kcal), 'FM999G999'), ',', '.') || ' kcal registradas até agora. Falta alguma refeição?'
        else 'Nenhuma refeição registrada hoje. Toque para registrar.' end,
      'tag', 'resumo', 'abrir', 'resumo', 'url', './?abrir=resumo#hoje')
  from s
  cross join lateral (select coalesce(sum(e.grams * e.kcal_100g / 100), 0) as kcal
                      from public.meal_entries e where e.user_id = p_user and e.date = p_dia) total
  where s.remind_summary and not exists (select 1 from dia where closed_at is not null)
  union all
  -- Refeições do plano
  select 'refeicao:' || r.id || ':' || to_char(r.default_time, 'HH24:MI'), r.default_time, r.updated_at,
    jsonb_build_object('title', r.name || ' · ' || to_char(r.default_time, 'HH24:MI'),
      'body', case when r.nomes is null then 'Hora da refeição. Toque para registrar.'
        else left(r.nomes, 140) || case when r.kcal > 0
          then ' · ' || replace(to_char(round(r.kcal), 'FM999G999'), ',', '.') || ' kcal' else '' end end,
      'tag', 'refeicao-' || r.id, 'abrir', 'refeicao', 'ref', r.id,
      'url', './?abrir=refeicao&ref=' || r.id || '#hoje')
  from s cross join refeicoes r
  where s.remind_meals
$$;

-- ---------- Disparo ----------
create or replace function public.bodyevo_chamar_push(p_ids uuid[])
returns void language sql security definer set search_path = '' as $$
  select net.http_post(
    url := 'https://icqwjsnirrxbgzojfjag.supabase.co/functions/v1/lembretes-push',
    body := jsonb_build_object('ids', p_ids),
    headers := '{"Content-Type": "application/json"}'::jsonb,
    timeout_milliseconds := 20000
  )
$$;

create or replace function public.bodyevo_disparar_push()
returns void language plpgsql security definer set search_path = '' as $$
declare
  u record;
  agora timestamp;
  ids uuid[];
begin
  for u in
    select s.user_id, s.timezone from public.settings s
    where exists (select 1 from public.push_subscriptions p where p.user_id = s.user_id)
  loop
    begin
      agora := now() at time zone u.timezone;
      insert into public.notifications_sent (user_id, kind, date, mensagem)
      select u.user_id, l.kind, agora::date, l.mensagem
      from public.bodyevo_lembretes_do_dia(u.user_id, agora::date) l
      where agora::date + l.hora <= agora
        and agora::date + l.hora > agora - interval '10 minutes'
        and l.alterado < ((agora::date + l.hora) at time zone u.timezone) + interval '1 minute'
      on conflict (user_id, kind, date) do nothing;
    exception when others then
      raise warning 'bodyevo_disparar_push %: %', u.user_id, sqlerrm;   -- um usuário não derruba os outros
    end;
  end loop;

  -- Os novos e os que a Edge Function não chegou a pegar no minuto anterior.
  select array_agg(id) into ids from public.notifications_sent
  where entregue_em is null and mensagem is not null and sent_at > now() - interval '10 minutes';
  if ids is not null then perform public.bodyevo_chamar_push(ids); end if;
end $$;

-- ---------- Chamadas do app ----------
-- O mesmo aparelho pode ter entrado com outra conta antes: a inscrição passa para a conta atual.
create or replace function public.bodyevo_registrar_push(p_endpoint text, p_p256dh text, p_auth text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then raise exception 'sem login'; end if;
  insert into public.push_subscriptions (user_id, endpoint, p256dh, auth)
  values (auth.uid(), p_endpoint, p_p256dh, p_auth)
  on conflict (endpoint) do update
    set user_id = auth.uid(), p256dh = excluded.p256dh, auth = excluded.auth, updated_at = now();
end $$;

-- Notificação de teste para os aparelhos da própria conta (uma a cada 10 s). Devolve quantos são.
create or replace function public.bodyevo_testar_push()
returns integer language plpgsql security definer set search_path = '' as $$
declare
  aparelhos integer;
  novo uuid;
begin
  if auth.uid() is null then raise exception 'sem login'; end if;
  select count(*) into aparelhos from public.push_subscriptions where user_id = auth.uid();
  if aparelhos = 0 then return 0; end if;
  if exists (select 1 from public.notifications_sent
             where user_id = auth.uid() and kind like 'teste:%' and sent_at > now() - interval '10 seconds') then
    return aparelhos;
  end if;
  insert into public.notifications_sent (user_id, kind, date, mensagem)
  values (auth.uid(), 'teste:' || extract(epoch from clock_timestamp()), current_date,
    '{"title":"Notificações funcionando","body":"Os lembretes do BodyEvo chegam assim, mesmo com o app fechado.","tag":"teste","url":"./#hoje"}')
  returning id into novo;
  perform public.bodyevo_chamar_push(array[novo]);
  return aparelhos;
end $$;

-- ---------- Chaves VAPID (só a chave secreta do servidor chega aqui) ----------
create or replace function public.bodyevo_vapid()
returns text language sql stable security definer set search_path = '' as $$
  select decrypted_secret from vault.decrypted_secrets where name = 'bodyevo_vapid' limit 1
$$;

-- ---------- Quem pode chamar o quê ----------
revoke all on function public.bodyevo_lembretes_do_dia(uuid, date) from public, anon, authenticated;
revoke all on function public.bodyevo_chamar_push(uuid[]) from public, anon, authenticated;
revoke all on function public.bodyevo_disparar_push() from public, anon, authenticated;
revoke all on function public.bodyevo_registrar_push(text, text, text) from public, anon;
revoke all on function public.bodyevo_testar_push() from public, anon;
revoke all on function public.bodyevo_vapid() from public, anon, authenticated;
grant execute on function public.bodyevo_registrar_push(text, text, text) to authenticated;
grant execute on function public.bodyevo_testar_push() to authenticated;
grant execute on function public.bodyevo_vapid() to service_role;

-- ---------- Agendamentos ----------
do $$
begin
  perform cron.unschedule(jobid) from cron.job where jobname in ('bodyevo-lembretes', 'bodyevo-limpar-push');
  perform cron.schedule('bodyevo-lembretes', '* * * * *', 'select public.bodyevo_disparar_push()');
  perform cron.schedule('bodyevo-limpar-push', '23 6 * * *', $q$
    delete from public.notifications_sent where sent_at < now() - interval '60 days';
    delete from cron.job_run_details where end_time < now() - interval '3 days';
  $q$);
end $$;

notify pgrst, 'reload schema';
