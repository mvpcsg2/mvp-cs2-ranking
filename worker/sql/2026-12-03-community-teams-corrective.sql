-- Corrective migration for the first community-teams rollout.
-- The initial feature migration enabled RLS on mvp_auth_users without policies.
-- The existing Worker accesses this table directly using its database role.
-- The original auth migration did not enable RLS, so restore that expected behavior.
BEGIN;
ALTER TABLE public.mvp_auth_users DISABLE ROW LEVEL SECURITY;
COMMIT;
