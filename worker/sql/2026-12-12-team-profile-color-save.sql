BEGIN;

CREATE OR REPLACE FUNCTION public.mvp_admin_save_team(
  p_team_id bigint,
  p_name text,
  p_tag text,
  p_points integer,
  p_players text,
  p_reserve_players text,
  p_logo text,
  p_player_photos jsonb,
  p_tournament_wins integer,
  p_profile_color text,
  p_is_banned boolean,
  p_ban_reason text
)
RETURNS public.teams
LANGUAGE plpgsql
SET search_path TO ''
AS $team_color$
DECLARE
  v_team public.teams;
BEGIN
  IF COALESCE(p_profile_color, '') !~ '^#[0-9A-Fa-f]{6}$' THEN
    RAISE EXCEPTION 'Укажи корректный HEX-цвет команды';
  END IF;

  v_team := public.mvp_admin_save_team(
    p_team_id,
    p_name,
    p_tag,
    p_points,
    p_players,
    p_reserve_players,
    p_logo,
    p_player_photos,
    p_tournament_wins,
    p_is_banned,
    p_ban_reason
  );

  UPDATE public.teams
  SET profile_color = lower(p_profile_color)
  WHERE id = v_team.id
  RETURNING * INTO v_team;

  RETURN v_team;
END;
$team_color$;

REVOKE ALL ON FUNCTION public.mvp_admin_save_team(bigint,text,text,integer,text,text,text,jsonb,integer,text,boolean,text) FROM PUBLIC;

COMMIT;
