-- Per-team accent color used only behind player profile portraits.
ALTER TABLE public.teams
  ADD COLUMN IF NOT EXISTS profile_color text NOT NULL DEFAULT '#8295b4';

UPDATE public.teams
SET profile_color = '#8295b4'
WHERE profile_color IS NULL OR profile_color !~ '^#[0-9A-Fa-f]{6}$';

ALTER TABLE public.teams
  ALTER COLUMN profile_color SET DEFAULT '#8295b4';
