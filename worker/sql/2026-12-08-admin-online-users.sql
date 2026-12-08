-- Link anonymous presence heartbeats to authenticated accounts for the admin-only online users panel.
-- Existing visitor rows remain valid and continue contributing to the public aggregate counter.
ALTER TABLE public.cstt_site_presence
  ADD COLUMN IF NOT EXISTS user_id uuid NULL
  REFERENCES public.mvp_auth_users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS cstt_site_presence_user_last_seen_idx
  ON public.cstt_site_presence (user_id, last_seen_at DESC)
  WHERE user_id IS NOT NULL;
