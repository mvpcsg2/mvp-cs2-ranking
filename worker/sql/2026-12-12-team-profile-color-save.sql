BEGIN;

CREATE OR REPLACE FUNCTION public.mvp_admin_save_team(p_team_id bigint, p_name text, p_tag text, p_points integer, p_players text, p_reserve_players text, p_logo text, p_player_photos jsonb, p_tournament_wins integer, p_profile_color text, p_is_banned boolean, p_ban_reason text)
 RETURNS teams
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  v_team public.teams;
  v_player record;
  v_player_id bigint;
  v_photo text;
  v_count integer := 0;
  v_main_total integer := 0;
  v_reserve_total integer := 0;
BEGIN
  IF COALESCE(p_profile_color,'') !~ '^#[0-9A-Fa-f]{6} OR length(btrim(p_name)) > 80 THEN
    RAISE EXCEPTION 'Название команды должно содержать от 2 до 80 символов';
  END IF;

  SELECT count(*)::integer INTO v_main_total
  FROM regexp_split_to_table(COALESCE(p_players,''), '[,;\n\r·•|]+') AS item(nickname)
  WHERE btrim(item.nickname)<>'';
  SELECT count(*)::integer INTO v_reserve_total
  FROM regexp_split_to_table(COALESCE(p_reserve_players,''), '[,;\n\r·•|]+') AS item(nickname)
  WHERE btrim(item.nickname)<>'';
  IF v_main_total>5 THEN RAISE EXCEPTION 'В основном составе может быть не более пяти игроков'; END IF;
  IF v_reserve_total>30 THEN RAISE EXCEPTION 'В резерве может быть не более 30 игроков'; END IF;

  IF EXISTS (
    SELECT lower(btrim(nickname)) FROM (
      SELECT nickname FROM regexp_split_to_table(COALESCE(p_players,''), '[,;\n\r·•|]+') AS a(nickname)
      UNION ALL
      SELECT nickname FROM regexp_split_to_table(COALESCE(p_reserve_players,''), '[,;\n\r·•|]+') AS b(nickname)
    ) all_names
    WHERE btrim(nickname)<>''
    GROUP BY lower(btrim(nickname))
    HAVING count(*)>1
  ) THEN RAISE EXCEPTION 'Один игрок не может одновременно находиться в основном составе и резерве'; END IF;

  IF p_team_id IS NULL THEN
    INSERT INTO public.teams
      (name, tag, points, players, reserve_players, logo, player_photos, tournament_wins, profile_color, is_banned, ban_reason)
    VALUES
      (btrim(p_name), COALESCE(p_tag,''), GREATEST(COALESCE(p_points,0),0),
       COALESCE(p_players,''), COALESCE(p_reserve_players,''), COALESCE(p_logo,''),
       COALESCE(p_player_photos,'[]'::jsonb), GREATEST(COALESCE(p_tournament_wins,0),0), COALESCE(p_profile_color,'#8295b4'),
       COALESCE(p_is_banned,false), COALESCE(p_ban_reason,''))
    RETURNING * INTO v_team;
  ELSE
    UPDATE public.teams
    SET name=btrim(p_name),
        tag=COALESCE(p_tag,''),
        points=GREATEST(COALESCE(p_points,0),0),
        players=COALESCE(p_players,''),
        reserve_players=COALESCE(p_reserve_players,''),
        logo=COALESCE(p_logo,''),
        player_photos=COALESCE(p_player_photos,'[]'::jsonb),
        tournament_wins=GREATEST(COALESCE(p_tournament_wins,0),0),
        profile_color=COALESCE(p_profile_color,'#8295b4'),
        is_banned=COALESCE(p_is_banned,false),
        ban_reason=COALESCE(p_ban_reason,'')
    WHERE id=p_team_id
    RETURNING * INTO v_team;
    IF NOT FOUND THEN RAISE EXCEPTION 'Команда не найдена'; END IF;
  END IF;

  UPDATE public.cs2_players p
  SET team_id=NULL, is_reserve=false
  WHERE p.team_id=v_team.id
    AND NOT EXISTS (
      SELECT 1 FROM (
        SELECT btrim(nickname) AS nickname FROM regexp_split_to_table(COALESCE(p_players,''), '[,;\n\r·•|]+') AS a(nickname)
        UNION ALL
        SELECT btrim(nickname) AS nickname FROM regexp_split_to_table(COALESCE(p_reserve_players,''), '[,;\n\r·•|]+') AS b(nickname)
      ) wanted
      WHERE wanted.nickname<>'' AND lower(wanted.nickname)=lower(p.nickname)
    );

  FOR v_player IN
    SELECT btrim(item.nickname) AS nickname, item.ordinality::integer AS position, false AS is_reserve
    FROM regexp_split_to_table(COALESCE(p_players,''), '[,;\n\r·•|]+')
      WITH ORDINALITY AS item(nickname, ordinality)
    WHERE btrim(item.nickname)<>''
    UNION ALL
    SELECT btrim(item.nickname) AS nickname, item.ordinality::integer AS position, true AS is_reserve
    FROM regexp_split_to_table(COALESCE(p_reserve_players,''), '[,;\n\r·•|]+')
      WITH ORDINALITY AS item(nickname, ordinality)
    WHERE btrim(item.nickname)<>''
  LOOP
    v_count := v_count + 1;
    IF EXISTS (
      SELECT 1 FROM public.cs2_players p
      WHERE lower(p.nickname)=lower(v_player.nickname)
        AND p.team_id IS NOT NULL AND p.team_id<>v_team.id
    ) THEN
      RAISE EXCEPTION 'Игрок % уже состоит в другой команде', v_player.nickname;
    END IF;

    v_photo := NULL;
    IF NOT v_player.is_reserve AND jsonb_typeof(p_player_photos)='array' THEN
      v_photo := NULLIF(p_player_photos->>(v_player.position-1),'');
    END IF;

    SELECT p.id INTO v_player_id
    FROM public.cs2_players p
    WHERE lower(p.nickname)=lower(v_player.nickname)
    ORDER BY p.id
    LIMIT 1
    FOR UPDATE;

    IF v_player_id IS NULL THEN
      INSERT INTO public.cs2_players (nickname, photo_url, team_id, is_reserve)
      VALUES (v_player.nickname, COALESCE(v_photo,''), v_team.id, v_player.is_reserve);
    ELSE
      UPDATE public.cs2_players
      SET team_id=v_team.id,
          is_reserve=v_player.is_reserve,
          photo_url=CASE WHEN v_photo IS NOT NULL THEN v_photo ELSE photo_url END
      WHERE id=v_player_id;
    END IF;
    v_player_id := NULL;
  END LOOP;

  IF v_count<>v_main_total+v_reserve_total THEN
    RAISE EXCEPTION 'Не удалось синхронизировать основной состав и резерв';
  END IF;
  RETURN v_team;
