-- Extended match detail data for HLTV-inspired CSTT match pages.
ALTER TABLE public.team_matches
  ADD COLUMN IF NOT EXISTS best_of smallint NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS map_series jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS veto_data jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE public.team_matches DROP CONSTRAINT IF EXISTS team_matches_best_of_check;
ALTER TABLE public.team_matches ADD CONSTRAINT team_matches_best_of_check CHECK (best_of IN (1, 3, 5));

ALTER TABLE public.match_player_stats
  ADD COLUMN IF NOT EXISTS adr numeric(6,2),
  ADD COLUMN IF NOT EXISTS kast numeric(5,2),
  ADD COLUMN IF NOT EXISTS rating numeric(5,2),
  ADD COLUMN IF NOT EXISTS headshots integer,
  ADD COLUMN IF NOT EXISTS opening_kills integer,
  ADD COLUMN IF NOT EXISTS multi_kills integer;

ALTER TABLE public.match_player_stats DROP CONSTRAINT IF EXISTS match_player_stats_kast_check;
ALTER TABLE public.match_player_stats ADD CONSTRAINT match_player_stats_kast_check CHECK (kast IS NULL OR (kast >= 0 AND kast <= 100));
ALTER TABLE public.match_player_stats DROP CONSTRAINT IF EXISTS match_player_stats_adr_check;
ALTER TABLE public.match_player_stats ADD CONSTRAINT match_player_stats_adr_check CHECK (adr IS NULL OR (adr >= 0 AND adr <= 300));
ALTER TABLE public.match_player_stats DROP CONSTRAINT IF EXISTS match_player_stats_rating_check;
ALTER TABLE public.match_player_stats ADD CONSTRAINT match_player_stats_rating_check CHECK (rating IS NULL OR (rating >= 0 AND rating <= 5));
