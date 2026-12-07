-- Allow multiple tournament trophy templates, each assigned to a finishing place.
-- Legacy bracket_data.trophy remains supported as the 1st-place trophy.
CREATE OR REPLACE FUNCTION public.mvp_award_tournament_placements(
  p_tournament_id UUID,
  p_placements JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $fn$
DECLARE
  v_tournament public.mvp_tournaments%ROWTYPE;
  v_item JSONB;
  v_trophy JSONB;
  v_trophies JSONB;
  v_team_id BIGINT;
  v_place INTEGER;
  v_awarded INTEGER := 0;
  v_inserted INTEGER := 0;
  v_players INTEGER := 0;
  v_allowed_ids BIGINT[];
  v_seen_ids BIGINT[] := ARRAY[]::BIGINT[];
  v_seen_places INTEGER[] := ARRAY[]::INTEGER[];
  v_placement_places INTEGER[] := ARRAY[]::INTEGER[];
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

  v_trophies := v_tournament.bracket_data->'trophies';
  IF COALESCE(jsonb_typeof(v_trophies), 'null') <> 'array'
     OR COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(v_trophies) = 'array' THEN v_trophies ELSE '[]'::jsonb END), 0) = 0 THEN
    v_trophy_name := NULLIF(btrim(v_tournament.bracket_data->'trophy'->>'name'), '');
    IF v_trophy_name IS NULL THEN
      RAISE EXCEPTION 'Сначала укажи хотя бы один кубок в настройках турнира.';
    END IF;
    v_trophies := jsonb_build_array(jsonb_build_object(
      'place', 1,
      'name', v_trophy_name,
      'image_url', v_tournament.bracket_data->'trophy'->>'image_url'
    ));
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
    IF v_place = ANY(v_placement_places) THEN
      RAISE EXCEPTION 'Одно итоговое место нельзя назначить нескольким командам.';
    END IF;
    v_seen_ids := array_append(v_seen_ids, v_team_id);
    v_placement_places := array_append(v_placement_places, v_place);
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

  FOR v_trophy IN SELECT value FROM jsonb_array_elements(v_trophies)
  LOOP
    IF COALESCE(v_trophy->>'place','') !~ '^[1-9][0-9]*$'
       OR (v_trophy->>'place')::INTEGER > 16
       OR NULLIF(btrim(v_trophy->>'name'),'') IS NULL THEN
      RAISE EXCEPTION 'У каждого кубка должно быть название и корректное место от 1 до 16.';
    END IF;
    v_place := (v_trophy->>'place')::INTEGER;
    IF v_place = ANY(v_seen_places) THEN
      RAISE EXCEPTION 'Для одного места нельзя назначить два кубка.';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_placements) x
      WHERE (x->>'place')::INTEGER = v_place
    ) THEN
      RAISE EXCEPTION 'Для выбранного кубка не указана команда на соответствующем месте.';
    END IF;
    v_seen_places := array_append(v_seen_places, v_place);
  END LOOP;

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

  FOR v_trophy IN SELECT value FROM jsonb_array_elements(v_trophies)
  LOOP
    v_place := (v_trophy->>'place')::INTEGER;
    v_trophy_name := NULLIF(btrim(v_trophy->>'name'), '');
    v_trophy_image := NULLIF(btrim(v_trophy->>'image_url'), '');

    INSERT INTO public.player_trophies(
      player_id, team_id, place, tournament_name, awarded_at,
      custom_trophy_name, custom_trophy_image_url, tournament_id
    )
    SELECT DISTINCT s.player_id, s.team_id, v_place, v_tournament.name, now(),
           v_trophy_name, v_trophy_image, p_tournament_id
    FROM jsonb_array_elements(p_placements) x
    JOIN public.mvp_tournament_team_players s
      ON s.tournament_id = p_tournament_id
     AND s.team_id = (x->>'team_id')::BIGINT
    WHERE (x->>'place')::INTEGER = v_place
    ON CONFLICT (tournament_id, player_id)
      WHERE tournament_id IS NOT NULL
      DO NOTHING;

    GET DIAGNOSTICS v_inserted = ROW_COUNT;
    v_awarded := v_awarded + v_inserted;
  END LOOP;

  SELECT count(DISTINCT s.player_id)::INTEGER INTO v_players
  FROM public.mvp_tournament_team_players s
  WHERE s.tournament_id = p_tournament_id
    AND s.team_id IN (
      SELECT (x->>'team_id')::BIGINT
      FROM jsonb_array_elements(p_placements) x
      WHERE (x->>'place')::INTEGER = ANY(v_seen_places)
    );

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
    'players_with_selected_place_awards', v_players,
    'already_awarded_skipped', GREATEST(v_players - v_awarded, 0)
  );
END
$fn$;
