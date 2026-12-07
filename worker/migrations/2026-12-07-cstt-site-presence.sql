-- CSTT active visitor presence. Visitor IDs are random browser-local UUIDs, not account identifiers.
CREATE TABLE IF NOT EXISTS public.cstt_site_presence (
  visitor_id text PRIMARY KEY,
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cstt_site_presence_last_seen_idx
  ON public.cstt_site_presence (last_seen_at DESC);
DELETE FROM public.cstt_site_presence WHERE last_seen_at < now() - interval '1 day';
