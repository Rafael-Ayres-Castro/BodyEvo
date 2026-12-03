-- =====================================================================
-- BodyEvo — dietas (refeições padrão para confirmar no dia)
-- Rode no Supabase: SQL Editor › New query › cole este arquivo › Run.
-- Pode rodar de novo sem quebrar nada.
--
-- Uma linha por dieta. As refeições ficam em meals (jsonb):
--   [{ "meal_type_id": "<uuid>", "items": [{ "id": "<uuid>", "food_id": "<uuid>",
--      "food_name": "Arroz", "grams": 200 }] }]
-- Os valores por 100 g vêm do alimento (foods) na hora de mostrar e de confirmar:
-- a dieta é um plano. O histórico continua só em meal_entries, que só recebe
-- linhas quando você confirma uma refeição.
-- Só uma dieta fica em uso (active); started_on = dia em que passou a valer.
-- Enquanto esta tabela não existir, o app guarda as dietas só no aparelho e
-- as envia sozinho quando ela aparecer.
-- =====================================================================

create table if not exists public.diets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  name text not null,
  active boolean not null default false,
  started_on date,
  meals jsonb not null default '[]'::jsonb,
  sort int not null default 0,
  updated_at timestamptz not null default now()
);

alter table public.diets enable row level security;

drop policy if exists dono on public.diets;
create policy dono on public.diets for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

drop trigger if exists tocar on public.diets;
create trigger tocar before update on public.diets
  for each row execute function public.tocar_updated_at();

-- A API do Supabase só enxerga a tabela nova depois de recarregar o esquema.
notify pgrst, 'reload schema';
