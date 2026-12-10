ALTER TABLE public.mvp_trophy_catalog
  ADD COLUMN IF NOT EXISTS is_mvp boolean NOT NULL DEFAULT false;

CREATE UNIQUE INDEX IF NOT EXISTS mvp_trophy_catalog_single_mvp_idx
  ON public.mvp_trophy_catalog ((is_mvp)) WHERE is_mvp = true;

CREATE TABLE IF NOT EXISTS public.mvp_player_mvp_awards (
  id bigserial PRIMARY KEY,
  player_id bigint NOT NULL REFERENCES public.cs2_players(id) ON DELETE CASCADE,
  award_year integer NOT NULL CHECK (award_year BETWEEN 2000 AND 2200),
  tournament_name text NOT NULL,
  trophy_name text NOT NULL,
  trophy_image_url text NOT NULL,
  description text NOT NULL DEFAULT '',
  awarded_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  CONSTRAINT mvp_player_mvp_awards_one_winner_per_year UNIQUE (award_year)
);

CREATE INDEX IF NOT EXISTS mvp_player_mvp_awards_player_year_idx
  ON public.mvp_player_mvp_awards (player_id, award_year DESC);
