ALTER TABLE public.cs2_players ADD COLUMN IF NOT EXISTS auth_user_id uuid;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname='cs2_players_auth_user_id_fkey'
      AND conrelid='public.cs2_players'::regclass
  ) THEN
    ALTER TABLE public.cs2_players
      ADD CONSTRAINT cs2_players_auth_user_id_fkey
      FOREIGN KEY (auth_user_id) REFERENCES public.mvp_auth_users(id) ON DELETE SET NULL;
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS cs2_players_auth_user_id_uq
  ON public.cs2_players(auth_user_id) WHERE auth_user_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.mvp_sync_team_captain(p_team_id bigint, p_user_id uuid, p_assigned_by uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  v_user record;
  v_team record;
  v_player record;
  v_nickname text;
  v_base text;
  v_suffix integer;
BEGIN
  SELECT NULL::bigint AS id,NULL::text AS nickname,NULL::bigint AS team_id INTO v_player;

  SELECT u.id,u.username,u.steam_id64,u.faceit_nickname,u.faceit_elo,u.faceit_profile_url
    INTO v_user
  FROM public.mvp_auth_users u
  WHERE u.id=p_user_id AND u.email_verified_at IS NOT NULL AND u.is_banned=false
  LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Капитан не найден, email не подтверждён или аккаунт заблокирован.';
  END IF;

  SELECT t.id,t.players INTO v_team
  FROM public.teams t
  WHERE t.id=p_team_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Команда не найдена.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.mvp_team_memberships m
    WHERE m.user_id=p_user_id AND m.status='active' AND m.team_id<>p_team_id
  ) THEN
    RAISE EXCEPTION 'Пользователь уже состоит в другой команде.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.mvp_team_captains c
    WHERE c.user_id=p_user_id AND c.team_id<>p_team_id
  ) THEN
    RAISE EXCEPTION 'Пользователь уже назначен капитаном другой команды.';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.mvp_team_memberships m
    WHERE m.team_id=p_team_id AND m.user_id=p_user_id AND m.status='active'
  ) AND (
    SELECT count(*) FROM public.mvp_team_memberships m
    WHERE m.team_id=p_team_id AND m.status='active' AND m.is_reserve=false
  ) >= 5 THEN
    RAISE EXCEPTION 'В команде уже заполнен основной состав из пяти игроков.';
  END IF;

  UPDATE public.mvp_team_memberships
  SET role='player'
  WHERE team_id=p_team_id AND role='captain' AND user_id<>p_user_id AND status='active';

  INSERT INTO public.mvp_team_captains(team_id,user_id,assigned_by)
  VALUES(p_team_id,p_user_id,p_assigned_by)
  ON CONFLICT(team_id) DO UPDATE
    SET user_id=EXCLUDED.user_id,assigned_by=EXCLUDED.assigned_by,assigned_at=now();

  INSERT INTO public.mvp_team_memberships(team_id,user_id,role,status,is_reserve)
  VALUES(p_team_id,p_user_id,'captain','active',false)
  ON CONFLICT(team_id,user_id) DO UPDATE
    SET role='captain',status='active',is_reserve=false;

  -- Account identity is the CSTT user ID. Steam is optional profile metadata.
  SELECT p.id,p.nickname,p.team_id INTO v_player
  FROM public.cs2_players p
  WHERE p.auth_user_id=p_user_id
  ORDER BY p.id
  LIMIT 1;

  IF v_player.id IS NULL THEN
    SELECT p.id,p.nickname,p.team_id INTO v_player
    FROM public.cs2_players p
    WHERE p.auth_user_id IS NULL
      AND (p.team_id=p_team_id OR p.team_id IS NULL)
      AND (
        lower(btrim(p.nickname))=lower(btrim(v_user.username))
        OR lower(btrim(p.nickname)) LIKE lower(btrim(v_user.username))||' #%'
      )
    ORDER BY CASE WHEN lower(btrim(p.nickname))=lower(btrim(v_user.username)) THEN 0 ELSE 1 END,p.id
    LIMIT 1;
  END IF;

  IF v_player.id IS NULL AND coalesce(btrim(v_user.steam_id64),'')<>'' THEN
    SELECT p.id,p.nickname,p.team_id INTO v_player
    FROM public.cs2_players p
    WHERE p.steam_id64=v_user.steam_id64
      AND (p.auth_user_id IS NULL OR p.auth_user_id=p_user_id)
      AND (p.team_id=p_team_id OR p.team_id IS NULL)
    ORDER BY p.id
    LIMIT 1;
  END IF;

  IF v_player.id IS NOT NULL THEN
    UPDATE public.cs2_players p
    SET auth_user_id=p_user_id,
        team_id=p_team_id,
        steam_id64=CASE WHEN coalesce(btrim(p.steam_id64),'')='' THEN coalesce(v_user.steam_id64,'') ELSE p.steam_id64 END,
        faceit_nickname=coalesce(nullif(v_user.faceit_nickname,''),p.faceit_nickname),
        faceit_elo=coalesce(v_user.faceit_elo,p.faceit_elo),
        faceit_profile_url=coalesce(nullif(v_user.faceit_profile_url,''),p.faceit_profile_url),
        is_reserve=false
    WHERE p.id=v_player.id;
    v_nickname:=v_player.nickname;
  ELSE
    v_base:=coalesce(nullif(btrim(v_user.username),''),'Player');
    v_nickname:=v_base;
    v_suffix:=2;
    WHILE EXISTS(SELECT 1 FROM public.cs2_players p WHERE lower(btrim(p.nickname))=lower(v_nickname)) LOOP
      v_nickname:=left(v_base,greatest(1,28-length(v_suffix::text)))||' ('||v_suffix::text||')';
      v_suffix:=v_suffix+1;
    END LOOP;

    INSERT INTO public.cs2_players(
      auth_user_id,nickname,photo_url,steam_id64,team_id,faceit_nickname,faceit_elo,faceit_profile_url,is_reserve
    ) VALUES(
      p_user_id,v_nickname,'',coalesce(v_user.steam_id64,''),p_team_id,
      coalesce(v_user.faceit_nickname,''),v_user.faceit_elo,coalesce(v_user.faceit_profile_url,''),false
    );
  END IF;

  UPDATE public.teams t
  SET players=CASE
    WHEN EXISTS(
      SELECT 1 FROM regexp_split_to_table(coalesce(t.players,''),'[,;|·•]+') AS item(value)
      WHERE lower(btrim(item.value))=lower(v_nickname)
    ) THEN t.players
    ELSE concat_ws(', ',nullif(btrim(t.players),''),v_nickname)
  END
  WHERE t.id=p_team_id;

  RETURN jsonb_build_object(
    'team_id',p_team_id,'user_id',p_user_id,'role','captain',
    'player_nickname',v_nickname,'steam_id64',coalesce(v_user.steam_id64,'')
  );
