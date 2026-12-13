-- Team community profile fields
ALTER TABLE public.mvp_team_creation_requests
  ADD COLUMN IF NOT EXISTS profile_color text NOT NULL DEFAULT '#0b2f6f',
  ADD COLUMN IF NOT EXISTS country_code text NOT NULL DEFAULT '';

ALTER TABLE public.mvp_team_creation_requests
  DROP CONSTRAINT IF EXISTS mvp_team_creation_requests_profile_color_check,
  ADD CONSTRAINT mvp_team_creation_requests_profile_color_check
    CHECK (profile_color ~ '^#[0-9A-Fa-f]{6}$'),
  DROP CONSTRAINT IF EXISTS mvp_team_creation_requests_country_code_check,
  ADD CONSTRAINT mvp_team_creation_requests_country_code_check
    CHECK (country_code = '' OR country_code ~ '^[A-Z]{2}$');
