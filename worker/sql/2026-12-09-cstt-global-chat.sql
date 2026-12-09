-- CSTT shared community chat. Additive migration; safe to run once.
BEGIN;

CREATE TABLE IF NOT EXISTS public.mvp_social_chat_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.mvp_auth_users(id) ON DELETE CASCADE,
  body varchar(500) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CONSTRAINT mvp_social_chat_messages_body_check CHECK (char_length(btrim(body)) BETWEEN 1 AND 500)
);
CREATE INDEX IF NOT EXISTS mvp_social_chat_messages_feed_idx
  ON public.mvp_social_chat_messages(created_at DESC,id DESC)
  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS mvp_social_chat_messages_user_idx
  ON public.mvp_social_chat_messages(user_id,created_at DESC);

CREATE TABLE IF NOT EXISTS public.mvp_social_chat_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reporter_user_id uuid NOT NULL REFERENCES public.mvp_auth_users(id) ON DELETE CASCADE,
  message_id uuid NOT NULL REFERENCES public.mvp_social_chat_messages(id) ON DELETE CASCADE,
  reason varchar(40) NOT NULL CHECK (reason IN ('spam','harassment','inappropriate','misinformation','other')),
  details varchar(300) NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mvp_social_chat_reports_unique UNIQUE(reporter_user_id,message_id)
);
CREATE INDEX IF NOT EXISTS mvp_social_chat_reports_queue_idx
  ON public.mvp_social_chat_reports(created_at DESC);

COMMIT;