END;
$function$
 THEN RAISE EXCEPTION 'Укажи корректный HEX-цвет команды'; END IF;
  IF length(btrim(COALESCE(p_name,''))) < 2 OR length(btrim(p_name)) > 80 THEN
    RAISE EXCEPTION 'Название команды должно содержать от 2 до 80 символов';
  END IF;

  SELECT count(*)::integer INTO v_main_total
  FROM regexp_split_to_table(COALESCE(p_players,''), '[,;\n\r·•|]+') AS item(nickname)
  WHERE btrim(item.nickname)<>'';
  SELECT count(*)::integer INTO v_reserve_total
  FROM regexp_split_to_table(COALESCE(p_reserve_players,''), '[,;\n\r·•|]+') AS item(nickname)
  WHERE btrim(item.nickname)<>'';
  IF v_main_total>5 THEN RAISE EXCEPTION 'В основном составе может быть не более пяти игроков'; END IF;
  IF v_reserve_total>30 THEN RAISE EXCEPTION 'В резерве может быть не более 30 игроков'; END IF;

  IF EXISTS (
    SELECT lower(btrim(nickname)) FROM (
      SELECT nickname FROM regexp_split_to_table(COALESCE(p_players,''), '[,;\n\r·•|]+') AS a(nickname)
      UNION ALL
      SELECT nickname FROM regexp_split_to_table(COALESCE(p_reserve_players,''), '[,;\n\r·•|]+') AS b(nickname)
    ) all_names
    WHERE btrim(nickname)<>''
    GROUP BY lower(btrim(nickname))
    HAVING count(*)>1
  ) THEN RAISE EXCEPTION 'Один игрок не может одновременно находиться в основном составе и резерве'; END IF;

  IF p_team_id IS NULL THEN
    INSERT INTO public.teams
      (name, tag, points, players, reserve_players, logo, player_photos, tournament_wins, is_banned, ban_reason)
    VALUES
      (btrim(p_name), COALESCE(p_tag,''), GREATEST(COALESCE(p_points,0),0),
       COALESCE(p_players,''), COALESCE(p_reserve_players,''), COALESCE(p_logo,''),
       COALESCE(p_player_photos,'[]'::jsonb), GREATEST(COALESCE(p_tournament_wins,0),0),
       COALESCE(p_is_banned,false), COALESCE(p_ban_reason,''))
    RETURNING * INTO v_team;
  ELSE
    UPDATE public.teams
    SET name=btrim(p_name),
        tag=COALESCE(p_tag,''),
        points=GREATEST(COALESCE(p_points,0),0),
        players=COALESCE(p_players,''),
        reserve_players=COALESCE(p_reserve_players,''),
        logo=COALESCE(p_logo,''),
        player_photos=COALESCE(p_player_photos,'[]'::jsonb),
        tournament_wins=GREATEST(COALESCE(p_tournament_wins,0),0),
        is_banned=COALESCE(p_is_banned,false),
        ban_reason=COALESCE(p_ban_reason,'')
    WHERE id=p_team_id
    RETURNING * INTO v_team;
    IF NOT FOUND THEN RAISE EXCEPTION 'Команда не найдена'; END IF;
  END IF;

  UPDATE public.cs2_players p
  SET team_id=NULL, is_reserve=false
  WHERE p.team_id=v_team.id
    AND NOT EXISTS (
      SELECT 1 FROM (
        SELECT btrim(nickname) AS nickname FROM regexp_split_to_table(COALESCE(p_players,''), '[,;\n\r·•|]+') AS a(nickname)
        UNION ALL
        SELECT btrim(nickname) AS nickname FROM regexp_split_to_table(COALESCE(p_reserve_players,''), '[,;\n\r·•|]+') AS b(nickname)
      ) wanted
      WHERE wanted.nickname<>'' AND lower(wanted.nickname)=lower(p.nickname)
    );

  FOR v_player IN
    SELECT btrim(item.nickname) AS nickname, item.ordinality::integer AS position, false AS is_reserve
    FROM regexp_split_to_table(COALESCE(p_players,''), '[,;\n\r·•|]+')
      WITH ORDINALITY AS item(nickname, ordinality)
    WHERE btrim(item.nickname)<>''
    UNION ALL
    SELECT btrim(item.nickname) AS nickname, item.ordinality::integer AS position, true AS is_reserve
    FROM regexp_split_to_table(COALESCE(p_reserve_players,''), '[,;\n\r·•|]+')
      WITH ORDINALITY AS item(nickname, ordinality)
    WHERE btrim(item.nickname)<>''
  LOOP
    v_count := v_count + 1;
    IF EXISTS (
      SELECT 1 FROM public.cs2_players p
      WHERE lower(p.nickname)=lower(v_player.nickname)
        AND p.team_id IS NOT NULL AND p.team_id<>v_team.id
    ) THEN
      RAISE EXCEPTION 'Игрок % уже состоит в другой команде', v_player.nickname;
    END IF;

    v_photo := NULL;
    IF NOT v_player.is_reserve AND jsonb_typeof(p_player_photos)='array' THEN
      v_photo := NULLIF(p_player_photos->>(v_player.position-1),'');
    END IF;

    SELECT p.id INTO v_player_id
    FROM public.cs2_players p
    WHERE lower(p.nickname)=lower(v_player.nickname)
    ORDER BY p.id
    LIMIT 1
    FOR UPDATE;

    IF v_player_id IS NULL THEN
      INSERT INTO public.cs2_players (nickname, photo_url, team_id, is_reserve)
      VALUES (v_player.nickname, COALESCE(v_photo,''), v_team.id, v_player.is_reserve);
    ELSE
      UPDATE public.cs2_players
      SET team_id=v_team.id,
          is_reserve=v_player.is_reserve,
          photo_url=CASE WHEN v_photo IS NOT NULL THEN v_photo ELSE photo_url END
      WHERE id=v_player_id;
    END IF;
    v_player_id := NULL;
  END LOOP;

  IF v_count<>v_main_total+v_reserve_total THEN
    RAISE EXCEPTION 'Не удалось синхронизировать основной состав и резерв';
  END IF;
  RETURN v_team;
END;
$function$


REVOKE ALL ON FUNCTION public.mvp_admin_save_team(bigint,text,text,integer,text,text,text,jsonb,integer,text,boolean,text) FROM PUBLIC;

COMMIT;