-- BodyEvo: percentual de gordura corporal na aba Evolução.
-- Já aplicado no projeto pelo conector. Pode rodar de novo sem problema.
-- daily_logs guarda a medida do dia (cintura e percentual); settings, o que a fórmula RFM usa.
alter table public.daily_logs add column if not exists waist_cm numeric;
alter table public.daily_logs add column if not exists body_fat_pct numeric;
alter table public.settings add column if not exists height_cm numeric;
alter table public.settings add column if not exists sex text;   -- 'M' ou 'F'
notify pgrst, 'reload schema';
