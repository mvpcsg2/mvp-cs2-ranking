import { getSql } from "./db.js";
import { getSessionUser, USERNAME_RE, USERNAME_RULE_MESSAGE } from "./auth.js";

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
  const query=`
    SELECT u.id::text AS user_id,u.username,
      COALESCE(NULLIF(p.display_name,''),u.username) AS display_name,
      p.avatar_url,p.bio,p.region,p.role,p.skill_level,p.favorite_team_name,
      p.steam_profile_url,p.looking_for_team,p.is_verified,p.is_public,p.created_at,p.updated_at,
      CASE WHEN EXISTS(SELECT 1 FROM public.cs2_players career WHERE career.auth_user_id=u.id AND career.retired_at IS NULL AND career.is_banned=false) THEN 'player' WHEN EXISTS(SELECT 1 FROM public.cs2_players career WHERE career.auth_user_id=u.id AND career.retired_at IS NOT NULL AND career.is_banned=false) THEN 'retired' ELSE 'user' END AS career_status
    FROM public.mvp_auth_users u
    LEFT JOIN public.mvp_social_profiles p ON p.user_id=u.id
    WHERE ${whereClause}
    LIMIT 1
  `;
  const rows=await sql.query(query,params);
  return rows?.[0]||null;
}
function publicProfile(row){
  if(!row)return null;
  return {
    user_id:row.user_id,username:row.username,display_name:row.display_name,
    avatar_url:row.avatar_url||"",bio:row.bio||"",region:row.region||"",
    role:row.role||"",skill_level:row.skill_level||"",
    favorite_team_name:row.favorite_team_name||"",steam_profile_url:row.steam_profile_url||"",
    looking_for_team:Boolean(row.looking_for_team),is_verified:Boolean(row.is_verified),career_status:row.career_status||'user',created_at:row.created_at,updated_at:row.updated_at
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


    const followMatch=path.match(/^\/api\/social\/users\/([0-9a-f-]{36})\/follow$/i);
    if(followMatch&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const targetId=followMatch[1];
      if(targetId===user.id)return fail("Нельзя подписаться на собственный профиль.",400,cors);
      const target=await sql.query("SELECT u.id FROM public.mvp_auth_users u LEFT JOIN public.mvp_social_profiles p ON p.user_id=u.id WHERE u.id=$1::uuid AND u.is_banned=false AND COALESCE(p.is_public,true)=true LIMIT 1",[targetId]);
      if(!target[0])return fail("Пользователь не найден или профиль закрыт.",404,cors);
      const existing=await sql.query("SELECT 1 FROM public.mvp_social_follows WHERE follower_user_id=$1::uuid AND followed_user_id=$2::uuid",[user.id,targetId]);
      if(existing[0])await sql.query("DELETE FROM public.mvp_social_follows WHERE follower_user_id=$1::uuid AND followed_user_id=$2::uuid",[user.id,targetId]);
      else await sql.query("INSERT INTO public.mvp_social_follows(follower_user_id,followed_user_id) VALUES($1::uuid,$2::uuid) ON CONFLICT DO NOTHING",[user.id,targetId]);
      const counts=await sql.query("SELECT (SELECT count(*)::int FROM public.mvp_social_follows WHERE followed_user_id=$1::uuid) AS followers_count,(SELECT count(*)::int FROM public.mvp_social_follows WHERE follower_user_id=$1::uuid) AS following_count",[targetId]);
      return json({ok:true,data:{following:!existing[0],...counts[0]}},200,cors);
    }
    const followList=path.match(/^\/api\/social\/users\/([0-9a-f-]{36})\/(followers|following)$/i);
    if(followList&&request.method==="GET"){
      const targetId=followList[1],followers=followList[2]==="followers";
      const column=followers?"followed_user_id":"follower_user_id",other=followers?"follower_user_id":"followed_user_id";
      const rows=await sql.query("SELECT u.id::text AS user_id,u.username,COALESCE(NULLIF(p.display_name,''),u.username) AS display_name,p.avatar_url FROM public.mvp_social_follows f JOIN public.mvp_auth_users u ON u.id=f."+other+" LEFT JOIN public.mvp_social_profiles p ON p.user_id=u.id WHERE f."+column+"=$1::uuid ORDER BY f.created_at DESC LIMIT 200",[targetId]);
      return json({ok:true,data:rows},200,cors);
    }
    if(path==="/api/social/messages"&&request.method==="GET"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const peer=text(url.searchParams.get("with")||"",36);
      if(peer){
        if(!/^[0-9a-f-]{36}$/i.test(peer)||peer===user.id)return fail("Некорректный собеседник.",400,cors);
        const rows=await sql.query("SELECT id::text AS id,sender_user_id::text AS sender_user_id,recipient_user_id::text AS recipient_user_id,body,created_at,read_at FROM public.mvp_social_direct_messages WHERE (sender_user_id=$1::uuid AND recipient_user_id=$2::uuid) OR (sender_user_id=$2::uuid AND recipient_user_id=$1::uuid) ORDER BY created_at DESC LIMIT 100",[user.id,peer]);
        await sql.query("UPDATE public.mvp_social_direct_messages SET read_at=now() WHERE sender_user_id=$1::uuid AND recipient_user_id=$2::uuid AND read_at IS NULL",[peer,user.id]);
        return json({ok:true,data:rows.reverse()},200,cors);
      }
      const rows=await sql.query("SELECT DISTINCT ON (peer.id) peer.id::text AS user_id,peer.username,COALESCE(NULLIF(p.display_name,''),peer.username) AS display_name,p.avatar_url,m.body AS last_message,m.created_at,(SELECT count(*)::int FROM public.mvp_social_direct_messages unread WHERE unread.sender_user_id=peer.id AND unread.recipient_user_id=$1::uuid AND unread.read_at IS NULL) AS unread_count FROM public.mvp_social_direct_messages m JOIN public.mvp_auth_users peer ON peer.id=CASE WHEN m.sender_user_id=$1::uuid THEN m.recipient_user_id ELSE m.sender_user_id END LEFT JOIN public.mvp_social_profiles p ON p.user_id=peer.id WHERE m.sender_user_id=$1::uuid OR m.recipient_user_id=$1::uuid ORDER BY peer.id,m.created_at DESC",[user.id]);
      return json({ok:true,data:rows},200,cors);
    }
    if(path==="/api/social/messages"&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request),peer=text(body.to_user_id,36),message=text(body.body,2000);
      if(!/^[0-9a-f-]{36}$/i.test(peer)||peer===user.id)return fail("Некорректный получатель.",400,cors);
      if(!message)return fail("Сообщение не может быть пустым.",400,cors);
      const rate=await sql.query("SELECT count(*)::int AS count FROM public.mvp_social_direct_messages WHERE sender_user_id=$1::uuid AND created_at>now()-interval '1 minute'",[user.id]);
      if(Number(rate[0]?.count||0)>=20)return fail("Слишком много сообщений. Подожди минуту.",429,cors);
      const target=await sql.query("SELECT id FROM public.mvp_auth_users WHERE id=$1::uuid AND is_banned=false",[peer]);
      if(!target[0])return fail("Получатель не найден.",404,cors);
      const rows=await sql.query("INSERT INTO public.mvp_social_direct_messages(sender_user_id,recipient_user_id,body) VALUES($1::uuid,$2::uuid,$3) RETURNING id::text AS id,sender_user_id::text AS sender_user_id,recipient_user_id::text AS recipient_user_id,body,created_at,read_at",[user.id,peer,message]);
      return json({ok:true,data:rows[0]},201,cors);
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
          pr.avatar_url,pr.is_verified,pr.role AS author_role,pr.region AS author_region,pr.skill_level AS author_skill_level,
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
          p.steam_profile_url,p.looking_for_team,p.is_verified,p.updated_at,
          CASE WHEN EXISTS(SELECT 1 FROM public.cs2_players career WHERE career.auth_user_id=u.id AND career.retired_at IS NULL AND career.is_banned=false) THEN 'player' WHEN EXISTS(SELECT 1 FROM public.cs2_players career WHERE career.auth_user_id=u.id AND career.retired_at IS NOT NULL AND career.is_banned=false) THEN 'retired' ELSE 'user' END AS career_status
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

    if(path==="/api/social/admin/users"&&request.method==="GET"){
      if(!user||user.role!=="admin")return fail("Недостаточно прав.",403,cors);
      const q=text(url.searchParams.get("q")||"",48).toLowerCase();
      const rows=await sql.query(
        "SELECT u.id::text AS user_id,u.username,COALESCE(NULLIF(p.display_name,''),u.username) AS display_name,COALESCE(p.is_verified,false) AS is_verified FROM public.mvp_auth_users u LEFT JOIN public.mvp_social_profiles p ON p.user_id=u.id WHERE u.is_banned=false AND ($1='' OR position($1 in lower(u.username))>0 OR position($1 in lower(COALESCE(p.display_name,'')))>0) ORDER BY lower(u.username) LIMIT 50",
        [q]
      );
      return json({ok:true,data:rows},200,cors);
    }
    if(path==="/api/social/admin/verify"&&request.method==="POST"){
      if(!user||user.role!=="admin")return fail("Недостаточно прав.",403,cors);
      const body=await readBody(request),targetId=text(body.user_id,36),verified=body.verified===true;
      if(!/^[0-9a-f-]{36}$/i.test(targetId))return fail("Некорректный пользователь.",400,cors);
      const rows=await sql`
        INSERT INTO public.mvp_social_profiles(user_id,display_name,is_verified)
        SELECT u.id,u.username,${verified} FROM public.mvp_auth_users u
        WHERE u.id=${targetId}::uuid AND u.is_banned=false
        ON CONFLICT(user_id) DO UPDATE SET is_verified=EXCLUDED.is_verified,updated_at=now()
        RETURNING user_id::text AS user_id,is_verified
      `;
      if(!rows[0])return fail("Пользователь не найден.",404,cors);
      return json({ok:true,data:rows[0]},200,cors);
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
        SELECT p.id::text AS id,p.post_type,p.body,p.image_url,p.lfg_role,p.lfg_region,p.lfg_skill_level,p.created_at,
          (SELECT count(*)::int FROM public.mvp_social_likes l WHERE l.post_id=p.id) AS likes_count,
          (SELECT count(*)::int FROM public.mvp_social_comments c WHERE c.post_id=p.id AND c.deleted_at IS NULL) AS comments_count,
          EXISTS(SELECT 1 FROM public.mvp_social_likes ml WHERE ml.post_id=p.id AND ml.user_id=${user?.id||null}::uuid) AS liked_by_me
        FROM public.mvp_social_posts p
        WHERE p.user_id=${row.user_id}::uuid AND p.deleted_at IS NULL
        ORDER BY p.created_at DESC LIMIT 20
      `;
      const stats=await sql.query("SELECT (SELECT count(*)::int FROM public.mvp_social_posts WHERE user_id=$1::uuid AND deleted_at IS NULL) AS posts_count,(SELECT count(*)::int FROM public.mvp_social_follows WHERE followed_user_id=$1::uuid) AS followers_count,(SELECT count(*)::int FROM public.mvp_social_follows WHERE follower_user_id=$1::uuid) AS following_count,EXISTS(SELECT 1 FROM public.mvp_social_follows WHERE follower_user_id=$2::uuid AND followed_user_id=$1::uuid) AS is_following",[row.user_id,user?.id||null]);
      const followers=await sql.query("SELECT u.id::text AS user_id,u.username,COALESCE(NULLIF(p.display_name,''),u.username) AS display_name,p.avatar_url FROM public.mvp_social_follows f JOIN public.mvp_auth_users u ON u.id=f.follower_user_id LEFT JOIN public.mvp_social_profiles p ON p.user_id=u.id WHERE f.followed_user_id=$1::uuid ORDER BY f.created_at DESC LIMIT 12",[row.user_id]);
      const following=await sql.query("SELECT u.id::text AS user_id,u.username,COALESCE(NULLIF(p.display_name,''),u.username) AS display_name,p.avatar_url FROM public.mvp_social_follows f JOIN public.mvp_auth_users u ON u.id=f.followed_user_id LEFT JOIN public.mvp_social_profiles p ON p.user_id=u.id WHERE f.follower_user_id=$1::uuid ORDER BY f.created_at DESC LIMIT 12",[row.user_id]);
      return json({ok:true,data:{profile:publicProfile(row),posts,stats:stats[0],followers,following}},200,cors);
    }

    if(path==="/api/social/profile"&&request.method==="POST"){
      const blocked=requireUser(user,cors);if(blocked)return blocked;
      const body=await readBody(request);
      const displayName=String(body.display_name??"").trim();
      const bio=text(body.bio,500);
      const region=text(body.region,40);
      const role=text(body.role,24);
      const skillLevel=text(body.skill_level,48);
      const favoriteTeam=text(body.favorite_team_name,80);
      const avatarUrl=validHttpsUrl(body.avatar_url);
      const steamUrl=validHttpsUrl(body.steam_profile_url,["steamcommunity.com"]);
      const looking=body.looking_for_team===true;
      if(!USERNAME_RE.test(displayName)){
        // Grandfather an existing display name; changing it requires the new format.
        const existing=await sql`SELECT display_name FROM public.mvp_social_profiles WHERE user_id=${user.id}::uuid LIMIT 1`;
        const legacyName=existing[0]?.display_name??user.username;
        if(!displayName||displayName!==String(legacyName||""))return fail(USERNAME_RULE_MESSAGE,400,cors);
      }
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
