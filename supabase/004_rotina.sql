-- Rodar uma vez no SQL Editor do projeto BodyEvo como postgres.
-- Não exige copiar credenciais do Render para a fila do pg_net.
begin;
create extension if not exists pg_cron;
create extension if not exists pg_net;
alter table public.settings alter column summary_time set default '22:00';
update public.settings set summary_time = '22:00' where summary_time = '22:30';

-- A tabela api_state tem RLS sem políticas de cliente (001_schema.sql).
-- Cada chamada leva apenas um código temporário para checar os pushes pendentes.
select cron.schedule('bodyevo-lembretes', '* * * * *', $job$
  do $tick$
  declare
    agora timestamp := now() at time zone 'America/Sao_Paulo';
    codigo text := gen_random_uuid()::text;
  begin
    if exists (
      select 1 from public.settings s
      where ((s.remind_weigh or (s.remind_checkin and extract(isodow from agora) = 1))
              and date_trunc('minute', agora)::time = s.weigh_reminder_time)
         or (s.remind_summary and date_trunc('minute', agora)::time = s.summary_time)
    ) then
      insert into public.api_state(key, value) values
        ('push_cron', jsonb_build_object('codigo', codigo, 'expira', extract(epoch from now()) + 180))
      on conflict (key) do update set value = excluded.value, updated_at = now();

      perform net.http_post(
        url := 'https://rumo-api-cnp3.onrender.com/internal/push/supabase/tick',
        headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || codigo),
        body := '{}'::jsonb, timeout_milliseconds := 120000
      );
    end if;
  end;
  $tick$;
$job$);
commit;
