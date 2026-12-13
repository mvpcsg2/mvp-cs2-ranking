-- Optional ISO 3166-1 alpha-2 country for each team.
-- This database already uses an empty string as the "not selected" value.
ALTER TABLE public.teams
  ADD COLUMN IF NOT EXISTS country_code text NOT NULL DEFAULT '';

ALTER TABLE public.teams
  DROP CONSTRAINT IF EXISTS teams_country_code_format_check;

ALTER TABLE public.teams
  ADD CONSTRAINT teams_country_code_format_check
  CHECK (country_code = '' OR country_code ~ '^[A-Z]{2}$');
