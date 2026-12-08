-- Keep a team captain consistent across the captain, membership and ranking models.
-- Idempotent and safe to rerun. Existing teams and player history are preserved.
BEGIN;

CREATE OR REPLACE FUNCTION public.mvp_sync_team_captain(
  p_team_id bigint,
  p_user_id uuid,
  p_assigned_by uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SET search_path=''
AS $fn$
DECLARE
  v_user record;
  v_team record;
  v_player record;
  v_nickname text;
  v_base text;
  v_suffix text;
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

  -- Prefer the existing player record linked by Steam ID.
  IF coalesce(v_user.steam_id64,'')<>'' THEN
    SELECT p.id,p.nickname,p.team_id INTO v_player
    FROM public.cs2_players p
    WHERE p.steam_id64=v_user.steam_id64
    ORDER BY p.id
    LIMIT 1;
  END IF;

  IF v_player.id IS NOT NULL THEN
    UPDATE public.cs2_players p
    SET team_id=p_team_id,
        faceit_nickname=coalesce(nullif(v_user.faceit_nickname,''),p.faceit_nickname),
        faceit_elo=coalesce(v_user.faceit_elo,p.faceit_elo),
        faceit_profile_url=coalesce(nullif(v_user.faceit_profile_url,''),p.faceit_profile_url),
        is_reserve=false
    WHERE p.id=v_player.id;
    v_nickname:=v_player.nickname;
  ELSE
    -- Reuse an unlinked legacy row with the same nickname, but never take
    -- a player row that belongs to a different Steam account.
    SELECT p.id,p.nickname INTO v_player
    FROM public.cs2_players p
    WHERE (
        lower(btrim(p.nickname))=lower(btrim(v_user.username))
        OR lower(btrim(p.nickname)) LIKE lower(btrim(v_user.username))||' #%'
      )
      AND (coalesce(p.steam_id64,'')='' OR p.steam_id64=coalesce(v_user.steam_id64,''))
    ORDER BY CASE WHEN lower(btrim(p.nickname))=lower(btrim(v_user.username)) THEN 0 ELSE 1 END,p.id
    LIMIT 1;

    IF v_player.id IS NOT NULL THEN
      UPDATE public.cs2_players p
      SET team_id=p_team_id,
          steam_id64=coalesce(nullif(v_user.steam_id64,''),p.steam_id64),
          faceit_nickname=coalesce(nullif(v_user.faceit_nickname,''),p.faceit_nickname),
          faceit_elo=coalesce(v_user.faceit_elo,p.faceit_elo),
          faceit_profile_url=coalesce(nullif(v_user.faceit_profile_url,''),p.faceit_profile_url),
          is_reserve=false
      WHERE p.id=v_player.id;
      v_nickname:=v_player.nickname;
    ELSE
      v_base:=coalesce(nullif(btrim(v_user.username),''),'Player');
      v_nickname:=v_base;
      IF EXISTS(SELECT 1 FROM public.cs2_players p WHERE lower(btrim(p.nickname))=lower(v_nickname)) THEN
        v_suffix:=right(coalesce(nullif(v_user.steam_id64,''),replace(p_user_id::text,'-','')),6);
        v_nickname:=left(v_base, greatest(1,32-length(v_suffix)-3))||' #'||v_suffix;
      END IF;
      WHILE EXISTS(SELECT 1 FROM public.cs2_players p WHERE lower(btrim(p.nickname))=lower(v_nickname)) LOOP
        v_nickname:=left(v_base,24)||' #'||right(md5(clock_timestamp()::text||p_user_id::text),6);
      END LOOP;

      INSERT INTO public.cs2_players(
        nickname,photo_url,steam_id64,team_id,faceit_nickname,faceit_elo,faceit_profile_url,is_reserve
      ) VALUES(
        v_nickname,'',coalesce(v_user.steam_id64,''),p_team_id,
        coalesce(v_user.faceit_nickname,''),v_user.faceit_elo,coalesce(v_user.faceit_profile_url,''),false
      );
    END IF;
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
$fn$;

REVOKE ALL ON FUNCTION public.mvp_sync_team_captain(bigint,uuid,uuid) FROM PUBLIC;

-- Backfill existing captain assignments where doing so cannot move a user
-- out of another active team or overwrite a second captain assignment.
DO $backfill$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT c.team_id,c.user_id,c.assigned_by
    FROM public.mvp_team_captains c
    WHERE NOT EXISTS (
      SELECT 1 FROM public.mvp_team_memberships m
      WHERE m.user_id=c.user_id AND m.status='active' AND m.team_id<>c.team_id
    )
      AND NOT EXISTS (
        SELECT 1 FROM public.mvp_team_captains other_c
        WHERE other_c.user_id=c.user_id AND other_c.team_id<>c.team_id
      )
  LOOP
    PERFORM public.mvp_sync_team_captain(r.team_id,r.user_id,r.assigned_by);
  END LOOP;
END;
$backfill$;

COMMIT;
