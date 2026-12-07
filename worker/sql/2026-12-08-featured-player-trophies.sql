-- Main/featured trophy support for player profile achievements.
-- Existing awarded trophies remain non-featured unless explicitly re-awarded.
ALTER TABLE public.mvp_trophy_catalog
  ADD COLUMN IF NOT EXISTS is_featured BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE public.player_trophies
  ADD COLUMN IF NOT EXISTS custom_trophy_is_featured BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS player_trophies_featured_player_idx
  ON public.player_trophies (player_id, awarded_at DESC)
  WHERE custom_trophy_is_featured = TRUE;
