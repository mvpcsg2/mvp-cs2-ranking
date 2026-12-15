-- Expand the existing stream catalogue into a multi-platform streamer directory.
ALTER TABLE public.cs2_streams
  ADD COLUMN IF NOT EXISTS platform text NOT NULL DEFAULT 'youtube',
  ADD COLUMN IF NOT EXISTS stream_url text,
  ADD COLUMN IF NOT EXISTS avatar_url text,
  ADD COLUMN IF NOT EXISTS is_featured boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS is_live boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS sort_order integer NOT NULL DEFAULT 0;

UPDATE public.cs2_streams SET stream_url = youtube_url WHERE stream_url IS NULL AND youtube_url IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS cs2_streams_single_featured_idx ON public.cs2_streams (is_featured) WHERE is_featured = true;
CREATE INDEX IF NOT EXISTS cs2_streams_live_order_idx ON public.cs2_streams (is_active, is_featured DESC, sort_order ASC, created_at DESC);
