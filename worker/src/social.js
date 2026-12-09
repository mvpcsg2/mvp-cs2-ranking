import { getSql } from "./db.js";
import { getSessionUser } from "./auth.js";

const json=(data,status=200,cors={})=>new Response(JSON.stringify(data),{
  status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store",...cors}
});
const fail=(message,status=400,cors={})=>json({ok:false,error:message},status,cors);

const ROLES=new Set(["Rifler","AWPer","IGL","Support","Entry","Lurker","Coach","Любая роль"]);
const REGIONS=new Set(["СНГ","Европа","Северная Америка","Южная Америка","Азия","Любой регион"]);
const POST_TYPES=new Set(["discussion","highlight","lfg"]);
const REPORT_REASONS=new Set(["spam","harassment","inappropriate","misinformation","other"]);

function text(value,max=500){
  return String(value??"").replace(/\u0000/g,"").trim().slice(0,max);
}
function validHttpsUrl(value,allowedHosts=null){
  const raw=text(value,800);
  if(!raw)return "";
  try{
    const url=new URL(raw);
    if(url.protocol!=="https:"||url.username||url.password)return "";
    if(allowedHosts&&!allowedHosts.some(host=>url.hostname===host||url.hostname.endsWith("."+host)))return "";
    return url.href;
  }catch{return "";}
}
function requireUser(user,cors){
  return user?null:fail("Войди в аккаунт CSTT и подтверди email, чтобы пользоваться сообществом.",401,cors);
}
async function readBody(request){
  const raw=await request.text();
  if(raw.length>16000)throw new Error("Слишком большой запрос.");
  try{return JSON.parse(raw||"{}");}catch{throw new Error("Некорректный JSON.");}
}
function isModerator(user){
  return Boolean(user&&(user.role==="admin"||(user.role==="moderator"&&user.permissions?.manage_news===true)));
}
async function ensureRate(sql,userId,table,seconds,max){
  const safeTable=table==="posts"?"mvp_social_posts":"mvp_social_comments";
  const rows=await sql.query(
    "SELECT count(*)::int AS count FROM public."+safeTable+" WHERE user_id=$1::uuid AND created_at>now()-make_interval(secs=>$2::int)",
    [userId,seconds]
  );
  return Number(rows?.[0]?.count||0)<max;
}
async function chatRateAllowed(sql,userId){
  const rows=await sql`
    SELECT count(*)::int AS count FROM public.mvp_social_chat_messages
    WHERE user_id=${userId}::uuid AND created_at>now()-interval '1 minute'
  `;
  return Number(rows?.[0]?.count||0)<5;
}
async function profileRow(sql,whereClause,params){
  const query = [
    "WITH ranked_teams AS (",
    "  SELECT t.id,t.name,t.tag,t.logo,t.points,rank() OVER (ORDER BY t.points DESC NULLS LAST)::int AS team_rank",
    "  FROM public.teams t WHERE coalesce(t.is_banned,false)=false",
    ")",
    "SELECT u.id::text AS user_id,u.username,COALESCE(NULLIF(p.display_name,''),rp.nickname,u.username) AS display_name,",
    "  COALESCE(NULLIF(p.avatar_url,''),rp.photo_url,'') AS avatar_url,p.bio,p.region,p.role,p.skill_level,p.favorite_team_name,",
    "  COALESCE(NULLIF(p.steam_profile_url,''),CASE WHEN length(btrim(u.steam_id64))=17 AND btrim(u.steam_id64) ~ '^[0-9]+$' THEN 'https://steamcommunity.com/profiles/'||btrim(u.steam_id64) ELSE '' END) AS steam_profile_url,",
    "  p.looking_for_team,p.is_public,COALESCE(p.created_at,rp.created_at,u.created_at) AS created_at,COALESCE(p.updated_at,rp.created_at,u.updated_at) AS updated_at,",
    "  rp.id::text AS ranking_player_id,rp.nickname AS ranking_nickname,rp.photo_url AS ranking_photo_url,rp.faceit_nickname,rp.faceit_elo,rp.faceit_skill_level,",
    "  rp.team_id::text AS ranking_team_id,rp.team_name,rp.team_tag,rp.team_logo,rp.team_points,rp.team_rank,rp.is_reserve",
    "FROM public.mvp_auth_users u LEFT JOIN public.mvp_social_profiles p ON p.user_id=u.id",
    "LEFT JOIN LATERAL (",
    "  SELECT cp.id,cp.nickname,CASE WHEN cp.photo_url LIKE 'https://%' THEN cp.photo_url ELSE '' END AS photo_url,",
    "    cp.faceit_nickname,cp.faceit_elo,cp.faceit_skill_level,cp.is_reserve,cp.created_at,",
    "    rt.id AS team_id,rt.name AS team_name,rt.tag AS team_tag,rt.logo AS team_logo,rt.points AS team_points,rt.team_rank",
    "  FROM public.cs2_players cp JOIN ranked_teams rt ON rt.id=cp.team_id",
    "  WHERE coalesce(cp.is_banned,false)=false AND (cp.auth_user_id=u.id OR (cp.auth_user_id IS NULL AND nullif(btrim(u.steam_id64),'') IS NOT NULL AND cp.steam_id64=u.steam_id64",
    "    AND (SELECT count(*) FROM public.cs2_players duplicate WHERE duplicate.team_id IS NOT NULL AND duplicate.auth_user_id IS NULL AND duplicate.steam_id64=cp.steam_id64)=1))",
    "  ORDER BY (cp.auth_user_id=u.id) DESC,cp.id LIMIT 1",
    ") rp ON true",
    "WHERE " + whereClause,
    "LIMIT 1"
  ].join(String.fromCharCode(10));
  const rows=await sql.query(query,params);
  return rows?.[0]||null;
}
async function rankingProfileRow(sql,playerId,viewerId){
  const query = [
    "WITH ranked_teams AS (SELECT t.id,t.name,t.tag,t.logo,t.points,rank() OVER (ORDER BY t.points DESC NULLS LAST)::int AS team_rank FROM public.teams t WHERE coalesce(t.is_banned,false)=false)",
    "SELECT CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=$2::uuid THEN u.id::text ELSE NULL END AS user_id,",
    "  CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=$2::uuid THEN u.username ELSE NULL END AS username,",
    "  COALESCE(NULLIF(CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=$2::uuid THEN p.display_name END,''),cp.nickname,CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=$2::uuid THEN u.username END) AS display_name,",
    "  COALESCE(NULLIF(CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=$2::uuid THEN p.avatar_url END,''),CASE WHEN cp.photo_url LIKE 'https://%' THEN cp.photo_url ELSE '' END) AS avatar_url,",
    "  CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=$2::uuid THEN coalesce(p.bio,'') ELSE '' END AS bio,",
    "  CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=$2::uuid THEN p.region END AS region,CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=$2::uuid THEN p.role END AS role,",
    "  CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=$2::uuid THEN p.skill_level END AS skill_level,CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=$2::uuid THEN p.favorite_team_name END AS favorite_team_name,",
    "  CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=$2::uuid THEN coalesce(nullif(p.steam_profile_url,''),CASE WHEN length(btrim(u.steam_id64))=17 AND btrim(u.steam_id64) ~ '^[0-9]+$' THEN 'https://steamcommunity.com/profiles/'||btrim(u.steam_id64) ELSE '' END) ELSE '' END AS steam_profile_url,",
    "  CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=$2::uuid THEN coalesce(p.looking_for_team,false) ELSE false END AS looking_for_team,",
    "  CASE WHEN p.is_public=false AND u.id IS DISTINCT FROM $2::uuid THEN NULL ELSE p.is_public END AS is_public,COALESCE(p.created_at,cp.created_at,u.created_at) AS created_at,COALESCE(p.updated_at,cp.created_at,u.updated_at) AS updated_at,",
    "  cp.id::text AS ranking_player_id,cp.nickname AS ranking_nickname,CASE WHEN cp.photo_url LIKE 'https://%' THEN cp.photo_url ELSE '' END AS ranking_photo_url,",
    "  cp.faceit_nickname,cp.faceit_elo,cp.faceit_skill_level,rt.id::text AS ranking_team_id,rt.name AS team_name,rt.tag AS team_tag,rt.logo AS team_logo,rt.points AS team_points,rt.team_rank,cp.is_reserve",
    "FROM public.cs2_players cp JOIN ranked_teams rt ON rt.id=cp.team_id",
    "LEFT JOIN LATERAL (SELECT au.* FROM public.mvp_auth_users au WHERE au.email_verified_at IS NOT NULL AND coalesce(au.is_banned,false)=false AND (au.id=cp.auth_user_id OR (cp.auth_user_id IS NULL AND nullif(btrim(au.steam_id64),'') IS NOT NULL AND au.steam_id64=cp.steam_id64 AND (SELECT count(*) FROM public.cs2_players duplicate WHERE duplicate.team_id IS NOT NULL AND duplicate.auth_user_id IS NULL AND duplicate.steam_id64=cp.steam_id64)=1)) ORDER BY (au.id=cp.auth_user_id) DESC,au.updated_at DESC LIMIT 1) u ON true",
    "LEFT JOIN public.mvp_social_profiles p ON p.user_id=u.id",
    "WHERE cp.id=$1::bigint AND coalesce(cp.is_banned,false)=false LIMIT 1"
  ].join(String.fromCharCode(10));
  const rows=await sql.query(query,[playerId,viewerId]);
  return rows?.[0]||null;
}
function publicProfile(row){
  if(!row)return null;
  const ranking=row.ranking_player_id?{
    id:String(row.ranking_player_id),nickname:row.ranking_nickname||'',photo_url:row.ranking_photo_url||'',
    faceit_nickname:row.faceit_nickname||'',faceit_elo:row.faceit_elo==null?null:Number(row.faceit_elo),
    faceit_skill_level:row.faceit_skill_level==null?null:Number(row.faceit_skill_level),team_id:row.ranking_team_id||null,
    team_name:row.team_name||'',team_tag:row.team_tag||'',team_logo:row.team_logo||'',
    team_points:row.team_points==null?null:Number(row.team_points),team_rank:row.team_rank==null?null:Number(row.team_rank),is_reserve:Boolean(row.is_reserve)
  }:null;
  return {
    profile_key:row.profile_key||(row.username||(ranking?'rating-'+ranking.id:'')),
    user_id:row.user_id||null,username:row.username||null,display_name:row.display_name||row.ranking_nickname||'Игрок',
    avatar_url:row.avatar_url||'',bio:row.bio||'',region:row.region||'',role:row.role||'',skill_level:row.skill_level||'',
    favorite_team_name:row.favorite_team_name||'',steam_profile_url:row.steam_profile_url||'',looking_for_team:Boolean(row.looking_for_team),
    created_at:row.created_at||null,updated_at:row.updated_at||null,account_linked:Boolean(row.account_linked??row.user_id),ranking
  };
}

