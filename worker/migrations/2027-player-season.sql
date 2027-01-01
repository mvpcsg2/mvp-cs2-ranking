DO $$
BEGIN
 IF (select active_year from public.mvp_season_state where id=1)<>2026 THEN RAISE EXCEPTION 'season changed'; END IF;
 ALTER TABLE public.match_player_stats ADD COLUMN IF NOT EXISTS cs_metrics jsonb;
 EXECUTE 'CREATE OR REPLACE VIEW public.cstt_season_player_rows AS
 SELECT s.* FROM public.match_player_stats s JOIN public.team_matches m ON m.id=s.match_id
 JOIN public.mvp_season_state y ON y.id=1
 WHERE m.match_status=''completed'' AND EXTRACT(year FROM m.played_at AT TIME ZONE ''Europe/Berlin'')=y.active_year';
END $$;