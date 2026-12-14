-- Music library metadata. Audio files are stored in the Cloudflare R2 bucket bound as MVP_ASSETS.
CREATE TABLE IF NOT EXISTS public.mvp_music_tracks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  artist text NOT NULL DEFAULT '',
  playlist_name text NOT NULL DEFAULT 'Общее' CHECK (char_length(playlist_name) BETWEEN 1 AND 80),
  object_key text NOT NULL UNIQUE,
  mime_type text NOT NULL,
  file_size bigint NOT NULL CHECK (file_size > 0),
  is_published boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES public.mvp_auth_users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mvp_music_tracks_public_playlist_idx
  ON public.mvp_music_tracks (is_published, playlist_name, created_at DESC);
