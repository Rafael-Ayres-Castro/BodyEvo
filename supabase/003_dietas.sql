-- =====================================================================
-- BodyEvo — planos (tabela diets): período, objetivo, metas, refeições e alimentos
-- Rode no Supabase: SQL Editor › New query › cole este arquivo › Run.
-- Pode rodar de novo sem quebrar nada (e precisa rodar de novo quando ganha colunas).
--
-- Um plano vale de started_on a ends_on; só um por dia (o app não deixa os períodos se
-- cruzarem). Sem datas, é rascunho. closed_at: quando o resultado foi aberto depois do fim.
-- goals (jsonb) é o objetivo do plano, com os nomes das colunas de settings:
--   { "start_weight_kg": 74, "target_weight_kg": 80, "gain_min_kg": 0.1, "gain_ideal_kg": 0.25,
--     "gain_max_kg": 0.4, "skinfold_limit_mm": 1, "kcal_adjust": 175,
--     "surplus_band_min": 200, "surplus_band_max": 300 }
--
-- Uma linha por dieta. As refeições ficam em meals (jsonb):
--   [{ "meal_type_id": "<uuid>", "items": [{ "id": "<uuid>", "food_id": "<uuid>",
--      "food_name": "Arroz", "grams": 200 }] }]
-- Os valores por 100 g vêm do alimento (foods) na hora de mostrar e de confirmar:
-- a dieta é um plano. O histórico continua só em meal_entries, que só recebe
-- linhas quando você confirma uma refeição.
-- Cada dieta tem a própria meta de calorias (kcal) e metas de macros (macros, jsonb:
--   { "protein": { "target_g": 166, "rule": "min", "low_g": null, "high_g": null }, ... }).
-- diet_days e active são das versões anteriores (trocas de dieta por dia): o app converte
-- as trocas em períodos dos planos e não usa mais diet_days.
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
  kcal int,
  macros jsonb,
  sort int not null default 0,
  updated_at timestamptz not null default now()
);
alter table public.diets add column if not exists kcal int;
alter table public.diets add column if not exists macros jsonb;
alter table public.diets add column if not exists ends_on date;
alter table public.diets add column if not exists goals jsonb;
alter table public.diets add column if not exists closed_at timestamptz;

create table if not exists public.diet_days (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  date date not null,
  diet_id uuid,              -- sem FK: apagar a dieta não pode quebrar o histórico
  updated_at timestamptz not null default now(),
  unique (user_id, date)
);

do $$
declare t text;
begin
  foreach t in array array['diets','diet_days']
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists dono on public.%I', t);
    execute format(
      'create policy dono on public.%I for all to authenticated
         using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()))', t);
    execute format('drop trigger if exists tocar on public.%I', t);
    execute format(
      'create trigger tocar before update on public.%I
         for each row execute function public.tocar_updated_at()', t);
  end loop;
end $$;

-- A API do Supabase só enxerga a tabela nova depois de recarregar o esquema.
notify pgrst, 'reload schema';