export async function handleSocialRequest(request,env,cors){
  const url=new URL(request.url);
  if(!url.pathname.startsWith("/api/social/"))return null;
  if(!["GET","POST"].includes(request.method))return fail("Method not allowed",405,cors);
  if(!env.HYPERDRIVE?.connectionString&&!env.DATABASE_URL)return fail("Database connection is not configured",500,cors);
  try{
    const sql=getSql(env);
    const user=await getSessionUser(sql,request);
    const path=url.pathname;

    if(path==="/api/social/chat"&&request.method==="GET"){
      const after=text(url.searchParams.get("after")||"",50);
      const afterId=text(url.searchParams.get("after_id")||"",36);
      const afterDate=after&&Number.isFinite(Date.parse(after))?new Date(after).toISOString():null;
      const validAfterId=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(afterId)?afterId:null;
      const rows=await sql`
        WITH recent AS (
          SELECT m.id,m.user_id,m.body,m.created_at,
            u.username,COALESCE(NULLIF(p.display_name,''),u.username) AS display_name,p.avatar_url
          FROM public.mvp_social_chat_messages m
          JOIN public.mvp_auth_users u ON u.id=m.user_id
          LEFT JOIN public.mvp_social_profiles p ON p.user_id=u.id
          WHERE m.deleted_at IS NULL
            AND (${afterDate}::timestamptz IS NULL OR (m.created_at,m.id)>(${afterDate}::timestamptz,${validAfterId}::uuid))
          ORDER BY m.created_at DESC,m.id DESC
          LIMIT 100
        )
        SELECT id::text AS id,user_id::text AS user_id,body,created_at,username,display_name,avatar_url
        FROM recent ORDER BY created_at ASC,id ASC
      `;
      return json({ok:true,data:rows},200,cors);
    }

    if(path==="/api/social/chat"&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const message=text(body.body,500);
      if(message.length<1)return fail("Сообщение не может быть пустым.",400,cors);
      if(!(await chatRateAllowed(sql,user.id)))return fail("Не отправляй сообщения слишком часто. Подожди немного.",429,cors);
      const rows=await sql`
        INSERT INTO public.mvp_social_chat_messages(user_id,body)
        VALUES (${user.id}::uuid,${message})
        RETURNING id::text AS id,user_id::text AS user_id,body,created_at
      `;
      return json({ok:true,data:rows[0]},201,cors);
    }

    const chatDeleteMatch=path.match(/^\/api\/social\/chat\/([0-9a-f-]{36})\/delete$/i);
    if(chatDeleteMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const rows=await sql`
        UPDATE public.mvp_social_chat_messages SET deleted_at=now()
        WHERE id=${chatDeleteMatch[1]}::uuid AND deleted_at IS NULL
          AND (user_id=${user.id}::uuid OR ${isModerator(user)})
        RETURNING id
      `;
      if(!rows[0])return fail("Сообщение не найдено или нет прав на удаление.",404,cors);
      return json({ok:true,data:{deleted:true}},200,cors);
    }

    const chatReportMatch=path.match(/^\/api\/social\/chat\/([0-9a-f-]{36})\/report$/i);
    if(chatReportMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const reason=text(body.reason,40);
      const details=text(body.details,300);
      if(!REPORT_REASONS.has(reason))return fail("Выбери причину жалобы.",400,cors);
      const count=await sql`SELECT count(*)::int AS count FROM public.mvp_social_chat_reports WHERE reporter_user_id=${user.id}::uuid AND created_at>now()-interval '1 day'`;
      if(Number(count[0]?.count||0)>=5)return fail("Лимит жалоб на сегодня исчерпан.",429,cors);
      const exists=await sql`SELECT id FROM public.mvp_social_chat_messages WHERE id=${chatReportMatch[1]}::uuid AND deleted_at IS NULL`;
      if(!exists[0])return fail("Сообщение не найдено.",404,cors);
      await sql`
        INSERT INTO public.mvp_social_chat_reports(reporter_user_id,message_id,reason,details)
        VALUES (${user.id}::uuid,${chatReportMatch[1]}::uuid,${reason},${details})
        ON CONFLICT (reporter_user_id,message_id) DO NOTHING
      `;
      return json({ok:true,data:{reported:true}},201,cors);
    }

    if(path==="/api/social/feed"&&request.method==="GET"){
      const type=text(url.searchParams.get("type")||"all",16);
      if(type!=="all"&&!POST_TYPES.has(type))return fail("Неизвестный тип публикации.",400,cors);
      const cursor=text(url.searchParams.get("before")||"",50);
      const cursorDate=cursor&&Number.isFinite(Date.parse(cursor))?new Date(cursor).toISOString():null;
      const rows=await sql`
        SELECT p.id::text AS id,p.user_id::text AS user_id,p.post_type,p.body,p.image_url,
          p.lfg_role,p.lfg_region,p.lfg_skill_level,p.created_at,
          u.username,COALESCE(NULLIF(pr.display_name,''),u.username) AS display_name,
          pr.avatar_url,pr.role AS author_role,pr.region AS author_region,pr.skill_level AS author_skill_level,
          (SELECT count(*)::int FROM public.mvp_social_likes l WHERE l.post_id=p.id) AS likes_count,
          (SELECT count(*)::int FROM public.mvp_social_comments c WHERE c.post_id=p.id AND c.deleted_at IS NULL) AS comments_count,
          EXISTS(SELECT 1 FROM public.mvp_social_likes ml WHERE ml.post_id=p.id AND ml.user_id=${user?.id||null}::uuid) AS liked_by_me
        FROM public.mvp_social_posts p
        JOIN public.mvp_auth_users u ON u.id=p.user_id
        LEFT JOIN public.mvp_social_profiles pr ON pr.user_id=u.id
        WHERE p.deleted_at IS NULL
          AND (${type}='all' OR p.post_type=${type})
          AND (${cursorDate}::timestamptz IS NULL OR p.created_at<${cursorDate}::timestamptz)
        ORDER BY p.created_at DESC
        LIMIT 50
      `;
      return json({ok:true,data:rows},200,cors);
    }

    if(path==="/api/social/players"&&request.method==="GET"){
      const q=text(url.searchParams.get("q")||"",48).toLowerCase();
      const region=text(url.searchParams.get("region")||"",40);
      const role=text(url.searchParams.get("role")||"",24);
      const lfg=url.searchParams.get("looking_for_team")==="true";
      if(region&&!REGIONS.has(region))return fail("Регион не распознан.",400,cors);
      if(role&&!ROLES.has(role))return fail("Роль не распознана.",400,cors);
      const query = [
        "WITH ranked_teams AS (",
        "  SELECT t.id,t.name,t.tag,t.logo,t.points,rank() OVER (ORDER BY t.points DESC NULLS LAST)::int AS team_rank FROM public.teams t WHERE coalesce(t.is_banned,false)=false",
        "), ranking_players AS (",
        "  SELECT CASE WHEN u.id IS NOT NULL AND p.is_public IS DISTINCT FROM false THEN u.username ELSE 'rating-'||cp.id::text END AS profile_key,",
        "    CASE WHEN p.is_public IS DISTINCT FROM false THEN u.id::text END AS user_id,CASE WHEN p.is_public IS DISTINCT FROM false THEN u.username END AS username,",
        "    COALESCE(NULLIF(CASE WHEN p.is_public IS DISTINCT FROM false THEN p.display_name END,''),cp.nickname) AS display_name,",
        "    COALESCE(NULLIF(CASE WHEN p.is_public IS DISTINCT FROM false THEN p.avatar_url END,''),CASE WHEN cp.photo_url LIKE 'https://%' THEN cp.photo_url ELSE '' END) AS avatar_url,",
        "    CASE WHEN p.is_public IS DISTINCT FROM false THEN coalesce(p.bio,'') ELSE '' END AS bio,CASE WHEN p.is_public IS DISTINCT FROM false THEN coalesce(p.region,'') ELSE '' END AS region,",
        "    CASE WHEN p.is_public IS DISTINCT FROM false THEN coalesce(p.role,'') ELSE '' END AS role,CASE WHEN p.is_public IS DISTINCT FROM false THEN coalesce(p.skill_level,'') ELSE '' END AS skill_level,",
        "    CASE WHEN p.is_public IS DISTINCT FROM false THEN coalesce(p.favorite_team_name,'') ELSE '' END AS favorite_team_name,",
        "    CASE WHEN p.is_public IS DISTINCT FROM false THEN coalesce(nullif(p.steam_profile_url,''),CASE WHEN length(btrim(u.steam_id64))=17 AND btrim(u.steam_id64) ~ '^[0-9]+$' THEN 'https://steamcommunity.com/profiles/'||btrim(u.steam_id64) ELSE '' END) ELSE '' END AS steam_profile_url,",
        "    CASE WHEN p.is_public IS DISTINCT FROM false THEN coalesce(p.looking_for_team,false) ELSE false END AS looking_for_team,",
        "    COALESCE(p.created_at,cp.created_at,u.created_at) AS created_at,COALESCE(p.updated_at,cp.created_at,u.updated_at) AS updated_at,",
        "    cp.id::text AS ranking_player_id,cp.nickname AS ranking_nickname,CASE WHEN cp.photo_url LIKE 'https://%' THEN cp.photo_url ELSE '' END AS ranking_photo_url,",
        "    cp.faceit_nickname,cp.faceit_elo,cp.faceit_skill_level::int AS faceit_skill_level,rt.id::text AS ranking_team_id,rt.name AS team_name,rt.tag AS team_tag,rt.logo AS team_logo,",
        "    rt.points AS team_points,rt.team_rank,cp.is_reserve,(u.id IS NOT NULL AND p.is_public IS DISTINCT FROM false) AS account_linked",
        "  FROM public.cs2_players cp JOIN ranked_teams rt ON rt.id=cp.team_id",
        "  LEFT JOIN LATERAL (SELECT au.* FROM public.mvp_auth_users au WHERE au.email_verified_at IS NOT NULL AND coalesce(au.is_banned,false)=false AND (au.id=cp.auth_user_id OR (cp.auth_user_id IS NULL AND nullif(btrim(cp.steam_id64),'') IS NOT NULL AND au.steam_id64=cp.steam_id64 AND (SELECT count(*) FROM public.cs2_players duplicate WHERE duplicate.team_id IS NOT NULL AND duplicate.auth_user_id IS NULL AND duplicate.steam_id64=cp.steam_id64)=1)) ORDER BY (au.id=cp.auth_user_id) DESC,au.updated_at DESC LIMIT 1) u ON true",
        "  LEFT JOIN public.mvp_social_profiles p ON p.user_id=u.id",
        "  WHERE coalesce(cp.is_banned,false)=false AND position($1 in lower(concat_ws(' ',cp.nickname,CASE WHEN p.is_public IS DISTINCT FROM false THEN u.username END,CASE WHEN p.is_public IS DISTINCT FROM false THEN p.display_name END,CASE WHEN p.is_public IS DISTINCT FROM false THEN p.bio END,rt.name,rt.tag)))>0",
        "    AND ($2='' OR (p.is_public IS DISTINCT FROM false AND p.region=$2)) AND ($3='' OR (p.is_public IS DISTINCT FROM false AND p.role=$3)) AND (NOT $4 OR (p.is_public IS DISTINCT FROM false AND p.looking_for_team=true))",
        "), community_only AS (",
        "  SELECT u.username AS profile_key,u.id::text AS user_id,u.username,COALESCE(NULLIF(p.display_name,''),u.username) AS display_name,coalesce(p.avatar_url,'') AS avatar_url,coalesce(p.bio,'') AS bio,",
        "    coalesce(p.region,'') AS region,coalesce(p.role,'') AS role,coalesce(p.skill_level,'') AS skill_level,coalesce(p.favorite_team_name,'') AS favorite_team_name,coalesce(p.steam_profile_url,'') AS steam_profile_url,p.looking_for_team,p.created_at,p.updated_at,",
        "    NULL::text AS ranking_player_id,NULL::text AS ranking_nickname,NULL::text AS ranking_photo_url,NULL::text AS faceit_nickname,NULL::int AS faceit_elo,NULL::int AS faceit_skill_level,",
        "    NULL::text AS ranking_team_id,NULL::text AS team_name,NULL::text AS team_tag,NULL::text AS team_logo,NULL::int AS team_points,NULL::int AS team_rank,false::boolean AS is_reserve,true::boolean AS account_linked",
        "  FROM public.mvp_social_profiles p JOIN public.mvp_auth_users u ON u.id=p.user_id",
        "  WHERE p.is_public=true AND u.email_verified_at IS NOT NULL AND coalesce(u.is_banned,false)=false",
        "    AND NOT EXISTS (SELECT 1 FROM public.cs2_players cp JOIN public.teams t ON t.id=cp.team_id AND coalesce(t.is_banned,false)=false WHERE coalesce(cp.is_banned,false)=false AND (cp.auth_user_id=u.id OR (cp.auth_user_id IS NULL AND nullif(btrim(cp.steam_id64),'') IS NOT NULL AND cp.steam_id64=u.steam_id64)))",
        "    AND position($1 in lower(concat_ws(' ',u.username,p.display_name,p.bio)))>0 AND ($2='' OR p.region=$2) AND ($3='' OR p.role=$3) AND (NOT $4 OR p.looking_for_team=true)",
        ") SELECT * FROM ranking_players UNION ALL SELECT * FROM community_only",
        "ORDER BY team_rank NULLS LAST,team_points DESC NULLS LAST,looking_for_team DESC,display_name LIMIT 250"
      ].join(String.fromCharCode(10));
      const rows=await sql.query(query,[q,region,role,lfg]);
      return json({ok:true,data:rows.map(publicProfile)},200,cors);
    }

    if(path.startsWith("/api/social/profile/")&&request.method==="GET"){
      const key=decodeURIComponent(path.slice("/api/social/profile/".length));
      let row=null;
      const rankingMatch=key.match(/^rating-([0-9]+)$/);
      if(key==="me"){
        const blocked=requireUser(user,cors);if(blocked)return blocked;
        row=await profileRow(sql,"u.id=$1::uuid",[user.id]);
      }else if(rankingMatch){
        row=await rankingProfileRow(sql,rankingMatch[1],user?.id||null);
      }else{
        row=await profileRow(sql,"lower(u.username)=lower($1) OR u.id::text=$1",[key]);
        if(row&&row.is_public===false&&row.user_id!==user?.id)row=null;
      }
      if(!row)return fail("Профиль не найден.",404,cors);
      const posts=row.user_id?await sql.query("SELECT id::text AS id,post_type,body,image_url,lfg_role,lfg_region,lfg_skill_level,created_at FROM public.mvp_social_posts WHERE user_id=$1::uuid AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 20",[row.user_id]):[];
      return json({ok:true,data:{profile:publicProfile(row),posts}},200,cors);
    }

    if(path==="/api/social/profile"&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const displayName=text(body.display_name,32);
      const bio=text(body.bio,500);
      const region=text(body.region,40);
      const role=text(body.role,24);
      const skillLevel=text(body.skill_level,48);
      const favoriteTeam=text(body.favorite_team_name,80);
      const avatarUrl=validHttpsUrl(body.avatar_url);
      const steamUrl=validHttpsUrl(body.steam_profile_url,["steamcommunity.com"]);
      const looking=body.looking_for_team===true;
      if(displayName.length<2)return fail("Имя профиля должно содержать хотя бы 2 символа.",400,cors);
      if(region&&!REGIONS.has(region))return fail("Выбери регион из списка.",400,cors);
      if(role&&!ROLES.has(role))return fail("Выбери игровую роль из списка.",400,cors);
      if(skillLevel.length>48)return fail("Слишком длинное описание уровня.",400,cors);
      if(body.avatar_url&&!avatarUrl)return fail("Ссылка на аватар должна быть корректной HTTPS-ссылкой.",400,cors);
      if(body.steam_profile_url&&!steamUrl)return fail("Укажи ссылку на профиль Steam Community.",400,cors);
      const rows=await sql`
        INSERT INTO public.mvp_social_profiles
          (user_id,display_name,avatar_url,bio,region,role,skill_level,favorite_team_name,steam_profile_url,looking_for_team,is_public,updated_at)
        VALUES
          (${user.id}::uuid,${displayName},${avatarUrl||null},${bio},${region||null},${role||null},${skillLevel||null},${favoriteTeam||null},${steamUrl||null},${looking},true,now())
        ON CONFLICT (user_id) DO UPDATE SET
          display_name=EXCLUDED.display_name,avatar_url=EXCLUDED.avatar_url,bio=EXCLUDED.bio,
          region=EXCLUDED.region,role=EXCLUDED.role,skill_level=EXCLUDED.skill_level,
          favorite_team_name=EXCLUDED.favorite_team_name,steam_profile_url=EXCLUDED.steam_profile_url,
          looking_for_team=EXCLUDED.looking_for_team,is_public=true,updated_at=now()
        RETURNING user_id::text AS user_id,display_name,avatar_url,bio,region,role,skill_level,favorite_team_name,steam_profile_url,looking_for_team,updated_at
      `;
      return json({ok:true,data:rows[0]},200,cors);
    }

    if(path==="/api/social/posts"&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const postType=text(body.post_type||"discussion",16);
      const postBody=text(body.body,2200);
      const imageUrl=validHttpsUrl(body.image_url);
      const lfgRole=text(body.lfg_role,24);
      const lfgRegion=text(body.lfg_region,40);
      const lfgSkill=text(body.lfg_skill_level,48);
      if(!POST_TYPES.has(postType))return fail("Выбери тип публикации.",400,cors);
      if(postBody.length<2)return fail("Добавь текст публикации.",400,cors);
      if(body.image_url&&!imageUrl)return fail("Изображение должно иметь HTTPS-ссылку.",400,cors);
      if(postType==="lfg"&&(!ROLES.has(lfgRole)||!REGIONS.has(lfgRegion)))return fail("Для поиска тиммейтов выбери роль и регион.",400,cors);
      if(!(await ensureRate(sql,user.id,"posts",60,3)))return fail("Не чаще трёх публикаций в минуту.",429,cors);
      const rows=await sql`
        INSERT INTO public.mvp_social_posts (user_id,post_type,body,image_url,lfg_role,lfg_region,lfg_skill_level)
        VALUES (${user.id}::uuid,${postType},${postBody},${imageUrl||null},
          ${postType==="lfg"?lfgRole:null},${postType==="lfg"?lfgRegion:null},${postType==="lfg"?(lfgSkill||null):null})
        RETURNING id::text AS id,post_type,body,image_url,lfg_role,lfg_region,lfg_skill_level,created_at
      `;
      await sql`
        INSERT INTO public.mvp_social_profiles (user_id,display_name)
        VALUES (${user.id}::uuid,${user.username})
        ON CONFLICT (user_id) DO NOTHING
      `;
      return json({ok:true,data:rows[0]},201,cors);
    }

    const likeMatch=path.match(/^\/api\/social\/posts\/([0-9a-f-]{36})\/like$/i);
    if(likeMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const postId=likeMatch[1];
      const posts=await sql`SELECT id FROM public.mvp_social_posts WHERE id=${postId}::uuid AND deleted_at IS NULL LIMIT 1`;
      if(!posts[0])return fail("Публикация не найдена.",404,cors);
      const existing=await sql`SELECT 1 FROM public.mvp_social_likes WHERE post_id=${postId}::uuid AND user_id=${user.id}::uuid LIMIT 1`;
      if(existing[0])await sql`DELETE FROM public.mvp_social_likes WHERE post_id=${postId}::uuid AND user_id=${user.id}::uuid`;
      else await sql`INSERT INTO public.mvp_social_likes(post_id,user_id) VALUES (${postId}::uuid,${user.id}::uuid) ON CONFLICT DO NOTHING`;
      const count=await sql`SELECT count(*)::int AS count FROM public.mvp_social_likes WHERE post_id=${postId}::uuid`;
      return json({ok:true,data:{liked:!existing[0],likes_count:Number(count[0]?.count||0)}},200,cors);
    }

    const commentsMatch=path.match(/^\/api\/social\/posts\/([0-9a-f-]{36})\/comments$/i);
    if(commentsMatch&&request.method==="GET"){
      const postId=commentsMatch[1];
      const rows=await sql`
        SELECT c.id::text AS id,c.post_id::text AS post_id,c.body,c.created_at,
          u.id::text AS user_id,u.username,COALESCE(NULLIF(p.display_name,''),u.username) AS display_name,p.avatar_url
        FROM public.mvp_social_comments c
        JOIN public.mvp_auth_users u ON u.id=c.user_id
        LEFT JOIN public.mvp_social_profiles p ON p.user_id=u.id
        WHERE c.post_id=${postId}::uuid AND c.deleted_at IS NULL
        ORDER BY c.created_at ASC LIMIT 100
      `;
      return json({ok:true,data:rows},200,cors);
    }
    if(commentsMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const message=text(body.body,1000);
      if(message.length<1)return fail("Комментарий не может быть пустым.",400,cors);
      if(!(await ensureRate(sql,user.id,"comments",60,10)))return fail("Слишком много комментариев. Попробуй позже.",429,cors);
      const exists=await sql`SELECT id FROM public.mvp_social_posts WHERE id=${commentsMatch[1]}::uuid AND deleted_at IS NULL`;
      if(!exists[0])return fail("Публикация не найдена.",404,cors);
      const rows=await sql`
        INSERT INTO public.mvp_social_comments(post_id,user_id,body)
        VALUES (${commentsMatch[1]}::uuid,${user.id}::uuid,${message})
        RETURNING id::text AS id,post_id::text AS post_id,body,created_at
      `;
      return json({ok:true,data:rows[0]},201,cors);
    }

    const deletePostMatch=path.match(/^\/api\/social\/posts\/([0-9a-f-]{36})\/delete$/i);
    if(deletePostMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const result=await sql`
        UPDATE public.mvp_social_posts SET deleted_at=now(),updated_at=now()
        WHERE id=${deletePostMatch[1]}::uuid AND deleted_at IS NULL
          AND (user_id=${user.id}::uuid OR ${isModerator(user)})
        RETURNING id
      `;
      if(!result[0])return fail("Публикация не найдена или у тебя нет прав на удаление.",404,cors);
      return json({ok:true,data:{deleted:true}},200,cors);
    }

    if(path==="/api/social/reports"&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const targetType=text(body.target_type,16);
      const targetId=text(body.target_id,36);
      const reason=text(body.reason,40);
      const details=text(body.details,500);
      if(!["post","comment","profile"].includes(targetType)||!/^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i.test(targetId))return fail("Объект жалобы не распознан.",400,cors);
      if(!REPORT_REASONS.has(reason))return fail("Выбери причину жалобы.",400,cors);
      const count=await sql`SELECT count(*)::int AS count FROM public.mvp_social_reports WHERE reporter_user_id=${user.id}::uuid AND created_at>now()-interval '1 day'`;
      if(Number(count[0]?.count||0)>=5)return fail("Лимит жалоб на сегодня исчерпан.",429,cors);
      await sql`
        INSERT INTO public.mvp_social_reports(reporter_user_id,target_type,target_id,reason,details)
        VALUES (${user.id}::uuid,${targetType},${targetId}::uuid,${reason},${details})
      `;
      return json({ok:true,data:{reported:true}},201,cors);
    }

    return fail("Социальный маршрут не найден.",404,cors);
  }catch(error){
    console.error("Social API request failed",error?.message||error);
    const message=error?.message||"Ошибка социального сервиса.";
    if(/relation .* does not exist|column .* does not exist/i.test(message))return fail("Социальная база ещё не установлена. Выполни SQL-миграцию CSTT Social.",503,cors);
    return fail(message,400,cors);
  }
}
 THEN 'https://steamcommunity.com/profiles/'||u.steam_id64 ELSE '' END) AS steam_profile_url,
      p.looking_for_team,p.is_public,COALESCE(p.created_at,rp.created_at,u.created_at) AS created_at,
      COALESCE(p.updated_at,rp.created_at,u.updated_at) AS updated_at,
      rp.id::text AS ranking_player_id,rp.nickname AS ranking_nickname,rp.photo_url AS ranking_photo_url,
      rp.faceit_nickname,rp.faceit_elo,rp.faceit_skill_level,
      rp.team_id::text AS ranking_team_id,rp.team_name,rp.team_tag,rp.team_logo,rp.team_points,rp.team_rank,
      rp.is_reserve
    FROM public.mvp_auth_users u
    LEFT JOIN public.mvp_social_profiles p ON p.user_id=u.id
    LEFT JOIN LATERAL (
      SELECT cp.id,cp.nickname,
        CASE WHEN cp.photo_url LIKE 'https://%' THEN cp.photo_url ELSE '' END AS photo_url,
        cp.faceit_nickname,cp.faceit_elo,cp.faceit_skill_level,cp.is_reserve,cp.created_at,
        rt.id AS team_id,rt.name AS team_name,rt.tag AS team_tag,rt.logo AS team_logo,
        rt.points AS team_points,rt.team_rank
      FROM public.cs2_players cp
      JOIN ranked_teams rt ON rt.id=cp.team_id
      WHERE coalesce(cp.is_banned,false)=false
        AND (
          cp.auth_user_id=u.id
          OR (cp.auth_user_id IS NULL AND nullif(btrim(u.steam_id64),'') IS NOT NULL AND cp.steam_id64=u.steam_id64)
        )
      ORDER BY (cp.auth_user_id=u.id) DESC,cp.id
      LIMIT 1
    ) rp ON true
    WHERE ${whereClause}
    LIMIT 1
  `;
  const rows=await sql.query(query,params);
  return rows?.[0]||null;
}
async function rankingProfileRow(sql,playerId,viewerId){
  const rows=await sql`
    WITH ranked_teams AS (
      SELECT t.id,t.name,t.tag,t.logo,t.points,
        rank() OVER (ORDER BY t.points DESC NULLS LAST)::int AS team_rank
      FROM public.teams t
      WHERE coalesce(t.is_banned,false)=false
    )
    SELECT
      CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=${viewerId}::uuid THEN u.id::text ELSE NULL END AS user_id,
      CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=${viewerId}::uuid THEN u.username ELSE NULL END AS username,
      COALESCE(
        NULLIF(CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=${viewerId}::uuid THEN p.display_name END,''),
        cp.nickname,
        CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=${viewerId}::uuid THEN u.username END
      ) AS display_name,
      COALESCE(
        NULLIF(CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=${viewerId}::uuid THEN p.avatar_url END,''),
        CASE WHEN cp.photo_url LIKE 'https://%' THEN cp.photo_url ELSE '' END
      ) AS avatar_url,
      CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=${viewerId}::uuid THEN COALESCE(p.bio,'') ELSE '' END AS bio,
      CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=${viewerId}::uuid THEN p.region END AS region,
      CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=${viewerId}::uuid THEN p.role END AS role,
      CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=${viewerId}::uuid THEN p.skill_level END AS skill_level,
      CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=${viewerId}::uuid THEN p.favorite_team_name END AS favorite_team_name,
      CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=${viewerId}::uuid THEN
        COALESCE(NULLIF(p.steam_profile_url,''),CASE WHEN u.steam_id64 ~ '^\\d{17}

export async function handleSocialRequest(request,env,cors){
  const url=new URL(request.url);
  if(!url.pathname.startsWith("/api/social/"))return null;
  if(!["GET","POST"].includes(request.method))return fail("Method not allowed",405,cors);
  if(!env.HYPERDRIVE?.connectionString&&!env.DATABASE_URL)return fail("Database connection is not configured",500,cors);
  try{
    const sql=getSql(env);
    const user=await getSessionUser(sql,request);
    const path=url.pathname;

    if(path==="/api/social/chat"&&request.method==="GET"){
      const after=text(url.searchParams.get("after")||"",50);
      const afterId=text(url.searchParams.get("after_id")||"",36);
      const afterDate=after&&Number.isFinite(Date.parse(after))?new Date(after).toISOString():null;
      const validAfterId=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(afterId)?afterId:null;
      const rows=await sql`
        WITH recent AS (
          SELECT m.id,m.user_id,m.body,m.created_at,
            u.username,COALESCE(NULLIF(p.display_name,''),u.username) AS display_name,p.avatar_url
          FROM public.mvp_social_chat_messages m
          JOIN public.mvp_auth_users u ON u.id=m.user_id
          LEFT JOIN public.mvp_social_profiles p ON p.user_id=u.id
          WHERE m.deleted_at IS NULL
            AND (${afterDate}::timestamptz IS NULL OR (m.created_at,m.id)>(${afterDate}::timestamptz,${validAfterId}::uuid))
          ORDER BY m.created_at DESC,m.id DESC
          LIMIT 100
        )
        SELECT id::text AS id,user_id::text AS user_id,body,created_at,username,display_name,avatar_url
        FROM recent ORDER BY created_at ASC,id ASC
      `;
      return json({ok:true,data:rows},200,cors);
    }

    if(path==="/api/social/chat"&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const message=text(body.body,500);
      if(message.length<1)return fail("Сообщение не может быть пустым.",400,cors);
      if(!(await chatRateAllowed(sql,user.id)))return fail("Не отправляй сообщения слишком часто. Подожди немного.",429,cors);
      const rows=await sql`
        INSERT INTO public.mvp_social_chat_messages(user_id,body)
        VALUES (${user.id}::uuid,${message})
        RETURNING id::text AS id,user_id::text AS user_id,body,created_at
      `;
      return json({ok:true,data:rows[0]},201,cors);
    }

    const chatDeleteMatch=path.match(/^\/api\/social\/chat\/([0-9a-f-]{36})\/delete$/i);
    if(chatDeleteMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const rows=await sql`
        UPDATE public.mvp_social_chat_messages SET deleted_at=now()
        WHERE id=${chatDeleteMatch[1]}::uuid AND deleted_at IS NULL
          AND (user_id=${user.id}::uuid OR ${isModerator(user)})
        RETURNING id
      `;
      if(!rows[0])return fail("Сообщение не найдено или нет прав на удаление.",404,cors);
      return json({ok:true,data:{deleted:true}},200,cors);
    }

    const chatReportMatch=path.match(/^\/api\/social\/chat\/([0-9a-f-]{36})\/report$/i);
    if(chatReportMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const reason=text(body.reason,40);
      const details=text(body.details,300);
      if(!REPORT_REASONS.has(reason))return fail("Выбери причину жалобы.",400,cors);
      const count=await sql`SELECT count(*)::int AS count FROM public.mvp_social_chat_reports WHERE reporter_user_id=${user.id}::uuid AND created_at>now()-interval '1 day'`;
      if(Number(count[0]?.count||0)>=5)return fail("Лимит жалоб на сегодня исчерпан.",429,cors);
      const exists=await sql`SELECT id FROM public.mvp_social_chat_messages WHERE id=${chatReportMatch[1]}::uuid AND deleted_at IS NULL`;
      if(!exists[0])return fail("Сообщение не найдено.",404,cors);
      await sql`
        INSERT INTO public.mvp_social_chat_reports(reporter_user_id,message_id,reason,details)
        VALUES (${user.id}::uuid,${chatReportMatch[1]}::uuid,${reason},${details})
        ON CONFLICT (reporter_user_id,message_id) DO NOTHING
      `;
      return json({ok:true,data:{reported:true}},201,cors);
    }

    if(path==="/api/social/feed"&&request.method==="GET"){
      const type=text(url.searchParams.get("type")||"all",16);
      if(type!=="all"&&!POST_TYPES.has(type))return fail("Неизвестный тип публикации.",400,cors);
      const cursor=text(url.searchParams.get("before")||"",50);
      const cursorDate=cursor&&Number.isFinite(Date.parse(cursor))?new Date(cursor).toISOString():null;
      const rows=await sql`
        SELECT p.id::text AS id,p.user_id::text AS user_id,p.post_type,p.body,p.image_url,
          p.lfg_role,p.lfg_region,p.lfg_skill_level,p.created_at,
          u.username,COALESCE(NULLIF(pr.display_name,''),u.username) AS display_name,
          pr.avatar_url,pr.role AS author_role,pr.region AS author_region,pr.skill_level AS author_skill_level,
          (SELECT count(*)::int FROM public.mvp_social_likes l WHERE l.post_id=p.id) AS likes_count,
          (SELECT count(*)::int FROM public.mvp_social_comments c WHERE c.post_id=p.id AND c.deleted_at IS NULL) AS comments_count,
          EXISTS(SELECT 1 FROM public.mvp_social_likes ml WHERE ml.post_id=p.id AND ml.user_id=${user?.id||null}::uuid) AS liked_by_me
        FROM public.mvp_social_posts p
        JOIN public.mvp_auth_users u ON u.id=p.user_id
        LEFT JOIN public.mvp_social_profiles pr ON pr.user_id=u.id
        WHERE p.deleted_at IS NULL
          AND (${type}='all' OR p.post_type=${type})
          AND (${cursorDate}::timestamptz IS NULL OR p.created_at<${cursorDate}::timestamptz)
        ORDER BY p.created_at DESC
        LIMIT 50
      `;
      return json({ok:true,data:rows},200,cors);
    }

    if(path==="/api/social/players"&&request.method==="GET"){
      const q=text(url.searchParams.get("q")||"",48).toLowerCase();
      const region=text(url.searchParams.get("region")||"",40);
      const role=text(url.searchParams.get("role")||"",24);
      const lfg=url.searchParams.get("looking_for_team")==="true";
      if(region&&!REGIONS.has(region))return fail("Регион не распознан.",400,cors);
      if(role&&!ROLES.has(role))return fail("Роль не распознана.",400,cors);
      const rows=await sql`
        SELECT u.id::text AS user_id,u.username,
          COALESCE(NULLIF(p.display_name,''),u.username) AS display_name,
          p.avatar_url,p.bio,p.region,p.role,p.skill_level,p.favorite_team_name,
          p.steam_profile_url,p.looking_for_team,p.updated_at
        FROM public.mvp_social_profiles p
        JOIN public.mvp_auth_users u ON u.id=p.user_id
        WHERE p.is_public=true
          AND (${q}='' OR position(${q} in lower(COALESCE(p.display_name,u.username)))>0 OR position(${q} in lower(COALESCE(p.bio,'')))>0)
          AND (${region}='' OR p.region=${region})
          AND (${role}='' OR p.role=${role})
          AND (${!lfg} OR p.looking_for_team=true)
        ORDER BY p.looking_for_team DESC,p.updated_at DESC
        LIMIT 100
      `;
      return json({ok:true,data:rows.map(publicProfile)},200,cors);
    }

    if(path.startsWith("/api/social/profile/")&&request.method==="GET"){
      const key=decodeURIComponent(path.slice("/api/social/profile/".length));
      let row=null;
      if(key==="me"){
        const blocked=requireUser(user,cors);if(blocked)return blocked;
        row=await profileRow(sql,"u.id=$1::uuid",[user.id]);
      }else{
        row=await profileRow(sql,"lower(u.username)=lower($1) OR u.id::text=$1",[key]);
        if(row&&row.is_public===false&&row.user_id!==user?.id)row=null;
      }
      if(!row)return fail("Профиль не найден.",404,cors);
      const posts=await sql`
        SELECT id::text AS id,post_type,body,image_url,lfg_role,lfg_region,lfg_skill_level,created_at
        FROM public.mvp_social_posts
        WHERE user_id=${row.user_id}::uuid AND deleted_at IS NULL
        ORDER BY created_at DESC LIMIT 20
      `;
      return json({ok:true,data:{profile:publicProfile(row),posts}},200,cors);
    }

    if(path==="/api/social/profile"&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const displayName=text(body.display_name,32);
      const bio=text(body.bio,500);
      const region=text(body.region,40);
      const role=text(body.role,24);
      const skillLevel=text(body.skill_level,48);
      const favoriteTeam=text(body.favorite_team_name,80);
      const avatarUrl=validHttpsUrl(body.avatar_url);
      const steamUrl=validHttpsUrl(body.steam_profile_url,["steamcommunity.com"]);
      const looking=body.looking_for_team===true;
      if(displayName.length<2)return fail("Имя профиля должно содержать хотя бы 2 символа.",400,cors);
      if(region&&!REGIONS.has(region))return fail("Выбери регион из списка.",400,cors);
      if(role&&!ROLES.has(role))return fail("Выбери игровую роль из списка.",400,cors);
      if(skillLevel.length>48)return fail("Слишком длинное описание уровня.",400,cors);
      if(body.avatar_url&&!avatarUrl)return fail("Ссылка на аватар должна быть корректной HTTPS-ссылкой.",400,cors);
      if(body.steam_profile_url&&!steamUrl)return fail("Укажи ссылку на профиль Steam Community.",400,cors);
      const rows=await sql`
        INSERT INTO public.mvp_social_profiles
          (user_id,display_name,avatar_url,bio,region,role,skill_level,favorite_team_name,steam_profile_url,looking_for_team,is_public,updated_at)
        VALUES
          (${user.id}::uuid,${displayName},${avatarUrl||null},${bio},${region||null},${role||null},${skillLevel||null},${favoriteTeam||null},${steamUrl||null},${looking},true,now())
        ON CONFLICT (user_id) DO UPDATE SET
          display_name=EXCLUDED.display_name,avatar_url=EXCLUDED.avatar_url,bio=EXCLUDED.bio,
          region=EXCLUDED.region,role=EXCLUDED.role,skill_level=EXCLUDED.skill_level,
          favorite_team_name=EXCLUDED.favorite_team_name,steam_profile_url=EXCLUDED.steam_profile_url,
          looking_for_team=EXCLUDED.looking_for_team,is_public=true,updated_at=now()
        RETURNING user_id::text AS user_id,display_name,avatar_url,bio,region,role,skill_level,favorite_team_name,steam_profile_url,looking_for_team,updated_at
      `;
      return json({ok:true,data:rows[0]},200,cors);
    }

    if(path==="/api/social/posts"&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const postType=text(body.post_type||"discussion",16);
      const postBody=text(body.body,2200);
      const imageUrl=validHttpsUrl(body.image_url);
      const lfgRole=text(body.lfg_role,24);
      const lfgRegion=text(body.lfg_region,40);
      const lfgSkill=text(body.lfg_skill_level,48);
      if(!POST_TYPES.has(postType))return fail("Выбери тип публикации.",400,cors);
      if(postBody.length<2)return fail("Добавь текст публикации.",400,cors);
      if(body.image_url&&!imageUrl)return fail("Изображение должно иметь HTTPS-ссылку.",400,cors);
      if(postType==="lfg"&&(!ROLES.has(lfgRole)||!REGIONS.has(lfgRegion)))return fail("Для поиска тиммейтов выбери роль и регион.",400,cors);
      if(!(await ensureRate(sql,user.id,"posts",60,3)))return fail("Не чаще трёх публикаций в минуту.",429,cors);
      const rows=await sql`
        INSERT INTO public.mvp_social_posts (user_id,post_type,body,image_url,lfg_role,lfg_region,lfg_skill_level)
        VALUES (${user.id}::uuid,${postType},${postBody},${imageUrl||null},
          ${postType==="lfg"?lfgRole:null},${postType==="lfg"?lfgRegion:null},${postType==="lfg"?(lfgSkill||null):null})
        RETURNING id::text AS id,post_type,body,image_url,lfg_role,lfg_region,lfg_skill_level,created_at
      `;
      await sql`
        INSERT INTO public.mvp_social_profiles (user_id,display_name)
        VALUES (${user.id}::uuid,${user.username})
        ON CONFLICT (user_id) DO NOTHING
      `;
      return json({ok:true,data:rows[0]},201,cors);
    }

    const likeMatch=path.match(/^\/api\/social\/posts\/([0-9a-f-]{36})\/like$/i);
    if(likeMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const postId=likeMatch[1];
      const posts=await sql`SELECT id FROM public.mvp_social_posts WHERE id=${postId}::uuid AND deleted_at IS NULL LIMIT 1`;
      if(!posts[0])return fail("Публикация не найдена.",404,cors);
      const existing=await sql`SELECT 1 FROM public.mvp_social_likes WHERE post_id=${postId}::uuid AND user_id=${user.id}::uuid LIMIT 1`;
      if(existing[0])await sql`DELETE FROM public.mvp_social_likes WHERE post_id=${postId}::uuid AND user_id=${user.id}::uuid`;
      else await sql`INSERT INTO public.mvp_social_likes(post_id,user_id) VALUES (${postId}::uuid,${user.id}::uuid) ON CONFLICT DO NOTHING`;
      const count=await sql`SELECT count(*)::int AS count FROM public.mvp_social_likes WHERE post_id=${postId}::uuid`;
      return json({ok:true,data:{liked:!existing[0],likes_count:Number(count[0]?.count||0)}},200,cors);
    }

    const commentsMatch=path.match(/^\/api\/social\/posts\/([0-9a-f-]{36})\/comments$/i);
    if(commentsMatch&&request.method==="GET"){
      const postId=commentsMatch[1];
      const rows=await sql`
        SELECT c.id::text AS id,c.post_id::text AS post_id,c.body,c.created_at,
          u.id::text AS user_id,u.username,COALESCE(NULLIF(p.display_name,''),u.username) AS display_name,p.avatar_url
        FROM public.mvp_social_comments c
        JOIN public.mvp_auth_users u ON u.id=c.user_id
        LEFT JOIN public.mvp_social_profiles p ON p.user_id=u.id
        WHERE c.post_id=${postId}::uuid AND c.deleted_at IS NULL
        ORDER BY c.created_at ASC LIMIT 100
      `;
      return json({ok:true,data:rows},200,cors);
    }
    if(commentsMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const message=text(body.body,1000);
      if(message.length<1)return fail("Комментарий не может быть пустым.",400,cors);
      if(!(await ensureRate(sql,user.id,"comments",60,10)))return fail("Слишком много комментариев. Попробуй позже.",429,cors);
      const exists=await sql`SELECT id FROM public.mvp_social_posts WHERE id=${commentsMatch[1]}::uuid AND deleted_at IS NULL`;
      if(!exists[0])return fail("Публикация не найдена.",404,cors);
      const rows=await sql`
        INSERT INTO public.mvp_social_comments(post_id,user_id,body)
        VALUES (${commentsMatch[1]}::uuid,${user.id}::uuid,${message})
        RETURNING id::text AS id,post_id::text AS post_id,body,created_at
      `;
      return json({ok:true,data:rows[0]},201,cors);
    }

    const deletePostMatch=path.match(/^\/api\/social\/posts\/([0-9a-f-]{36})\/delete$/i);
    if(deletePostMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const result=await sql`
        UPDATE public.mvp_social_posts SET deleted_at=now(),updated_at=now()
        WHERE id=${deletePostMatch[1]}::uuid AND deleted_at IS NULL
          AND (user_id=${user.id}::uuid OR ${isModerator(user)})
        RETURNING id
      `;
      if(!result[0])return fail("Публикация не найдена или у тебя нет прав на удаление.",404,cors);
      return json({ok:true,data:{deleted:true}},200,cors);
    }

    if(path==="/api/social/reports"&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const targetType=text(body.target_type,16);
      const targetId=text(body.target_id,36);
      const reason=text(body.reason,40);
      const details=text(body.details,500);
      if(!["post","comment","profile"].includes(targetType)||!/^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i.test(targetId))return fail("Объект жалобы не распознан.",400,cors);
      if(!REPORT_REASONS.has(reason))return fail("Выбери причину жалобы.",400,cors);
      const count=await sql`SELECT count(*)::int AS count FROM public.mvp_social_reports WHERE reporter_user_id=${user.id}::uuid AND created_at>now()-interval '1 day'`;
      if(Number(count[0]?.count||0)>=5)return fail("Лимит жалоб на сегодня исчерпан.",429,cors);
      await sql`
        INSERT INTO public.mvp_social_reports(reporter_user_id,target_type,target_id,reason,details)
        VALUES (${user.id}::uuid,${targetType},${targetId}::uuid,${reason},${details})
      `;
      return json({ok:true,data:{reported:true}},201,cors);
    }

    return fail("Социальный маршрут не найден.",404,cors);
  }catch(error){
    console.error("Social API request failed",error?.message||error);
    const message=error?.message||"Ошибка социального сервиса.";
    if(/relation .* does not exist|column .* does not exist/i.test(message))return fail("Социальная база ещё не установлена. Выполни SQL-миграцию CSTT Social.",503,cors);
    return fail(message,400,cors);
  }
}
 THEN 'https://steamcommunity.com/profiles/'||u.steam_id64 ELSE '' END)
      ELSE '' END AS steam_profile_url,
      CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=${viewerId}::uuid THEN coalesce(p.looking_for_team,false) ELSE false END AS looking_for_team,
      CASE WHEN p.is_public=false AND u.id IS DISTINCT FROM ${viewerId}::uuid THEN NULL ELSE p.is_public END AS is_public,
      COALESCE(p.created_at,cp.created_at,u.created_at) AS created_at,
      COALESCE(p.updated_at,cp.created_at,u.updated_at) AS updated_at,
      cp.id::text AS ranking_player_id,cp.nickname AS ranking_nickname,
      CASE WHEN cp.photo_url LIKE 'https://%' THEN cp.photo_url ELSE '' END AS ranking_photo_url,
      cp.faceit_nickname,cp.faceit_elo,cp.faceit_skill_level,
      rt.id::text AS ranking_team_id,rt.name AS team_name,rt.tag AS team_tag,rt.logo AS team_logo,
      rt.points AS team_points,rt.team_rank,cp.is_reserve
    FROM public.cs2_players cp
    JOIN ranked_teams rt ON rt.id=cp.team_id
    LEFT JOIN LATERAL (
      SELECT au.*
      FROM public.mvp_auth_users au
      WHERE au.email_verified_at IS NOT NULL AND coalesce(au.is_banned,false)=false
        AND (
          au.id=cp.auth_user_id
          OR (cp.auth_user_id IS NULL AND nullif(btrim(au.steam_id64),'') IS NOT NULL AND au.steam_id64=cp.steam_id64)
        )
      ORDER BY (au.id=cp.auth_user_id) DESC,au.updated_at DESC
      LIMIT 1
    ) u ON true
    LEFT JOIN public.mvp_social_profiles p ON p.user_id=u.id
    WHERE cp.id=${playerId}::bigint AND coalesce(cp.is_banned,false)=false
    LIMIT 1
  `;
  return rows?.[0]||null;
}
function publicProfile(row){
  if(!row)return null;
  const ranking=row.ranking_player_id?{
    id:String(row.ranking_player_id),nickname:row.ranking_nickname||"",
    photo_url:row.ranking_photo_url||"",faceit_nickname:row.faceit_nickname||"",
    faceit_elo:row.faceit_elo==null?null:Number(row.faceit_elo),
    faceit_skill_level:row.faceit_skill_level==null?null:Number(row.faceit_skill_level),
    team_id:row.ranking_team_id||null,team_name:row.team_name||"",
    team_tag:row.team_tag||"",team_logo:row.team_logo||"",
    team_points:row.team_points==null?null:Number(row.team_points),
    team_rank:row.team_rank==null?null:Number(row.team_rank),
    is_reserve:Boolean(row.is_reserve)
  }:null;
  return {
    profile_key:row.profile_key||(row.username|| (ranking?'rating-'+ranking.id:'')),
    user_id:row.user_id||null,username:row.username||null,display_name:row.display_name||row.ranking_nickname||"Игрок",
    avatar_url:row.avatar_url||"",bio:row.bio||"",region:row.region||"",
    role:row.role||"",skill_level:row.skill_level||"",
    favorite_team_name:row.favorite_team_name||"",steam_profile_url:row.steam_profile_url||"",
    looking_for_team:Boolean(row.looking_for_team),created_at:row.created_at||null,updated_at:row.updated_at||null,
    account_linked:Boolean(row.account_linked??row.user_id),ranking
  };
}

export async function handleSocialRequest(request,env,cors){
  const url=new URL(request.url);
  if(!url.pathname.startsWith("/api/social/"))return null;
  if(!["GET","POST"].includes(request.method))return fail("Method not allowed",405,cors);
  if(!env.HYPERDRIVE?.connectionString&&!env.DATABASE_URL)return fail("Database connection is not configured",500,cors);
  try{
    const sql=getSql(env);
    const user=await getSessionUser(sql,request);
    const path=url.pathname;

    if(path==="/api/social/chat"&&request.method==="GET"){
      const after=text(url.searchParams.get("after")||"",50);
      const afterId=text(url.searchParams.get("after_id")||"",36);
      const afterDate=after&&Number.isFinite(Date.parse(after))?new Date(after).toISOString():null;
      const validAfterId=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(afterId)?afterId:null;
      const rows=await sql`
        WITH recent AS (
          SELECT m.id,m.user_id,m.body,m.created_at,
            u.username,COALESCE(NULLIF(p.display_name,''),u.username) AS display_name,p.avatar_url
          FROM public.mvp_social_chat_messages m
          JOIN public.mvp_auth_users u ON u.id=m.user_id
          LEFT JOIN public.mvp_social_profiles p ON p.user_id=u.id
          WHERE m.deleted_at IS NULL
            AND (${afterDate}::timestamptz IS NULL OR (m.created_at,m.id)>(${afterDate}::timestamptz,${validAfterId}::uuid))
          ORDER BY m.created_at DESC,m.id DESC
          LIMIT 100
        )
        SELECT id::text AS id,user_id::text AS user_id,body,created_at,username,display_name,avatar_url
        FROM recent ORDER BY created_at ASC,id ASC
      `;
      return json({ok:true,data:rows},200,cors);
    }

    if(path==="/api/social/chat"&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const message=text(body.body,500);
      if(message.length<1)return fail("Сообщение не может быть пустым.",400,cors);
      if(!(await chatRateAllowed(sql,user.id)))return fail("Не отправляй сообщения слишком часто. Подожди немного.",429,cors);
      const rows=await sql`
        INSERT INTO public.mvp_social_chat_messages(user_id,body)
        VALUES (${user.id}::uuid,${message})
        RETURNING id::text AS id,user_id::text AS user_id,body,created_at
      `;
      return json({ok:true,data:rows[0]},201,cors);
    }

    const chatDeleteMatch=path.match(/^\/api\/social\/chat\/([0-9a-f-]{36})\/delete$/i);
    if(chatDeleteMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const rows=await sql`
        UPDATE public.mvp_social_chat_messages SET deleted_at=now()
        WHERE id=${chatDeleteMatch[1]}::uuid AND deleted_at IS NULL
          AND (user_id=${user.id}::uuid OR ${isModerator(user)})
        RETURNING id
      `;
      if(!rows[0])return fail("Сообщение не найдено или нет прав на удаление.",404,cors);
      return json({ok:true,data:{deleted:true}},200,cors);
    }

    const chatReportMatch=path.match(/^\/api\/social\/chat\/([0-9a-f-]{36})\/report$/i);
    if(chatReportMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const reason=text(body.reason,40);
      const details=text(body.details,300);
      if(!REPORT_REASONS.has(reason))return fail("Выбери причину жалобы.",400,cors);
      const count=await sql`SELECT count(*)::int AS count FROM public.mvp_social_chat_reports WHERE reporter_user_id=${user.id}::uuid AND created_at>now()-interval '1 day'`;
      if(Number(count[0]?.count||0)>=5)return fail("Лимит жалоб на сегодня исчерпан.",429,cors);
      const exists=await sql`SELECT id FROM public.mvp_social_chat_messages WHERE id=${chatReportMatch[1]}::uuid AND deleted_at IS NULL`;
      if(!exists[0])return fail("Сообщение не найдено.",404,cors);
      await sql`
        INSERT INTO public.mvp_social_chat_reports(reporter_user_id,message_id,reason,details)
        VALUES (${user.id}::uuid,${chatReportMatch[1]}::uuid,${reason},${details})
        ON CONFLICT (reporter_user_id,message_id) DO NOTHING
      `;
      return json({ok:true,data:{reported:true}},201,cors);
    }

    if(path==="/api/social/feed"&&request.method==="GET"){
      const type=text(url.searchParams.get("type")||"all",16);
      if(type!=="all"&&!POST_TYPES.has(type))return fail("Неизвестный тип публикации.",400,cors);
      const cursor=text(url.searchParams.get("before")||"",50);
      const cursorDate=cursor&&Number.isFinite(Date.parse(cursor))?new Date(cursor).toISOString():null;
      const rows=await sql`
        SELECT p.id::text AS id,p.user_id::text AS user_id,p.post_type,p.body,p.image_url,
          p.lfg_role,p.lfg_region,p.lfg_skill_level,p.created_at,
          u.username,COALESCE(NULLIF(pr.display_name,''),u.username) AS display_name,
          pr.avatar_url,pr.role AS author_role,pr.region AS author_region,pr.skill_level AS author_skill_level,
          (SELECT count(*)::int FROM public.mvp_social_likes l WHERE l.post_id=p.id) AS likes_count,
          (SELECT count(*)::int FROM public.mvp_social_comments c WHERE c.post_id=p.id AND c.deleted_at IS NULL) AS comments_count,
          EXISTS(SELECT 1 FROM public.mvp_social_likes ml WHERE ml.post_id=p.id AND ml.user_id=${user?.id||null}::uuid) AS liked_by_me
        FROM public.mvp_social_posts p
        JOIN public.mvp_auth_users u ON u.id=p.user_id
        LEFT JOIN public.mvp_social_profiles pr ON pr.user_id=u.id
        WHERE p.deleted_at IS NULL
          AND (${type}='all' OR p.post_type=${type})
          AND (${cursorDate}::timestamptz IS NULL OR p.created_at<${cursorDate}::timestamptz)
        ORDER BY p.created_at DESC
        LIMIT 50
      `;
      return json({ok:true,data:rows},200,cors);
    }

    if(path==="/api/social/players"&&request.method==="GET"){
      const q=text(url.searchParams.get("q")||"",48).toLowerCase();
      const region=text(url.searchParams.get("region")||"",40);
      const role=text(url.searchParams.get("role")||"",24);
      const lfg=url.searchParams.get("looking_for_team")==="true";
      if(region&&!REGIONS.has(region))return fail("Регион не распознан.",400,cors);
      if(role&&!ROLES.has(role))return fail("Роль не распознана.",400,cors);
      const rows=await sql`
        SELECT u.id::text AS user_id,u.username,
          COALESCE(NULLIF(p.display_name,''),u.username) AS display_name,
          p.avatar_url,p.bio,p.region,p.role,p.skill_level,p.favorite_team_name,
          p.steam_profile_url,p.looking_for_team,p.updated_at
        FROM public.mvp_social_profiles p
        JOIN public.mvp_auth_users u ON u.id=p.user_id
        WHERE p.is_public=true
          AND (${q}='' OR position(${q} in lower(COALESCE(p.display_name,u.username)))>0 OR position(${q} in lower(COALESCE(p.bio,'')))>0)
          AND (${region}='' OR p.region=${region})
          AND (${role}='' OR p.role=${role})
          AND (${!lfg} OR p.looking_for_team=true)
        ORDER BY p.looking_for_team DESC,p.updated_at DESC
        LIMIT 100
      `;
      return json({ok:true,data:rows.map(publicProfile)},200,cors);
    }

    if(path.startsWith("/api/social/profile/")&&request.method==="GET"){
      const key=decodeURIComponent(path.slice("/api/social/profile/".length));
      let row=null;
      if(key==="me"){
        const blocked=requireUser(user,cors);if(blocked)return blocked;
        row=await profileRow(sql,"u.id=$1::uuid",[user.id]);
      }else{
        row=await profileRow(sql,"lower(u.username)=lower($1) OR u.id::text=$1",[key]);
        if(row&&row.is_public===false&&row.user_id!==user?.id)row=null;
      }
      if(!row)return fail("Профиль не найден.",404,cors);
      const posts=await sql`
        SELECT id::text AS id,post_type,body,image_url,lfg_role,lfg_region,lfg_skill_level,created_at
        FROM public.mvp_social_posts
        WHERE user_id=${row.user_id}::uuid AND deleted_at IS NULL
        ORDER BY created_at DESC LIMIT 20
      `;
      return json({ok:true,data:{profile:publicProfile(row),posts}},200,cors);
    }

    if(path==="/api/social/profile"&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const displayName=text(body.display_name,32);
      const bio=text(body.bio,500);
      const region=text(body.region,40);
      const role=text(body.role,24);
      const skillLevel=text(body.skill_level,48);
      const favoriteTeam=text(body.favorite_team_name,80);
      const avatarUrl=validHttpsUrl(body.avatar_url);
      const steamUrl=validHttpsUrl(body.steam_profile_url,["steamcommunity.com"]);
      const looking=body.looking_for_team===true;
      if(displayName.length<2)return fail("Имя профиля должно содержать хотя бы 2 символа.",400,cors);
      if(region&&!REGIONS.has(region))return fail("Выбери регион из списка.",400,cors);
      if(role&&!ROLES.has(role))return fail("Выбери игровую роль из списка.",400,cors);
      if(skillLevel.length>48)return fail("Слишком длинное описание уровня.",400,cors);
      if(body.avatar_url&&!avatarUrl)return fail("Ссылка на аватар должна быть корректной HTTPS-ссылкой.",400,cors);
      if(body.steam_profile_url&&!steamUrl)return fail("Укажи ссылку на профиль Steam Community.",400,cors);
      const rows=await sql`
        INSERT INTO public.mvp_social_profiles
          (user_id,display_name,avatar_url,bio,region,role,skill_level,favorite_team_name,steam_profile_url,looking_for_team,is_public,updated_at)
        VALUES
          (${user.id}::uuid,${displayName},${avatarUrl||null},${bio},${region||null},${role||null},${skillLevel||null},${favoriteTeam||null},${steamUrl||null},${looking},true,now())
        ON CONFLICT (user_id) DO UPDATE SET
          display_name=EXCLUDED.display_name,avatar_url=EXCLUDED.avatar_url,bio=EXCLUDED.bio,
          region=EXCLUDED.region,role=EXCLUDED.role,skill_level=EXCLUDED.skill_level,
          favorite_team_name=EXCLUDED.favorite_team_name,steam_profile_url=EXCLUDED.steam_profile_url,
          looking_for_team=EXCLUDED.looking_for_team,is_public=true,updated_at=now()
        RETURNING user_id::text AS user_id,display_name,avatar_url,bio,region,role,skill_level,favorite_team_name,steam_profile_url,looking_for_team,updated_at
      `;
      return json({ok:true,data:rows[0]},200,cors);
    }

    if(path==="/api/social/posts"&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const postType=text(body.post_type||"discussion",16);
      const postBody=text(body.body,2200);
      const imageUrl=validHttpsUrl(body.image_url);
      const lfgRole=text(body.lfg_role,24);
      const lfgRegion=text(body.lfg_region,40);
      const lfgSkill=text(body.lfg_skill_level,48);
      if(!POST_TYPES.has(postType))return fail("Выбери тип публикации.",400,cors);
      if(postBody.length<2)return fail("Добавь текст публикации.",400,cors);
      if(body.image_url&&!imageUrl)return fail("Изображение должно иметь HTTPS-ссылку.",400,cors);
      if(postType==="lfg"&&(!ROLES.has(lfgRole)||!REGIONS.has(lfgRegion)))return fail("Для поиска тиммейтов выбери роль и регион.",400,cors);
      if(!(await ensureRate(sql,user.id,"posts",60,3)))return fail("Не чаще трёх публикаций в минуту.",429,cors);
      const rows=await sql`
        INSERT INTO public.mvp_social_posts (user_id,post_type,body,image_url,lfg_role,lfg_region,lfg_skill_level)
        VALUES (${user.id}::uuid,${postType},${postBody},${imageUrl||null},
          ${postType==="lfg"?lfgRole:null},${postType==="lfg"?lfgRegion:null},${postType==="lfg"?(lfgSkill||null):null})
        RETURNING id::text AS id,post_type,body,image_url,lfg_role,lfg_region,lfg_skill_level,created_at
      `;
      await sql`
        INSERT INTO public.mvp_social_profiles (user_id,display_name)
        VALUES (${user.id}::uuid,${user.username})
        ON CONFLICT (user_id) DO NOTHING
      `;
      return json({ok:true,data:rows[0]},201,cors);
    }

    const likeMatch=path.match(/^\/api\/social\/posts\/([0-9a-f-]{36})\/like$/i);
    if(likeMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const postId=likeMatch[1];
      const posts=await sql`SELECT id FROM public.mvp_social_posts WHERE id=${postId}::uuid AND deleted_at IS NULL LIMIT 1`;
      if(!posts[0])return fail("Публикация не найдена.",404,cors);
      const existing=await sql`SELECT 1 FROM public.mvp_social_likes WHERE post_id=${postId}::uuid AND user_id=${user.id}::uuid LIMIT 1`;
      if(existing[0])await sql`DELETE FROM public.mvp_social_likes WHERE post_id=${postId}::uuid AND user_id=${user.id}::uuid`;
      else await sql`INSERT INTO public.mvp_social_likes(post_id,user_id) VALUES (${postId}::uuid,${user.id}::uuid) ON CONFLICT DO NOTHING`;
      const count=await sql`SELECT count(*)::int AS count FROM public.mvp_social_likes WHERE post_id=${postId}::uuid`;
      return json({ok:true,data:{liked:!existing[0],likes_count:Number(count[0]?.count||0)}},200,cors);
    }

    const commentsMatch=path.match(/^\/api\/social\/posts\/([0-9a-f-]{36})\/comments$/i);
    if(commentsMatch&&request.method==="GET"){
      const postId=commentsMatch[1];
      const rows=await sql`
        SELECT c.id::text AS id,c.post_id::text AS post_id,c.body,c.created_at,
          u.id::text AS user_id,u.username,COALESCE(NULLIF(p.display_name,''),u.username) AS display_name,p.avatar_url
        FROM public.mvp_social_comments c
        JOIN public.mvp_auth_users u ON u.id=c.user_id
        LEFT JOIN public.mvp_social_profiles p ON p.user_id=u.id
        WHERE c.post_id=${postId}::uuid AND c.deleted_at IS NULL
        ORDER BY c.created_at ASC LIMIT 100
      `;
      return json({ok:true,data:rows},200,cors);
    }
    if(commentsMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const message=text(body.body,1000);
      if(message.length<1)return fail("Комментарий не может быть пустым.",400,cors);
      if(!(await ensureRate(sql,user.id,"comments",60,10)))return fail("Слишком много комментариев. Попробуй позже.",429,cors);
      const exists=await sql`SELECT id FROM public.mvp_social_posts WHERE id=${commentsMatch[1]}::uuid AND deleted_at IS NULL`;
      if(!exists[0])return fail("Публикация не найдена.",404,cors);
      const rows=await sql`
        INSERT INTO public.mvp_social_comments(post_id,user_id,body)
        VALUES (${commentsMatch[1]}::uuid,${user.id}::uuid,${message})
        RETURNING id::text AS id,post_id::text AS post_id,body,created_at
      `;
      return json({ok:true,data:rows[0]},201,cors);
    }

    const deletePostMatch=path.match(/^\/api\/social\/posts\/([0-9a-f-]{36})\/delete$/i);
    if(deletePostMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const result=await sql`
        UPDATE public.mvp_social_posts SET deleted_at=now(),updated_at=now()
        WHERE id=${deletePostMatch[1]}::uuid AND deleted_at IS NULL
          AND (user_id=${user.id}::uuid OR ${isModerator(user)})
        RETURNING id
      `;
      if(!result[0])return fail("Публикация не найдена или у тебя нет прав на удаление.",404,cors);
      return json({ok:true,data:{deleted:true}},200,cors);
    }

    if(path==="/api/social/reports"&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const targetType=text(body.target_type,16);
      const targetId=text(body.target_id,36);
      const reason=text(body.reason,40);
      const details=text(body.details,500);
      if(!["post","comment","profile"].includes(targetType)||!/^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i.test(targetId))return fail("Объект жалобы не распознан.",400,cors);
      if(!REPORT_REASONS.has(reason))return fail("Выбери причину жалобы.",400,cors);
      const count=await sql`SELECT count(*)::int AS count FROM public.mvp_social_reports WHERE reporter_user_id=${user.id}::uuid AND created_at>now()-interval '1 day'`;
      if(Number(count[0]?.count||0)>=5)return fail("Лимит жалоб на сегодня исчерпан.",429,cors);
      await sql`
        INSERT INTO public.mvp_social_reports(reporter_user_id,target_type,target_id,reason,details)
        VALUES (${user.id}::uuid,${targetType},${targetId}::uuid,${reason},${details})
      `;
      return json({ok:true,data:{reported:true}},201,cors);
    }

    return fail("Социальный маршрут не найден.",404,cors);
  }catch(error){
    console.error("Social API request failed",error?.message||error);
    const message=error?.message||"Ошибка социального сервиса.";
    if(/relation .* does not exist|column .* does not exist/i.test(message))return fail("Социальная база ещё не установлена. Выполни SQL-миграцию CSTT Social.",503,cors);
    return fail(message,400,cors);
  }
}
 THEN 'https://steamcommunity.com/profiles/'||u.steam_id64 ELSE '' END)
              ELSE '' END AS steam_profile_url,
            CASE WHEN p.is_public IS DISTINCT FROM false THEN coalesce(p.looking_for_team,false) ELSE false END AS looking_for_team,
            COALESCE(p.created_at,cp.created_at,u.created_at) AS created_at,
            COALESCE(p.updated_at,cp.created_at,u.updated_at) AS updated_at,
            cp.id::text AS ranking_player_id,cp.nickname AS ranking_nickname,
            CASE WHEN cp.photo_url LIKE 'https://%' THEN cp.photo_url ELSE '' END AS ranking_photo_url,
            cp.faceit_nickname,cp.faceit_elo,cp.faceit_skill_level::int AS faceit_skill_level,
            rt.id::text AS ranking_team_id,rt.name AS team_name,rt.tag AS team_tag,rt.logo AS team_logo,
            rt.points AS team_points,rt.team_rank,cp.is_reserve,
            (u.id IS NOT NULL AND p.is_public IS DISTINCT FROM false) AS account_linked
          FROM public.cs2_players cp
          JOIN ranked_teams rt ON rt.id=cp.team_id
          LEFT JOIN LATERAL (
            SELECT au.*
            FROM public.mvp_auth_users au
            WHERE au.email_verified_at IS NOT NULL AND coalesce(au.is_banned,false)=false
              AND (
                au.id=cp.auth_user_id
                OR (cp.auth_user_id IS NULL AND nullif(btrim(cp.steam_id64),'') IS NOT NULL AND au.steam_id64=cp.steam_id64)
              )
            ORDER BY (au.id=cp.auth_user_id) DESC,au.updated_at DESC
            LIMIT 1
          ) u ON true
          LEFT JOIN public.mvp_social_profiles p ON p.user_id=u.id
          WHERE coalesce(cp.is_banned,false)=false
            AND (${q}='' OR position(${q} in lower(concat_ws(' ',cp.nickname,
              CASE WHEN p.is_public IS DISTINCT FROM false THEN u.username END,
              CASE WHEN p.is_public IS DISTINCT FROM false THEN p.display_name END,
              CASE WHEN p.is_public IS DISTINCT FROM false THEN p.bio END,rt.name,rt.tag)))>0)
            AND (${region}='' OR (p.is_public IS DISTINCT FROM false AND p.region=${region}))
            AND (${role}='' OR (p.is_public IS DISTINCT FROM false AND p.role=${role}))
            AND (${!lfg} OR (p.is_public IS DISTINCT FROM false AND p.looking_for_team=true))
        ),
        community_only AS (
          SELECT
            u.username AS profile_key,u.id::text AS user_id,u.username,
            COALESCE(NULLIF(p.display_name,''),u.username) AS display_name,
            coalesce(p.avatar_url,'') AS avatar_url,coalesce(p.bio,'') AS bio,
            coalesce(p.region,'') AS region,coalesce(p.role,'') AS role,
            coalesce(p.skill_level,'') AS skill_level,coalesce(p.favorite_team_name,'') AS favorite_team_name,
            coalesce(p.steam_profile_url,'') AS steam_profile_url,p.looking_for_team,
            p.created_at,p.updated_at,
            NULL::text AS ranking_player_id,NULL::text AS ranking_nickname,NULL::text AS ranking_photo_url,
            NULL::text AS faceit_nickname,NULL::int AS faceit_elo,NULL::int AS faceit_skill_level,
            NULL::text AS ranking_team_id,NULL::text AS team_name,NULL::text AS team_tag,NULL::text AS team_logo,
            NULL::int AS team_points,NULL::int AS team_rank,false::boolean AS is_reserve,false::boolean AS account_linked
          FROM public.mvp_social_profiles p
          JOIN public.mvp_auth_users u ON u.id=p.user_id
          WHERE p.is_public=true AND u.email_verified_at IS NOT NULL AND coalesce(u.is_banned,false)=false
            AND NOT EXISTS (
              SELECT 1 FROM public.cs2_players cp
              JOIN public.teams t ON t.id=cp.team_id AND coalesce(t.is_banned,false)=false
              WHERE coalesce(cp.is_banned,false)=false
                AND (cp.auth_user_id=u.id OR (cp.auth_user_id IS NULL AND nullif(btrim(cp.steam_id64),'') IS NOT NULL AND cp.steam_id64=u.steam_id64))
            )
            AND (${q}='' OR position(${q} in lower(concat_ws(' ',u.username,p.display_name,p.bio)))>0)
            AND (${region}='' OR p.region=${region})
            AND (${role}='' OR p.role=${role})
            AND (${!lfg} OR p.looking_for_team=true)
        )
        SELECT * FROM ranking_players
        UNION ALL
        SELECT * FROM community_only
        ORDER BY team_rank NULLS LAST,team_points DESC NULLS LAST,looking_for_team DESC,display_name
        LIMIT 250
      `;
      return json({ok:true,data:rows.map(publicProfile)},200,cors);
    }

    if(path.startsWith("/api/social/profile/")&&request.method==="GET"){
      const key=decodeURIComponent(path.slice("/api/social/profile/".length));
      let row=null;
      if(key==="me"){
        const blocked=requireUser(user,cors);if(blocked)return blocked;
        row=await profileRow(sql,"u.id=$1::uuid",[user.id]);
      }else{
        row=await profileRow(sql,"lower(u.username)=lower($1) OR u.id::text=$1",[key]);
        if(row&&row.is_public===false&&row.user_id!==user?.id)row=null;
      }
      if(!row)return fail("Профиль не найден.",404,cors);
      const posts=await sql`
        SELECT id::text AS id,post_type,body,image_url,lfg_role,lfg_region,lfg_skill_level,created_at
        FROM public.mvp_social_posts
        WHERE user_id=${row.user_id}::uuid AND deleted_at IS NULL
        ORDER BY created_at DESC LIMIT 20
      `;
      return json({ok:true,data:{profile:publicProfile(row),posts}},200,cors);
    }

    if(path==="/api/social/profile"&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const displayName=text(body.display_name,32);
      const bio=text(body.bio,500);
      const region=text(body.region,40);
      const role=text(body.role,24);
      const skillLevel=text(body.skill_level,48);
      const favoriteTeam=text(body.favorite_team_name,80);
      const avatarUrl=validHttpsUrl(body.avatar_url);
      const steamUrl=validHttpsUrl(body.steam_profile_url,["steamcommunity.com"]);
      const looking=body.looking_for_team===true;
      if(displayName.length<2)return fail("Имя профиля должно содержать хотя бы 2 символа.",400,cors);
      if(region&&!REGIONS.has(region))return fail("Выбери регион из списка.",400,cors);
      if(role&&!ROLES.has(role))return fail("Выбери игровую роль из списка.",400,cors);
      if(skillLevel.length>48)return fail("Слишком длинное описание уровня.",400,cors);
      if(body.avatar_url&&!avatarUrl)return fail("Ссылка на аватар должна быть корректной HTTPS-ссылкой.",400,cors);
      if(body.steam_profile_url&&!steamUrl)return fail("Укажи ссылку на профиль Steam Community.",400,cors);
      const rows=await sql`
        INSERT INTO public.mvp_social_profiles
          (user_id,display_name,avatar_url,bio,region,role,skill_level,favorite_team_name,steam_profile_url,looking_for_team,is_public,updated_at)
        VALUES
          (${user.id}::uuid,${displayName},${avatarUrl||null},${bio},${region||null},${role||null},${skillLevel||null},${favoriteTeam||null},${steamUrl||null},${looking},true,now())
        ON CONFLICT (user_id) DO UPDATE SET
          display_name=EXCLUDED.display_name,avatar_url=EXCLUDED.avatar_url,bio=EXCLUDED.bio,
          region=EXCLUDED.region,role=EXCLUDED.role,skill_level=EXCLUDED.skill_level,
          favorite_team_name=EXCLUDED.favorite_team_name,steam_profile_url=EXCLUDED.steam_profile_url,
          looking_for_team=EXCLUDED.looking_for_team,is_public=true,updated_at=now()
        RETURNING user_id::text AS user_id,display_name,avatar_url,bio,region,role,skill_level,favorite_team_name,steam_profile_url,looking_for_team,updated_at
      `;
      return json({ok:true,data:rows[0]},200,cors);
    }

    if(path==="/api/social/posts"&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const postType=text(body.post_type||"discussion",16);
      const postBody=text(body.body,2200);
      const imageUrl=validHttpsUrl(body.image_url);
      const lfgRole=text(body.lfg_role,24);
      const lfgRegion=text(body.lfg_region,40);
      const lfgSkill=text(body.lfg_skill_level,48);
      if(!POST_TYPES.has(postType))return fail("Выбери тип публикации.",400,cors);
      if(postBody.length<2)return fail("Добавь текст публикации.",400,cors);
      if(body.image_url&&!imageUrl)return fail("Изображение должно иметь HTTPS-ссылку.",400,cors);
      if(postType==="lfg"&&(!ROLES.has(lfgRole)||!REGIONS.has(lfgRegion)))return fail("Для поиска тиммейтов выбери роль и регион.",400,cors);
      if(!(await ensureRate(sql,user.id,"posts",60,3)))return fail("Не чаще трёх публикаций в минуту.",429,cors);
      const rows=await sql`
        INSERT INTO public.mvp_social_posts (user_id,post_type,body,image_url,lfg_role,lfg_region,lfg_skill_level)
        VALUES (${user.id}::uuid,${postType},${postBody},${imageUrl||null},
          ${postType==="lfg"?lfgRole:null},${postType==="lfg"?lfgRegion:null},${postType==="lfg"?(lfgSkill||null):null})
        RETURNING id::text AS id,post_type,body,image_url,lfg_role,lfg_region,lfg_skill_level,created_at
      `;
      await sql`
        INSERT INTO public.mvp_social_profiles (user_id,display_name)
        VALUES (${user.id}::uuid,${user.username})
        ON CONFLICT (user_id) DO NOTHING
      `;
      return json({ok:true,data:rows[0]},201,cors);
    }

    const likeMatch=path.match(/^\/api\/social\/posts\/([0-9a-f-]{36})\/like$/i);
    if(likeMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const postId=likeMatch[1];
      const posts=await sql`SELECT id FROM public.mvp_social_posts WHERE id=${postId}::uuid AND deleted_at IS NULL LIMIT 1`;
      if(!posts[0])return fail("Публикация не найдена.",404,cors);
      const existing=await sql`SELECT 1 FROM public.mvp_social_likes WHERE post_id=${postId}::uuid AND user_id=${user.id}::uuid LIMIT 1`;
      if(existing[0])await sql`DELETE FROM public.mvp_social_likes WHERE post_id=${postId}::uuid AND user_id=${user.id}::uuid`;
      else await sql`INSERT INTO public.mvp_social_likes(post_id,user_id) VALUES (${postId}::uuid,${user.id}::uuid) ON CONFLICT DO NOTHING`;
      const count=await sql`SELECT count(*)::int AS count FROM public.mvp_social_likes WHERE post_id=${postId}::uuid`;
      return json({ok:true,data:{liked:!existing[0],likes_count:Number(count[0]?.count||0)}},200,cors);
    }

    const commentsMatch=path.match(/^\/api\/social\/posts\/([0-9a-f-]{36})\/comments$/i);
    if(commentsMatch&&request.method==="GET"){
      const postId=commentsMatch[1];
      const rows=await sql`
        SELECT c.id::text AS id,c.post_id::text AS post_id,c.body,c.created_at,
          u.id::text AS user_id,u.username,COALESCE(NULLIF(p.display_name,''),u.username) AS display_name,p.avatar_url
        FROM public.mvp_social_comments c
        JOIN public.mvp_auth_users u ON u.id=c.user_id
        LEFT JOIN public.mvp_social_profiles p ON p.user_id=u.id
        WHERE c.post_id=${postId}::uuid AND c.deleted_at IS NULL
        ORDER BY c.created_at ASC LIMIT 100
      `;
      return json({ok:true,data:rows},200,cors);
    }
    if(commentsMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const message=text(body.body,1000);
      if(message.length<1)return fail("Комментарий не может быть пустым.",400,cors);
      if(!(await ensureRate(sql,user.id,"comments",60,10)))return fail("Слишком много комментариев. Попробуй позже.",429,cors);
      const exists=await sql`SELECT id FROM public.mvp_social_posts WHERE id=${commentsMatch[1]}::uuid AND deleted_at IS NULL`;
      if(!exists[0])return fail("Публикация не найдена.",404,cors);
      const rows=await sql`
        INSERT INTO public.mvp_social_comments(post_id,user_id,body)
        VALUES (${commentsMatch[1]}::uuid,${user.id}::uuid,${message})
        RETURNING id::text AS id,post_id::text AS post_id,body,created_at
      `;
      return json({ok:true,data:rows[0]},201,cors);
    }

    const deletePostMatch=path.match(/^\/api\/social\/posts\/([0-9a-f-]{36})\/delete$/i);
    if(deletePostMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const result=await sql`
        UPDATE public.mvp_social_posts SET deleted_at=now(),updated_at=now()
        WHERE id=${deletePostMatch[1]}::uuid AND deleted_at IS NULL
          AND (user_id=${user.id}::uuid OR ${isModerator(user)})
        RETURNING id
      `;
      if(!result[0])return fail("Публикация не найдена или у тебя нет прав на удаление.",404,cors);
      return json({ok:true,data:{deleted:true}},200,cors);
    }

    if(path==="/api/social/reports"&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const targetType=text(body.target_type,16);
      const targetId=text(body.target_id,36);
      const reason=text(body.reason,40);
      const details=text(body.details,500);
      if(!["post","comment","profile"].includes(targetType)||!/^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i.test(targetId))return fail("Объект жалобы не распознан.",400,cors);
      if(!REPORT_REASONS.has(reason))return fail("Выбери причину жалобы.",400,cors);
      const count=await sql`SELECT count(*)::int AS count FROM public.mvp_social_reports WHERE reporter_user_id=${user.id}::uuid AND created_at>now()-interval '1 day'`;
      if(Number(count[0]?.count||0)>=5)return fail("Лимит жалоб на сегодня исчерпан.",429,cors);
      await sql`
        INSERT INTO public.mvp_social_reports(reporter_user_id,target_type,target_id,reason,details)
        VALUES (${user.id}::uuid,${targetType},${targetId}::uuid,${reason},${details})
      `;
      return json({ok:true,data:{reported:true}},201,cors);
    }

    return fail("Социальный маршрут не найден.",404,cors);
  }catch(error){
    console.error("Social API request failed",error?.message||error);
    const message=error?.message||"Ошибка социального сервиса.";
    if(/relation .* does not exist|column .* does not exist/i.test(message))return fail("Социальная база ещё не установлена. Выполни SQL-миграцию CSTT Social.",503,cors);
    return fail(message,400,cors);
  }
}
 THEN 'https://steamcommunity.com/profiles/'||u.steam_id64 ELSE '' END) AS steam_profile_url,
      p.looking_for_team,p.is_public,COALESCE(p.created_at,rp.created_at,u.created_at) AS created_at,
      COALESCE(p.updated_at,rp.created_at,u.updated_at) AS updated_at,
      rp.id::text AS ranking_player_id,rp.nickname AS ranking_nickname,rp.photo_url AS ranking_photo_url,
      rp.faceit_nickname,rp.faceit_elo,rp.faceit_skill_level,
      rp.team_id::text AS ranking_team_id,rp.team_name,rp.team_tag,rp.team_logo,rp.team_points,rp.team_rank,
      rp.is_reserve
    FROM public.mvp_auth_users u
    LEFT JOIN public.mvp_social_profiles p ON p.user_id=u.id
    LEFT JOIN LATERAL (
      SELECT cp.id,cp.nickname,
        CASE WHEN cp.photo_url LIKE 'https://%' THEN cp.photo_url ELSE '' END AS photo_url,
        cp.faceit_nickname,cp.faceit_elo,cp.faceit_skill_level,cp.is_reserve,cp.created_at,
        rt.id AS team_id,rt.name AS team_name,rt.tag AS team_tag,rt.logo AS team_logo,
        rt.points AS team_points,rt.team_rank
      FROM public.cs2_players cp
      JOIN ranked_teams rt ON rt.id=cp.team_id
      WHERE coalesce(cp.is_banned,false)=false
        AND (
          cp.auth_user_id=u.id
          OR (cp.auth_user_id IS NULL AND nullif(btrim(u.steam_id64),'') IS NOT NULL AND cp.steam_id64=u.steam_id64)
        )
      ORDER BY (cp.auth_user_id=u.id) DESC,cp.id
      LIMIT 1
    ) rp ON true
    WHERE ${whereClause}
    LIMIT 1
  `;
  const rows=await sql.query(query,params);
  return rows?.[0]||null;
}
async function rankingProfileRow(sql,playerId,viewerId){
  const rows=await sql`
    WITH ranked_teams AS (
      SELECT t.id,t.name,t.tag,t.logo,t.points,
        rank() OVER (ORDER BY t.points DESC NULLS LAST)::int AS team_rank
      FROM public.teams t
      WHERE coalesce(t.is_banned,false)=false
    )
    SELECT
      CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=${viewerId}::uuid THEN u.id::text ELSE NULL END AS user_id,
      CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=${viewerId}::uuid THEN u.username ELSE NULL END AS username,
      COALESCE(
        NULLIF(CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=${viewerId}::uuid THEN p.display_name END,''),
        cp.nickname,
        CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=${viewerId}::uuid THEN u.username END
      ) AS display_name,
      COALESCE(
        NULLIF(CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=${viewerId}::uuid THEN p.avatar_url END,''),
        CASE WHEN cp.photo_url LIKE 'https://%' THEN cp.photo_url ELSE '' END
      ) AS avatar_url,
      CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=${viewerId}::uuid THEN COALESCE(p.bio,'') ELSE '' END AS bio,
      CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=${viewerId}::uuid THEN p.region END AS region,
      CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=${viewerId}::uuid THEN p.role END AS role,
      CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=${viewerId}::uuid THEN p.skill_level END AS skill_level,
      CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=${viewerId}::uuid THEN p.favorite_team_name END AS favorite_team_name,
      CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=${viewerId}::uuid THEN
        COALESCE(NULLIF(p.steam_profile_url,''),CASE WHEN u.steam_id64 ~ '^\\d{17}

export async function handleSocialRequest(request,env,cors){
  const url=new URL(request.url);
  if(!url.pathname.startsWith("/api/social/"))return null;
  if(!["GET","POST"].includes(request.method))return fail("Method not allowed",405,cors);
  if(!env.HYPERDRIVE?.connectionString&&!env.DATABASE_URL)return fail("Database connection is not configured",500,cors);
  try{
    const sql=getSql(env);
    const user=await getSessionUser(sql,request);
    const path=url.pathname;

    if(path==="/api/social/chat"&&request.method==="GET"){
      const after=text(url.searchParams.get("after")||"",50);
      const afterId=text(url.searchParams.get("after_id")||"",36);
      const afterDate=after&&Number.isFinite(Date.parse(after))?new Date(after).toISOString():null;
      const validAfterId=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(afterId)?afterId:null;
      const rows=await sql`
        WITH recent AS (
          SELECT m.id,m.user_id,m.body,m.created_at,
            u.username,COALESCE(NULLIF(p.display_name,''),u.username) AS display_name,p.avatar_url
          FROM public.mvp_social_chat_messages m
          JOIN public.mvp_auth_users u ON u.id=m.user_id
          LEFT JOIN public.mvp_social_profiles p ON p.user_id=u.id
          WHERE m.deleted_at IS NULL
            AND (${afterDate}::timestamptz IS NULL OR (m.created_at,m.id)>(${afterDate}::timestamptz,${validAfterId}::uuid))
          ORDER BY m.created_at DESC,m.id DESC
          LIMIT 100
        )
        SELECT id::text AS id,user_id::text AS user_id,body,created_at,username,display_name,avatar_url
        FROM recent ORDER BY created_at ASC,id ASC
      `;
      return json({ok:true,data:rows},200,cors);
    }

    if(path==="/api/social/chat"&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const message=text(body.body,500);
      if(message.length<1)return fail("Сообщение не может быть пустым.",400,cors);
      if(!(await chatRateAllowed(sql,user.id)))return fail("Не отправляй сообщения слишком часто. Подожди немного.",429,cors);
      const rows=await sql`
        INSERT INTO public.mvp_social_chat_messages(user_id,body)
        VALUES (${user.id}::uuid,${message})
        RETURNING id::text AS id,user_id::text AS user_id,body,created_at
      `;
      return json({ok:true,data:rows[0]},201,cors);
    }

    const chatDeleteMatch=path.match(/^\/api\/social\/chat\/([0-9a-f-]{36})\/delete$/i);
    if(chatDeleteMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const rows=await sql`
        UPDATE public.mvp_social_chat_messages SET deleted_at=now()
        WHERE id=${chatDeleteMatch[1]}::uuid AND deleted_at IS NULL
          AND (user_id=${user.id}::uuid OR ${isModerator(user)})
        RETURNING id
      `;
      if(!rows[0])return fail("Сообщение не найдено или нет прав на удаление.",404,cors);
      return json({ok:true,data:{deleted:true}},200,cors);
    }

    const chatReportMatch=path.match(/^\/api\/social\/chat\/([0-9a-f-]{36})\/report$/i);
    if(chatReportMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const reason=text(body.reason,40);
      const details=text(body.details,300);
      if(!REPORT_REASONS.has(reason))return fail("Выбери причину жалобы.",400,cors);
      const count=await sql`SELECT count(*)::int AS count FROM public.mvp_social_chat_reports WHERE reporter_user_id=${user.id}::uuid AND created_at>now()-interval '1 day'`;
      if(Number(count[0]?.count||0)>=5)return fail("Лимит жалоб на сегодня исчерпан.",429,cors);
      const exists=await sql`SELECT id FROM public.mvp_social_chat_messages WHERE id=${chatReportMatch[1]}::uuid AND deleted_at IS NULL`;
      if(!exists[0])return fail("Сообщение не найдено.",404,cors);
      await sql`
        INSERT INTO public.mvp_social_chat_reports(reporter_user_id,message_id,reason,details)
        VALUES (${user.id}::uuid,${chatReportMatch[1]}::uuid,${reason},${details})
        ON CONFLICT (reporter_user_id,message_id) DO NOTHING
      `;
      return json({ok:true,data:{reported:true}},201,cors);
    }

    if(path==="/api/social/feed"&&request.method==="GET"){
      const type=text(url.searchParams.get("type")||"all",16);
      if(type!=="all"&&!POST_TYPES.has(type))return fail("Неизвестный тип публикации.",400,cors);
      const cursor=text(url.searchParams.get("before")||"",50);
      const cursorDate=cursor&&Number.isFinite(Date.parse(cursor))?new Date(cursor).toISOString():null;
      const rows=await sql`
        SELECT p.id::text AS id,p.user_id::text AS user_id,p.post_type,p.body,p.image_url,
          p.lfg_role,p.lfg_region,p.lfg_skill_level,p.created_at,
          u.username,COALESCE(NULLIF(pr.display_name,''),u.username) AS display_name,
          pr.avatar_url,pr.role AS author_role,pr.region AS author_region,pr.skill_level AS author_skill_level,
          (SELECT count(*)::int FROM public.mvp_social_likes l WHERE l.post_id=p.id) AS likes_count,
          (SELECT count(*)::int FROM public.mvp_social_comments c WHERE c.post_id=p.id AND c.deleted_at IS NULL) AS comments_count,
          EXISTS(SELECT 1 FROM public.mvp_social_likes ml WHERE ml.post_id=p.id AND ml.user_id=${user?.id||null}::uuid) AS liked_by_me
        FROM public.mvp_social_posts p
        JOIN public.mvp_auth_users u ON u.id=p.user_id
        LEFT JOIN public.mvp_social_profiles pr ON pr.user_id=u.id
        WHERE p.deleted_at IS NULL
          AND (${type}='all' OR p.post_type=${type})
          AND (${cursorDate}::timestamptz IS NULL OR p.created_at<${cursorDate}::timestamptz)
        ORDER BY p.created_at DESC
        LIMIT 50
      `;
      return json({ok:true,data:rows},200,cors);
    }

    if(path==="/api/social/players"&&request.method==="GET"){
      const q=text(url.searchParams.get("q")||"",48).toLowerCase();
      const region=text(url.searchParams.get("region")||"",40);
      const role=text(url.searchParams.get("role")||"",24);
      const lfg=url.searchParams.get("looking_for_team")==="true";
      if(region&&!REGIONS.has(region))return fail("Регион не распознан.",400,cors);
      if(role&&!ROLES.has(role))return fail("Роль не распознана.",400,cors);
      const rows=await sql`
        SELECT u.id::text AS user_id,u.username,
          COALESCE(NULLIF(p.display_name,''),u.username) AS display_name,
          p.avatar_url,p.bio,p.region,p.role,p.skill_level,p.favorite_team_name,
          p.steam_profile_url,p.looking_for_team,p.updated_at
        FROM public.mvp_social_profiles p
        JOIN public.mvp_auth_users u ON u.id=p.user_id
        WHERE p.is_public=true
          AND (${q}='' OR position(${q} in lower(COALESCE(p.display_name,u.username)))>0 OR position(${q} in lower(COALESCE(p.bio,'')))>0)
          AND (${region}='' OR p.region=${region})
          AND (${role}='' OR p.role=${role})
          AND (${!lfg} OR p.looking_for_team=true)
        ORDER BY p.looking_for_team DESC,p.updated_at DESC
        LIMIT 100
      `;
      return json({ok:true,data:rows.map(publicProfile)},200,cors);
    }

    if(path.startsWith("/api/social/profile/")&&request.method==="GET"){
      const key=decodeURIComponent(path.slice("/api/social/profile/".length));
      let row=null;
      if(key==="me"){
        const blocked=requireUser(user,cors);if(blocked)return blocked;
        row=await profileRow(sql,"u.id=$1::uuid",[user.id]);
      }else{
        row=await profileRow(sql,"lower(u.username)=lower($1) OR u.id::text=$1",[key]);
        if(row&&row.is_public===false&&row.user_id!==user?.id)row=null;
      }
      if(!row)return fail("Профиль не найден.",404,cors);
      const posts=await sql`
        SELECT id::text AS id,post_type,body,image_url,lfg_role,lfg_region,lfg_skill_level,created_at
        FROM public.mvp_social_posts
        WHERE user_id=${row.user_id}::uuid AND deleted_at IS NULL
        ORDER BY created_at DESC LIMIT 20
      `;
      return json({ok:true,data:{profile:publicProfile(row),posts}},200,cors);
    }

    if(path==="/api/social/profile"&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const displayName=text(body.display_name,32);
      const bio=text(body.bio,500);
      const region=text(body.region,40);
      const role=text(body.role,24);
      const skillLevel=text(body.skill_level,48);
      const favoriteTeam=text(body.favorite_team_name,80);
      const avatarUrl=validHttpsUrl(body.avatar_url);
      const steamUrl=validHttpsUrl(body.steam_profile_url,["steamcommunity.com"]);
      const looking=body.looking_for_team===true;
      if(displayName.length<2)return fail("Имя профиля должно содержать хотя бы 2 символа.",400,cors);
      if(region&&!REGIONS.has(region))return fail("Выбери регион из списка.",400,cors);
      if(role&&!ROLES.has(role))return fail("Выбери игровую роль из списка.",400,cors);
      if(skillLevel.length>48)return fail("Слишком длинное описание уровня.",400,cors);
      if(body.avatar_url&&!avatarUrl)return fail("Ссылка на аватар должна быть корректной HTTPS-ссылкой.",400,cors);
      if(body.steam_profile_url&&!steamUrl)return fail("Укажи ссылку на профиль Steam Community.",400,cors);
      const rows=await sql`
        INSERT INTO public.mvp_social_profiles
          (user_id,display_name,avatar_url,bio,region,role,skill_level,favorite_team_name,steam_profile_url,looking_for_team,is_public,updated_at)
        VALUES
          (${user.id}::uuid,${displayName},${avatarUrl||null},${bio},${region||null},${role||null},${skillLevel||null},${favoriteTeam||null},${steamUrl||null},${looking},true,now())
        ON CONFLICT (user_id) DO UPDATE SET
          display_name=EXCLUDED.display_name,avatar_url=EXCLUDED.avatar_url,bio=EXCLUDED.bio,
          region=EXCLUDED.region,role=EXCLUDED.role,skill_level=EXCLUDED.skill_level,
          favorite_team_name=EXCLUDED.favorite_team_name,steam_profile_url=EXCLUDED.steam_profile_url,
          looking_for_team=EXCLUDED.looking_for_team,is_public=true,updated_at=now()
        RETURNING user_id::text AS user_id,display_name,avatar_url,bio,region,role,skill_level,favorite_team_name,steam_profile_url,looking_for_team,updated_at
      `;
      return json({ok:true,data:rows[0]},200,cors);
    }

    if(path==="/api/social/posts"&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const postType=text(body.post_type||"discussion",16);
      const postBody=text(body.body,2200);
      const imageUrl=validHttpsUrl(body.image_url);
      const lfgRole=text(body.lfg_role,24);
      const lfgRegion=text(body.lfg_region,40);
      const lfgSkill=text(body.lfg_skill_level,48);
      if(!POST_TYPES.has(postType))return fail("Выбери тип публикации.",400,cors);
      if(postBody.length<2)return fail("Добавь текст публикации.",400,cors);
      if(body.image_url&&!imageUrl)return fail("Изображение должно иметь HTTPS-ссылку.",400,cors);
      if(postType==="lfg"&&(!ROLES.has(lfgRole)||!REGIONS.has(lfgRegion)))return fail("Для поиска тиммейтов выбери роль и регион.",400,cors);
      if(!(await ensureRate(sql,user.id,"posts",60,3)))return fail("Не чаще трёх публикаций в минуту.",429,cors);
      const rows=await sql`
        INSERT INTO public.mvp_social_posts (user_id,post_type,body,image_url,lfg_role,lfg_region,lfg_skill_level)
        VALUES (${user.id}::uuid,${postType},${postBody},${imageUrl||null},
          ${postType==="lfg"?lfgRole:null},${postType==="lfg"?lfgRegion:null},${postType==="lfg"?(lfgSkill||null):null})
        RETURNING id::text AS id,post_type,body,image_url,lfg_role,lfg_region,lfg_skill_level,created_at
      `;
      await sql`
        INSERT INTO public.mvp_social_profiles (user_id,display_name)
        VALUES (${user.id}::uuid,${user.username})
        ON CONFLICT (user_id) DO NOTHING
      `;
      return json({ok:true,data:rows[0]},201,cors);
    }

    const likeMatch=path.match(/^\/api\/social\/posts\/([0-9a-f-]{36})\/like$/i);
    if(likeMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const postId=likeMatch[1];
      const posts=await sql`SELECT id FROM public.mvp_social_posts WHERE id=${postId}::uuid AND deleted_at IS NULL LIMIT 1`;
      if(!posts[0])return fail("Публикация не найдена.",404,cors);
      const existing=await sql`SELECT 1 FROM public.mvp_social_likes WHERE post_id=${postId}::uuid AND user_id=${user.id}::uuid LIMIT 1`;
      if(existing[0])await sql`DELETE FROM public.mvp_social_likes WHERE post_id=${postId}::uuid AND user_id=${user.id}::uuid`;
      else await sql`INSERT INTO public.mvp_social_likes(post_id,user_id) VALUES (${postId}::uuid,${user.id}::uuid) ON CONFLICT DO NOTHING`;
      const count=await sql`SELECT count(*)::int AS count FROM public.mvp_social_likes WHERE post_id=${postId}::uuid`;
      return json({ok:true,data:{liked:!existing[0],likes_count:Number(count[0]?.count||0)}},200,cors);
    }

    const commentsMatch=path.match(/^\/api\/social\/posts\/([0-9a-f-]{36})\/comments$/i);
    if(commentsMatch&&request.method==="GET"){
      const postId=commentsMatch[1];
      const rows=await sql`
        SELECT c.id::text AS id,c.post_id::text AS post_id,c.body,c.created_at,
          u.id::text AS user_id,u.username,COALESCE(NULLIF(p.display_name,''),u.username) AS display_name,p.avatar_url
        FROM public.mvp_social_comments c
        JOIN public.mvp_auth_users u ON u.id=c.user_id
        LEFT JOIN public.mvp_social_profiles p ON p.user_id=u.id
        WHERE c.post_id=${postId}::uuid AND c.deleted_at IS NULL
        ORDER BY c.created_at ASC LIMIT 100
      `;
      return json({ok:true,data:rows},200,cors);
    }
    if(commentsMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const message=text(body.body,1000);
      if(message.length<1)return fail("Комментарий не может быть пустым.",400,cors);
      if(!(await ensureRate(sql,user.id,"comments",60,10)))return fail("Слишком много комментариев. Попробуй позже.",429,cors);
      const exists=await sql`SELECT id FROM public.mvp_social_posts WHERE id=${commentsMatch[1]}::uuid AND deleted_at IS NULL`;
      if(!exists[0])return fail("Публикация не найдена.",404,cors);
      const rows=await sql`
        INSERT INTO public.mvp_social_comments(post_id,user_id,body)
        VALUES (${commentsMatch[1]}::uuid,${user.id}::uuid,${message})
        RETURNING id::text AS id,post_id::text AS post_id,body,created_at
      `;
      return json({ok:true,data:rows[0]},201,cors);
    }

    const deletePostMatch=path.match(/^\/api\/social\/posts\/([0-9a-f-]{36})\/delete$/i);
    if(deletePostMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const result=await sql`
        UPDATE public.mvp_social_posts SET deleted_at=now(),updated_at=now()
        WHERE id=${deletePostMatch[1]}::uuid AND deleted_at IS NULL
          AND (user_id=${user.id}::uuid OR ${isModerator(user)})
        RETURNING id
      `;
      if(!result[0])return fail("Публикация не найдена или у тебя нет прав на удаление.",404,cors);
      return json({ok:true,data:{deleted:true}},200,cors);
    }

    if(path==="/api/social/reports"&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const targetType=text(body.target_type,16);
      const targetId=text(body.target_id,36);
      const reason=text(body.reason,40);
      const details=text(body.details,500);
      if(!["post","comment","profile"].includes(targetType)||!/^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i.test(targetId))return fail("Объект жалобы не распознан.",400,cors);
      if(!REPORT_REASONS.has(reason))return fail("Выбери причину жалобы.",400,cors);
      const count=await sql`SELECT count(*)::int AS count FROM public.mvp_social_reports WHERE reporter_user_id=${user.id}::uuid AND created_at>now()-interval '1 day'`;
      if(Number(count[0]?.count||0)>=5)return fail("Лимит жалоб на сегодня исчерпан.",429,cors);
      await sql`
        INSERT INTO public.mvp_social_reports(reporter_user_id,target_type,target_id,reason,details)
        VALUES (${user.id}::uuid,${targetType},${targetId}::uuid,${reason},${details})
      `;
      return json({ok:true,data:{reported:true}},201,cors);
    }

    return fail("Социальный маршрут не найден.",404,cors);
  }catch(error){
    console.error("Social API request failed",error?.message||error);
    const message=error?.message||"Ошибка социального сервиса.";
    if(/relation .* does not exist|column .* does not exist/i.test(message))return fail("Социальная база ещё не установлена. Выполни SQL-миграцию CSTT Social.",503,cors);
    return fail(message,400,cors);
  }
}
 THEN 'https://steamcommunity.com/profiles/'||u.steam_id64 ELSE '' END)
      ELSE '' END AS steam_profile_url,
      CASE WHEN p.is_public IS DISTINCT FROM false OR u.id=${viewerId}::uuid THEN coalesce(p.looking_for_team,false) ELSE false END AS looking_for_team,
      CASE WHEN p.is_public=false AND u.id IS DISTINCT FROM ${viewerId}::uuid THEN NULL ELSE p.is_public END AS is_public,
      COALESCE(p.created_at,cp.created_at,u.created_at) AS created_at,
      COALESCE(p.updated_at,cp.created_at,u.updated_at) AS updated_at,
      cp.id::text AS ranking_player_id,cp.nickname AS ranking_nickname,
      CASE WHEN cp.photo_url LIKE 'https://%' THEN cp.photo_url ELSE '' END AS ranking_photo_url,
      cp.faceit_nickname,cp.faceit_elo,cp.faceit_skill_level,
      rt.id::text AS ranking_team_id,rt.name AS team_name,rt.tag AS team_tag,rt.logo AS team_logo,
      rt.points AS team_points,rt.team_rank,cp.is_reserve
    FROM public.cs2_players cp
    JOIN ranked_teams rt ON rt.id=cp.team_id
    LEFT JOIN LATERAL (
      SELECT au.*
      FROM public.mvp_auth_users au
      WHERE au.email_verified_at IS NOT NULL AND coalesce(au.is_banned,false)=false
        AND (
          au.id=cp.auth_user_id
          OR (cp.auth_user_id IS NULL AND nullif(btrim(au.steam_id64),'') IS NOT NULL AND au.steam_id64=cp.steam_id64)
        )
      ORDER BY (au.id=cp.auth_user_id) DESC,au.updated_at DESC
      LIMIT 1
    ) u ON true
    LEFT JOIN public.mvp_social_profiles p ON p.user_id=u.id
    WHERE cp.id=${playerId}::bigint AND coalesce(cp.is_banned,false)=false
    LIMIT 1
  `;
  return rows?.[0]||null;
}
function publicProfile(row){
  if(!row)return null;
  const ranking=row.ranking_player_id?{
    id:String(row.ranking_player_id),nickname:row.ranking_nickname||"",
    photo_url:row.ranking_photo_url||"",faceit_nickname:row.faceit_nickname||"",
    faceit_elo:row.faceit_elo==null?null:Number(row.faceit_elo),
    faceit_skill_level:row.faceit_skill_level==null?null:Number(row.faceit_skill_level),
    team_id:row.ranking_team_id||null,team_name:row.team_name||"",
    team_tag:row.team_tag||"",team_logo:row.team_logo||"",
    team_points:row.team_points==null?null:Number(row.team_points),
    team_rank:row.team_rank==null?null:Number(row.team_rank),
    is_reserve:Boolean(row.is_reserve)
  }:null;
  return {
    profile_key:row.profile_key||(row.username|| (ranking?'rating-'+ranking.id:'')),
    user_id:row.user_id||null,username:row.username||null,display_name:row.display_name||row.ranking_nickname||"Игрок",
    avatar_url:row.avatar_url||"",bio:row.bio||"",region:row.region||"",
    role:row.role||"",skill_level:row.skill_level||"",
    favorite_team_name:row.favorite_team_name||"",steam_profile_url:row.steam_profile_url||"",
    looking_for_team:Boolean(row.looking_for_team),created_at:row.created_at||null,updated_at:row.updated_at||null,
    account_linked:Boolean(row.account_linked??row.user_id),ranking
  };
}

export async function handleSocialRequest(request,env,cors){
  const url=new URL(request.url);
  if(!url.pathname.startsWith("/api/social/"))return null;
  if(!["GET","POST"].includes(request.method))return fail("Method not allowed",405,cors);
  if(!env.HYPERDRIVE?.connectionString&&!env.DATABASE_URL)return fail("Database connection is not configured",500,cors);
  try{
    const sql=getSql(env);
    const user=await getSessionUser(sql,request);
    const path=url.pathname;

    if(path==="/api/social/chat"&&request.method==="GET"){
      const after=text(url.searchParams.get("after")||"",50);
      const afterId=text(url.searchParams.get("after_id")||"",36);
      const afterDate=after&&Number.isFinite(Date.parse(after))?new Date(after).toISOString():null;
      const validAfterId=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(afterId)?afterId:null;
      const rows=await sql`
        WITH recent AS (
          SELECT m.id,m.user_id,m.body,m.created_at,
            u.username,COALESCE(NULLIF(p.display_name,''),u.username) AS display_name,p.avatar_url
          FROM public.mvp_social_chat_messages m
          JOIN public.mvp_auth_users u ON u.id=m.user_id
          LEFT JOIN public.mvp_social_profiles p ON p.user_id=u.id
          WHERE m.deleted_at IS NULL
            AND (${afterDate}::timestamptz IS NULL OR (m.created_at,m.id)>(${afterDate}::timestamptz,${validAfterId}::uuid))
          ORDER BY m.created_at DESC,m.id DESC
          LIMIT 100
        )
        SELECT id::text AS id,user_id::text AS user_id,body,created_at,username,display_name,avatar_url
        FROM recent ORDER BY created_at ASC,id ASC
      `;
      return json({ok:true,data:rows},200,cors);
    }

    if(path==="/api/social/chat"&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const message=text(body.body,500);
      if(message.length<1)return fail("Сообщение не может быть пустым.",400,cors);
      if(!(await chatRateAllowed(sql,user.id)))return fail("Не отправляй сообщения слишком часто. Подожди немного.",429,cors);
      const rows=await sql`
        INSERT INTO public.mvp_social_chat_messages(user_id,body)
        VALUES (${user.id}::uuid,${message})
        RETURNING id::text AS id,user_id::text AS user_id,body,created_at
      `;
      return json({ok:true,data:rows[0]},201,cors);
    }

    const chatDeleteMatch=path.match(/^\/api\/social\/chat\/([0-9a-f-]{36})\/delete$/i);
    if(chatDeleteMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const rows=await sql`
        UPDATE public.mvp_social_chat_messages SET deleted_at=now()
        WHERE id=${chatDeleteMatch[1]}::uuid AND deleted_at IS NULL
          AND (user_id=${user.id}::uuid OR ${isModerator(user)})
        RETURNING id
      `;
      if(!rows[0])return fail("Сообщение не найдено или нет прав на удаление.",404,cors);
      return json({ok:true,data:{deleted:true}},200,cors);
    }

    const chatReportMatch=path.match(/^\/api\/social\/chat\/([0-9a-f-]{36})\/report$/i);
    if(chatReportMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const reason=text(body.reason,40);
      const details=text(body.details,300);
      if(!REPORT_REASONS.has(reason))return fail("Выбери причину жалобы.",400,cors);
      const count=await sql`SELECT count(*)::int AS count FROM public.mvp_social_chat_reports WHERE reporter_user_id=${user.id}::uuid AND created_at>now()-interval '1 day'`;
      if(Number(count[0]?.count||0)>=5)return fail("Лимит жалоб на сегодня исчерпан.",429,cors);
      const exists=await sql`SELECT id FROM public.mvp_social_chat_messages WHERE id=${chatReportMatch[1]}::uuid AND deleted_at IS NULL`;
      if(!exists[0])return fail("Сообщение не найдено.",404,cors);
      await sql`
        INSERT INTO public.mvp_social_chat_reports(reporter_user_id,message_id,reason,details)
        VALUES (${user.id}::uuid,${chatReportMatch[1]}::uuid,${reason},${details})
        ON CONFLICT (reporter_user_id,message_id) DO NOTHING
      `;
      return json({ok:true,data:{reported:true}},201,cors);
    }

    if(path==="/api/social/feed"&&request.method==="GET"){
      const type=text(url.searchParams.get("type")||"all",16);
      if(type!=="all"&&!POST_TYPES.has(type))return fail("Неизвестный тип публикации.",400,cors);
      const cursor=text(url.searchParams.get("before")||"",50);
      const cursorDate=cursor&&Number.isFinite(Date.parse(cursor))?new Date(cursor).toISOString():null;
      const rows=await sql`
        SELECT p.id::text AS id,p.user_id::text AS user_id,p.post_type,p.body,p.image_url,
          p.lfg_role,p.lfg_region,p.lfg_skill_level,p.created_at,
          u.username,COALESCE(NULLIF(pr.display_name,''),u.username) AS display_name,
          pr.avatar_url,pr.role AS author_role,pr.region AS author_region,pr.skill_level AS author_skill_level,
          (SELECT count(*)::int FROM public.mvp_social_likes l WHERE l.post_id=p.id) AS likes_count,
          (SELECT count(*)::int FROM public.mvp_social_comments c WHERE c.post_id=p.id AND c.deleted_at IS NULL) AS comments_count,
          EXISTS(SELECT 1 FROM public.mvp_social_likes ml WHERE ml.post_id=p.id AND ml.user_id=${user?.id||null}::uuid) AS liked_by_me
        FROM public.mvp_social_posts p
        JOIN public.mvp_auth_users u ON u.id=p.user_id
        LEFT JOIN public.mvp_social_profiles pr ON pr.user_id=u.id
        WHERE p.deleted_at IS NULL
          AND (${type}='all' OR p.post_type=${type})
          AND (${cursorDate}::timestamptz IS NULL OR p.created_at<${cursorDate}::timestamptz)
        ORDER BY p.created_at DESC
        LIMIT 50
      `;
      return json({ok:true,data:rows},200,cors);
    }

    if(path==="/api/social/players"&&request.method==="GET"){
      const q=text(url.searchParams.get("q")||"",48).toLowerCase();
      const region=text(url.searchParams.get("region")||"",40);
      const role=text(url.searchParams.get("role")||"",24);
      const lfg=url.searchParams.get("looking_for_team")==="true";
      if(region&&!REGIONS.has(region))return fail("Регион не распознан.",400,cors);
      if(role&&!ROLES.has(role))return fail("Роль не распознана.",400,cors);
      const rows=await sql`
        SELECT u.id::text AS user_id,u.username,
          COALESCE(NULLIF(p.display_name,''),u.username) AS display_name,
          p.avatar_url,p.bio,p.region,p.role,p.skill_level,p.favorite_team_name,
          p.steam_profile_url,p.looking_for_team,p.updated_at
        FROM public.mvp_social_profiles p
        JOIN public.mvp_auth_users u ON u.id=p.user_id
        WHERE p.is_public=true
          AND (${q}='' OR position(${q} in lower(COALESCE(p.display_name,u.username)))>0 OR position(${q} in lower(COALESCE(p.bio,'')))>0)
          AND (${region}='' OR p.region=${region})
          AND (${role}='' OR p.role=${role})
          AND (${!lfg} OR p.looking_for_team=true)
        ORDER BY p.looking_for_team DESC,p.updated_at DESC
        LIMIT 100
      `;
      return json({ok:true,data:rows.map(publicProfile)},200,cors);
    }

    if(path.startsWith("/api/social/profile/")&&request.method==="GET"){
      const key=decodeURIComponent(path.slice("/api/social/profile/".length));
      let row=null;
      if(key==="me"){
        const blocked=requireUser(user,cors);if(blocked)return blocked;
        row=await profileRow(sql,"u.id=$1::uuid",[user.id]);
      }else{
        row=await profileRow(sql,"lower(u.username)=lower($1) OR u.id::text=$1",[key]);
        if(row&&row.is_public===false&&row.user_id!==user?.id)row=null;
      }
      if(!row)return fail("Профиль не найден.",404,cors);
      const posts=await sql`
        SELECT id::text AS id,post_type,body,image_url,lfg_role,lfg_region,lfg_skill_level,created_at
        FROM public.mvp_social_posts
        WHERE user_id=${row.user_id}::uuid AND deleted_at IS NULL
        ORDER BY created_at DESC LIMIT 20
      `;
      return json({ok:true,data:{profile:publicProfile(row),posts}},200,cors);
    }

    if(path==="/api/social/profile"&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const displayName=text(body.display_name,32);
      const bio=text(body.bio,500);
      const region=text(body.region,40);
      const role=text(body.role,24);
      const skillLevel=text(body.skill_level,48);
      const favoriteTeam=text(body.favorite_team_name,80);
      const avatarUrl=validHttpsUrl(body.avatar_url);
      const steamUrl=validHttpsUrl(body.steam_profile_url,["steamcommunity.com"]);
      const looking=body.looking_for_team===true;
      if(displayName.length<2)return fail("Имя профиля должно содержать хотя бы 2 символа.",400,cors);
      if(region&&!REGIONS.has(region))return fail("Выбери регион из списка.",400,cors);
      if(role&&!ROLES.has(role))return fail("Выбери игровую роль из списка.",400,cors);
      if(skillLevel.length>48)return fail("Слишком длинное описание уровня.",400,cors);
      if(body.avatar_url&&!avatarUrl)return fail("Ссылка на аватар должна быть корректной HTTPS-ссылкой.",400,cors);
      if(body.steam_profile_url&&!steamUrl)return fail("Укажи ссылку на профиль Steam Community.",400,cors);
      const rows=await sql`
        INSERT INTO public.mvp_social_profiles
          (user_id,display_name,avatar_url,bio,region,role,skill_level,favorite_team_name,steam_profile_url,looking_for_team,is_public,updated_at)
        VALUES
          (${user.id}::uuid,${displayName},${avatarUrl||null},${bio},${region||null},${role||null},${skillLevel||null},${favoriteTeam||null},${steamUrl||null},${looking},true,now())
        ON CONFLICT (user_id) DO UPDATE SET
          display_name=EXCLUDED.display_name,avatar_url=EXCLUDED.avatar_url,bio=EXCLUDED.bio,
          region=EXCLUDED.region,role=EXCLUDED.role,skill_level=EXCLUDED.skill_level,
          favorite_team_name=EXCLUDED.favorite_team_name,steam_profile_url=EXCLUDED.steam_profile_url,
          looking_for_team=EXCLUDED.looking_for_team,is_public=true,updated_at=now()
        RETURNING user_id::text AS user_id,display_name,avatar_url,bio,region,role,skill_level,favorite_team_name,steam_profile_url,looking_for_team,updated_at
      `;
      return json({ok:true,data:rows[0]},200,cors);
    }

    if(path==="/api/social/posts"&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const postType=text(body.post_type||"discussion",16);
      const postBody=text(body.body,2200);
      const imageUrl=validHttpsUrl(body.image_url);
      const lfgRole=text(body.lfg_role,24);
      const lfgRegion=text(body.lfg_region,40);
      const lfgSkill=text(body.lfg_skill_level,48);
      if(!POST_TYPES.has(postType))return fail("Выбери тип публикации.",400,cors);
      if(postBody.length<2)return fail("Добавь текст публикации.",400,cors);
      if(body.image_url&&!imageUrl)return fail("Изображение должно иметь HTTPS-ссылку.",400,cors);
      if(postType==="lfg"&&(!ROLES.has(lfgRole)||!REGIONS.has(lfgRegion)))return fail("Для поиска тиммейтов выбери роль и регион.",400,cors);
      if(!(await ensureRate(sql,user.id,"posts",60,3)))return fail("Не чаще трёх публикаций в минуту.",429,cors);
      const rows=await sql`
        INSERT INTO public.mvp_social_posts (user_id,post_type,body,image_url,lfg_role,lfg_region,lfg_skill_level)
        VALUES (${user.id}::uuid,${postType},${postBody},${imageUrl||null},
          ${postType==="lfg"?lfgRole:null},${postType==="lfg"?lfgRegion:null},${postType==="lfg"?(lfgSkill||null):null})
        RETURNING id::text AS id,post_type,body,image_url,lfg_role,lfg_region,lfg_skill_level,created_at
      `;
      await sql`
        INSERT INTO public.mvp_social_profiles (user_id,display_name)
        VALUES (${user.id}::uuid,${user.username})
        ON CONFLICT (user_id) DO NOTHING
      `;
      return json({ok:true,data:rows[0]},201,cors);
    }

    const likeMatch=path.match(/^\/api\/social\/posts\/([0-9a-f-]{36})\/like$/i);
    if(likeMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const postId=likeMatch[1];
      const posts=await sql`SELECT id FROM public.mvp_social_posts WHERE id=${postId}::uuid AND deleted_at IS NULL LIMIT 1`;
      if(!posts[0])return fail("Публикация не найдена.",404,cors);
      const existing=await sql`SELECT 1 FROM public.mvp_social_likes WHERE post_id=${postId}::uuid AND user_id=${user.id}::uuid LIMIT 1`;
      if(existing[0])await sql`DELETE FROM public.mvp_social_likes WHERE post_id=${postId}::uuid AND user_id=${user.id}::uuid`;
      else await sql`INSERT INTO public.mvp_social_likes(post_id,user_id) VALUES (${postId}::uuid,${user.id}::uuid) ON CONFLICT DO NOTHING`;
      const count=await sql`SELECT count(*)::int AS count FROM public.mvp_social_likes WHERE post_id=${postId}::uuid`;
      return json({ok:true,data:{liked:!existing[0],likes_count:Number(count[0]?.count||0)}},200,cors);
    }

    const commentsMatch=path.match(/^\/api\/social\/posts\/([0-9a-f-]{36})\/comments$/i);
    if(commentsMatch&&request.method==="GET"){
      const postId=commentsMatch[1];
      const rows=await sql`
        SELECT c.id::text AS id,c.post_id::text AS post_id,c.body,c.created_at,
          u.id::text AS user_id,u.username,COALESCE(NULLIF(p.display_name,''),u.username) AS display_name,p.avatar_url
        FROM public.mvp_social_comments c
        JOIN public.mvp_auth_users u ON u.id=c.user_id
        LEFT JOIN public.mvp_social_profiles p ON p.user_id=u.id
        WHERE c.post_id=${postId}::uuid AND c.deleted_at IS NULL
        ORDER BY c.created_at ASC LIMIT 100
      `;
      return json({ok:true,data:rows},200,cors);
    }
    if(commentsMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const message=text(body.body,1000);
      if(message.length<1)return fail("Комментарий не может быть пустым.",400,cors);
      if(!(await ensureRate(sql,user.id,"comments",60,10)))return fail("Слишком много комментариев. Попробуй позже.",429,cors);
      const exists=await sql`SELECT id FROM public.mvp_social_posts WHERE id=${commentsMatch[1]}::uuid AND deleted_at IS NULL`;
      if(!exists[0])return fail("Публикация не найдена.",404,cors);
      const rows=await sql`
        INSERT INTO public.mvp_social_comments(post_id,user_id,body)
        VALUES (${commentsMatch[1]}::uuid,${user.id}::uuid,${message})
        RETURNING id::text AS id,post_id::text AS post_id,body,created_at
      `;
      return json({ok:true,data:rows[0]},201,cors);
    }

    const deletePostMatch=path.match(/^\/api\/social\/posts\/([0-9a-f-]{36})\/delete$/i);
    if(deletePostMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const result=await sql`
        UPDATE public.mvp_social_posts SET deleted_at=now(),updated_at=now()
        WHERE id=${deletePostMatch[1]}::uuid AND deleted_at IS NULL
          AND (user_id=${user.id}::uuid OR ${isModerator(user)})
        RETURNING id
      `;
      if(!result[0])return fail("Публикация не найдена или у тебя нет прав на удаление.",404,cors);
      return json({ok:true,data:{deleted:true}},200,cors);
    }

    if(path==="/api/social/reports"&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const targetType=text(body.target_type,16);
      const targetId=text(body.target_id,36);
      const reason=text(body.reason,40);
      const details=text(body.details,500);
      if(!["post","comment","profile"].includes(targetType)||!/^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i.test(targetId))return fail("Объект жалобы не распознан.",400,cors);
      if(!REPORT_REASONS.has(reason))return fail("Выбери причину жалобы.",400,cors);
      const count=await sql`SELECT count(*)::int AS count FROM public.mvp_social_reports WHERE reporter_user_id=${user.id}::uuid AND created_at>now()-interval '1 day'`;
      if(Number(count[0]?.count||0)>=5)return fail("Лимит жалоб на сегодня исчерпан.",429,cors);
      await sql`
        INSERT INTO public.mvp_social_reports(reporter_user_id,target_type,target_id,reason,details)
        VALUES (${user.id}::uuid,${targetType},${targetId}::uuid,${reason},${details})
      `;
      return json({ok:true,data:{reported:true}},201,cors);
    }

    return fail("Социальный маршрут не найден.",404,cors);
  }catch(error){
    console.error("Social API request failed",error?.message||error);
    const message=error?.message||"Ошибка социального сервиса.";
    if(/relation .* does not exist|column .* does not exist/i.test(message))return fail("Социальная база ещё не установлена. Выполни SQL-миграцию CSTT Social.",503,cors);
    return fail(message,400,cors);
  }
}
