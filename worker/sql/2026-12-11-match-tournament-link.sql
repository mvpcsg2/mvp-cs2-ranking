-- Link recorded matches and tournament MVP awards to the canonical tournament rows.
BEGIN;

ALTER TABLE public.team_matches
  ADD COLUMN IF NOT EXISTS tournament_id uuid
  REFERENCES public.mvp_tournaments(id) ON DELETE SET NULL;

ALTER TABLE public.mvp_player_mvp_awards
  ADD COLUMN IF NOT EXISTS tournament_id uuid
  REFERENCES public.mvp_tournaments(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_team_matches_tournament_id
  ON public.team_matches(tournament_id);

CREATE INDEX IF NOT EXISTS idx_mvp_player_mvp_awards_tournament_id
  ON public.mvp_player_mvp_awards(tournament_id);

-- Backfill links for existing rows where the stored tournament name is unambiguous.
WITH matches_to_link AS (
  SELECT m.id, (array_agg(t.id))[1] AS tournament_id
  FROM public.team_matches m
  JOIN public.mvp_tournaments t
    ON lower(trim(t.name)) = lower(trim(m.tournament_name))
  WHERE m.tournament_id IS NULL
    AND COALESCE(trim(m.tournament_name), '') <> ''
  GROUP BY m.id
  HAVING COUNT(DISTINCT t.id) = 1
)
UPDATE public.team_matches m
SET tournament_id = x.tournament_id
FROM matches_to_link x
WHERE m.id = x.id;

WITH awards_to_link AS (
  SELECT a.id, MIN(t.id) AS tournament_id
  FROM public.mvp_player_mvp_awards a
  JOIN public.mvp_tournaments t
    ON lower(trim(t.name)) = lower(trim(a.tournament_name))
  WHERE a.tournament_id IS NULL
    AND COALESCE(trim(a.tournament_name), '') <> ''
  GROUP BY a.id
  HAVING COUNT(DISTINCT t.id) = 1
)
UPDATE public.mvp_player_mvp_awards a
SET tournament_id = x.tournament_id
FROM awards_to_link x
WHERE a.id = x.id;

COMMIT;
