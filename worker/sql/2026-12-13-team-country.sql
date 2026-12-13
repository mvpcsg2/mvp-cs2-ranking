-- Optional ISO 3166-1 alpha-2 country for each team.
-- Captains/admins can maintain this through POST /api/teams/country.
ALTER TABLE public.teams
  ADD COLUMN IF NOT EXISTS country_code text;

ALTER TABLE public.teams
  DROP CONSTRAINT IF EXISTS teams_country_code_format_check;

ALTER TABLE public.teams
  ADD CONSTRAINT teams_country_code_format_check
  CHECK (country_code IS NULL OR country_code ~ '^[A-Z]{2}$');
