import { getSql } from "./db.js";
import { getSessionUser } from "./auth.js";

const json=(data,status=200,cors={})=>new Response(JSON.stringify(data),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store",...cors}});
const fail=(error,status=400,cors={})=>json({ok:false,error},status,cors);
const httpError=(message,status)=>Object.assign(new Error(message),{status});
const canReview=user=>Boolean(user&&(user.role==="admin"||(user.role==="moderator"&&user.permissions?.manage_teams===true)));
const clean=(v,max=200)=>String(v??"").trim().slice(0,max);
const ACADEMY_TRANSFER_SQL=String.raw`WITH pair AS MATERIALIZED (
  SELECT src.id AS source_id,dst.id AS target_id,src.xmin AS source_version,dst.xmin AS target_version
  FROM public.teams src JOIN public.teams dst ON dst.id=$2::bigint
  WHERE src.id=$1::bigint AND src.id<>dst.id
    AND ((src.academy_parent_id=dst.id AND dst.academy_parent_id IS NULL)
      OR (dst.academy_parent_id=src.id AND src.academy_parent_id IS NULL))
    AND NOT src.is_closed AND NOT src.is_banned AND NOT dst.is_closed AND NOT dst.is_banned
    AND EXISTS(SELECT 1 FROM public.mvp_team_management_captains c WHERE c.team_id=src.id AND c.user_id=$3::uuid)
    AND EXISTS(SELECT 1 FROM public.mvp_team_management_captains c WHERE c.team_id=dst.id AND c.user_id=$3::uuid)
), locked_teams AS MATERIALIZED (
  SELECT t.id,t.xmin AS version,CASE WHEN t.id=p.source_id THEN p.source_version ELSE p.target_version END AS expected_version FROM public.teams t JOIN pair p ON t.id IN (p.source_id,p.target_id) ORDER BY t.id FOR UPDATE OF t
), registered AS MATERIALIZED (
  SELECT p.source_id,p.target_id,m.user_id,cp.id AS player_id,cp.nickname,
    COALESCE(NULLIF(m.avatar_url,''),NULLIF(cp.photo_url,''),(SELECT NULLIF(t.player_photos->>((x.ord-1)::int),'') FROM public.teams t CROSS JOIN LATERAL regexp_split_to_table(COALESCE(t.players,''),'[,;\n\r·•|]+') WITH ORDINALITY AS x(name,ord) WHERE t.id=p.source_id AND lower(btrim(x.name))=lower(btrim(cp.nickname)) ORDER BY x.ord LIMIT 1),'') AS avatar,
    (SELECT count(*) FROM public.mvp_team_memberships x WHERE x.team_id=p.target_id AND x.status='active' AND NOT x.is_reserve)>=5 AS to_reserve
  FROM pair p JOIN public.mvp_team_memberships m ON m.team_id=p.source_id
  JOIN public.mvp_auth_users u ON u.id=m.user_id
  JOIN LATERAL (
    SELECT cp.id,cp.nickname,cp.photo_url FROM public.cs2_players cp
    WHERE cp.team_id=p.source_id AND (cp.auth_user_id=u.id OR
      (cp.auth_user_id IS NULL AND (NULLIF(btrim(u.steam_id64),'') IS NOT NULL AND cp.steam_id64=u.steam_id64
        OR lower(btrim(cp.nickname))=lower(btrim(u.username)))))
    ORDER BY (cp.auth_user_id=u.id) DESC NULLS LAST,cp.id LIMIT 1
  ) cp ON true
  WHERE $4::uuid IS NOT NULL AND m.user_id=$4::uuid AND m.status='active' AND m.role<>'captain'
    AND NOT EXISTS(SELECT 1 FROM public.mvp_team_captains c WHERE c.user_id=m.user_id)
    AND NOT u.is_banned AND (SELECT count(*) FROM locked_teams WHERE version=expected_version)=2
  FOR UPDATE OF m
), synthetic AS MATERIALIZED (
  SELECT p.source_id,p.target_id,NULL::uuid AS user_id,cp.id AS player_id,cp.nickname,
    COALESCE(NULLIF(cp.photo_url,''),(SELECT NULLIF(t.player_photos->>((x.ord-1)::int),'') FROM public.teams t CROSS JOIN LATERAL regexp_split_to_table(COALESCE(t.players,''),'[,;\n\r·•|]+') WITH ORDINALITY AS x(name,ord) WHERE t.id=p.source_id AND lower(btrim(x.name))=lower(btrim(cp.nickname)) ORDER BY x.ord LIMIT 1),'') AS avatar,false AS to_reserve
  FROM pair p JOIN public.cs2_players cp ON cp.team_id=p.source_id
  WHERE $5::bigint IS NOT NULL AND cp.id=$5::bigint AND cp.auth_user_id IS NULL
    AND (SELECT count(*) FROM locked_teams WHERE version=expected_version)=2
    AND NOT EXISTS(SELECT 1 FROM public.mvp_team_memberships m JOIN public.mvp_auth_users u ON u.id=m.user_id
      WHERE m.team_id=p.source_id AND m.status='active' AND
      ((NULLIF(btrim(cp.steam_id64),'') IS NOT NULL AND cp.steam_id64=u.steam_id64) OR lower(btrim(u.username))=lower(btrim(cp.nickname))))
  FOR UPDATE OF cp
), candidate AS MATERIALIZED (
  SELECT * FROM registered UNION ALL SELECT * FROM synthetic
), locked_player AS MATERIALIZED (
  SELECT cp.id FROM public.cs2_players cp JOIN candidate c ON cp.id=c.player_id AND cp.team_id=c.source_id
  WHERE (c.user_id IS NULL AND cp.auth_user_id IS NULL) OR
    (c.user_id IS NOT NULL AND (cp.auth_user_id=c.user_id OR
      (cp.auth_user_id IS NULL AND NOT EXISTS(SELECT 1 FROM public.cs2_players existing WHERE existing.auth_user_id=c.user_id))))
  FOR UPDATE OF cp
), departed AS (
  UPDATE public.mvp_team_memberships m SET status='left',is_reserve=false
  FROM candidate c JOIN locked_player lp ON lp.id=c.player_id
  WHERE m.team_id=c.source_id AND m.user_id=c.user_id AND m.status='active' AND m.role<>'captain'
  RETURNING m.user_id
), joined AS (
  INSERT INTO public.mvp_team_memberships(team_id,user_id,role,status,is_reserve,avatar_url)
  SELECT c.target_id,c.user_id,'player','active',c.to_reserve,c.avatar
  FROM candidate c JOIN departed d ON d.user_id=c.user_id
  ON CONFLICT(team_id,user_id) DO UPDATE SET role='player',status='active',is_reserve=excluded.is_reserve,avatar_url=excluded.avatar_url
  RETURNING user_id
), moved AS (
  UPDATE public.cs2_players cp SET team_id=c.target_id,is_reserve=c.to_reserve,auth_user_id=COALESCE(cp.auth_user_id,c.user_id)
  FROM candidate c JOIN locked_player lp ON lp.id=c.player_id
  WHERE cp.id=c.player_id AND (c.user_id IS NULL OR EXISTS(SELECT 1 FROM joined j WHERE j.user_id=c.user_id))
  RETURNING cp.id,c.source_id,c.target_id,c.nickname,c.avatar,c.to_reserve,c.user_id
), cleaned_slots AS MATERIALIZED (
  SELECT t.id,m.id AS player_id,m.source_id,m.target_id,m.nickname,m.avatar,m.to_reserve,
    COALESCE((SELECT string_agg(btrim(x.name),', ' ORDER BY x.ord)
      FROM regexp_split_to_table(COALESCE(t.players,''),'[,;\n\r·•|]+') WITH ORDINALITY AS x(name,ord)
      WHERE btrim(x.name)<>'' AND lower(btrim(x.name))<>lower(btrim(m.nickname))),'') AS active_names,
    COALESCE((SELECT jsonb_agg(COALESCE(t.player_photos->((x.ord-1)::int),'""'::jsonb) ORDER BY x.ord)
      FROM regexp_split_to_table(COALESCE(t.players,''),'[,;\n\r·•|]+') WITH ORDINALITY AS x(name,ord)
      WHERE btrim(x.name)<>'' AND lower(btrim(x.name))<>lower(btrim(m.nickname))),'[]'::jsonb) AS active_photos,
    COALESCE((SELECT string_agg(btrim(x.name),', ' ORDER BY x.ord)
      FROM regexp_split_to_table(COALESCE(t.reserve_players,''),'[,;\n\r·•|]+') WITH ORDINALITY AS x(name,ord)
      WHERE btrim(x.name)<>'' AND lower(btrim(x.name))<>lower(btrim(m.nickname))),'') AS reserve_names
  FROM public.teams t JOIN moved m ON t.id IN (m.source_id,m.target_id)
), updated_teams AS (
  UPDATE public.teams t SET
    players=CASE WHEN t.id=c.target_id AND NOT c.to_reserve THEN concat_ws(', ',NULLIF(c.active_names,''),c.nickname) ELSE c.active_names END,
    player_photos=CASE WHEN t.id=c.target_id AND NOT c.to_reserve THEN c.active_photos||jsonb_build_array(c.avatar) ELSE c.active_photos END,
    reserve_players=CASE WHEN t.id=c.target_id AND c.to_reserve THEN concat_ws(', ',NULLIF(c.reserve_names,''),c.nickname) ELSE c.reserve_names END
  FROM cleaned_slots c WHERE t.id=c.id RETURNING t.id
)
SELECT m.id AS player_id,m.target_id AS team_id,m.user_id,m.to_reserve AS is_reserve
FROM moved m WHERE (SELECT count(*) FROM updated_teams)=2`;
const steamIdPattern=/^7656119\d{10}$/;

async function readJson(request){
  const raw=await request.text();
  if(raw.length>16000)throw httpError("Слишком большой запрос.",413);
  try{return JSON.parse(raw||"{}");}catch{throw httpError("Некорректный JSON.",400);}
}
async function currentUser(sql,request){
  const user=await getSessionUser(sql,request);
  if(!user)throw httpError("Войди в подтверждённый аккаунт.",401);
  return user;
}
function siteUrl(env){
  const raw=String(env.SITE_URL||"https://mvp-cs2-ranking.pages.dev").replace(/\/$/,"");
  const url=new URL(raw);
  if(url.protocol!=="https:")throw new Error("SITE_URL должен использовать HTTPS.");
  return url.origin;
}
function steamCallbackUrl(request){
  return new URL("/api/teams/steam/callback",new URL(request.url).origin).toString();
}
function steamNonceFresh(value){
  const m=String(value||"").match(/^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z)(.*)$/);
  if(!m)return false;
  const age=Date.now()-Date.parse(m[1]);
  return Number.isFinite(age)&&age>=-60000&&age<=600000;
}
async function steamStart(request,env,cors,sql){
  const user=await currentUser(sql,request);
  await sql`DELETE FROM public.mvp_steam_link_states WHERE expires_at<now()`;
  await sql`DELETE FROM public.mvp_steam_openid_nonces WHERE created_at<now()-interval '1 day'`;
  const state=crypto.randomUUID();
  await sql`INSERT INTO public.mvp_steam_link_states(state,user_id,expires_at) VALUES(${state}::uuid,${user.id}::uuid,now()+interval '10 minutes')`;
  const callback=steamCallbackUrl(request);
  const realm=new URL(request.url).origin+"/";
  const steam=new URL("https://steamcommunity.com/openid/login");
  const params={
    "openid.ns":"http://specs.openid.net/auth/2.0",
    "openid.mode":"checkid_setup",
    "openid.return_to":callback+"?state="+encodeURIComponent(state),
    "openid.realm":realm,
    "openid.identity":"http://specs.openid.net/auth/2.0/identifier_select",
    "openid.claimed_id":"http://specs.openid.net/auth/2.0/identifier_select"
  };
  Object.entries(params).forEach(([k,v])=>steam.searchParams.set(k,v));
  return json({ok:true,redirect:steam.toString()},200,cors);
}
async function steamCallback(request,env,cors,sql){
  const url=new URL(request.url),state=clean(url.searchParams.get("state"),64);
  const failUrl=new URL("/ranking",siteUrl(env));
  if(!/^[0-9a-f-]{36}$/i.test(state)){failUrl.searchParams.set("steam","error");return Response.redirect(failUrl.toString(),302);}
  const states=await sql`DELETE FROM public.mvp_steam_link_states WHERE state=${state}::uuid AND expires_at>now() RETURNING user_id`;
  if(!states.length){failUrl.searchParams.set("steam","expired");return Response.redirect(failUrl.toString(),302);}
  const params=new URLSearchParams();
  for(const [key,value] of url.searchParams.entries())if(key.startsWith("openid."))params.set(key,value);
  params.set("openid.mode","check_authentication");
  const verify=await fetch("https://steamcommunity.com/openid/login",{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"},body:params.toString()});
  const body=await verify.text();
  const claimed=url.searchParams.get("openid.claimed_id")||"";
  const identity=url.searchParams.get("openid.identity")||"";
  const match=claimed.match(/^https:\/\/steamcommunity\.com\/openid\/id\/(7656119\d{10})$/);
  const nonce=url.searchParams.get("openid.response_nonce")||"";
  const returnTo=url.searchParams.get("openid.return_to")||"";
  const signed=new Set((url.searchParams.get("openid.signed")||"").split(","));
  const requiredSigned=["op_endpoint","claimed_id","identity","return_to","response_nonce"];
  const expected=steamCallbackUrl(request)+"?state="+encodeURIComponent(state);
  if(!requiredSigned.every(key=>signed.has(key))||url.searchParams.get("openid.op_endpoint")!=="https://steamcommunity.com/openid/login"||!verify.ok||!/^is_valid:true\s*$/m.test(body)||!match||identity!==claimed||returnTo!==expected||!steamNonceFresh(nonce)){
    failUrl.searchParams.set("steam","verification_failed");return Response.redirect(failUrl.toString(),302);
  }
  const steamId=match[1],userId=states[0].user_id;
  try{
    await sql`INSERT INTO public.mvp_steam_openid_nonces(nonce) VALUES(${nonce})`;
    await sql`
      UPDATE public.mvp_auth_users
      SET steam_id64=${steamId},updated_at=now()
      WHERE id=${userId}::uuid
    `;
  }catch(error){
    if(String(error?.message||"").toLowerCase().includes("unique")){
      failUrl.searchParams.set("steam","already_linked");return Response.redirect(failUrl.toString(),302);
    }
    throw error;
  }
  failUrl.searchParams.set("steam","linked");
  return Response.redirect(failUrl.toString(),302);
}
async function handleApi(request,env,cors,sql){
  const url=new URL(request.url),path=url.pathname,method=request.method;

  if(path==="/api/teams/career"&&method==="GET"){
    const active=await currentUser(sql,request);
    const rows=await sql`SELECT id,nickname,retired_at,team_id FROM public.cs2_players WHERE auth_user_id=${active.id}::uuid AND is_banned=false ORDER BY (retired_at IS NULL) DESC,id LIMIT 1`;
    const captains=await sql`SELECT 1 FROM public.mvp_team_captains WHERE user_id=${active.id}::uuid LIMIT 1`;
    const player=rows[0];
    return json({ok:true,career_status:player?(player.retired_at?"retired":"player"):"user",player_id:player?.id??null,retired_at:player?.retired_at??null,is_captain:captains.length>0},200,cors);
  }
  if(path==="/api/teams/retire"&&method==="POST"){
    const active=await currentUser(sql,request),p=await readJson(request);
    if(p.confirm!==true)return fail("Подтверди завершение карьеры.",400,cors);
    const captains=await sql`SELECT 1 FROM public.mvp_team_captains WHERE user_id=${active.id}::uuid LIMIT 1`;
    if(captains.length)return fail("Сначала передай капитанство или закрой команду.",409,cors);
    const rows=await sql.query("WITH target AS MATERIALIZED (\n SELECT p.id,p.nickname,p.team_id,p.auth_user_id\n FROM public.cs2_players p\n WHERE p.auth_user_id=$1::uuid AND p.retired_at IS NULL AND p.is_banned=false\n   AND NOT EXISTS(SELECT 1 FROM public.mvp_team_captains c WHERE c.user_id=$1::uuid)\n FOR UPDATE OF p\n), members AS MATERIALIZED (\n SELECT m.team_id FROM public.mvp_team_memberships m\n WHERE m.user_id=$1::uuid AND m.status='active' AND EXISTS(SELECT 1 FROM target)\n), affected AS MATERIALIZED (\n SELECT team_id FROM target WHERE team_id IS NOT NULL UNION SELECT team_id FROM members\n), retired AS (\n UPDATE public.cs2_players p SET retired_at=now(),team_id=NULL,is_reserve=false\n FROM target t WHERE p.id=t.id RETURNING p.id,p.nickname,p.retired_at\n), membership AS (\n UPDATE public.mvp_team_memberships m SET status='left',is_reserve=false\n WHERE m.user_id=$1::uuid AND m.status='active' AND EXISTS(SELECT 1 FROM retired)\n RETURNING m.team_id\n), roster AS (\n UPDATE public.teams t SET\n players=COALESCE((SELECT string_agg(btrim(x.name),', ' ORDER BY x.ord)\n   FROM regexp_split_to_table(coalesce(t.players,''),'[,;\\n\\r·•|]+') WITH ORDINALITY AS x(name,ord)\n   WHERE btrim(x.name)<>'' AND NOT EXISTS(SELECT 1 FROM target p WHERE lower(btrim(x.name))=lower(btrim(p.nickname)))), ''),\n player_photos=COALESCE((SELECT jsonb_agg(COALESCE(t.player_photos->((x.ord-1)::int),'\"\"'::jsonb) ORDER BY x.ord)\n   FROM regexp_split_to_table(coalesce(t.players,''),'[,;\\n\\r·•|]+') WITH ORDINALITY AS x(name,ord)\n   WHERE btrim(x.name)<>'' AND NOT EXISTS(SELECT 1 FROM target p WHERE lower(btrim(x.name))=lower(btrim(p.nickname)))), '[]'::jsonb),\n reserve_players=COALESCE((SELECT string_agg(btrim(x.name),', ' ORDER BY x.ord)\n   FROM regexp_split_to_table(coalesce(t.reserve_players,''),'[,;\\n\\r·•|]+') WITH ORDINALITY AS x(name,ord)\n   WHERE btrim(x.name)<>'' AND NOT EXISTS(SELECT 1 FROM target p WHERE lower(btrim(x.name))=lower(btrim(p.nickname)))), '')\n FROM affected a WHERE t.id=a.team_id AND EXISTS(SELECT 1 FROM retired)\n RETURNING t.id\n), pending_joins AS (\n UPDATE public.mvp_team_join_applications SET status='rejected',reviewed_at=now()\n WHERE user_id=$1::uuid AND status='pending' AND EXISTS(SELECT 1 FROM retired)\n RETURNING id\n), pending_creations AS (\n UPDATE public.mvp_team_creation_requests SET status='rejected',reviewed_at=now(),moderator_note='Career retired'\n WHERE user_id=$1::uuid AND status='pending' AND EXISTS(SELECT 1 FROM retired)\n RETURNING id\n), social AS (\n UPDATE public.mvp_social_profiles SET looking_for_team=false,updated_at=now()\n WHERE user_id=$1::uuid AND EXISTS(SELECT 1 FROM retired) RETURNING user_id\n)\nSELECT id,nickname,retired_at FROM retired",[active.id]);
    if(!rows.length){
      const already=await sql`SELECT id,retired_at FROM public.cs2_players WHERE auth_user_id=${active.id}::uuid AND retired_at IS NOT NULL AND is_banned=false LIMIT 1`;
      if(already.length)return json({ok:true,career_status:"retired",retired_at:already[0].retired_at},200,cors);
      return fail("Активный профиль игрока не найден.",409,cors);
    }
    return json({ok:true,career_status:"retired",retired_at:rows[0].retired_at},200,cors);
  }
  if(path==="/api/teams/country"&&method==="POST"){
    const active=await currentUser(sql,request),p=await readJson(request);
    const teamId=String(p.team_id||"");
    const country=String(p.country_code||"").trim().toUpperCase();
    if(!/^\d+$/.test(teamId))return fail("Некорректная команда.",400,cors);
    if(country!==""&&!/^[A-Z]{2}$/.test(country))return fail("Выбери корректную страну.",400,cors);
    let allowed=canReview(active);
    if(!allowed){
      const captain=await sql`SELECT 1 FROM public.mvp_team_management_captains WHERE user_id=${active.id}::uuid AND team_id=${teamId}::bigint LIMIT 1`;
      allowed=Boolean(captain.length);
    }
    if(!allowed)return fail("Страну команды может менять только её капитан или администратор.",403,cors);
    const updated=await sql`UPDATE public.teams SET country_code=${country} WHERE id=${teamId}::bigint RETURNING id,country_code`;
    if(!updated.length)return fail("Команда не найдена.",404,cors);
    return json({ok:true,team:updated[0]},200,cors);
  }
  if(path==="/api/teams/profile-color"&&method==="POST"){
    const active=await currentUser(sql,request),p=await readJson(request);
    const teamId=String(p.team_id||"");
    const color=String(p.profile_color||"").trim().toLowerCase();
    if(!/^\d+$/.test(teamId))return fail("Некорректная команда.",400,cors);
    if(!/^#[0-9a-f]{6}$/.test(color))return fail("Укажи корректный HEX-цвет команды.",400,cors);
    let allowed=canReview(active);
    if(!allowed){
      const captain=await sql`SELECT 1 FROM public.mvp_team_management_captains WHERE user_id=${active.id}::uuid AND team_id=${teamId}::bigint LIMIT 1`;
      allowed=Boolean(captain.length);
    }
    if(!allowed)return fail("Изменять цвет может только капитан этой команды или администратор с правом управления командами.",403,cors);
    const updated=await sql`UPDATE public.teams SET profile_color=${color} WHERE id=${teamId}::bigint RETURNING id,profile_color`;
    if(!updated.length)return fail("Команда не найдена.",404,cors);
    return json({ok:true,team:updated[0]},200,cors);
  }
  if(path==="/api/teams/steam/start"&&method==="GET")return steamStart(request,env,cors,sql);
  if(path==="/api/teams/steam/callback"&&method==="GET")return steamCallback(request,env,cors,sql);
  if(path==='/api/teams/public-socials'&&method==='GET'){
    const teamId=String(url.searchParams.get('team_id')||'');
    if(!/^\d+$/.test(teamId))return fail('Некорректная команда.',400,cors);
    const rows=await sql`SELECT id,country_code,social_x_url,social_twitch_url,social_instagram_url,social_youtube_url,social_telegram_url FROM public.teams WHERE id=${teamId}::bigint AND is_banned=false LIMIT 1`;
    if(!rows.length)return fail('Команда не найдена.',404,cors);
    return json({ok:true,data:rows[0]},200,cors);
  }
  if(path==='/api/teams/public-roster'&&method==='GET'){
    const teamId=String(url.searchParams.get('team_id')||'');
    if(!/^\d+$/.test(teamId))return fail('Некорректная команда.',400,cors);
    const roster=await sql`
      SELECT * FROM (
        SELECT m.user_id,m.role,m.is_reserve,(m.role='captain' AND m.is_reserve) AS is_leader_only,COALESCE(NULLIF(m.avatar_url,''),p.photo_url,'') AS avatar_url,
          u.username,u.steam_id64,u.faceit_nickname,u.faceit_elo,u.faceit_profile_url,
          p.id AS player_id,p.nickname AS player_nickname,p.photo_url AS player_photo_url,false AS is_synthetic,p.country_code
        FROM public.mvp_team_memberships m JOIN public.mvp_auth_users u ON u.id=m.user_id
        JOIN public.teams t ON t.id=m.team_id AND t.is_banned=false
        LEFT JOIN LATERAL (
          SELECT cp.id,cp.nickname,cp.photo_url,cp.country_code FROM public.cs2_players cp
          WHERE (cp.team_id=m.team_id OR (m.role='captain' AND m.is_reserve AND cp.team_id IS NULL AND cp.auth_user_id=u.id)) AND (cp.auth_user_id=u.id OR
            (cp.auth_user_id IS NULL AND ((nullif(btrim(u.steam_id64),'') IS NOT NULL AND cp.steam_id64=u.steam_id64) OR lower(btrim(cp.nickname))=lower(btrim(u.username)))))
          ORDER BY CASE WHEN cp.auth_user_id=u.id THEN 0 ELSE 1 END,cp.id LIMIT 1
        ) p ON true
        WHERE m.team_id=${teamId}::bigint AND m.status='active' AND u.is_banned=false
        UNION ALL
        SELECT NULL::uuid,'player'::text,cp.is_reserve,false,COALESCE(cp.photo_url,''),
          cp.nickname,cp.steam_id64,cp.faceit_nickname,cp.faceit_elo,cp.faceit_profile_url,
          cp.id,cp.nickname,cp.photo_url,true,cp.country_code
        FROM public.cs2_players cp JOIN public.teams t ON t.id=cp.team_id AND t.is_banned=false
        WHERE cp.team_id=${teamId}::bigint AND cp.auth_user_id IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM public.mvp_team_memberships m JOIN public.mvp_auth_users u ON u.id=m.user_id
            WHERE m.team_id=cp.team_id AND m.status='active'
              AND ((nullif(btrim(cp.steam_id64),'') IS NOT NULL AND u.steam_id64=cp.steam_id64)
                OR lower(btrim(u.username))=lower(btrim(cp.nickname)))
          )
      ) roster_rows
      ORDER BY CASE role WHEN 'captain' THEN 0 WHEN 'vice_captain' THEN 1 ELSE 2 END,username
    `;
    return json({ok:true,roster},200,cors);
  }
  if(path==="/api/teams/my-membership"&&method==="GET"){
    const active=await currentUser(sql,request),teamId=String(url.searchParams.get("team_id")||"");
    if(!/^\d+$/.test(teamId))return fail("Некорректная команда.",400,cors);
    const rows=await sql`SELECT m.role,m.status FROM public.mvp_team_memberships m WHERE m.team_id=${teamId}::bigint AND m.user_id=${active.id}::uuid LIMIT 1`;
    const captain=await sql`SELECT 1 FROM public.mvp_team_management_captains WHERE team_id=${teamId}::bigint AND user_id=${active.id}::uuid LIMIT 1`;
    return json({ok:true,is_member:rows[0]?.status==="active",role:rows[0]?.role||null,is_captain:captain.length>0},200,cors);
  }
  if(path==="/api/teams/leave"&&method==="POST"){
    const active=await currentUser(sql,request),p=await readJson(request),teamId=String(p.team_id||"");
    if(!/^\d+$/.test(teamId))return fail("Некорректная команда.",400,cors);
    const captain=await sql`SELECT 1 FROM public.mvp_team_captains WHERE team_id=${teamId}::bigint AND user_id=${active.id}::uuid LIMIT 1`;
    if(captain.length)return fail("Капитан не может выйти из команды, пока не передаст капитанство или не закроет команду.",403,cors);
    const rows=await sql`
      WITH membership AS (
        UPDATE public.mvp_team_memberships SET status='left'
        WHERE team_id=${teamId}::bigint AND user_id=${active.id}::uuid AND status='active'
        RETURNING team_id,user_id
      ), detached AS (
        UPDATE public.cs2_players cp SET team_id=NULL,is_reserve=false
        FROM membership m WHERE cp.auth_user_id=m.user_id AND cp.team_id=m.team_id
        RETURNING cp.nickname
      ), cleaned AS (
        UPDATE public.teams t SET
          players=COALESCE((SELECT string_agg(btrim(x),' , ') FROM regexp_split_to_table(COALESCE(t.players,''),'[,;\\n\\r·•|]+') x WHERE btrim(x)<>'' AND lower(btrim(x))<>lower(${active.username})), ''),
          reserve_players=COALESCE((SELECT string_agg(btrim(x),' , ') FROM regexp_split_to_table(COALESCE(t.reserve_players,''),'[,;\\n\\r·•|]+') x WHERE btrim(x)<>'' AND lower(btrim(x))<>lower(${active.username})), '')
        FROM membership m WHERE t.id=m.team_id RETURNING t.id
      )
      SELECT team_id FROM membership
    `;
    if(!rows.length)return fail("Ты не состоишь в этой команде.",404,cors);
    return json({ok:true,left:true,team_id:teamId},200,cors);
  }
  if(path==="/api/teams/close"&&method==="POST"){
    const active=await currentUser(sql,request),p=await readJson(request),teamId=String(p.team_id||"");
    if(!/^\d+$/.test(teamId))return fail("Некорректная команда.",400,cors);
    const rows=await sql`
      WITH closed AS (
        UPDATE public.teams t
        SET is_closed=true,closed_at=now(),closed_by=${active.id}::uuid,
            players='',reserve_players='',player_photos='[]'::jsonb
        WHERE t.id=${teamId}::bigint AND t.is_closed=false
          AND NOT EXISTS(SELECT 1 FROM public.teams academy WHERE academy.academy_parent_id=t.id AND academy.is_closed=false)
          AND (${canReview(active)}::boolean OR EXISTS(SELECT 1 FROM public.mvp_team_management_captains c WHERE c.team_id=t.id AND c.user_id=${active.id}::uuid))
        RETURNING t.id
      ), cancelled_applications AS (
        UPDATE public.mvp_team_join_applications a SET status='rejected',reviewed_at=now(),reviewed_by=${active.id}::uuid
        FROM closed c WHERE a.team_id=c.id AND a.status='pending' RETURNING a.id
      ), removed_members AS (
        UPDATE public.mvp_team_memberships m SET status='removed'
        FROM closed c WHERE m.team_id=c.id AND m.status='active' RETURNING m.user_id
      ), detached_players AS (
        UPDATE public.cs2_players cp SET team_id=NULL,is_reserve=false
        FROM closed c WHERE cp.team_id=c.id RETURNING cp.id
      ), released_captain AS (
        DELETE FROM public.mvp_team_captains c USING closed x WHERE c.team_id=x.id RETURNING c.user_id
      )
      SELECT id FROM closed
    `;
    if(!rows.length)return fail("Команда не найдена, уже закрыта, недостаточно прав или сначала нужно закрыть активную академию.",403,cors);
    return json({ok:true,closed:true,team_id:teamId},200,cors);
  }
  if(path==="/api/teams/admin/restore"&&method==="POST"){
    const active=await currentUser(sql,request),p=await readJson(request),teamId=String(p.team_id||"");
    if(!/^\d+$/.test(teamId))return fail("Некорректная команда.",400,cors);
    if(!canReview(active))return fail("Нет прав на восстановление команды.",403,cors);
    const rows=await sql`UPDATE public.teams SET is_closed=false,closed_at=NULL,closed_by=NULL WHERE id=${teamId}::bigint AND is_closed=true RETURNING id,name`;
    if(!rows.length)return fail("Закрытая команда не найдена.",404,cors);
    return json({ok:true,team:rows[0]},200,cors);
  }
  if(path==="/api/teams/overview"&&method==="GET"){
    const active=await currentUser(sql,request);
    const [mine,member,applications,creation,managedTeams]=await Promise.all([
      sql`SELECT r.id,r.name,r.tag,r.logo_url,r.status,r.moderator_note,r.created_at FROM public.mvp_team_creation_requests r WHERE r.user_id=${active.id}::uuid ORDER BY r.created_at DESC LIMIT 10`,
      sql`SELECT m.team_id,m.role,m.avatar_url,t.name,t.tag,t.logo,t.id,t.academy_parent_id FROM public.mvp_team_memberships m JOIN public.teams t ON t.id=m.team_id WHERE m.user_id=${active.id}::uuid AND m.status='active' AND t.is_closed=false LIMIT 1`,
      sql`SELECT a.id,a.team_id,a.message,a.status,a.created_at,t.name team_name FROM public.mvp_team_join_applications a JOIN public.teams t ON t.id=a.team_id WHERE a.user_id=${active.id}::uuid ORDER BY a.created_at DESC LIMIT 20`,
      sql`SELECT id,name,tag,logo,points,profile_color,country_code,created_at,is_banned,academy_parent_id FROM public.teams WHERE is_banned=false AND is_closed=false ORDER BY points DESC NULLS LAST LIMIT 300`,
      sql`SELECT t.id,t.id AS team_id,t.name,t.tag,t.logo,t.academy_parent_id,'captain' AS role FROM public.teams t JOIN public.mvp_team_management_captains c ON c.team_id=t.id WHERE c.user_id=${active.id}::uuid ORDER BY t.academy_parent_id NULLS FIRST,t.id`
    ]);
    const requested=String(url.searchParams.get("team_id")||"");
    const chosen=requested?managedTeams.find(t=>String(t.id)===requested):managedTeams[0];
    if(requested&&!chosen&&String(member[0]?.id)!==requested)return fail("Нет доступа к этой команде.",403,cors);
    const selected=chosen||member[0]||null;
    const captain=chosen?[chosen]:[];
    let teamApplications=[],roster=[];
    const rosterTeamId=selected?.team_id||null;
    if(captain?.length){
      teamApplications=await sql`SELECT a.id,a.user_id,a.telegram,a.message,a.created_at,u.username,u.steam_id64,u.faceit_nickname,u.faceit_elo,u.faceit_profile_url FROM public.mvp_team_join_applications a JOIN public.mvp_auth_users u ON u.id=a.user_id WHERE a.team_id=${captain[0].team_id} AND a.status='pending' ORDER BY a.created_at ASC LIMIT 100`;
    }
    if(rosterTeamId){
      roster=await sql`
        SELECT * FROM (
          SELECT m.user_id,m.role,m.is_reserve,(m.role='captain' AND m.is_reserve) AS is_leader_only,COALESCE(NULLIF(m.avatar_url,''),p.photo_url,'') AS avatar_url,
            u.username,u.steam_id64,u.faceit_nickname,u.faceit_elo,u.faceit_profile_url,
            p.id AS player_id,p.nickname AS player_nickname,p.photo_url AS player_photo_url,false AS is_synthetic,p.country_code
          FROM public.mvp_team_memberships m JOIN public.mvp_auth_users u ON u.id=m.user_id
          LEFT JOIN LATERAL (
            SELECT cp.id,cp.nickname,cp.photo_url,cp.country_code FROM public.cs2_players cp
            WHERE (cp.team_id=m.team_id OR (m.role='captain' AND m.is_reserve AND cp.team_id IS NULL AND cp.auth_user_id=u.id)) AND (cp.auth_user_id=u.id OR
              (cp.auth_user_id IS NULL AND ((nullif(btrim(u.steam_id64),'') IS NOT NULL AND cp.steam_id64=u.steam_id64) OR lower(btrim(cp.nickname))=lower(btrim(u.username)))))
            ORDER BY CASE WHEN cp.auth_user_id=u.id THEN 0 ELSE 1 END,cp.id LIMIT 1
          ) p ON true
          WHERE m.team_id=${rosterTeamId}::bigint AND m.status='active' AND u.is_banned=false
          UNION ALL
          SELECT NULL::uuid,'player'::text,cp.is_reserve,false,COALESCE(cp.photo_url,''),
            cp.nickname,cp.steam_id64,cp.faceit_nickname,cp.faceit_elo,cp.faceit_profile_url,
            cp.id,cp.nickname,cp.photo_url,true,cp.country_code
          FROM public.cs2_players cp
          WHERE cp.team_id=${rosterTeamId}::bigint AND cp.auth_user_id IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM public.mvp_team_memberships m JOIN public.mvp_auth_users u ON u.id=m.user_id
              WHERE m.team_id=cp.team_id AND m.status='active'
                AND ((nullif(btrim(cp.steam_id64),'') IS NOT NULL AND u.steam_id64=cp.steam_id64)
                  OR lower(btrim(u.username))=lower(btrim(cp.nickname)))
            )
        ) roster_rows
        ORDER BY CASE role WHEN 'captain' THEN 0 WHEN 'vice_captain' THEN 1 ELSE 2 END,username
      `;
    }
    const faceit=await sql`SELECT faceit_nickname,faceit_profile_url,faceit_elo,faceit_skill_level FROM public.cs2_players WHERE auth_user_id=${active.id}::uuid OR (auth_user_id IS NULL AND nullif(btrim(${active.steam_id64||''}),'') IS NOT NULL AND steam_id64=${active.steam_id64||''}) ORDER BY CASE WHEN auth_user_id=${active.id}::uuid THEN 0 ELSE 1 END LIMIT 1`;
    return json({ok:true,is_captain:Boolean(captain?.length),steam_id64:active.steam_id64||null,faceit_nickname:faceit[0]?.faceit_nickname||active.faceit_nickname||null,faceit_elo:faceit[0]?.faceit_elo??active.faceit_elo??null,faceit_profile_url:faceit[0]?.faceit_profile_url||active.faceit_profile_url||null,creation_requests:mine,membership:selected,managed_teams:managedTeams,actual_membership:member[0]||null,my_applications:applications,teams:creation,team_applications:teamApplications,roster},200,cors);
  }
  if(path==="/api/teams/faceit-link"&&method==="POST"){
    const active=await currentUser(sql,request),p=await readJson(request);
    if(!env.FACEIT_API_KEY)return fail("FACEIT API сейчас не настроен на сервере.",503,cors);
    const nickname=clean(p.nickname,40);
    if(!/^[A-Za-z0-9_ -]{2,40}$/.test(nickname))return fail("Проверь ник FACEIT.",400,cors);
    const response=await fetch("https://open.faceit.com/data/v4/players?nickname="+encodeURIComponent(nickname),{headers:{authorization:"Bearer "+env.FACEIT_API_KEY,accept:"application/json"}});
    if(!response.ok)return fail(response.status===404?"Профиль FACEIT не найден.":"FACEIT временно недоступен.",502,cors);
    const faceit=await response.json(),cs2=faceit.games?.cs2||{},elo=Number(cs2.faceit_elo);
    const safeElo=Number.isFinite(elo)?Math.max(0,Math.floor(elo)):null;
    const profileUrl="https://www.faceit.com/en/players/"+encodeURIComponent(faceit.nickname||nickname);
    await sql`UPDATE public.mvp_auth_users SET faceit_nickname=${faceit.nickname||nickname},faceit_elo=${safeElo},faceit_profile_url=${profileUrl},updated_at=now() WHERE id=${active.id}::uuid`;
    await sql`UPDATE public.cs2_players SET faceit_nickname=${faceit.nickname||nickname},faceit_profile_url=${profileUrl},faceit_elo=${safeElo},faceit_skill_level=${Number.isFinite(Number(cs2.skill_level))?Math.floor(Number(cs2.skill_level)):null} WHERE auth_user_id=${active.id}::uuid OR (auth_user_id IS NULL AND nullif(btrim(${active.steam_id64||''}),'') IS NOT NULL AND steam_id64=${active.steam_id64||''})`;
    return json({ok:true,faceit:{nickname:faceit.nickname||nickname,elo:safeElo,profile_url:profileUrl}},200,cors);
  }
  if(path==="/api/teams/academy"&&method==="POST"){
    const active=await currentUser(sql,request),p=await readJson(request);
    const parent=String(p.parent_team_id||""),name=clean(p.name,80),tag=clean(p.tag,12);
    if(!/^\d+$/.test(parent)||name.length<2||!/^[-A-Za-z0-9_]{2,12}$/.test(tag))return fail("Проверь название и тег академии.",400,cors);
    const rows=await sql`INSERT INTO public.teams(name,tag,logo,profile_color,country_code,academy_parent_id)
      SELECT ${name},${tag},t.logo,t.profile_color,t.country_code,t.id
      FROM public.teams t JOIN public.mvp_team_captains c ON c.team_id=t.id
      WHERE t.id=${parent}::bigint AND c.user_id=${active.id}::uuid AND t.academy_parent_id IS NULL AND NOT t.is_closed AND NOT t.is_banned
      ON CONFLICT(academy_parent_id) WHERE academy_parent_id IS NOT NULL AND is_closed=false DO NOTHING RETURNING id,name,tag,academy_parent_id`;
    if(!rows.length)return fail("Академия уже существует либо нет прав капитана основной команды.",409,cors);
    return json({ok:true,team:rows[0]},201,cors);
  }
  if(path==="/api/teams/create-request"&&method==="POST"){
    const active=await currentUser(sql,request),p=await readJson(request);
    const name=clean(p.name,80),tag=clean(p.tag,12),logo=clean(p.logo_url,2000),telegram=clean(p.telegram,80),profileColor=clean(p.profile_color,7).toLowerCase(),countryCode=clean(p.country_code,2).toUpperCase();
    if(name.length<2||!/^[-A-Za-z0-9_]{2,12}$/.test(tag))return fail("Название должно быть от 2 до 80 символов, тег — 2–12 латинских букв, цифр, _ или -.",400,cors);
    if(!/^@[A-Za-z0-9_]{5,32}$/.test(telegram))return fail("Укажи Telegram username в формате @username.",400,cors);
    if(!/^#[0-9a-f]{6}$/.test(profileColor))return fail("Укажи корректный HEX-цвет команды.",400,cors);
    if(countryCode!==""&&!/^[A-Z]{2}$/.test(countryCode))return fail("Укажи код страны из двух латинских букв.",400,cors);
    if(!logo||!/^https:\/\//i.test(logo))return fail("Загрузи логотип команды в формате HTTPS.",400,cors);
    const existing=await sql`SELECT id FROM public.mvp_team_creation_requests WHERE user_id=${active.id}::uuid AND status='pending' LIMIT 1`;
    const alreadyCaptain=await sql`SELECT 1 FROM public.mvp_team_captains WHERE user_id=${active.id}::uuid LIMIT 1`;
    const activeMember=await sql`SELECT 1 FROM public.mvp_team_memberships WHERE user_id=${active.id}::uuid AND status='active' LIMIT 1`;
    if(existing.length)return fail("У тебя уже есть заявка на создание команды.",409,cors);
    if(alreadyCaptain.length||activeMember.length)return fail("Перед созданием команды нужно выйти из текущей команды.",409,cors);
    const rows=await sql`INSERT INTO public.mvp_team_creation_requests(user_id,name,tag,logo_url,telegram,profile_color,country_code) VALUES(${active.id}::uuid,${name},${tag},${logo},${telegram},${profileColor},${countryCode}) RETURNING id,status,created_at`;
    return json({ok:true,request:rows[0]},201,cors);
  }
  if(path==="/api/teams/join-request"&&method==="POST"){
    const active=await currentUser(sql,request),p=await readJson(request);
    const teamId=String(p.team_id||"");
    if(!/^\d+$/.test(teamId))return fail("Некорректная команда.",400,cors);
    const telegram=clean(p.telegram,80),message=clean(p.message,1200);
    if(!/^@[A-Za-z0-9_]{5,32}$/.test(telegram))return fail("Укажи Telegram в формате @username.",400,cors);
    if(message.length<10)return fail("Напиши короткую заявку (минимум 10 символов).",400,cors);
    const team=await sql`SELECT id FROM public.teams WHERE id=${teamId}::bigint AND is_banned=false AND is_closed=false LIMIT 1`;
    if(!team.length)return fail("Команда не найдена.",404,cors);
    const membership=await sql`SELECT 1 FROM public.mvp_team_memberships WHERE user_id=${active.id}::uuid AND status='active' LIMIT 1`;
    if(membership.length)return fail("Сначала выйди из текущей команды, чтобы подать заявку в другую.",409,cors);
    const otherPending=await sql`SELECT 1 FROM public.mvp_team_join_applications WHERE user_id=${active.id}::uuid AND status='pending' AND team_id<>${teamId}::bigint LIMIT 1`;
    if(otherPending.length)return fail("У тебя уже есть ожидающая заявка в другую команду.",409,cors);
    const rows=await sql`INSERT INTO public.mvp_team_join_applications(team_id,user_id,telegram,message) VALUES(${teamId}::bigint,${active.id}::uuid,${telegram},${message}) ON CONFLICT(team_id,user_id) DO UPDATE SET telegram=EXCLUDED.telegram,message=EXCLUDED.message,status='pending',created_at=now(),reviewed_at=NULL RETURNING id,status`;
    return json({ok:true,application:rows[0]},201,cors);
  }
  if(path==="/api/teams/review-join"&&method==="POST"){
    const active=await currentUser(sql,request),p=await readJson(request),id=String(p.application_id||""),decision=p.decision==="accept"?"accepted":p.decision==="reject"?"rejected":"";
    if(!/^\d+$/.test(id)||!decision)return fail("Некорректное решение.",400,cors);
    if(decision==='accepted'){
      const target=await sql`SELECT a.team_id,(SELECT count(*)::int FROM public.mvp_team_memberships m WHERE m.team_id=a.team_id AND m.status='active' AND m.is_reserve=false) AS listed FROM public.mvp_team_join_applications a JOIN public.teams t ON t.id=a.team_id JOIN public.mvp_team_management_captains c ON c.team_id=a.team_id WHERE a.id=${id}::bigint AND c.user_id=${active.id}::uuid AND a.status='pending' LIMIT 1`;
      if(target.length&&target[0].listed>=5)return fail('В команде уже заполнен состав из пяти игроков.',409,cors);
    }
    const rows=await sql`
      WITH updated AS (
        UPDATE public.mvp_team_join_applications a
        SET status=${decision},reviewed_at=now()
        FROM public.mvp_team_management_captains c
        WHERE a.id=${id}::bigint AND c.team_id=a.team_id
          AND c.user_id=${active.id}::uuid AND a.status='pending'
          AND EXISTS(SELECT 1 FROM public.teams t WHERE t.id=a.team_id AND t.is_closed=false)
          AND EXISTS(
            SELECT 1 FROM public.mvp_auth_users au
            WHERE au.id=a.user_id AND au.email_verified_at IS NOT NULL AND au.is_banned=false
          )
        RETURNING a.team_id,a.user_id,a.status
      ), applicant AS MATERIALIZED (
        SELECT u.team_id,u.user_id,au.username,au.steam_id64,au.faceit_nickname,au.faceit_elo,au.faceit_profile_url,
          existing.id AS existing_player_id,
          COALESCE(existing.nickname,
            CASE WHEN EXISTS(
              SELECT 1 FROM public.cs2_players p
              WHERE lower(btrim(p.nickname))=lower(btrim(au.username))
            ) THEN (
              SELECT au.username||' ('||n::text||')'
              FROM generate_series(2,999) n
              WHERE NOT EXISTS(
                SELECT 1 FROM public.cs2_players p
                WHERE lower(btrim(p.nickname))=lower(btrim(au.username||' ('||n::text||')'))
              )
              LIMIT 1
            ) ELSE au.username END
          ) AS player_nickname
        FROM updated u
        JOIN public.mvp_auth_users au ON au.id=u.user_id
        LEFT JOIN LATERAL (
          SELECT p.id,p.nickname
          FROM public.cs2_players p
          WHERE (p.team_id=u.team_id OR p.team_id IS NULL)
            AND (
              p.auth_user_id=u.user_id
              OR (p.auth_user_id IS NULL AND (
                (nullif(btrim(au.steam_id64),'') IS NOT NULL AND p.steam_id64=au.steam_id64)
                OR lower(btrim(p.nickname))=lower(btrim(au.username))
              ))
            )
          ORDER BY
            CASE WHEN p.auth_user_id=u.user_id THEN 0 ELSE 1 END,
            CASE WHEN nullif(btrim(au.steam_id64),'') IS NOT NULL AND p.steam_id64=au.steam_id64 THEN 0 ELSE 1 END,
            CASE WHEN p.team_id=u.team_id THEN 0 ELSE 1 END,
            p.id
          LIMIT 1
        ) existing ON true
        WHERE u.status='accepted' AND au.email_verified_at IS NOT NULL AND au.is_banned=false
      ), membership AS (
        INSERT INTO public.mvp_team_memberships(team_id,user_id,role,status)
        SELECT team_id,user_id,'player','active' FROM applicant
        ON CONFLICT(team_id,user_id) DO UPDATE SET status='active',role='player',is_reserve=false
        RETURNING user_id
      ), team_roster AS (
        UPDATE public.teams t SET players=CASE
          WHEN btrim(coalesce(t.players,''))='' THEN applicant.player_nickname
          WHEN EXISTS(
            SELECT 1 FROM regexp_split_to_table(coalesce(t.players,''),'[,;\\n\\r·•|]+') AS roster_item(value)
            WHERE lower(btrim(roster_item.value))=lower(applicant.player_nickname)
          ) THEN t.players
          ELSE t.players||', '||applicant.player_nickname END
        FROM applicant WHERE t.id=applicant.team_id RETURNING t.id
      ), player_updated AS (
        UPDATE public.cs2_players p SET auth_user_id=applicant.user_id,team_id=applicant.team_id,is_reserve=false,
          steam_id64=CASE WHEN coalesce(btrim(p.steam_id64),'')='' THEN coalesce(applicant.steam_id64,'') ELSE p.steam_id64 END,
          faceit_nickname=coalesce(applicant.faceit_nickname,p.faceit_nickname),
          faceit_elo=coalesce(applicant.faceit_elo,p.faceit_elo),
          faceit_profile_url=coalesce(applicant.faceit_profile_url,p.faceit_profile_url)
        FROM applicant WHERE p.id=applicant.existing_player_id RETURNING p.id
      ), player_inserted AS (
        INSERT INTO public.cs2_players(auth_user_id,nickname,photo_url,steam_id64,team_id,faceit_nickname,faceit_elo,faceit_profile_url)
        SELECT applicant.user_id,applicant.player_nickname,'',coalesce(applicant.steam_id64,''),applicant.team_id,
          coalesce(applicant.faceit_nickname,''),applicant.faceit_elo,coalesce(applicant.faceit_profile_url,'')
        FROM applicant WHERE applicant.existing_player_id IS NULL
        RETURNING id
      )
      SELECT updated.team_id,updated.user_id,updated.status FROM updated
    `;
    if(!rows.length)return fail("Заявка не найдена, уже рассмотрена или аккаунт не подтверждён.",403,cors);
    return json({ok:true,status:rows[0].status},200,cors);
  }
  // Captain + reserve is the non-playing leader mode; normal reserve members are unaffected.
  if(path==="/api/teams/leader-mode"&&method==="POST"){
    const active=await currentUser(sql,request),p=await readJson(request),teamId=String(p.team_id||"");
    if(!/^\d+$/.test(teamId)||typeof p.leader_only!=="boolean")return fail("Некорректный режим руководителя.",400,cors);
    const rows=await sql.query("WITH target AS MATERIALIZED (\n SELECT t.id,t.players,t.reserve_players,t.player_photos,m.user_id,m.is_reserve,u.username,u.steam_id64,m.avatar_url\n FROM public.teams t JOIN public.mvp_team_captains c ON c.team_id=t.id AND c.user_id=$2::uuid\n JOIN public.mvp_team_memberships m ON m.team_id=t.id AND m.user_id=c.user_id AND m.status='active' AND m.role='captain'\n JOIN public.mvp_auth_users u ON u.id=c.user_id AND u.is_banned=false\n WHERE t.id=$1::bigint AND NOT t.is_closed AND NOT t.is_banned FOR UPDATE OF t,m\n), identity AS MATERIALIZED (\n SELECT t.*,p.id AS player_id,COALESCE(p.nickname,t.username) AS nickname,COALESCE(NULLIF(p.photo_url,''),t.avatar_url,'') AS photo\n FROM target t LEFT JOIN LATERAL (\n SELECT cp.id,cp.nickname,cp.photo_url FROM public.cs2_players cp\n WHERE (cp.team_id=t.id OR cp.team_id IS NULL) AND cp.is_banned=false AND cp.retired_at IS NULL\n AND (cp.auth_user_id=t.user_id OR (cp.auth_user_id IS NULL AND cp.team_id=t.id AND\n ((NULLIF(btrim(t.steam_id64),'') IS NOT NULL AND cp.steam_id64=t.steam_id64) OR lower(btrim(cp.nickname))=lower(btrim(t.username)))))\n ORDER BY (cp.auth_user_id=t.user_id) DESC NULLS LAST,(cp.team_id=t.id) DESC NULLS LAST,cp.id LIMIT 1\n ) p ON true\n), slots AS MATERIALIZED (\n SELECT btrim(n.value) AS nickname,n.ord,COALESCE(i.player_photos->((n.ord-1)::int),'\"\"'::jsonb) AS photo\n FROM identity i CROSS JOIN LATERAL regexp_split_to_table(COALESCE(i.players,''),'[,;\\n\\r·•|]+') WITH ORDINALITY AS n(value,ord) WHERE btrim(n.value)<>''\n), eligible AS MATERIALIZED (\n SELECT i.* FROM identity i WHERE $3::boolean OR (\n i.player_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.cs2_players other WHERE other.auth_user_id=i.user_id AND other.team_id IS NOT NULL AND other.team_id<>i.id)\n AND (SELECT count(*) FROM slots s WHERE lower(s.nickname)<>lower(btrim(i.nickname)))<5\n AND (SELECT count(*) FROM public.mvp_team_memberships m WHERE m.team_id=i.id AND m.status='active' AND m.is_reserve=false AND m.user_id<>i.user_id)<5)\n), planned AS (\n SELECT s.* FROM slots s,eligible i WHERE lower(s.nickname)<>lower(btrim(i.nickname)) OR NOT $3::boolean\n UNION ALL SELECT i.nickname,COALESCE((SELECT max(ord) FROM slots),0)+1,to_jsonb(i.photo)\n FROM eligible i WHERE NOT $3::boolean AND NOT EXISTS(SELECT 1 FROM slots s WHERE lower(s.nickname)=lower(btrim(i.nickname)))\n), changed_team AS (\n UPDATE public.teams t SET players=COALESCE((SELECT string_agg(nickname,', ' ORDER BY ord) FROM planned),''),\n player_photos=COALESCE((SELECT jsonb_agg(photo ORDER BY ord) FROM planned),'[]'::jsonb),\n reserve_players=COALESCE((SELECT string_agg(btrim(n.value),', ' ORDER BY n.ord)\n FROM regexp_split_to_table(COALESCE(i.reserve_players,''),'[,;\\n\\r·•|]+') WITH ORDINALITY AS n(value,ord)\n WHERE btrim(n.value)<>'' AND lower(btrim(n.value))<>lower(btrim(i.nickname))), '')\n FROM eligible i WHERE t.id=i.id RETURNING t.id\n), changed_membership AS (\n UPDATE public.mvp_team_memberships m SET is_reserve=$3::boolean FROM eligible i JOIN changed_team t ON t.id=i.id\n WHERE m.team_id=i.id AND m.user_id=i.user_id AND m.role='captain' AND m.status='active' RETURNING m.team_id,m.user_id\n), changed_player AS (\n UPDATE public.cs2_players p SET is_reserve=$3::boolean,team_id=CASE WHEN $3::boolean THEN p.team_id ELSE i.id END,\n photo_url=CASE WHEN $3::boolean AND COALESCE(p.photo_url,'')='' THEN COALESCE((SELECT NULLIF(s.photo #>> '{}','') FROM slots s WHERE lower(s.nickname)=lower(btrim(i.nickname)) ORDER BY s.ord LIMIT 1),p.photo_url) ELSE p.photo_url END\n FROM eligible i JOIN changed_membership m ON m.team_id=i.id AND m.user_id=i.user_id\n WHERE p.id=i.player_id AND (p.team_id=i.id OR (p.team_id IS NULL AND NOT $3::boolean)) RETURNING p.id\n) SELECT m.team_id,$3::boolean AS is_leader_only FROM changed_membership m",[teamId,active.id,p.leader_only]);
    if(!rows.length)return fail("Изменить режим может только капитан этой команды. Для возврата в состав необходимо свободное место и привязанный профиль игрока.",409,cors);
    return json({ok:true,member:rows[0]},200,cors);
  }
  if(path==="/api/teams/match-winrate"&&method==="GET"){
    const teamId=String(url.searchParams.get("team_id")||"");
    if(!/^\d+$/.test(teamId))return fail("Некорректная команда.",400,cors);
    const rows=await sql.query("SELECT count(m.id)::int AS matches,\n count(m.id) FILTER(WHERE CASE WHEN m.team_id=t.id THEN m.team_score>m.opponent_score ELSE m.opponent_score>m.team_score END)::int AS wins,\n count(m.id) FILTER(WHERE m.team_score=m.opponent_score)::int AS draws\n FROM public.teams t LEFT JOIN public.team_matches m ON m.match_status='completed' AND m.team_score IS NOT NULL AND m.opponent_score IS NOT NULL\n AND (m.team_id=t.id OR m.opponent_team_id=t.id OR (m.opponent_team_id IS NULL AND lower(btrim(m.opponent_name))=lower(btrim(t.name))))\n WHERE t.id=$1::bigint AND t.is_banned=false GROUP BY t.id",[teamId]);
    if(!rows.length)return fail("Команда не найдена.",404,cors);
    return json({ok:true,data:rows[0]},200,cors);
  }
  if(path==="/api/teams/member-role"&&method==="POST"){
    const active=await currentUser(sql,request),p=await readJson(request),teamId=String(p.team_id||""),memberId=String(p.user_id||""),role=clean(p.role,20);
    if(!/^\d+$/.test(teamId)||!/^([0-9a-f-]{36})$/i.test(memberId)||!["player","vice_captain","coach"].includes(role))return fail("Некорректные данные роли.",400,cors);
    const rows=await sql.query("WITH team AS MATERIALIZED (\n SELECT t.id FROM public.teams t JOIN public.mvp_team_management_captains c ON c.team_id=t.id AND c.user_id=$2::uuid\n WHERE t.id=$1::bigint AND NOT t.is_closed AND NOT t.is_banned FOR UPDATE OF t\n), target AS MATERIALIZED (\n SELECT m.team_id,m.user_id FROM public.mvp_team_memberships m JOIN team t ON t.id=m.team_id\n WHERE m.user_id=$3::uuid AND m.status='active' AND m.role<>'captain' FOR UPDATE OF m\n), previous AS (\n UPDATE public.mvp_team_memberships m SET role='player' FROM target x\n WHERE $4::text='vice_captain' AND m.team_id=x.team_id AND m.user_id<>x.user_id AND m.status='active' AND m.role='vice_captain' RETURNING m.user_id\n) UPDATE public.mvp_team_memberships m SET role=$4::text FROM target x WHERE m.team_id=x.team_id AND m.user_id=x.user_id RETURNING m.user_id,m.role",[teamId,active.id,memberId,role]);
    if(!rows.length)return fail("Нет прав капитана или участник не найден.",403,cors);
    return json({ok:true,member:rows[0]},200,cors);
  }
  if(path==="/api/teams/academy-transfer"&&method==="POST"){
    const active=await currentUser(sql,request),p=await readJson(request);
    const from=String(p.team_id||""),to=String(p.target_team_id||""),userId=String(p.user_id||""),playerId=String(p.player_id||"");
    if(!/^\d+$/.test(from)||!/^\d+$/.test(to)||from===to||Boolean(userId)===Boolean(playerId)||
      (userId&&!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId))||(playerId&&!/^\d+$/.test(playerId)))return fail("Некорректные данные перевода.",400,cors);
    const rows=await sql.query(ACADEMY_TRANSFER_SQL,[from,to,active.id,userId||null,playerId||null]);
    if(!rows.length)return fail("Перевод недоступен: проверь права на оба состава, связь академии с основной командой и профиль игрока. Капитана переводить нельзя.",409,cors);
    return json({ok:true,member:rows[0]},200,cors);
  }
  if(path==="/api/teams/member-status"&&method==="POST"){
    const active=await currentUser(sql,request),p=await readJson(request),teamId=String(p.team_id||""),playerId=String(p.player_id||""),memberId=String(p.user_id||""),action=clean(p.action,20);
    if(!/^\d+$/.test(teamId)||!["reserve","active","kick"].includes(action))return fail("Некорректные данные управления составом.",400,cors);
    if(playerId){
      if(!/^\d+$/.test(playerId))return fail("Некорректный ID игрока.",400,cors);
      const rows=await sql`
        WITH target AS MATERIALIZED (
          SELECT cp.id,cp.team_id,cp.nickname,cp.is_reserve FROM public.cs2_players cp
          JOIN public.teams t ON t.id=cp.team_id AND t.is_banned=false
          JOIN public.mvp_team_management_captains c ON c.team_id=cp.team_id AND c.user_id=${active.id}::uuid
          WHERE cp.id=${playerId}::bigint AND cp.team_id=${teamId}::bigint AND cp.auth_user_id IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM public.mvp_team_memberships m JOIN public.mvp_auth_users u ON u.id=m.user_id
              WHERE m.team_id=cp.team_id AND m.status='active'
                AND ((nullif(btrim(cp.steam_id64),'') IS NOT NULL AND u.steam_id64=cp.steam_id64)
                  OR lower(btrim(u.username))=lower(btrim(cp.nickname)))
            )
          FOR UPDATE OF cp
        ), capacity AS MATERIALIZED (
          SELECT target.*,(SELECT count(*)::int FROM public.cs2_players other
            WHERE other.team_id=target.team_id AND other.is_reserve=false AND other.id<>target.id) AS main_count
          FROM target
        ), updated_player AS (
          UPDATE public.cs2_players cp
          SET team_id=CASE WHEN ${action}='kick' THEN NULL ELSE c.team_id END,
              is_reserve=(${action}='reserve')
          FROM capacity c
          WHERE cp.id=c.id AND (${action}<>'active' OR cp.is_reserve=true OR c.main_count<5)
          RETURNING cp.id,cp.team_id,c.team_id AS original_team_id,c.nickname
        ), updated_team AS (
          UPDATE public.teams t
          SET players=CASE WHEN ${action}='active' THEN
                CASE WHEN EXISTS(SELECT 1 FROM regexp_split_to_table(COALESCE(t.players,''),'[,;\\n\\r·•|]+') item WHERE lower(btrim(item))=lower(c.nickname))
                  THEN t.players ELSE concat_ws(', ',NULLIF(btrim(t.players),''),c.nickname) END
              ELSE array_to_string(ARRAY(SELECT btrim(item.value)
                FROM regexp_split_to_table(COALESCE(t.players,''),'[,;\\n\\r·•|]+') WITH ORDINALITY AS item(value,ordinality)
                WHERE btrim(item.value)<>'' AND lower(btrim(item.value))<>lower(c.nickname) ORDER BY item.ordinality),', ') END,
              reserve_players=CASE WHEN ${action}='reserve' THEN
                CASE WHEN EXISTS(SELECT 1 FROM regexp_split_to_table(COALESCE(t.reserve_players,''),'[,;\\n\\r·•|]+') item WHERE lower(btrim(item))=lower(c.nickname))
                  THEN t.reserve_players ELSE concat_ws(', ',NULLIF(btrim(t.reserve_players),''),c.nickname) END
              ELSE array_to_string(ARRAY(SELECT btrim(item.value)
                FROM regexp_split_to_table(COALESCE(t.reserve_players,''),'[,;\\n\\r·•|]+') WITH ORDINALITY AS item(value,ordinality)
                WHERE btrim(item.value)<>'' AND lower(btrim(item.value))<>lower(c.nickname) ORDER BY item.ordinality),', ') END
          FROM capacity c JOIN updated_player u ON u.id=c.id
          WHERE t.id=c.team_id RETURNING t.id
        )
        SELECT u.id AS player_id,u.team_id FROM updated_player u
        JOIN updated_team t ON t.id=u.original_team_id
      `;
      if(!rows.length){
        const target=await sql`SELECT 1 FROM public.cs2_players cp JOIN public.mvp_team_management_captains c ON c.team_id=cp.team_id AND c.user_id=${active.id}::uuid WHERE cp.id=${playerId}::bigint AND cp.team_id=${teamId}::bigint AND cp.auth_user_id IS NULL`;
        if(!target.length)return fail("Нет прав капитана или искусственный игрок не найден.",403,cors);
        if(action==="active")return fail("В основном составе уже пять игроков. Сначала освободи место.",409,cors);
        return fail("Не удалось изменить состав игрока.",409,cors);
      }
      return json({ok:true,member:rows[0]},200,cors);
    }
    if(!/^([0-9a-f-]{36})$/i.test(memberId))return fail("Некорректные данные управления составом.",400,cors);
    const rows=await sql`
      WITH target AS MATERIALIZED (
        SELECT m.team_id,m.user_id,m.role,m.is_reserve,u.username,u.steam_id64,
          COALESCE(p.nickname,u.username) AS player_nickname
        FROM public.mvp_team_memberships m
        JOIN public.mvp_team_management_captains c ON c.team_id=m.team_id AND c.user_id=${active.id}::uuid
        JOIN public.mvp_auth_users u ON u.id=m.user_id
        JOIN public.teams t ON t.id=m.team_id AND t.is_banned=false
        LEFT JOIN public.cs2_players p ON p.steam_id64=u.steam_id64 AND p.team_id=m.team_id
        WHERE m.team_id=${teamId}::bigint AND m.user_id=${memberId}::uuid
          AND m.status='active' AND m.role<>'captain'
        FOR UPDATE OF m
      ),
      capacity AS MATERIALIZED (
        SELECT target.*,
          (SELECT count(*)::int FROM public.mvp_team_memberships other
           WHERE other.team_id=target.team_id AND other.status='active'
             AND other.is_reserve=false AND other.user_id<>target.user_id) AS main_count
        FROM target
      ),
      updated_membership AS (
        UPDATE public.mvp_team_memberships m
        SET status=CASE WHEN ${action}='kick' THEN 'removed' ELSE 'active' END,
            is_reserve=(${action}='reserve')
        FROM capacity c
        WHERE m.team_id=c.team_id AND m.user_id=c.user_id
          AND (${action}<>'active' OR m.is_reserve=true OR c.main_count<5)
        RETURNING m.team_id,m.user_id,m.status,m.is_reserve
      ),
      updated_player AS (
        UPDATE public.cs2_players p
        SET team_id=CASE WHEN ${action}='kick' THEN NULL ELSE u.team_id END,
            is_reserve=(${action}='reserve')
        FROM updated_membership u JOIN capacity c ON c.team_id=u.team_id AND c.user_id=u.user_id
        WHERE p.steam_id64=c.steam_id64 AND p.team_id=u.team_id
        RETURNING p.id
      ),
      updated_team AS (
        UPDATE public.teams t
        SET players=CASE
              WHEN ${action}='active' THEN
                CASE WHEN EXISTS(
                  SELECT 1 FROM regexp_split_to_table(COALESCE(t.players,''),'[,;\\n\\r·•|]+') item
                  WHERE lower(btrim(item))=lower(c.player_nickname)
                ) THEN t.players ELSE concat_ws(', ',NULLIF(btrim(t.players),''),c.player_nickname) END
              ELSE array_to_string(ARRAY(
                SELECT btrim(item.value) FROM regexp_split_to_table(COALESCE(t.players,''),'[,;\\n\\r·•|]+')
                  WITH ORDINALITY AS item(value,ordinality)
                WHERE btrim(item.value)<>'' AND lower(btrim(item.value))<>lower(c.player_nickname)
                ORDER BY item.ordinality
              ),', ')
            END,
            reserve_players=CASE
              WHEN ${action}='reserve' THEN
                CASE WHEN EXISTS(
                  SELECT 1 FROM regexp_split_to_table(COALESCE(t.reserve_players,''),'[,;\\n\\r·•|]+') item
                  WHERE lower(btrim(item))=lower(c.player_nickname)
                ) THEN t.reserve_players ELSE concat_ws(', ',NULLIF(btrim(t.reserve_players),''),c.player_nickname) END
              ELSE array_to_string(ARRAY(
                SELECT btrim(item.value) FROM regexp_split_to_table(COALESCE(t.reserve_players,''),'[,;\\n\\r·•|]+')
                  WITH ORDINALITY AS item(value,ordinality)
                WHERE btrim(item.value)<>'' AND lower(btrim(item.value))<>lower(c.player_nickname)
                ORDER BY item.ordinality
              ),', ')
            END
        FROM capacity c JOIN updated_membership u ON u.team_id=c.team_id AND u.user_id=c.user_id
        WHERE t.id=c.team_id
        RETURNING t.id
      )
      SELECT u.team_id,u.user_id,u.status,u.is_reserve
      FROM updated_membership u JOIN updated_team t ON t.id=u.team_id
    `;
    if(!rows.length){
      const target=await sql`SELECT 1 FROM public.mvp_team_memberships m JOIN public.mvp_team_management_captains c ON c.team_id=m.team_id AND c.user_id=${active.id}::uuid WHERE m.team_id=${teamId}::bigint AND m.user_id=${memberId}::uuid AND m.status='active' AND m.role<>'captain'`;
      if(!target.length)return fail("Нет прав капитана или участник не найден.",403,cors);
      if(action==="active")return fail("В основном составе уже пять игроков. Сначала освободи место.",409,cors);
      return fail("Не удалось изменить состав игрока.",409,cors);
    }
    return json({ok:true,member:rows[0]},200,cors);
  }
  if(path==="/api/teams/member-avatar"&&method==="POST"){
    const active=await currentUser(sql,request),p=await readJson(request),teamId=String(p.team_id||""),memberId=String(p.user_id||""),playerId=String(p.player_id||""),avatar=clean(p.avatar_url,2000);
    if(!/^\d+$/.test(teamId)||(avatar&&!/^https:\/\//i.test(avatar)))return fail("Некорректные данные аватара.",400,cors);
    if(playerId){
      if(!/^\d+$/.test(playerId))return fail("Некорректный ID игрока.",400,cors);
      const rows=await sql`UPDATE public.cs2_players cp SET photo_url=${avatar}
        FROM public.mvp_team_management_captains c
        WHERE cp.id=${playerId}::bigint AND cp.team_id=${teamId}::bigint
          AND cp.auth_user_id IS NULL AND c.team_id=cp.team_id AND c.user_id=${active.id}::uuid
          AND NOT EXISTS (
            SELECT 1 FROM public.mvp_team_memberships m JOIN public.mvp_auth_users u ON u.id=m.user_id
            WHERE m.team_id=cp.team_id AND m.status='active'
              AND ((nullif(btrim(cp.steam_id64),'') IS NOT NULL AND u.steam_id64=cp.steam_id64)
                OR lower(btrim(u.username))=lower(btrim(cp.nickname)))
          )
        RETURNING cp.id AS player_id,cp.photo_url AS avatar_url`;
      if(!rows.length)return fail("Нет прав капитана или искусственный игрок не найден.",403,cors);
      return json({ok:true,member:rows[0]},200,cors);
    }
    if(!/^([0-9a-f-]{36})$/i.test(memberId))return fail("Некорректные данные аватара.",400,cors);
    const rows=await sql`WITH updated AS (UPDATE public.mvp_team_memberships m SET avatar_url=${avatar} FROM public.mvp_team_management_captains c WHERE m.team_id=${teamId}::bigint AND m.user_id=${memberId}::uuid AND c.team_id=m.team_id AND c.user_id=${active.id}::uuid AND m.status='active' RETURNING m.user_id,m.avatar_url), player AS (UPDATE public.cs2_players p SET photo_url=updated.avatar_url FROM updated JOIN public.mvp_auth_users u ON u.id=updated.user_id WHERE p.auth_user_id=u.id OR (p.auth_user_id IS NULL AND nullif(btrim(u.steam_id64),'') IS NOT NULL AND p.steam_id64=u.steam_id64) RETURNING p.id) SELECT updated.user_id,updated.avatar_url FROM updated`;
    if(!rows.length)return fail("Нет прав капитана или участник не найден.",403,cors);
    return json({ok:true,member:rows[0]},200,cors);
  }
  if(path==="/api/teams/admin/requests"&&method==="GET"){
    const active=await currentUser(sql,request);if(!canReview(active))return fail("Недостаточно прав.",403,cors);
    const rows=await sql`SELECT r.id,r.user_id,r.name,r.tag,r.logo_url,r.telegram,r.profile_color,r.country_code,r.status,r.created_at,u.username,u.email FROM public.mvp_team_creation_requests r JOIN public.mvp_auth_users u ON u.id=r.user_id WHERE r.status='pending' ORDER BY r.created_at ASC LIMIT 200`;
    return json({ok:true,requests:rows},200,cors);
  }
  if(path==="/api/teams/admin/review"&&method==="POST"){
    const active=await currentUser(sql,request);if(!canReview(active))return fail("Недостаточно прав.",403,cors);
    const p=await readJson(request),id=String(p.request_id||""),decision=p.decision==="approve"?"approved":p.decision==="reject"?"rejected":"";
    if(!/^\d+$/.test(id)||!decision)return fail("Некорректное решение.",400,cors);
    const requests=await sql`SELECT id,user_id,name,tag,logo_url,profile_color,country_code FROM public.mvp_team_creation_requests WHERE id=${id}::bigint AND status='pending' LIMIT 1`;
    if(!requests.length)return fail("Заявка уже рассмотрена или не найдена.",404,cors);
    let team=null;
    if(decision==='approved'){
      const saved=await sql`WITH request AS MATERIALIZED (SELECT r.id,r.user_id,r.name,r.tag,r.logo_url,r.profile_color,r.country_code FROM public.mvp_team_creation_requests r JOIN public.mvp_auth_users u ON u.id=r.user_id WHERE r.id=${id}::bigint AND r.status='pending' AND NOT EXISTS(SELECT 1 FROM public.mvp_team_captains c WHERE c.user_id=r.user_id) AND NOT EXISTS(SELECT 1 FROM public.mvp_team_memberships m WHERE m.user_id=r.user_id AND m.status='active') FOR UPDATE OF r), created AS MATERIALIZED (SELECT public.mvp_admin_save_team(NULL,r.name,r.tag,0,'','',r.logo_url,'[]'::jsonb,0,r.profile_color,false,'') AS team,r.user_id,r.id FROM request r), synced AS MATERIALIZED (SELECT public.mvp_sync_team_captain((created.team).id,created.user_id,${active.id}::uuid) AS result FROM created), reviewed AS (UPDATE public.mvp_team_creation_requests r SET status='approved',reviewed_at=now(),reviewed_by=${active.id}::uuid,moderator_note=${clean(p.note,500)} FROM created JOIN synced ON true WHERE r.id=created.id RETURNING r.id) SELECT to_jsonb(created.team) AS team FROM created JOIN reviewed ON true`;
      if(!saved.length)return fail('Заявка уже рассмотрена, не найдена или её автор уже состоит в команде.',409,cors);
      team=saved[0].team;
      await sql`UPDATE public.teams SET country_code=${requests[0].country_code} WHERE id=${team.id}::bigint`;
    }else{
      await sql`UPDATE public.mvp_team_creation_requests SET status='rejected',reviewed_at=now(),reviewed_by=${active.id}::uuid,moderator_note=${clean(p.note,500)} WHERE id=${id}::bigint AND status='pending'`;
    }
    return json({ok:true,status:decision,team},200,cors);
  }
  if(path==="/api/teams/admin/join-applications"&&method==="GET"){
    const active=await currentUser(sql,request);
    if(!(active.role==="admin"||(active.role==="moderator"&&active.permissions?.manage_team_applications===true)))return fail("Недостаточно прав для рассмотрения заявок на вступление.",403,cors);
    const rows=await sql`SELECT a.id,a.team_id,a.user_id,a.telegram,a.message,a.created_at,t.name AS team_name,t.tag AS team_tag,u.username,u.email,u.steam_id64 FROM public.mvp_team_join_applications a JOIN public.teams t ON t.id=a.team_id JOIN public.mvp_auth_users u ON u.id=a.user_id WHERE a.status='pending' ORDER BY a.created_at ASC LIMIT 300`;
    return json({ok:true,applications:rows},200,cors);
  }
  if(path==="/api/teams/admin/review-join"&&method==="POST"){
    const active=await currentUser(sql,request);
    if(!(active.role==="admin"||(active.role==="moderator"&&active.permissions?.manage_team_applications===true)))return fail("Недостаточно прав для рассмотрения заявок на вступление.",403,cors);
    const p=await readJson(request),id=String(p.application_id||""),decision=p.decision==="accept"?"accepted":p.decision==="reject"?"rejected":"";
    if(!/^\d+$/.test(id)||!decision)return fail("Некорректное решение.",400,cors);
    const note=clean(p.note,500);
    if(decision==="rejected"){
      const rows=await sql`UPDATE public.mvp_team_join_applications SET status='rejected',reviewed_at=now(),reviewed_by=${active.id}::uuid WHERE id=${id}::bigint AND status='pending' RETURNING id,status`;
      if(!rows.length)return fail("Заявка уже рассмотрена или не найдена.",404,cors);
      return json({ok:true,status:rows[0].status,note},200,cors);
    }
    const rows=await sql`
      WITH locked AS MATERIALIZED (
        SELECT a.id,a.team_id,a.user_id,a.status,u.username,u.steam_id64,u.faceit_nickname,u.faceit_elo,u.faceit_profile_url,
          (SELECT count(*)::int FROM public.mvp_team_memberships m WHERE m.team_id=a.team_id AND m.status='active' AND m.is_reserve=false) AS member_count
        FROM public.mvp_team_join_applications a
        JOIN public.mvp_auth_users u ON u.id=a.user_id
        JOIN public.teams t ON t.id=a.team_id AND t.is_banned=false AND t.is_closed=false
        WHERE a.id=${id}::bigint AND a.status='pending'
          AND u.email_verified_at IS NOT NULL AND u.is_banned=false
        FOR UPDATE OF a
      ), updated AS (
        UPDATE public.mvp_team_join_applications a
        SET status='accepted',reviewed_at=now(),reviewed_by=${active.id}::uuid
        FROM locked l
        WHERE a.id=l.id AND l.member_count<5
          AND NOT EXISTS(SELECT 1 FROM public.mvp_team_memberships m WHERE m.user_id=l.user_id AND m.status='active')
        RETURNING a.team_id,a.user_id
      ), applicant AS MATERIALIZED (
        SELECT u.team_id,u.user_id,l.username,l.steam_id64,l.faceit_nickname,l.faceit_elo,l.faceit_profile_url,
          existing.id AS existing_player_id,
          COALESCE(existing.nickname,
            CASE WHEN EXISTS(
              SELECT 1 FROM public.cs2_players p
              WHERE lower(btrim(p.nickname))=lower(btrim(l.username))
            ) THEN (
              SELECT l.username||' ('||n::text||')'
              FROM generate_series(2,999) n
              WHERE NOT EXISTS(
                SELECT 1 FROM public.cs2_players p
                WHERE lower(btrim(p.nickname))=lower(btrim(l.username||' ('||n::text||')'))
              )
              LIMIT 1
            ) ELSE l.username END
          ) AS player_nickname
        FROM updated u
        JOIN locked l ON l.team_id=u.team_id AND l.user_id=u.user_id
        LEFT JOIN LATERAL (
          SELECT p.id,p.nickname
          FROM public.cs2_players p
          WHERE (p.team_id=u.team_id OR p.team_id IS NULL)
            AND (
              p.auth_user_id=u.user_id
              OR (p.auth_user_id IS NULL AND (
                (nullif(btrim(l.steam_id64),'') IS NOT NULL AND p.steam_id64=l.steam_id64)
                OR lower(btrim(p.nickname))=lower(btrim(l.username))
              ))
            )
          ORDER BY
            CASE WHEN p.auth_user_id=u.user_id THEN 0 ELSE 1 END,
            CASE WHEN nullif(btrim(l.steam_id64),'') IS NOT NULL AND p.steam_id64=l.steam_id64 THEN 0 ELSE 1 END,
            CASE WHEN p.team_id=u.team_id THEN 0 ELSE 1 END,
            p.id
          LIMIT 1
        ) existing ON true
      ), membership AS (
        INSERT INTO public.mvp_team_memberships(team_id,user_id,role,status)
        SELECT team_id,user_id,'player','active' FROM applicant
        ON CONFLICT(team_id,user_id) DO UPDATE SET status='active',role='player',is_reserve=false
        RETURNING user_id
      ), team_roster AS (
        UPDATE public.teams t SET players=CASE
          WHEN btrim(coalesce(t.players,''))='' THEN applicant.player_nickname
          WHEN EXISTS(
            SELECT 1 FROM regexp_split_to_table(coalesce(t.players,''),'[,;\\n\\r·•|]+') item
            WHERE lower(btrim(item))=lower(applicant.player_nickname)
          ) THEN t.players
          ELSE t.players||', '||applicant.player_nickname END
        FROM applicant WHERE t.id=applicant.team_id RETURNING t.id
      ), player_updated AS (
        UPDATE public.cs2_players p SET auth_user_id=applicant.user_id,team_id=applicant.team_id,is_reserve=false,
          steam_id64=CASE WHEN coalesce(btrim(p.steam_id64),'')='' THEN coalesce(applicant.steam_id64,'') ELSE p.steam_id64 END,
          faceit_nickname=coalesce(applicant.faceit_nickname,p.faceit_nickname),
          faceit_elo=coalesce(applicant.faceit_elo,p.faceit_elo),
          faceit_profile_url=coalesce(applicant.faceit_profile_url,p.faceit_profile_url)
        FROM applicant WHERE p.id=applicant.existing_player_id RETURNING p.id
      ), player_inserted AS (
        INSERT INTO public.cs2_players(auth_user_id,nickname,photo_url,steam_id64,team_id,faceit_nickname,faceit_elo,faceit_profile_url)
        SELECT applicant.user_id,applicant.player_nickname,'',coalesce(applicant.steam_id64,''),applicant.team_id,
          coalesce(applicant.faceit_nickname,''),applicant.faceit_elo,coalesce(applicant.faceit_profile_url,'')
        FROM applicant WHERE applicant.existing_player_id IS NULL
        RETURNING id
      )
      SELECT u.team_id,u.user_id,'accepted'::text AS status FROM updated u
    `;
    if(!rows.length)return fail("Не удалось принять заявку: она уже рассмотрена, игрок уже состоит в команде или заполнено 5 мест.",409,cors);
    return json({ok:true,status:rows[0].status},200,cors);
  }
  return null;
}

export async function handleTeamsRequest(request,env,cors){
  const path=new URL(request.url).pathname;
  if(!path.startsWith("/api/teams/"))return null;
  if(!env.HYPERDRIVE?.connectionString&&!env.DATABASE_URL)return fail("Database connection is not configured",500,cors);
  try{
    const sql=getSql(env);
    return await handleApi(request,env,cors,sql);
  }catch(error){
    const detail=String(error?.message||"");
    const conflict=/unique|duplicate/i.test(detail);
    const status=Number(error?.status)||(conflict?409:500);
    console.error("Teams endpoint failed",detail);
    const message=Number(error?.status)?detail:(conflict?"Такое действие уже выполнено или заявка уже существует.":"Внутренняя ошибка сервера команд. Попробуй позже.");
    return fail(message,status,cors);
  }
}

// Captain roster management supports authenticated members and unlinked CS2 player rows.
