-- Corrective migration for the first community-teams rollout.
-- The initial feature migration enabled RLS on mvp_auth_users without policies.
-- The existing Worker accesses this table directly using its database role.
-- The original auth migration did not enable RLS, so restore that expected behavior.
BEGIN;
ALTER TABLE public.mvp_auth_users DISABLE ROW LEVEL SECURITY;
CREATE UNIQUE INDEX IF NOT EXISTS mvp_team_join_applications_one_pending_per_user_idx
  ON public.mvp_team_join_applications(user_id) WHERE status='pending';
CREATE INDEX IF NOT EXISTS mvp_team_join_applications_user_status_idx
  ON public.mvp_team_join_applications(user_id,status,created_at DESC);
CREATE INDEX IF NOT EXISTS mvp_team_memberships_user_status_idx
  ON public.mvp_team_memberships(user_id,status);
CREATE INDEX IF NOT EXISTS mvp_team_creation_requests_user_created_idx
  ON public.mvp_team_creation_requests(user_id,created_at DESC);
CREATE INDEX IF NOT EXISTS mvp_steam_openid_nonces_created_idx
  ON public.mvp_steam_openid_nonces(created_at);
COMMIT;
