-- CSTT CS2 Community: public player profiles, CS2 posts, LFG listings, comments, likes and reports.
-- Run once in the Neon SQL Editor before using the Social section.
-- Verified-player badge support is stored in mvp_social_profiles.is_verified.

BEGIN;

CREATE TABLE IF NOT EXISTS public.mvp_social_profiles (
  user_id uuid PRIMARY KEY REFERENCES public.mvp_auth_users(id) ON DELETE CASCADE,
  display_name varchar(32),
  avatar_url text,
  bio varchar(500) NOT NULL DEFAULT '',
  region varchar(40),
  role varchar(24),
  skill_level varchar(48),
  favorite_team_name varchar(80),
  steam_profile_url text,
  looking_for_team boolean NOT NULL DEFAULT false,
  is_verified boolean NOT NULL DEFAULT false,
  is_public boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mvp_social_profiles_role_check CHECK (role IS NULL OR role IN ('Rifler','AWPer','IGL','Support','Entry','Lurker','Coach','Любая роль')),
  CONSTRAINT mvp_social_profiles_region_check CHECK (region IS NULL OR region IN ('СНГ','Европа','Северная Америка','Южная Америка','Азия','Любой регион'))
);

CREATE INDEX IF NOT EXISTS mvp_social_profiles_public_lfg_idx
  ON public.mvp_social_profiles (looking_for_team, updated_at DESC)
  WHERE is_public = true;

CREATE TABLE IF NOT EXISTS public.mvp_social_posts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.mvp_auth_users(id) ON DELETE CASCADE,
  post_type varchar(16) NOT NULL DEFAULT 'discussion'
    CHECK (post_type IN ('discussion','highlight','lfg')),
  body varchar(2200) NOT NULL,
  image_url text,
  lfg_role varchar(24),
  lfg_region varchar(40),
  lfg_skill_level varchar(48),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CONSTRAINT mvp_social_posts_body_check CHECK (char_length(btrim(body)) BETWEEN 1 AND 2200)
);

CREATE INDEX IF NOT EXISTS mvp_social_posts_feed_idx
  ON public.mvp_social_posts (created_at DESC)
  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS mvp_social_posts_user_idx
  ON public.mvp_social_posts (user_id, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS public.mvp_social_likes (
  post_id uuid NOT NULL REFERENCES public.mvp_social_posts(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.mvp_auth_users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (post_id, user_id)
);
CREATE INDEX IF NOT EXISTS mvp_social_likes_user_idx
  ON public.mvp_social_likes (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.mvp_social_comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id uuid NOT NULL REFERENCES public.mvp_social_posts(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.mvp_auth_users(id) ON DELETE CASCADE,
  body varchar(1000) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CONSTRAINT mvp_social_comments_body_check CHECK (char_length(btrim(body)) BETWEEN 1 AND 1000)
);
CREATE INDEX IF NOT EXISTS mvp_social_comments_post_idx
  ON public.mvp_social_comments (post_id, created_at ASC)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS public.mvp_social_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reporter_user_id uuid NOT NULL REFERENCES public.mvp_auth_users(id) ON DELETE CASCADE,
  target_type varchar(16) NOT NULL CHECK (target_type IN ('post','comment','profile')),
  target_id uuid NOT NULL,
  reason varchar(40) NOT NULL CHECK (reason IN ('spam','harassment','inappropriate','misinformation','other')),
  details varchar(500) NOT NULL DEFAULT '',
  status varchar(16) NOT NULL DEFAULT 'open' CHECK (status IN ('open','reviewed','dismissed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  reviewed_at timestamptz,
  reviewed_by uuid REFERENCES public.mvp_auth_users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS mvp_social_reports_open_idx
  ON public.mvp_social_reports (created_at DESC)
  WHERE status = 'open';

COMMIT;