END;
$function$


CREATE OR REPLACE FUNCTION public.mvp_admin_link_synthetic_player(p_player_id bigint, p_email text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  v_synthetic record;
  v_user record;
  v_real record;
  v_nickname text;
  v_moved_stats integer:=0;
  v_moved_trophies integer:=0;
  v_moved_prizes integer:=0;
  v_added_membership boolean:=false;
BEGIN
  SELECT p.id,p.nickname,p.team_id,p.steam_id64,p.auth_user_id,p.photo_url,p.faceit_nickname,
         p.faceit_profile_url,p.faceit_elo,p.faceit_skill_level,p.is_reserve
    INTO v_synthetic
  FROM public.cs2_players p
  WHERE p.id=p_player_id
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Профиль игрока не найден.'; END IF;
  IF v_synthetic.team_id IS NULL THEN
    RAISE EXCEPTION 'Профиль не назначен команде. Сначала назначь его в состав команды.';
  END IF;

  SELECT u.id,u.email,u.username,u.steam_id64,u.faceit_nickname,u.faceit_profile_url,u.faceit_elo
    INTO v_user
  FROM public.mvp_auth_users u
  WHERE lower(u.email)=lower(btrim(p_email))
    AND u.email_verified_at IS NOT NULL
    AND u.is_banned=false
  LIMIT 1
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Подтверждённый аккаунт CSTT с таким email не найден или заблокирован.';
  END IF;
  IF v_synthetic.auth_user_id IS NOT NULL AND v_synthetic.auth_user_id<>v_user.id THEN
    RAISE EXCEPTION 'Профиль уже привязан к другому аккаунту CSTT.';
  END IF;

  IF EXISTS(
    SELECT 1 FROM public.mvp_team_memberships m
    WHERE m.user_id=v_user.id AND m.status='active' AND m.team_id<>v_synthetic.team_id
  ) THEN
    RAISE EXCEPTION 'Аккаунт уже состоит в другой команде. Сначала выйди из неё или выбери правильный профиль.';
  END IF;

  IF NOT EXISTS(
    SELECT 1 FROM public.mvp_team_memberships m
    WHERE m.user_id=v_user.id AND m.team_id=v_synthetic.team_id AND m.status='active'
  ) AND NOT v_synthetic.is_reserve AND (
    SELECT count(*) FROM public.mvp_team_memberships m
    WHERE m.team_id=v_synthetic.team_id AND m.status='active' AND m.is_reserve=false
  )>=5 THEN
    RAISE EXCEPTION 'В основном составе уже пять игроков. Освободи место или назначь профиль резервным.';
  END IF;

  SELECT p.id,p.nickname,p.team_id,p.auth_user_id,p.photo_url,p.faceit_nickname,p.faceit_profile_url,
         p.faceit_elo,p.faceit_skill_level
    INTO v_real
  FROM public.cs2_players p
  WHERE p.auth_user_id=v_user.id
     OR (p.auth_user_id IS NULL
         AND coalesce(btrim(v_user.steam_id64),'')<>''
         AND nullif(btrim(p.steam_id64),'')=btrim(v_user.steam_id64)
         AND (coalesce(btrim(v_synthetic.steam_id64),'')='' OR btrim(v_synthetic.steam_id64)=btrim(v_user.steam_id64))
         AND (p.team_id IS NULL OR p.team_id=v_synthetic.team_id))
  ORDER BY (p.auth_user_id=v_user.id) DESC,(p.id=v_synthetic.id) DESC,(p.team_id=v_synthetic.team_id) DESC,p.id
  LIMIT 1
  FOR UPDATE;

  IF FOUND AND v_real.id<>v_synthetic.id AND v_real.team_id IS NOT NULL
     AND v_real.team_id<>v_synthetic.team_id THEN
    RAISE EXCEPTION 'Профиль этого аккаунта уже назначен другой команде. Сначала проверь его команду.';
  END IF;

  v_nickname:=coalesce(nullif(btrim(v_user.username),''),v_synthetic.nickname);
  IF EXISTS(
    SELECT 1 FROM public.cs2_players p
    WHERE lower(btrim(p.nickname))=lower(v_nickname)
      AND p.id NOT IN (v_synthetic.id,coalesce(v_real.id,-1))
  ) THEN
    -- Nickname collisions must not block email-based account linking.
    v_nickname:=v_synthetic.nickname;
  END IF;

  IF v_real.id IS NOT NULL AND v_real.id<>v_synthetic.id THEN
    IF EXISTS(
      SELECT 1 FROM public.match_player_stats s
      JOIN public.match_player_stats t ON t.match_id=s.match_id
      WHERE s.player_id=v_real.id AND t.player_id=v_synthetic.id
    ) THEN
      RAISE EXCEPTION 'У двух профилей есть статистика одного матча. Объединение остановлено, чтобы не задвоить статистику.';
    END IF;

    UPDATE public.match_player_stats SET player_id=v_synthetic.id WHERE player_id=v_real.id;
    GET DIAGNOSTICS v_moved_stats=ROW_COUNT;

    DELETE FROM public.player_trophies duplicate
    WHERE duplicate.player_id=v_real.id
      AND duplicate.tournament_id IS NOT NULL
      AND EXISTS(
        SELECT 1 FROM public.player_trophies keep
        WHERE keep.player_id=v_synthetic.id
          AND keep.tournament_id=duplicate.tournament_id
      );
    UPDATE public.player_trophies SET player_id=v_synthetic.id WHERE player_id=v_real.id;
    GET DIAGNOSTICS v_moved_trophies=ROW_COUNT;

    UPDATE public.player_prize_money SET player_id=v_synthetic.id WHERE player_id=v_real.id;
    GET DIAGNOSTICS v_moved_prizes=ROW_COUNT;
    UPDATE public.mvp_site_news SET player_id=v_synthetic.id WHERE player_id=v_real.id;
    DELETE FROM public.cs2_players WHERE id=v_real.id;
  END IF;

  UPDATE public.cs2_players
  SET auth_user_id=v_user.id,
      steam_id64=coalesce(nullif(btrim(v_synthetic.steam_id64),''),nullif(btrim(v_user.steam_id64),''),''),
      nickname=v_nickname,
      photo_url=coalesce(nullif(btrim(v_synthetic.photo_url),''),nullif(btrim(v_real.photo_url),''),''),
      faceit_nickname=coalesce(nullif(v_user.faceit_nickname,''),nullif(v_synthetic.faceit_nickname,''),nullif(v_real.faceit_nickname,''),''),
      faceit_profile_url=coalesce(nullif(v_user.faceit_profile_url,''),nullif(btrim(v_synthetic.faceit_profile_url),''),nullif(btrim(v_real.faceit_profile_url),''),''),
      faceit_elo=coalesce(v_user.faceit_elo,v_synthetic.faceit_elo,v_real.faceit_elo),
      faceit_skill_level=coalesce(v_synthetic.faceit_skill_level,v_real.faceit_skill_level),
      team_id=v_synthetic.team_id,
      is_reserve=v_synthetic.is_reserve
  WHERE id=v_synthetic.id;

  INSERT INTO public.mvp_team_memberships(team_id,user_id,role,status,is_reserve)
  VALUES(v_synthetic.team_id,v_user.id,'player','active',v_synthetic.is_reserve)
  ON CONFLICT(team_id,user_id) DO UPDATE
    SET status='active',
        is_reserve=EXCLUDED.is_reserve,
        role=CASE WHEN public.mvp_team_memberships.role='captain'
                  THEN 'captain' ELSE public.mvp_team_memberships.role END;
  v_added_membership:=true;

  UPDATE public.teams t
  SET players=COALESCE((
        SELECT string_agg(x.value,', ' ORDER BY x.first_pos)
        FROM (
          SELECT lower(btrim(y.value)) AS normalized,
                 min(y.ordinality) AS first_pos,
                 (array_agg(y.value ORDER BY y.ordinality))[1] AS value
          FROM (
            SELECT CASE WHEN lower(btrim(s.value))=lower(btrim(v_synthetic.nickname))
                        THEN v_nickname ELSE btrim(s.value) END AS value,s.ordinality
            FROM regexp_split_to_table(coalesce(t.players,''),'[,;|·•]+')
              WITH ORDINALITY AS s(value,ordinality)
            WHERE btrim(s.value)<>''
          ) y
          GROUP BY lower(btrim(y.value))
        ) x
      ),''),
      reserve_players=COALESCE((
        SELECT string_agg(x.value,', ' ORDER BY x.first_pos)
        FROM (
          SELECT lower(btrim(y.value)) AS normalized,
                 min(y.ordinality) AS first_pos,
                 (array_agg(y.value ORDER BY y.ordinality))[1] AS value
          FROM (
            SELECT CASE WHEN lower(btrim(s.value))=lower(btrim(v_synthetic.nickname))
                        THEN v_nickname ELSE btrim(s.value) END AS value,s.ordinality
            FROM regexp_split_to_table(coalesce(t.reserve_players,''),'[,;|·•]+')
              WITH ORDINALITY AS s(value,ordinality)
            WHERE btrim(s.value)<>''
          ) y
          GROUP BY lower(btrim(y.value))
        ) x
      ),'')
  WHERE t.id=v_synthetic.team_id;

  RETURN jsonb_build_object(
    'player_id',v_synthetic.id,
    'nickname',v_nickname,
    'steam_id64',v_user.steam_id64,
    'team_id',v_synthetic.team_id,
    'merged_existing_profile',v_real.id IS NOT NULL AND v_real.id<>v_synthetic.id,
    'membership_active',v_added_membership,
    'moved_match_stats',v_moved_stats,
    'moved_trophies',v_moved_trophies,
    'moved_prize_rows',v_moved_prizes
  );
END;
$function$


REVOKE ALL ON FUNCTION public.mvp_admin_link_synthetic_player(bigint,text) FROM PUBLIC;
