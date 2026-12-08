BEGIN;

-- Community memberships can remain active while being marked as a reserve player.
ALTER TABLE public.mvp_team_memberships
  ADD COLUMN IF NOT EXISTS is_reserve boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS mvp_team_memberships_team_reserve_idx
  ON public.mvp_team_memberships(team_id,status,is_reserve);

COMMIT;
