BEGIN;
CREATE OR REPLACE FUNCTION public.cstt_rank_seeds(entries jsonb)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT coalesce(jsonb_agg(e.item ORDER BY t.points DESC NULLS LAST, t.id, e.pos), '[]'::jsonb)
  FROM jsonb_array_elements(entries) WITH ORDINALITY AS e(item,pos)
  LEFT JOIN public.teams t ON t.id::text = e.item->>'id'
$$;

CREATE OR REPLACE FUNCTION public.cstt_can_seed(t public.mvp_tournaments)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT t.status = 'registration' AND t.event_status = 'upcoming'
    AND coalesce(t.bracket_data->>'platform','cstt') = 'cstt'
    AND coalesce(t.bracket_data->'scores','{}') = '{}'
    AND coalesce(t.bracket_data->'match_links','{}') = '{}'
    AND coalesce(t.bracket_data->'placements','[]') = '[]'
    AND jsonb_typeof(t.bracket_data->'teams')='array'
    AND NOT EXISTS (SELECT FROM public.team_matches m WHERE m.tournament_id::text=t.id::text)
$$;

CREATE OR REPLACE FUNCTION public.cstt_tournament_seed()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE pool text;
BEGIN
  IF public.cstt_can_seed(NEW) IS NOT TRUE THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND public.cstt_can_seed(OLD) IS NOT TRUE THEN RETURN NEW; END IF;
  FOREACH pool IN ARRAY ARRAY['teams','lower_teams'] LOOP
    IF jsonb_typeof(NEW.bracket_data->pool)='array' THEN
      NEW.bracket_data := jsonb_set(NEW.bracket_data, ARRAY[pool], public.cstt_rank_seeds(NEW.bracket_data->pool));
    END IF;
  END LOOP;
  RETURN NEW;
END $$;

CREATE OR REPLACE TRIGGER cstt_seed_on_registration
BEFORE INSERT OR UPDATE OF bracket_data ON public.mvp_tournaments
FOR EACH ROW EXECUTE FUNCTION public.cstt_tournament_seed();

UPDATE public.mvp_tournaments t SET bracket_data=t.bracket_data
WHERE public.cstt_can_seed(t)
AND (t.bracket_data->'teams' IS DISTINCT FROM public.cstt_rank_seeds(t.bracket_data->'teams')
 OR (jsonb_typeof(t.bracket_data->'lower_teams')='array' AND t.bracket_data->'lower_teams' IS DISTINCT FROM public.cstt_rank_seeds(t.bracket_data->'lower_teams')))
RETURNING name, jsonb_path_query_array(bracket_data,'$.teams[*].id') AS seeds;
COMMIT;
