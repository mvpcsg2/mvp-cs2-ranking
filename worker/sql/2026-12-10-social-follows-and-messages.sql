-- CSTT social follows and private messages. Additive migration.
BEGIN;
CREATE TABLE IF NOT EXISTS public.mvp_social_follows (
  follower_user_id uuid NOT NULL REFERENCES public.mvp_auth_users(id) ON DELETE CASCADE,
  followed_user_id uuid NOT NULL REFERENCES public.mvp_auth_users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (follower_user_id, followed_user_id),
  CHECK (follower_user_id <> followed_user_id)
);
CREATE INDEX IF NOT EXISTS mvp_social_follows_followed_idx ON public.mvp_social_follows(followed_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS mvp_social_follows_follower_idx ON public.mvp_social_follows(follower_user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS public.mvp_social_direct_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sender_user_id uuid NOT NULL REFERENCES public.mvp_auth_users(id) ON DELETE CASCADE,
  recipient_user_id uuid NOT NULL REFERENCES public.mvp_auth_users(id) ON DELETE CASCADE,
  body varchar(2000) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at timestamptz,
  CHECK (sender_user_id <> recipient_user_id),
  CHECK (char_length(btrim(body)) BETWEEN 1 AND 2000)
);
CREATE INDEX IF NOT EXISTS mvp_social_dm_thread_idx ON public.mvp_social_direct_messages(sender_user_id, recipient_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS mvp_social_dm_inbox_idx ON public.mvp_social_direct_messages(recipient_user_id, created_at DESC);
COMMIT;
