-- Tournament placements and automatic, idempotent player trophy awards.
-- Roster membership is frozen the first time a team is added to a tournament.
BEGIN;

CREATE TABLE IF NOT EXISTS public.mvp_tournament_team_players (
  tournament_id BIGINT NOT NULL REFERENCES public.mvp_tournaments(id) ON DELETE CASCADE,
  team_id BIGINT NOT NULL,
  player_id BIGINT NOT NULL,
  player_nickname TEXT NOT NULL,
  team_name TEXT NOT NULL,
  captured_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tournament_id, team_id, player_id)
);
CREATE INDEX IF NOT EXISTS mvp_tournament_team_players_player_idx
  ON public.mvp_tournament_team_players(player_id, tournament_id);

-- Keep the earliest linked trophy for each player/tournament before enforcing idempotency.
WITH duplicates AS (
  SELECT id, row_number() OVER (
    PARTITION BY tournament_id, player_id
    ORDER BY awarded_at ASC NULLS LAST, id ASC
  ) AS rn
  FROM public.player_trophies
  WHERE tournament_id IS NOT NULL
)
DELETE FROM public.player_trophies p
USING duplicates d
WHERE p.id = d.id AND d.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS player_trophies_tournament_player_uidx
  ON public.player_trophies(tournament_id, player_id)
  WHERE tournament_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.mvp_capture_tournament_team_rosters()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $fn$
DECLARE
  v_team JSONB;
  v_team_id BIGINT;
  v_team_name TEXT;
BEGIN
  IF COALESCE(NEW.event_status,'') NOT IN ('live','completed')
     AND COALESCE(NEW.status,'') NOT IN ('live','completed') THEN
    RETURN NEW;
  END IF;

  FOR v_team IN
    SELECT value
    FROM jsonb_array_elements(
      COALESCE(NEW.bracket_data->'teams', '[]'::jsonb) ||
      COALESCE(NEW.bracket_data->'lower_teams', '[]'::jsonb)
    )
  LOOP
    v_team_id := NULLIF(v_team->>'id','')::BIGINT;
    IF v_team_id IS NULL THEN CONTINUE; END IF;
    v_team_name := COALESCE(NULLIF(v_team->>'name',''), 'Команда ' || v_team_id::TEXT);

    -- A team's roster is captured once, when it first enters this tournament.
    -- Later transfers and roster edits cannot rewrite tournament history.
    INSERT INTO public.mvp_tournament_team_players(
      tournament_id, team_id, player_id, player_nickname, team_name
    )
    SELECT NEW.id, p.team_id, p.id, p.nickname, v_team_name
    FROM public.cs2_players p
    WHERE p.team_id = v_team_id
    ON CONFLICT (tournament_id, team_id, player_id) DO NOTHING;
  END LOOP;
  RETURN NEW;
END
$fn$;

DROP TRIGGER IF EXISTS mvp_tournament_capture_rosters ON public.mvp_tournaments;
CREATE TRIGGER mvp_tournament_capture_rosters
AFTER INSERT OR UPDATE OF bracket_data, event_status, status ON public.mvp_tournaments
FOR EACH ROW
EXECUTE FUNCTION public.mvp_capture_tournament_team_rosters();

