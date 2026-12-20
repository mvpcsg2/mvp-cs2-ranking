CREATE TABLE IF NOT EXISTS public.cstt_daily_rewards (
 user_id uuid PRIMARY KEY REFERENCES public.mvp_auth_users(id) ON DELETE CASCADE,
 claim_count integer NOT NULL CHECK (claim_count > 0),
 last_claim_at timestamptz NOT NULL
);