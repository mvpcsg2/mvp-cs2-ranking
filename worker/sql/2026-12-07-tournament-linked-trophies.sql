-- Link an individual player trophy to the tournament it represents.
-- Existing awards remain valid and unlinked (tournament_id = NULL).
ALTER TABLE public.player_trophies
  ADD COLUMN IF NOT EXISTS tournament_id BIGINT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'player_trophies_tournament_id_fkey'
      AND conrelid = 'public.player_trophies'::regclass
  ) THEN
    ALTER TABLE public.player_trophies
      ADD CONSTRAINT player_trophies_tournament_id_fkey
      FOREIGN KEY (tournament_id)
      REFERENCES public.mvp_tournaments(id)
      ON DELETE SET NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_player_trophies_tournament_id
  ON public.player_trophies(tournament_id);