CREATE OR REPLACE FUNCTION public.mvp_award_tournament_placements(
  p_tournament_id BIGINT,
  p_placements JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $fn$
DECLARE
  v_tournament public.mvp_tournaments;
  v_item JSONB;
  v_team_id BIGINT;
  v_place INTEGER;
  v_awarded INTEGER := 0;
  v_players INTEGER := 0;
  v_allowed_ids BIGINT[];
  v_seen_ids BIGINT[] := ARRAY[]::BIGINT[];
  v_trophy_name TEXT;
  v_trophy_image TEXT;
BEGIN
  IF jsonb_typeof(p_placements) <> 'array' OR jsonb_array_length(p_placements) < 2 THEN
    RAISE EXCEPTION 'Укажи итоговые места минимум для двух команд.';
  END IF;

  SELECT * INTO v_tournament
  FROM public.mvp_tournaments
  WHERE id = p_tournament_id
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Турнир не найден.'; END IF;

  v_trophy_name := NULLIF(btrim(v_tournament.bracket_data->'trophy'->>'name'), '');
  v_trophy_image := NULLIF(btrim(v_tournament.bracket_data->'trophy'->>'image_url'), '');
  IF v_trophy_name IS NULL THEN
    RAISE EXCEPTION 'Сначала укажи название кубка в настройках турнира.';
  END IF;

  SELECT array_agg(DISTINCT (item->>'id')::BIGINT)
  INTO v_allowed_ids
  FROM jsonb_array_elements(
    COALESCE(v_tournament.bracket_data->'teams', '[]'::jsonb) ||
    COALESCE(v_tournament.bracket_data->'lower_teams', '[]'::jsonb)
  ) item
  WHERE item->>'id' ~ '^[0-9]+$';

  IF COALESCE(cardinality(v_allowed_ids),0) < 2 THEN
    RAISE EXCEPTION 'В сетке недостаточно команд.';
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_placements)
  LOOP
    IF COALESCE(v_item->>'team_id','') !~ '^[0-9]+$'
       OR COALESCE(v_item->>'place','') !~ '^[1-9][0-9]*$' THEN
      RAISE EXCEPTION 'Проверь выбранные команды и итоговые места.';
    END IF;
    v_team_id := (v_item->>'team_id')::BIGINT;
    v_place := (v_item->>'place')::INTEGER;
    IF v_place > 16 OR NOT (v_team_id = ANY(v_allowed_ids)) THEN
      RAISE EXCEPTION 'Команда или место не относятся к этому турниру.';
    END IF;
    IF v_team_id = ANY(v_seen_ids) THEN
      RAISE EXCEPTION 'Одна команда указана несколько раз.';
    END IF;
    v_seen_ids := array_append(v_seen_ids, v_team_id);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_placements) x
    WHERE (x->>'place')::INTEGER = 1
  ) OR NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_placements) x
    WHERE (x->>'place')::INTEGER = 2
  ) THEN
    RAISE EXCEPTION 'Обязательно укажи 1-е и 2-е места.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_placements) x
    LEFT JOIN public.mvp_tournament_team_players s
      ON s.tournament_id = p_tournament_id
     AND s.team_id = (x->>'team_id')::BIGINT
    WHERE s.player_id IS NULL
  ) THEN
    RAISE EXCEPTION 'Для одной из команд нет сохранённого состава на момент её добавления в турнир. Проверь составы и пересохрани сетку до выдачи наград.';
  END IF;

  INSERT INTO public.player_trophies(
    player_id, team_id, place, tournament_name, awarded_at,
    custom_trophy_name, custom_trophy_image_url, tournament_id
  )
  SELECT DISTINCT s.player_id, s.team_id,
         (x->>'place')::INTEGER, v_tournament.name, now(),
         v_trophy_name, v_trophy_image, p_tournament_id
  FROM jsonb_array_elements(p_placements) x
  JOIN public.mvp_tournament_team_players s
    ON s.tournament_id = p_tournament_id
   AND s.team_id = (x->>'team_id')::BIGINT
  ON CONFLICT (tournament_id, player_id)
    WHERE tournament_id IS NOT NULL
    DO NOTHING;

  GET DIAGNOSTICS v_awarded = ROW_COUNT;
  SELECT count(DISTINCT s.player_id)::INTEGER INTO v_players
  FROM public.mvp_tournament_team_players s
  WHERE s.tournament_id = p_tournament_id
    AND s.team_id = ANY(v_seen_ids);

  UPDATE public.mvp_tournaments
  SET bracket_data = jsonb_set(
    COALESCE(bracket_data, '{}'::jsonb),
    '{placements}',
    p_placements,
    true
  ),
  event_status = 'completed',
  status = 'completed',
  updated_at = now()
  WHERE id = p_tournament_id;

  RETURN jsonb_build_object(
    'success', true,
    'new_awards', v_awarded,
    'players_in_placed_teams', v_players,
    'already_awarded_skipped', GREATEST(v_players - v_awarded, 0)
  );
END
$fn$;

REVOKE ALL ON FUNCTION public.mvp_award_tournament_placements(BIGINT, JSONB) FROM PUBLIC;
COMMIT;
