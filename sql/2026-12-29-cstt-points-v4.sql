-- Applied in Neon. New completed matches only; no historic backfill.
BEGIN;
SET LOCAL lock_timeout='3s';
ALTER TABLE public.team_matches ADD COLUMN IF NOT EXISTS cstt_strength_gap numeric, ADD COLUMN IF NOT EXISTS cstt_event_tier smallint;

CREATE OR REPLACE FUNCTION public.cstt_points_v4(gap numeric, wins integer, losses integer, tier integer)
RETURNS integer LANGUAGE sql IMMUTABLE STRICT SET search_path TO '' AS $$
 SELECT CASE WHEN wins<=losses OR losses<0 THEN 0 ELSE greatest(1,round(
   40.0/(1+power(10.0,greatest(-8,least(8,gap/400.0))))
   *(0.75+0.50*(wins::numeric-losses)/wins)
   *CASE tier WHEN 1 THEN 1.35 WHEN 3 THEN 0.8 ELSE 1.0 END
 )::integer) END
$$;

CREATE OR REPLACE FUNCTION public.sync_match_ranking_points()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
 v_old_ids bigint[] := ARRAY[]::bigint[]; v_new_ids bigint[] := ARRAY[]::bigint[];
 v_a integer; v_b integer; v_delta integer; v_a_rank integer; v_b_rank integer; v_a_elo numeric; v_b_elo numeric;
 v_tier integer; v_gap numeric; v_lost integer; v_direction integer; v_old_source text;
BEGIN
 IF TG_OP='UPDATE' AND NEW.team_id IS NOT DISTINCT FROM OLD.team_id
 AND NEW.opponent_team_id IS NOT DISTINCT FROM OLD.opponent_team_id
 AND NEW.match_status IS NOT DISTINCT FROM OLD.match_status
 AND NEW.team_score IS NOT DISTINCT FROM OLD.team_score AND NEW.opponent_score IS NOT DISTINCT FROM OLD.opponent_score
 AND NEW.tournament_id IS NOT DISTINCT FROM OLD.tournament_id THEN
   NEW.cstt_strength_gap:=OLD.cstt_strength_gap;
   NEW.cstt_event_tier:=OLD.cstt_event_tier;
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
   IF OLD.ranking_points_version IN (3,4) THEN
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
 NEW.ranking_points_applied:=false; NEW.ranking_points_version:=4;
 NEW.cstt_strength_gap:=NULL; NEW.cstt_event_tier:=NULL;
 NEW.ranking_team_delta:=NULL; NEW.ranking_opponent_delta:=NULL;
 IF NEW.match_status='completed' AND NEW.team_id IS NOT NULL AND NEW.opponent_team_id IS NOT NULL
 AND NEW.team_id<>NEW.opponent_team_id AND NEW.team_score<>NEW.opponent_score AND NEW.team_score>=0 AND NEW.opponent_score>=0 THEN
   SELECT points INTO v_a FROM public.teams WHERE id=NEW.team_id;
   SELECT points INTO v_b FROM public.teams WHERE id=NEW.opponent_team_id;
   IF v_a IS NOT NULL AND v_b IS NOT NULL THEN
     IF TG_OP='UPDATE' AND OLD.ranking_points_version=4 AND OLD.ranking_points_applied
       AND OLD.team_id=NEW.team_id AND OLD.opponent_team_id=NEW.opponent_team_id THEN
       v_gap:=OLD.cstt_strength_gap;
       IF NEW.tournament_id IS NOT DISTINCT FROM OLD.tournament_id THEN v_tier:=OLD.cstt_event_tier; END IF;
     END IF;
     IF v_gap IS NULL THEN
       SELECT 1+count(*) FILTER(WHERE points>v_a),1+count(*) FILTER(WHERE points>v_b)
       INTO v_a_rank,v_b_rank FROM public.teams WHERE NOT coalesce(is_closed,false)
         AND NOT coalesce(is_banned,false) AND btrim(coalesce(players,''))<>'';
       SELECT CASE WHEN count(*) FILTER(WHERE team_id=NEW.team_id)>=3 THEN avg(faceit_elo) FILTER(WHERE team_id=NEW.team_id) END,
              CASE WHEN count(*) FILTER(WHERE team_id=NEW.opponent_team_id)>=3 THEN avg(faceit_elo) FILTER(WHERE team_id=NEW.opponent_team_id) END
        INTO v_a_elo,v_b_elo FROM public.cs2_players WHERE team_id IN(NEW.team_id,NEW.opponent_team_id)
        AND NOT coalesce(is_reserve,false) AND NOT coalesce(is_banned,false) AND retired_at IS NULL AND faceit_elo>0;
       v_gap:=round(v_a::numeric-v_b+1100.0/(10+v_a_rank)-1100.0/(10+v_b_rank)
           +greatest(-40,least(40,coalesce((v_a_elo-v_b_elo)/25,0))),3);
     END IF;
     IF v_tier IS NULL THEN
       SELECT CASE bracket_data->>'cstt_tier' WHEN '1' THEN 1 WHEN '2' THEN 2 WHEN '3' THEN 3 ELSE 0 END
       INTO v_tier FROM public.mvp_tournaments WHERE id=NEW.tournament_id;
     END IF;
     NEW.cstt_event_tier:=coalesce(v_tier,0); NEW.cstt_strength_gap:=v_gap;
     v_direction:=CASE WHEN NEW.team_score>NEW.opponent_score THEN 1 ELSE -1 END;
     v_delta:=public.cstt_points_v4(v_gap*v_direction,greatest(NEW.team_score,NEW.opponent_score),least(NEW.team_score,NEW.opponent_score),NEW.cstt_event_tier::integer);
     v_lost:=least(v_delta,greatest(0,CASE WHEN v_direction=1 THEN v_b ELSE v_a END));
     NEW.ranking_team_delta:=CASE WHEN v_direction=1 THEN v_delta ELSE -v_lost END;
     NEW.ranking_opponent_delta:=CASE WHEN v_direction=1 THEN -v_lost ELSE v_delta END;
     UPDATE public.teams SET points=points+NEW.ranking_team_delta WHERE id=NEW.team_id;
     UPDATE public.teams SET points=points+NEW.ranking_opponent_delta WHERE id=NEW.opponent_team_id;
     NEW.ranking_points_applied:=true;
   END IF;
 END IF;
 PERFORM set_config('cstt.points_source',COALESCE(v_old_source,''),true);
 RETURN NEW;
END;
$function$
;

ALTER TABLE public.mvp_tournaments ADD CONSTRAINT cstt_event_reward_v4 CHECK (
 (NOT (bracket_data ? 'cstt_tier') OR coalesce(bracket_data->>'cstt_tier','') IN ('0','1','2','3'))
 AND (coalesce(bracket_data->'cstt_skin','null'::jsonb)='null'::jsonb OR coalesce((
  bracket_data->>'cstt_tier' IN ('2','3') AND prize_pool=0
  AND jsonb_typeof(bracket_data#>'{cstt_skin,name}')='string'
  AND length(btrim(bracket_data#>>'{cstt_skin,name}')) BETWEEN 1 AND 96
  AND bracket_data#>>'{cstt_skin,rarity}' IN ('consumer','industrial','milspec','restricted','classified','covert','special','contraband')
 ),false))
) NOT VALID;
COMMIT;
