-- CSTT v3: new and materially changed results only; no historical point backfill.
-- K=40, 400-point scale. Negative values are permitted to keep the system symmetric.
ALTER TABLE public.team_matches ADD COLUMN IF NOT EXISTS ranking_team_delta integer, ADD COLUMN IF NOT EXISTS ranking_opponent_delta integer;

CREATE OR REPLACE FUNCTION public.cstt_match_elo_delta(winner_rating integer,loser_rating integer)
RETURNS integer LANGUAGE sql IMMUTABLE STRICT SET search_path TO '' AS $$
 SELECT greatest(1,least(39,round(40.0/(1.0+power(10.0, greatest(-8.0,least(8.0, (winner_rating::numeric-loser_rating::numeric)/400.0)))))::integer));
$$;

CREATE OR REPLACE FUNCTION public.sync_match_ranking_points()
 RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $function$
DECLARE
 v_old_ids bigint[] := ARRAY[]::bigint[]; v_new_ids bigint[] := ARRAY[]::bigint[];
 v_a integer; v_b integer; v_delta integer; v_old_source text;
BEGIN
 -- Editing a map, date, tournament name or score without changing the winner
 -- must never debit and credit the same result again.
 IF TG_OP='UPDATE' AND NEW.team_id IS NOT DISTINCT FROM OLD.team_id
 AND NEW.opponent_team_id IS NOT DISTINCT FROM OLD.opponent_team_id
 AND NEW.match_status IS NOT DISTINCT FROM OLD.match_status
 AND sign(NEW.team_score::numeric-NEW.opponent_score::numeric)=sign(OLD.team_score::numeric-OLD.opponent_score::numeric) THEN
   NEW.ranking_points_applied:=OLD.ranking_points_applied;
   NEW.ranking_points_version:=OLD.ranking_points_version;
   NEW.ranking_team_delta:=OLD.ranking_team_delta;
   NEW.ranking_opponent_delta:=OLD.ranking_opponent_delta;
   RETURN NEW;
 END IF;
 IF TG_OP IN ('UPDATE','DELETE') THEN v_old_ids:=ARRAY[OLD.team_id,OLD.opponent_team_id]; END IF;
 IF TG_OP IN ('INSERT','UPDATE') THEN v_new_ids:=ARRAY[NEW.team_id,NEW.opponent_team_id]; END IF;
 -- Lock involved teams in deterministic order to serialize simultaneous results.
 PERFORM t.id FROM public.teams t WHERE t.id=ANY(v_old_ids||v_new_ids) ORDER BY t.id FOR UPDATE;
 v_old_source:=current_setting('cstt.points_source',true);
 PERFORM set_config('cstt.points_source','system',true);
 IF TG_OP IN ('UPDATE','DELETE') AND COALESCE(OLD.ranking_points_applied,false)
 AND OLD.team_id IS NOT NULL AND OLD.opponent_team_id IS NOT NULL AND OLD.team_id<>OLD.opponent_team_id THEN
   IF OLD.ranking_points_version=3 THEN
     UPDATE public.teams SET points=points-COALESCE(OLD.ranking_team_delta,0) WHERE id=OLD.team_id;
     UPDATE public.teams SET points=points-COALESCE(OLD.ranking_opponent_delta,0) WHERE id=OLD.opponent_team_id;
   ELSIF OLD.ranking_points_version=2 THEN
     -- Legacy version 2 credited both teams. Preserve its reversal logic.
     IF OLD.team_score>OLD.opponent_score THEN
       UPDATE public.teams SET points=GREATEST(0,points-30) WHERE id=OLD.team_id;
       UPDATE public.teams SET points=GREATEST(0,points-15) WHERE id=OLD.opponent_team_id;
     ELSIF OLD.team_score<OLD.opponent_score THEN
       UPDATE public.teams SET points=GREATEST(0,points-15) WHERE id=OLD.team_id;
       UPDATE public.teams SET points=GREATEST(0,points-30) WHERE id=OLD.opponent_team_id;
     END IF;
   ELSE
     IF OLD.team_score>OLD.opponent_score THEN
       UPDATE public.teams SET points=GREATEST(0,points-30) WHERE id=OLD.team_id;
       UPDATE public.teams SET points=points+15 WHERE id=OLD.opponent_team_id;
     ELSIF OLD.team_score<OLD.opponent_score THEN
       UPDATE public.teams SET points=points+15 WHERE id=OLD.team_id;
       UPDATE public.teams SET points=GREATEST(0,points-30) WHERE id=OLD.opponent_team_id;
     END IF;
   END IF;
 END IF;
 IF TG_OP='DELETE' THEN PERFORM set_config('cstt.points_source',COALESCE(v_old_source,''),true); RETURN OLD; END IF;
 NEW.ranking_points_applied:=false; NEW.ranking_points_version:=3;
 NEW.ranking_team_delta:=NULL; NEW.ranking_opponent_delta:=NULL;
 IF NEW.match_status='completed' AND NEW.team_id IS NOT NULL AND NEW.opponent_team_id IS NOT NULL
 AND NEW.team_id<>NEW.opponent_team_id AND NEW.team_score<>NEW.opponent_score AND NEW.team_score>=0 AND NEW.opponent_score>=0 THEN
   SELECT points INTO v_a FROM public.teams WHERE id=NEW.team_id;
   SELECT points INTO v_b FROM public.teams WHERE id=NEW.opponent_team_id;
   IF v_a IS NOT NULL AND v_b IS NOT NULL THEN
     IF NEW.team_score>NEW.opponent_score THEN v_delta:=public.cstt_match_elo_delta(v_a,v_b);
     ELSE v_delta:=-public.cstt_match_elo_delta(v_b,v_a); END IF;
     NEW.ranking_team_delta:=v_delta; NEW.ranking_opponent_delta:=-v_delta;
     UPDATE public.teams SET points=points+v_delta WHERE id=NEW.team_id;
     UPDATE public.teams SET points=points-v_delta WHERE id=NEW.opponent_team_id;
     NEW.ranking_points_applied:=true;
   END IF;
 END IF;
 PERFORM set_config('cstt.points_source',COALESCE(v_old_source,''),true);
 RETURN NEW;
END;
$function$;
