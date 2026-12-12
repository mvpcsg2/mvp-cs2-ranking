-- Public team social links, editable only by the assigned team captain.
BEGIN;
ALTER TABLE public.teams
  ADD COLUMN IF NOT EXISTS social_x_url text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS social_twitch_url text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS social_instagram_url text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS social_youtube_url text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS social_telegram_url text NOT NULL DEFAULT '';
COMMIT;
