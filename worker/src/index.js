import { handlePracticeRequest } from "./practice-match.js";
import { handleLobby } from "./match-lobby.js";
import { handleMatchVeto } from "./match-veto.js";
import { handleServerAgent } from "./server-agent.js";
import { handleFaceitRequest } from "./faceit.js";
import { handleTeamsRequest } from "./teams.js";
import { handleSupportRequest } from "./support.js";
import { handleStorageRequest } from "./storage.js";
import { handleRpcRequest } from "./rpc.js";
import { handleDataRequest } from "./data.js";
import { handleAuthRequest, getSessionUser } from "./auth.js";
import { handleMyhudRequest } from "./myhud.js";
import { handleSocialRequest } from "./social.js";
import { getSql } from "./db.js";

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...headers,
    },
  });

// Only these public queries are independent of session, cookies and Origin.
// Revalidate against small row-version fingerprints, never store CORS headers.
async function publicDirectory(sql, request, ctx, cors, kind, variant, query) {
  let key, revision;
  try {
    const [row] = await sql.query(`SELECT md5(concat_ws('|',
 (SELECT string_agg(xmin::text||':'||ctid::text,',' ORDER BY id) FROM public.teams),
 CASE WHEN $1='teams' THEN
   (SELECT string_agg(xmin::text||':'||ctid::text,',' ORDER BY id) FROM public.team_matches)
 ELSE (SELECT string_agg(xmin::text||':'||ctid::text,',' ORDER BY id) FROM public.cs2_players) END,
 CASE WHEN $1='players' THEN
   (SELECT string_agg(xmin::text||':'||ctid::text,',' ORDER BY ctid) FROM public.mvp_team_memberships)
 END,
 CASE WHEN $1='players' THEN
   (SELECT string_agg(concat_ws(':',id,username,steam_id64,is_banned),',' ORDER BY id) FROM public.mvp_auth_users)
 END,
 CASE WHEN $1='news' THEN
   (SELECT string_agg(xmin::text||':'||ctid::text,',' ORDER BY id) FROM public.mvp_site_news)
 END
)) AS revision`, [kind]);
    if (row?.revision) {
      revision = 'v1-' + kind + '-' + variant + '-' + row.revision;
      const url = new URL(request.url);
      if (variant === 'rail' && url.searchParams.get('known') === revision)
        return json({ok:true,unchanged:true,revision},200,cors);
      key = new Request(url.origin + '/__directory/' + revision);
      const hit = await caches.default.match(key);
      if (hit) return new Response(hit.body, {headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store',...cors}});
    }
  } catch { key = null; }
  const data = await query();
  const body = JSON.stringify({ok:true,data,...(variant==='rail'?{revision}:{})});
  if (key) {
    // Teams have a time-dependent seven-day badge.
    const ttl = kind==='teams'?60:900;
    ctx.waitUntil(caches.default.put(key,new Response(body,{headers:{
      'content-type':'application/json','cache-control':'public, max-age='+ttl
    }})).catch(()=>{}));
  }
  return new Response(body,{headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store',...cors}});
}

function getCors(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowedOrigins = new Set([
    env.CORS_ORIGIN || "https://mvpcsg2.github.io",
    "https://mvpcsg2.github.io",
    "https://mvp-cs2-ranking.pages.dev",
  ]);
  // Allow HTTPS Cloudflare Pages preview deployments for this project only.
  let isProjectPreview = false;
  try {
    const parsedOrigin = new URL(origin);
    isProjectPreview =
      parsedOrigin.protocol === "https:" &&
      (parsedOrigin.hostname === "mvp-cs2-ranking.pages.dev" ||
        parsedOrigin.hostname.endsWith(".mvp-cs2-ranking.pages.dev"));
  } catch {
    isProjectPreview = false;
  }
  return (allowedOrigins.has(origin) || isProjectPreview)
    ? {
        "access-control-allow-origin": origin,
        "access-control-allow-methods": new URL(request.url).pathname.startsWith("/api/music/tracks/") ? "GET, POST, DELETE, OPTIONS" : "GET, POST, OPTIONS",
        "access-control-allow-headers": "content-type, authorization",
        "vary": "Origin",
      }
    : {};
}

// One Berlin calendar day per settlement. Claim and changes commit together.
// Schema: CREATE TABLE public.cstt_roster_days (day date PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
async function settleRosterPoints(env) {
  const sql = getSql(env);
  const [check] = await sql`SELECT EXISTS (
    SELECT 1 FROM public.cstt_roster_days WHERE day=(now() AT TIME ZONE 'Europe/Berlin')::date
  ) AS done`;
  if (check.done) return;
  const rows = await sql`
WITH claim AS (
  INSERT INTO public.cstt_roster_days(day)
  VALUES ((now() AT TIME ZONE 'Europe/Berlin')::date)
  ON CONFLICT (day) DO NOTHING RETURNING day
), run AS MATERIALIZED (
  SELECT day, set_config('cstt.points_source','system',true) AS source FROM claim
), changes AS MATERIALIZED (
  SELECT t.id, CASE WHEN (
    SELECT count(DISTINCT coalesce(p.auth_user_id::text,'player-'||p.id::text))::int
    FROM regexp_split_to_table(coalesce(t.players,''), '[,;|·•\\n\\r]+') AS roster(nick)
    JOIN public.cs2_players p ON p.team_id=t.id AND lower(btrim(p.nickname))=lower(btrim(roster.nick))
    WHERE btrim(roster.nick)<>'' AND p.retired_at IS NULL AND NOT coalesce(p.is_banned,false)
      AND NOT EXISTS (SELECT 1 FROM public.mvp_team_memberships m WHERE m.team_id=t.id AND m.user_id=p.auth_user_id AND m.status='active' AND (m.is_reserve OR m.role='coach'))
  ) >= 5 THEN 1 ELSE -1 END AS delta
  FROM run CROSS JOIN public.teams t
  WHERE NOT coalesce(t.is_closed,false) AND NOT coalesce(t.is_banned,false)
  ORDER BY t.id FOR UPDATE OF t
)
UPDATE public.teams t SET points=greatest(0,coalesce(t.points,0)+c.delta)
FROM changes c WHERE t.id=c.id AND (c.delta=1 OR t.points>0)
RETURNING t.id,c.delta
  `;
  console.log("Daily CSTT roster points changed", rows.length);
}

// Private namespace, outside the two-segment /assets allowlist. No source rows are removed.
// Version keys change on updates, including corrections to old snapshots.
const archiveRoot = "internal/cstt-archives/v1/";
const archiveTables = {
  day: ["public.mvp_daily_archives","snapshot_date","date"],
  season: ["public.mvp_season_archives","season_year","integer"]
};
const dailyProjection = `CASE
            WHEN snapshot ? 'site_news' AND jsonb_typeof(snapshot->'site_news') = 'array'
            THEN jsonb_set(
              snapshot,
              '{site_news}',
              COALESCE((
                SELECT jsonb_agg(item - 'player_photo_url' - 'team_logo' - 'from_team_logo' - 'to_team_logo')
                FROM jsonb_array_elements(snapshot->'site_news') AS item
              ), '[]'::jsonb)
            )
            ELSE snapshot
          END`;
function archivePath(entry) {
  return archiveRoot+entry.kind+"/"+entry.label+"/"+entry.rev;
}
function archiveSource(kind) {
  const [table,col,type] = archiveTables[kind];
  return " FROM "+table+" WHERE "+col+"=$1::"+type;
}
const archiveRev = "xmin::text||'-'||trim(both '()' from ctid::text)";
async function archiveIndex(sql) {
  return sql.query(`SELECT * FROM (
    SELECT 'day' AS kind,snapshot_date::text AS label,${archiveRev} AS rev FROM public.mvp_daily_archives
    UNION ALL SELECT 'season',season_year::text,${archiveRev} FROM public.mvp_season_archives
  ) entries ORDER BY label DESC`,[]);
}
async function archiveRead(sql,bucket,kind,label,cors) {
  if (!bucket) return null;
  try {
    const [row]=await sql.query("SELECT "+archiveRev+" AS rev"+archiveSource(kind),[label]);
    if (!row) return null;
    const prefix=archivePath({kind,label,rev:row.rev});
    const object=await bucket.get(prefix+(kind==="day"?"/view.json":"/full.json"));
    if (!object?.checksums?.sha256) return null;
    // R2 validates the PostgreSQL checksum atomically on PUT. Stream without buffering.
    return new Response(object.body,{headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store",...cors}});
  } catch(e) { console.warn("Archive fallback",e.name); return null; }
}
function archiveQuery(kind,view) {
  const projection=view?dailyProjection:"snapshot";
  return `WITH payload AS MATERIALIZED (
    SELECT jsonb_build_object('ok',true,'data',jsonb_build_object('snapshot',${projection}))::text AS body
    ${archiveSource(kind)} AND (${archiveRev})=$2
  ) SELECT substring(body FROM $3::int FOR 3000000) AS part,
    CASE WHEN $3::int=1 THEN length(body) END AS chars,
    CASE WHEN $3::int=1 THEN encode(sha256(convert_to(body,'UTF8')),'hex') END AS digest
    FROM payload`;
}
async function archiveCopy(sql,bucket,entry,view) {
  const key=archivePath(entry)+(view?"/view.json":"/full.json");
  const parts=[];
  let chars=1,digest;
  for(let offset=1;offset<=chars;offset+=3000000) {
    const [row]=await sql.query(archiveQuery(entry.kind,view),[entry.label,entry.rev,offset]);
    if (!row?.part) throw Error("Archive changed during copy");
    if (offset===1) {
      chars=Number(row.chars);
      digest=row.digest;
      if(chars>24000000 || !/^[0-9a-f]{64}$/.test(digest)) throw Error("Invalid archive metadata");
    }
    parts.push(row.part);
  }
  await bucket.put(key,parts.join(""),{sha256:digest,httpMetadata:{contentType:"application/json"}});
  const verified=await bucket.head(key);
  if(!verified?.checksums?.sha256 || !verified.size)throw Error("Archive verification failed");
  return {key,digest,bytes:verified.size};
}
async function mirrorArchives(env) {
  const bucket=env.MVP_ASSETS;
  if(!bucket||env.PREVIEW_READ_ONLY==="true")return;
  const sql=getSql(env);
  const entries=await archiveIndex(sql);
  const prefix=archiveRoot+"verified/";
  const done=new Set();
  let cursor;
  do {
    const page=await bucket.list({prefix,cursor,limit:1000});
    for(const obj of page.objects) done.add(obj.key);
    cursor=page.truncated?page.cursor:undefined;
  } while(cursor);
  const marker=e=>prefix+e.kind+"-"+e.label+"-"+e.rev+".json";
  const missing=entries.filter(e=>!done.has(marker(e)));
  // Bound memory and subrequests, rotating past failed entries on subsequent ticks.
  if(!missing.length)return;
  const start=Math.floor(Date.now()/900000)%missing.length;
  for(let i=0;i<Math.min(2,missing.length);i++){
    const entry=missing[(start+i)%missing.length];
    try{
      const files=[await archiveCopy(sql,bucket,entry,false)];
      if(entry.kind==="day") files.push(await archiveCopy(sql,bucket,entry,true));
      await bucket.put(marker(entry),JSON.stringify({entry,files}));
      console.log("Verified R2 archive",entry.label);
    }catch(error){console.error("R2 archive copy failed",entry.label,error.name,error.code);}
  }
}

async function captureDailyArchive(env) {
  if (!env.HYPERDRIVE?.connectionString && !env.DATABASE_URL) throw new Error("Database connection is not configured");
  const sql = getSql(env);
  const rows = await sql`SELECT public.mvp_capture_completed_daily_snapshot() AS result`;
  return rows?.[0]?.result ?? null;
}

// The existing 15-minute archive cron drains one batch per tick.
// A short lease allows a later tick to recover from an interrupted run.
async function syncDailyFaceit(env) {
  if (!env.FACEIT_API_KEY) throw new Error("Missing FACEIT_API_KEY");
  const sql = getSql(env);
  const claim = `WITH accounts AS (
 SELECT coalesce(nullif(btrim(faceit_nickname),''),substring(btrim(faceit_profile_url) from '(?i)^https?://(?:www[.])?faceit[.]com/(?:[a-z-]+/)?players/([^/?# ]+)')) AS nick FROM public.cs2_players
 UNION ALL SELECT coalesce(nullif(btrim(faceit_nickname),''),substring(btrim(faceit_profile_url) from '(?i)^https?://(?:www[.])?faceit[.]com/(?:[a-z-]+/)?players/([^/?# ]+)')) FROM public.mvp_auth_users
), due AS (
 SELECT lower(nick) AS account,min(nick) AS nickname,(now() AT TIME ZONE 'Europe/Berlin')::date AS today
 FROM accounts WHERE nullif(nick,'') IS NOT NULL GROUP BY lower(nick)
), batch AS (
 SELECT d.* FROM due d LEFT JOIN public.cstt_faceit_daily q USING(account)
 WHERE q.sync_day IS NULL OR q.sync_day<today OR (q.status IN ('retry','busy') AND q.next_try<=now() AND q.attempts<4)
 ORDER BY q.claimed_at NULLS FIRST,account LIMIT 30
), claimed AS (
 INSERT INTO public.cstt_faceit_daily AS job(account,sync_day,attempts,status,next_try)
 SELECT account,today,1,'busy',now()+interval '10 minutes' FROM batch
 ON CONFLICT(account) DO UPDATE SET sync_day=excluded.sync_day,claimed_at=now(),
 attempts=CASE WHEN job.sync_day=excluded.sync_day THEN job.attempts+1 ELSE 1 END,
 status='busy',next_try=excluded.next_try
 WHERE job.sync_day<excluded.sync_day OR (job.status IN ('retry','busy') AND job.next_try<=now() AND job.attempts<4)
 RETURNING account,sync_day::text AS day,attempts
) SELECT c.*,b.nickname FROM claimed c JOIN batch b USING(account)`;
  let batch;
  try {
    batch = await sql.query(claim, []);
  } catch (error) {
    if (error.code !== "42P01") throw error;
    await sql.query(`CREATE TABLE IF NOT EXISTS public.cstt_faceit_daily (
  account text PRIMARY KEY,
  sync_day date NOT NULL,
  attempts smallint NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL,
  next_try timestamptz NOT NULL DEFAULT now()
)`, []);
    batch = await sql.query(claim, []);
  }
  if (!batch.length) return;
  const outcomes = [];
  let paused = false;
  async function lookup() {
    while (batch.length) {
      const {account, day, attempts, nickname} = batch.pop();
      const result = {account, day, attempts, status: "retry"};
      outcomes.push(result);
      if (paused) continue;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 7000);
      try {
        const response = await fetch("https://open.faceit.com/data/v4/players?nickname=" + encodeURIComponent(nickname), {
          headers: {authorization: "Bearer " + env.FACEIT_API_KEY, accept: "application/json"},
          signal: controller.signal,
          redirect: "error"
        });
        if (!response.ok) {
          if (response.status === 404) result.status = "missing";
          if ([401,403,429].includes(response.status)) paused = true;
          await response.body?.cancel();
          continue;
        }
        const data = await response.json();
        if (data.nickname?.toLowerCase() !== account) continue;
        const game = data.games?.cs2;
        if (!game) {
          result.status = "no_cs2";
          continue;
        }
        const elo = Number(game.faceit_elo);
        const level = Number(game.skill_level);
        if (Number.isInteger(elo) && elo > 0 && elo <= 2147483647 &&
            Number.isInteger(level) && level >= 1 && level <= 10) {
          Object.assign(result, {status: "ok", elo, level});
        }
      } catch {
        // Leave the previous rating untouched and schedule a retry.
      } finally {
        clearTimeout(timer);
      }
    }
  }
  await Promise.all([lookup(), lookup(), lookup()]);
  const [counts] = await sql.query(`WITH outcomes AS (
 SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(account text,day date,attempts int,status text,elo int,level int)
), accepted AS (
 UPDATE public.cstt_faceit_daily q SET status=x.status,next_try=now()+interval '30 minutes'*q.attempts
 FROM outcomes x WHERE q.account=x.account AND q.sync_day=x.day AND q.attempts=x.attempts AND q.status='busy'
 RETURNING x.*
), ratings AS (SELECT * FROM accepted WHERE status='ok'), players AS (
 UPDATE public.cs2_players p SET faceit_elo=r.elo,faceit_skill_level=r.level,faceit_last_synced_at=now()
 FROM ratings r WHERE lower(coalesce(nullif(btrim(faceit_nickname),''),substring(btrim(faceit_profile_url) from '(?i)^https?://(?:www[.])?faceit[.]com/(?:[a-z-]+/)?players/([^/?# ]+)')))=r.account RETURNING p.id
), users AS (
 UPDATE public.mvp_auth_users u SET faceit_elo=r.elo FROM ratings r
 WHERE lower(coalesce(nullif(btrim(faceit_nickname),''),substring(btrim(faceit_profile_url) from '(?i)^https?://(?:www[.])?faceit[.]com/(?:[a-z-]+/)?players/([^/?# ]+)')))=r.account AND u.faceit_elo IS DISTINCT FROM r.elo RETURNING u.id
) SELECT (SELECT count(*) FROM players) AS synced,(SELECT count(*) FROM users) AS changed_users`, [JSON.stringify(outcomes)]);
  console.log("Daily FACEIT", counts, {checked: outcomes.length, retry: outcomes.filter(x => x.status === "retry").length, paused});
}


async function inspectBroadcast(row) {
  const u=new URL(row.stream_url||row.youtube_url);
  const host=u.hostname.replace(/^(www|m)\./,'');
  const parts=u.pathname.split('/').filter(Boolean);
  if(u.protocol!=='https:')return null;
  const get=async url=>{
    const response=await fetch(url,{signal:AbortSignal.timeout(7500),redirect:'manual',headers:{'accept-language':'en-US'}});
    if(response.status>=300&&response.status<400&&url.startsWith('https://www.youtube.com/')){
      const redirect=new URL(response.headers.get('location')||'',url);
      const video=redirect.searchParams.get('v');
      await response.body?.cancel();
      if(redirect.hostname==='www.youtube.com'&&redirect.pathname==='/watch'&&/^[\w-]{11}$/.test(video||'')){
        const watch=await fetch('https://www.youtube.com/watch?v='+video,{signal:AbortSignal.timeout(6000),redirect:'manual'});
        if(watch.ok)return watch.text();
      }
      return '';
    }
    if(!response.ok){await response.body?.cancel();return ''}
    return response.text();
  };
  if(row.platform==='twitch'&&host==='twitch.tv'&&/^[\w]{3,25}$/.test(parts[0]||'')){
    const value=(await get('https://decapi.me/twitch/viewercount/'+parts[0])).trim();
    if(/is offline/i.test(value))return {live:false};
    if(/^[0-9,]+$/.test(value))return {live:true,viewers:Number(value.replaceAll(',',''))};
  }
  if(row.platform==='youtube'&&['youtube.com','youtu.be','youtube-nocookie.com'].includes(host)){
    const video=host==='youtu.be'?parts[0]:u.searchParams.get('v')||(['live','embed','shorts','v'].includes(parts[0])?parts[1]:'');
    const channel=/^@(?:[\w.-]|%[\da-fA-F]{2})+$/.test(parts[0])?parts[0]:parts[0]==='channel'&&/^UC[\w-]{22}$/.test(parts[1])?'channel/'+parts[1]:'';
    if(!channel&&!/^[\w-]{11}$/.test(video||''))return null;
    const html=await get('https://www.youtube.com/'+(channel?channel+'/live':'watch?v='+video));
    const pos=html.indexOf('ytInitialPlayerResponse = ');
    if(pos<0)return null;
    const line=html.slice(pos+26).split('</script>',1)[0].trim();
    const response=JSON.parse(line.slice(0,line.lastIndexOf('}')+1));
    const details=response.videoDetails;
    const live=response.microformat?.playerMicroformatRenderer?.liveBroadcastDetails;
    if(!details||!/^[-\w]{11}$/.test(details.videoId))return null;
    if(details.isLive===true||live?.isLiveNow===true)return {live:true,video:details.videoId};
    return {live:false};
  }
  if(row.platform==='tiktok'&&host==='tiktok.com'&&/^@[\w.]{2,30}$/.test(parts[0]||'')){
    const html=await get('https://www.tiktok.com/'+parts[0]+'/live');
    const match=html.match(/<script[^>]+id="SIGI_STATE"[^>]*>([\s\S]*?)<\/script>/);
    if(!match)return null;
    const room=JSON.parse(match[1])?.LiveRoom?.liveRoomUserInfo;
    if(room?.user?.uniqueId?.toLowerCase()!==parts[0].slice(1).toLowerCase())return null;
    const status=Number(room?.liveRoom?.status??room?.user?.status);
    if(status===2)return {live:true,viewers:room.liveRoom?.userCount};
    if([0,4].includes(status))return {live:false};
  }
  return null;
}

let nextLivePoll=0;
async function syncBroadcasts(sql){
  if(Date.now()<nextLivePoll)return;
  nextLivePoll=Date.now()+30000;
  const due=await sql.query("WITH jobs AS (SELECT id FROM public.cstt_creators WHERE auto_live AND is_active AND (live_next_at IS NULL OR live_next_at<=now()) ORDER BY live_next_at NULLS FIRST,id LIMIT 12 FOR UPDATE SKIP LOCKED) UPDATE public.cstt_creators s SET live_next_at=now()+interval '2 minutes' FROM jobs WHERE s.id=jobs.id RETURNING s.id,s.stream_url,s.platform,s.live_next_at",[]);
  async function check(){
    while(due.length){
      const row=due.pop();
      let result;
      try{result=await inspectBroadcast(row)}catch{}
      const viewers=Number(result?.viewers);
      await sql.query("UPDATE public.cstt_creators SET live_probe=$1,live_checked_at=now(),is_live=coalesce($2,false),live_viewers=$3,live_video_id=$4 WHERE id=$5 AND auto_live AND is_active AND stream_url IS NOT DISTINCT FROM $6",
        [!result?'unknown':result.live?'live':'offline',result?.live??false,Number.isSafeInteger(viewers)&&viewers>=0&&viewers<2147483647?viewers:null,result?.video||null,row.id,row.stream_url]);
    }
  }
  if(due.length)await Promise.all([check(),check(),check()]);
}


function creatorProfile(platform,input){
  let raw=String(input||'').trim();
  if(!raw||raw.length>320)return null;
  if(/^(?:www\.|m\.)?(?:youtube\.com|tiktok\.com|twitch\.tv)\//i.test(raw))raw='https://'+raw;
  const domain={twitch:'twitch.tv',youtube:'youtube.com',tiktok:'tiktok.com'}[platform];
  if(typeof domain!=='string')return null;
  if(raw.includes('://')){
    let u;try{u=new URL(raw);raw=decodeURIComponent(u.pathname).replace(/^\/|\/$/g,'').replace(/\/live$/,'')}catch{return null}
    if(u.hostname.replace(/^(www|m)\./,'')!==domain||u.protocol!=='https:'||u.port||u.username||u.password)return null;
  }
  const nick=raw.replace(/^@/,'');
  if(platform==='twitch'&&/^\w{3,25}$/.test(nick)&&!['directory','videos','settings','downloads'].includes(nick.toLowerCase()))
    return {url:'https://www.twitch.tv/'+nick.toLowerCase(),nick};
  if(platform==='tiktok'&&/^[\w.]{2,30}$/.test(nick))
    return {url:'https://www.tiktok.com/@'+nick.toLowerCase()+'/live',nick};
  if(platform==='youtube'){
    const id=raw.replace(/^channel\//,'');
    if(/^UC[\w-]{22}$/.test(id))return {url:'https://www.youtube.com/channel/'+id,nick:id};
    if(/^[\p{L}\p{N}_.-]{1,60}$/u.test(nick)&&!['watch','live','shorts','playlist'].includes(nick))
      return {url:'https://www.youtube.com/@'+encodeURIComponent(nick.toLowerCase()),nick};
  }
  return null;
}
async function creatorDirectory(request,env,ctx,cors,preview){
  const sql=getSql(env);
  const fail=(error,status=400)=>json({ok:false,error},status,cors);
  const success=data=>json({ok:true,data},200,{...cors,'Cache-Control':'no-store'});
  if(request.method==='GET'){
    if(!preview)ctx.waitUntil(syncBroadcasts(sql).catch(e=>console.error('Channel check',e.name)));
    return success(await sql.query("SELECT id,title,platform,stream_url,stream_country,stream_role,is_live,live_viewers,live_video_id FROM public.cstt_creators WHERE is_active AND is_live AND live_checked_at>now()-interval '20 minutes' ORDER BY live_viewers DESC NULLS LAST,title LIMIT 100",[]));
  }
  if(request.method!=='POST'||preview)return fail('Method not allowed',405);
  const user=await getSessionUser(sql,request);
  if(!(user?.role==='admin'||(user?.role==='moderator'&&user.permissions?.manage_streams===true)))return fail('Недостаточно прав',403);
  const data=await request.json().catch(()=>null);
  if(!data)return fail('Нет данных');
  if(data.action==='add'){
    const profile=creatorProfile(data.platform,data.profile);
    if(!profile)return fail('Введи ник или ссылку на профиль выбранной платформы. Для YouTube нужен @ник или /channel/UC…');
    const country=String(data.country||'').toUpperCase().trim();
    if(country&&!/^[A-Z]{2}$/.test(country))return fail('Укажи двухбуквенный код страны');
    const category=['streamer','caster','organizer'].includes(data.category)?data.category:'streamer';
    const title=String(data.title||'').trim().slice(0,80)||profile.nick;
    const saved=await sql.query("INSERT INTO public.cstt_creators(platform,stream_url,title,stream_country,stream_role) VALUES($1,$2,$3,$4,$5) ON CONFLICT(stream_url) DO NOTHING RETURNING id",[data.platform,profile.url,title,country||null,category]);
    if(!saved.length)return fail('Канал уже добавлен',409);
    nextLivePoll=0;
    ctx.waitUntil(syncBroadcasts(sql).catch(e=>console.error('Channel check',e.name)));
  }else if(data.action==='remove'&&/^\d+$/.test(String(data.id))){
    await sql.query('DELETE FROM public.cstt_creators WHERE id=$1',[data.id]);
  }else if(data.action!=='list')return fail('Неизвестная операция');
  return success(await sql.query('SELECT id,title,stream_url,platform,stream_role,stream_country,live_probe,live_checked_at FROM public.cstt_creators ORDER BY id DESC',[]));
}
export default {
  // Cloudflare Cron Trigger calls this in the background. The SQL function is
  // idempotent per Berlin calendar date, so frequent cron checks do not duplicate archives.
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(mirrorArchives(env).catch(e=>console.error("R2 archive schedule failed",e.name)));
    if(env.PREVIEW_READ_ONLY!=="true")ctx.waitUntil(syncBroadcasts(getSql(env)).catch(e=>console.error('Stream sync failed',e.name)));
    ctx.waitUntil(syncDailyFaceit(env).catch(error =>
      console.error("Daily FACEIT sync failed", error.code || error.name)
    ));
    ctx.waitUntil(
      captureDailyArchive(env).then(
        async result => {
          console.log("Daily archive check completed", result);
          if (env.PREVIEW_READ_ONLY !== "true") await settleRosterPoints(env);
        },
        error => console.error("Daily archive capture failed", error)
      )
    );
  },

  async fetch(request, env, ctx) {
    const cors = getCors(request, env);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    // Until Preview has its own Neon branch, prevent accidental writes to production data.
    // Uploads are allowed because the Preview uses a dedicated R2 bucket.
    const previewUrl = new URL(request.url);

    // Best-effort per-IP API throttling. The limit is intentionally generous
    // for normal browsing and fails open if the Cloudflare binding is unavailable.
    if (previewUrl.pathname.startsWith("/api/") && env.API_RATE_LIMITER) {
      try {
        const clientIp = request.headers.get("cf-connecting-ip") || "unknown";
        const { success } = await env.API_RATE_LIMITER.limit({ key: clientIp });
        if (!success) {
          return json(
            { ok: false, error: "Слишком много запросов. Повтори попытку немного позже." },
            429,
            { ...cors, "retry-after": "60" }
          );
        }
      } catch (error) {
        console.warn("API rate limiter unavailable; allowing request", error?.message || error);
      }
    }

    const previewReadOnly = env.PREVIEW_READ_ONLY === "true";
    const previewAssetUpload = request.method === "POST" && previewUrl.pathname === "/api/storage/upload";
    const previewUnsafeGet = request.method === "GET" && (
      previewUrl.pathname === "/api/auth/verify-email" ||
      previewUrl.pathname.startsWith("/api/teams/steam/")
    );
    if (previewReadOnly && !previewAssetUpload && (request.method !== "GET" || previewUnsafeGet)) {
      return json({ ok: false, error: "Предпросмотр доступен только для чтения, пока не подключена отдельная тестовая база." }, 409, cors);
    }


    if (previewUrl.pathname === "/api/presence" || previewUrl.pathname === "/api/presence/users" || previewUrl.pathname === "/api/presence/history") {
      if (!env.HYPERDRIVE?.connectionString && !env.DATABASE_URL) {
        return json({ ok: false, error: "Database connection is not configured" }, 500, cors);
      }
      try {
        const sql = getSql(env);
        if (previewUrl.pathname === "/api/presence/history") {
          if (request.method !== "GET") return json({ ok: false, error: "Method not allowed" }, 405, cors);
          const activeUser = await getSessionUser(sql, request);
          if (!activeUser || String(activeUser.role || "").toLowerCase() !== "admin") {
            return json({ ok: false, error: "Доступ только для администратора." }, 403, cors);
          }
          const rows = await sql`
            SELECT
              'registered'::text AS type,
              u.username,
              NULL::text AS visitor_id,
              MAX(p.last_seen_at) AS last_seen_at,
              COUNT(DISTINCT p.visitor_id)::int AS sessions
            FROM public.mvp_auth_users u
            LEFT JOIN public.cstt_site_presence p ON p.user_id = u.id
            GROUP BY u.id, u.username
            UNION ALL
            SELECT
              'guest'::text AS type,
              NULL::text AS username,
              LEFT(p.visitor_id::text, 8) AS visitor_id,
              MAX(p.last_seen_at) AS last_seen_at,
              1::int AS sessions
            FROM public.cstt_site_presence p
            WHERE p.user_id IS NULL
            GROUP BY p.visitor_id
            ORDER BY last_seen_at DESC NULLS LAST
            LIMIT 5000
          `;
          const [totals] = await sql`
            SELECT
              (SELECT COUNT(*)::int FROM public.mvp_auth_users) AS registered,
              (SELECT COUNT(DISTINCT visitor_id)::int FROM public.cstt_site_presence WHERE user_id IS NULL) AS guests
          `;
          return json({ ok: true, data: {
            users: rows,
            totals: {
              registered: Number(totals?.registered || 0),
              guests: Number(totals?.guests || 0)
            }
          } }, 200, cors);
        }
        if (previewUrl.pathname === "/api/presence/users") {
          if (request.method !== "GET") return json({ ok: false, error: "Method not allowed" }, 405, cors);
          const activeUser = await getSessionUser(sql, request);
          if (!activeUser || !["admin", "moderator"].includes(String(activeUser.role || "").toLowerCase())) return json({ ok: false, error: "Доступ только для администратора и модератора." }, 403, cors);
          const rows = await sql`
            SELECT
              p.visitor_id,
              p.user_id,
              CASE WHEN p.user_id IS NULL THEN NULL ELSE u.username END AS username,
              p.last_seen_at
            FROM public.cstt_site_presence p
            LEFT JOIN public.mvp_auth_users u ON u.id = p.user_id
            WHERE p.last_seen_at > now() - interval '2 minutes'
              AND (p.user_id IS NULL OR u.is_banned = false)
            ORDER BY p.last_seen_at DESC
            LIMIT 500
          `;
          const [presenceCounts] = await sql`
            SELECT
              count(DISTINCT visitor_id)::int AS total_visitors,
              count(DISTINCT visitor_id) FILTER (WHERE user_id IS NULL)::int AS guest_visitors,
              count(DISTINCT user_id) FILTER (WHERE user_id IS NOT NULL)::int AS registered_users
            FROM public.cstt_site_presence
            WHERE last_seen_at > now() - interval '2 minutes'
          `;
          return json({ ok: true, data: {
            users: rows.map(row => ({
              type: row.user_id ? "registered" : "guest",
              username: row.username || null,
              visitor_id: row.user_id ? null : String(row.visitor_id).slice(0, 8),
              last_seen_at: row.last_seen_at
            })),
            count: rows.length,
            totals: {
              visitors: Number(presenceCounts?.total_visitors || 0),
              guests: Number(presenceCounts?.guest_visitors || 0),
              registered: Number(presenceCounts?.registered_users || 0)
            }
          } }, 200, cors);
        }
        if (request.method === "POST") {
          const body = await request.json().catch(() => ({}));
          const visitorId = String(body?.visitor_id || "");
          if (!/^[0-9a-f-]{36}$/i.test(visitorId)) {
            return json({ ok: false, error: "Invalid visitor identifier" }, 400, cors);
          }
          const activeUser = await getSessionUser(sql, request);
          await sql`INSERT INTO public.cstt_site_presence (visitor_id, user_id, last_seen_at)
            VALUES (${visitorId}, ${activeUser?.id || null}, now())
            ON CONFLICT (visitor_id) DO UPDATE SET user_id = EXCLUDED.user_id, last_seen_at = now()`;
          const rows = await sql`SELECT count(*)::int AS online FROM public.cstt_site_presence WHERE last_seen_at > now() - interval '2 minutes'`;
          return json({ ok: true, data: { updated: true, online: Number(rows?.[0]?.online || 0) } }, 200, cors);
        }
        if (request.method === "GET") {
          const rows = await sql`SELECT count(*)::int AS online FROM public.cstt_site_presence WHERE last_seen_at > now() - interval '2 minutes'`;
          return json({ ok: true, data: { online: Number(rows?.[0]?.online || 0) } }, 200, cors);
        }
        return json({ ok: false, error: "Method not allowed" }, 405, cors);
      } catch (error) {
        console.error("Site presence request failed", error?.message || error);
        return json({ ok: false, error: "Could not update online presence" }, 503, cors);
      }
    }

    if(previewUrl.pathname==='/api/arcade')return arcadeApi(request,env,cors);
    const supportResponse = await handleSupportRequest(request, env, cors);
    if (supportResponse) return supportResponse;
    const teamsResponse = await handleTeamsRequest(request, env, cors);
    if (teamsResponse) return teamsResponse;
    const practiceResponse = await handlePracticeRequest(request, env, cors);
    if (practiceResponse) return practiceResponse;
    const myhudResponse = await handleMyhudRequest(request, env, cors);
    if (myhudResponse) return myhudResponse;
    const authResponse = await handleAuthRequest(request, env, cors);
    if (authResponse) return authResponse;
    const socialResponse = await handleSocialRequest(request, env, cors);
    if (socialResponse) return socialResponse;
    const lobbyResponse = await handleLobby(request, env, cors);
    if(lobbyResponse)return lobbyResponse;
    const vetoResponse = await handleMatchVeto(request, env, cors);
    if(vetoResponse)return vetoResponse;
    const serverAgentResponse = await handleServerAgent(request, env, cors);
    if (serverAgentResponse) return serverAgentResponse;
    if(previewUrl.pathname==='/api/creator-streams'){
      try{return await creatorDirectory(request,env,ctx,cors,previewReadOnly)}
      catch(error){console.error('Creator directory',error.name);return json({ok:false,error:'Не удалось загрузить список стримеров'},503,cors)}
    }
    const dataResponse = await handleDataRequest(request, env, cors);
    if (dataResponse) return dataResponse;
    const rpcResponse = await handleRpcRequest(request, env, cors);
    if (rpcResponse) return rpcResponse;
    const storageResponse = await handleStorageRequest(request, env, cors);
    if (storageResponse) return storageResponse;
    const faceitResponse = await handleFaceitRequest(request, env, cors);
    if (faceitResponse) return faceitResponse;

    if (request.method !== "GET") {
      return json({ ok: false, error: "Method not allowed" }, 405, cors);
    }

    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return json({ ok: true, service: "mvp-cs2-api" }, 200, cors);
    }

    if (!env.HYPERDRIVE?.connectionString && !env.DATABASE_URL) {
      return json({ ok: false, error: "Database connection is not configured" }, 500, cors);
    }

    let sql;
    try {
      sql = getSql(env);
    } catch (error) {
      console.error("Neon client initialization failed", error);
      return json({ ok: false, error: "Database client initialization failed" }, 500, cors);
    }

    if (url.pathname === "/api/db-check") {
      try {
        const rows = await sql`SELECT 1 AS ok`;
        const queryRows = await sql.query("SELECT $1::int AS ok", [1]);
        const connected = Number(rows?.[0]?.ok) === 1 && Number(queryRows?.[0]?.ok) === 1;
        return json({ ok: connected, database: connected ? "connected" : "check_failed" }, 200, cors);
      } catch (error) {
        console.error("Neon connectivity check failed", error);
        return json({ ok: false, error: "Database connection failed" }, 503, cors);
      }
    }

    if (url.pathname === "/api/preview/data-check") {
      try {
        const [teams, players, organizers, tournaments, season] = await Promise.all([
          sql`SELECT count(*)::int AS count FROM public.teams`,
          sql`SELECT count(*)::int AS count FROM public.cs2_players`,
          sql`SELECT count(*)::int AS count FROM public.mvp_tournament_organizers`,
          sql`SELECT count(*)::int AS count FROM public.mvp_tournaments`,
          sql`SELECT active_year FROM public.mvp_season_state WHERE id = 1 LIMIT 1`,
        ]);
        return json({
          ok: true,
          data: {
            teams: Number(teams?.[0]?.count || 0),
            players: Number(players?.[0]?.count || 0),
            organizers: Number(organizers?.[0]?.count || 0),
            tournaments: Number(tournaments?.[0]?.count || 0),
            active_season: season?.[0]?.active_year ?? null,
          },
        }, 200, cors);
      } catch (error) {
        console.error("Preview data check failed", error?.message || error);
        return json({ ok: false, error: "Preview data query failed" }, 503, cors);
      }
    }

    // Public, read-only ranking data. Never expose profiles or support messages here.
    // MyHUD roster endpoint: one consistent, current snapshot directly from Neon.
    // Includes every non-banned team and every non-banned player assigned to it.
    if (url.pathname === "/api/myhud/rosters") {
      try {
        const [teams, players] = await Promise.all([
          // Match the public website's team catalogue: do not silently omit
          // teams marked banned. MyHUD needs the complete catalogue as shown on site.
          sql`SELECT id, name, tag, logo, points, player_photos, players AS roster,
                     tournament_wins, is_banned, ban_reason
              FROM public.teams WHERE is_closed=false
              ORDER BY points DESC NULLS LAST, id ASC`,
          sql`SELECT id, nickname, photo_url, role, team_id, steam_id64,
                     faceit_nickname, faceit_profile_url, faceit_elo,
                     faceit_skill_level, country_code, is_banned
              FROM public.cs2_players
              ORDER BY nickname ASC`
        ]);
        const byTeam = new Map(teams.map(team => [String(team.id), {
          id: String(team.id),
          name: team.name,
          tag: team.tag || "",
          logo: team.logo || "",
          csttPoints: team.points ?? null,
          playerPhotos: team.player_photos || {},
          tournamentWins: team.tournament_wins ?? 0,
          isBanned: team.is_banned === true,
          banReason: team.ban_reason || "",
          statsPeriod: "LIVE NEON DATABASE",
          players: []
        }]));

        // The website's legacy teams.players roster can contain entries that
        // have not yet been linked through cs2_players.team_id. Preserve them.
        for (const teamRow of teams) {
          const team = byTeam.get(String(teamRow.id));
          let legacy = teamRow.roster;
          if (typeof legacy === "string") {
            try { legacy = JSON.parse(legacy); } catch { legacy = []; }
          }
          if (!Array.isArray(legacy)) continue;
          for (const entry of legacy) {
            const item = typeof entry === "string" ? { name: entry } : (entry && typeof entry === "object" ? entry : null);
            if (!item) continue;
            const name = String(item.name || item.nickname || item.player_name || "").trim();
            if (!name) continue;
            const steamId64 = String(item.steamId64 || item.steam_id64 || item.steam_id || "");
            const photo = String(item.photo || item.photo_url || item.avatar || "");
            team.players.push({
              id: item.id ?? null,
              steamId64,
              name,
              nickname: name,
              photo,
              role: String(item.role || ""),
              faceitNickname: String(item.faceitNickname || item.faceit_nickname || ""),
              faceitProfileUrl: String(item.faceitProfileUrl || item.faceit_profile_url || ""),
              faceitElo: item.faceitElo ?? item.faceit_elo ?? null,
              faceitLevel: item.faceitLevel ?? item.faceit_skill_level ?? null,
              country: String(item.country || item.country_code || "")
            });
          }
        }

        for (const player of players) {
          const team = byTeam.get(String(player.team_id));
          if (!team) continue;
          const photoMap = team.playerPhotos && typeof team.playerPhotos === "object" ? team.playerPhotos : {};
          const photo = photoMap[String(player.id)] || photoMap[String(player.steam_id64 || "")] || player.photo_url || "";
          const existing = team.players.find(p =>
            (player.steam_id64 && p.steamId64 === String(player.steam_id64)) ||
            p.name.toLocaleLowerCase() === String(player.nickname || "").toLocaleLowerCase()
          );
          const mapped = {
            id: player.id,
            steamId64: player.steam_id64 || "",
            name: player.nickname,
            nickname: player.nickname,
            photo,
            role: player.role || "",
            faceitNickname: player.faceit_nickname || "",
            faceitProfileUrl: player.faceit_profile_url || "",
            faceitElo: player.faceit_elo ?? null,
            faceitLevel: player.faceit_skill_level ?? null,
            country: player.country_code || "",
            isBanned: player.is_banned === true
          };
          if (existing) Object.assign(existing, mapped);
          else team.players.push(mapped);
        }
        const data = [...byTeam.values()];
        return json({
          ok: true,
          data,
          meta: {
            teamCount: data.length,
            playerCount: data.reduce((sum, team) => sum + team.players.length, 0),
            source: "neon",
            generatedAt: new Date().toISOString()
          }
        }, 200, cors);
      } catch (error) {
        console.error("MyHUD roster query failed", error?.message || error);
        return json({ ok: false, error: "Could not load MyHUD rosters from Neon" }, 503, cors);
      }
    }

    if (url.pathname === "/api/teams/public-profile") {
      try {
        const teamId = String(url.searchParams.get("team_id") || "");
        if (!/^\d+$/.test(teamId)) return json({ ok: false, error: "Некорректная команда." }, 400, cors);
        const rows = await sql`
          SELECT id,name,tag,points,players,reserve_players,logo,created_at,player_photos,
                 tournament_wins,profile_color,country_code,is_banned,ban_reason,is_closed,closed_at,academy_parent_id
          FROM public.teams WHERE id=${teamId}::bigint AND is_banned=false LIMIT 1
        `;
        if (!rows.length) return json({ ok: false, error: "Команда не найдена." }, 404, cors);
        return json({ ok: true, data: rows[0] }, 200, cors);
      } catch (error) {
        console.error("Public team profile query failed", error);
        return json({ ok: false, error: "Could not load team profile" }, 503, cors);
      }
    }

    if (url.pathname === "/api/teams") {
      try {
        const includeClosed = url.searchParams.get("include_closed") === "1";
        // Opt-in public archive listing; the query still excludes banned teams and exposes only public profile fields.
        return await publicDirectory(sql, request, ctx, cors, "teams", includeClosed?"all":"open", () => sql`
          SELECT id, name, tag, points, players, reserve_players, logo, created_at,
                 player_photos, tournament_wins, profile_color, country_code, is_banned, ban_reason,
                 is_closed, closed_at, academy_parent_id,
                 COALESCE(
                   NOT is_closed AND created_at >= now() - interval '7 days' AND created_at <= now()
                   AND NOT EXISTS (
                     SELECT 1 FROM public.team_matches m
                     WHERE m.match_status = 'completed' AND (
                       m.team_id = teams.id OR m.opponent_team_id = teams.id
                       OR (m.opponent_team_id IS NULL AND lower(btrim(m.opponent_name)) = lower(btrim(teams.name)))
                     )
                   ), false
                 ) AS is_new_team
          FROM public.teams
          WHERE is_banned = false
            AND (${includeClosed}::boolean = true OR is_closed = false)
          ORDER BY points DESC, id ASC
        `);
      } catch (error) {
        console.error("Teams query failed", error);
        return json({ ok: false, error: "Could not load teams" }, 503, cors);
      }
    }

    if (url.pathname === "/api/players") {
      try {
        return await publicDirectory(sql, request, ctx, cors, "players", "all", () => sql`
          SELECT p.id,p.nickname,p.photo_url,p.created_at,p.role,p.team_id,
                 p.is_banned,p.ban_reason,p.faceit_nickname,p.steam_id64,p.faceit_profile_url,p.faceit_elo,p.faceit_skill_level,
                 p.faceit_last_synced_at,p.country_code,p.real_name,p.age,p.contract_status,p.top20_history,
                 p.profile_prize_money,p.x_url,p.twitch_url,p.instagram_url,p.hltv_url,p.retired_at,
                 (p.retired_at IS NOT NULL) AS is_retired, leadership.role AS membership_role,
                 COALESCE(leadership.role='captain' AND leadership.is_reserve,false) AS is_leader_only
          FROM public.cs2_players p
          LEFT JOIN LATERAL (
            SELECT m.role,m.is_reserve FROM public.mvp_team_memberships m
            JOIN public.mvp_auth_users u ON u.id=m.user_id AND u.is_banned=false
            JOIN public.teams t ON t.id=m.team_id AND NOT t.is_closed AND NOT t.is_banned
            WHERE m.team_id=p.team_id AND m.status='active' AND
              (p.auth_user_id=m.user_id OR (p.auth_user_id IS NULL AND
                ((NULLIF(btrim(u.steam_id64),'') IS NOT NULL AND u.steam_id64=p.steam_id64) OR lower(btrim(u.username))=lower(btrim(p.nickname)))))
            ORDER BY (p.auth_user_id=m.user_id) DESC NULLS LAST,m.user_id LIMIT 1
          ) leadership ON true
          ORDER BY p.nickname ASC
          LIMIT 2000
        `);
      } catch (error) {
        console.error("Players query failed", error);
        return json({ ok: false, error: "Could not load players" }, 503, cors);
      }
    }

    // Public aggregate used for player ranking badges; raw match rows stay server-side.
    if (url.pathname === "/api/player-top-positions") {
      try {
        const rows = await sql`
          WITH active_players AS (
            SELECT id, nickname
            FROM public.cs2_players
            WHERE COALESCE(is_banned, false) = false
            ORDER BY nickname ASC
            LIMIT 2000
          ),
          aggregates AS (
            SELECT s.player_id,
                   (SUM(s.kills)::numeric/GREATEST(SUM(s.deaths),1)) AS average,
                   SUM(COALESCE(s.kills, 0)) AS kills,
                   COUNT(*)::int AS matches
            FROM public.cstt_season_player_rows s
            INNER JOIN active_players p ON p.id = s.player_id
            GROUP BY s.player_id
          )
          SELECT p.id::text AS id, p.nickname,
                 COALESCE(a.average, 0)::float8 AS average,
                 COALESCE(a.kills, 0)::int AS kills,
                 COALESCE(a.matches, 0)::int AS matches,
                 ROW_NUMBER() OVER (
                   ORDER BY COALESCE(a.average, 0) DESC,
                            COALESCE(a.kills, 0) DESC,
                            p.nickname ASC
                 )::int AS position
          FROM active_players p
          LEFT JOIN aggregates a ON a.player_id = p.id
          ORDER BY position ASC
        `;
        return json({ ok: true, data: rows }, 200, cors);
      } catch (error) {
        console.error("Player top positions query failed", error);
        return json({ ok: false, error: "Could not load player rankings" }, 503, cors);
      }
    }


    // Public read-only content endpoints. Private account and support tables are deliberately excluded.
    if (url.pathname === "/api/site-news") {
      try {
        const rail = url.searchParams.get("view")==="rail";
        return await publicDirectory(sql, request, ctx, cors, "news", rail?"rail":"all", () => sql`SELECT n.*, p.id AS current_player_id,p.nickname AS current_player_name,COALESCE(NULLIF(btrim(p.photo_url),''),NULLIF(btrim(roster.photo_url),''),'') AS current_player_photo_url
FROM (SELECT id, event_type, player_id, player_name, team_id, team_name, from_team_id, from_team_name, to_team_id, to_team_name, reason, created_at, updated_at, player_photo_url, from_team_logo, to_team_logo, team_logo, team_snapshot_id, from_team_snapshot_id, to_team_snapshot_id FROM (
 SELECT recent.*, row_number() OVER (PARTITION BY event_type IN ('player_banned','team_banned') ORDER BY created_at DESC,id DESC) AS position
 FROM (SELECT * FROM public.mvp_site_news ORDER BY created_at DESC,id DESC LIMIT 500) recent
 WHERE NOT ${rail}::boolean OR event_type IN ('player_banned','team_banned','player_released','player_transfer','player_rejoined','player_joined')
) ranked WHERE NOT ${rail}::boolean OR position<=7) n
LEFT JOIN LATERAL (
 SELECT min(p0.id) AS id FROM public.cs2_players p0
 WHERE n.player_id IS NULL AND NULLIF(btrim(n.player_name),'') IS NOT NULL AND lower(btrim(p0.nickname))=lower(btrim(n.player_name))
 HAVING count(*)=1
) matched ON TRUE
LEFT JOIN public.cs2_players p ON p.id=COALESCE(n.player_id,matched.id)
LEFT JOIN public.teams ct ON ct.id=p.team_id
LEFT JOIN LATERAL (
 SELECT ct.player_photos->>((item.ord-1)::int) AS photo_url
 FROM (SELECT btrim(name) AS name,row_number() OVER (ORDER BY ord) AS ord FROM regexp_split_to_table(COALESCE(ct.players,''),'[,;\n\r·•|]+') WITH ORDINALITY AS x(name,ord) WHERE btrim(name)<>'') item
 WHERE lower(item.name)=lower(btrim(p.nickname)) AND item.ord<=5 LIMIT 1
) roster ON TRUE
ORDER BY n.created_at DESC`);
      } catch (error) {
        console.error("Site news query failed", error);
        return json({ ok: false, error: "Could not load site news" }, 503, cors);
      }
    }

    if (url.pathname === "/api/editorial-news") {
      try {
        const rows = await sql`SELECT id, title, category, summary, body, image_url, external_url, author_name, published, created_at, updated_at FROM public.mvp_editorial_news WHERE published = true ORDER BY created_at DESC LIMIT 300`;
        return json({ ok: true, data: rows }, 200, cors);
      } catch (error) {
        console.error("Editorial news query failed", error);
        return json({ ok: false, error: "Could not load editorial news" }, 503, cors);
      }
    }

    if (url.pathname === "/api/player-team-history") {
      const nickname = String(url.searchParams.get("nickname") || "").trim();
      if (!nickname || nickname.length > 80) return json({ ok: false, error: "Некорректный ник игрока." }, 400, cors);
      try {
        const rows = await sql`
          SELECT a.snapshot_date,
                 item->>'id' AS team_id,
                 item->>'name' AS name,
                 item->>'tag' AS tag,
                 item->>'logo' AS logo,
                 item->>'players' AS players,
                 COALESCE((item->>'points')::numeric,0) AS points,
                 COALESCE((item->>'tournament_wins')::integer,0) AS tournament_wins
          FROM public.mvp_daily_archives a
          CROSS JOIN LATERAL jsonb_array_elements(
            CASE WHEN jsonb_typeof(a.snapshot->'teams')='array' THEN a.snapshot->'teams' ELSE '[]'::jsonb END
          ) AS item
          WHERE EXISTS (
            SELECT 1
            FROM regexp_split_to_table(COALESCE(item->>'players',''), '[,;|·•' || chr(10) || chr(13) || ']+' ) AS member
            WHERE lower(trim(member)) = lower(${nickname})
          )
          ORDER BY a.snapshot_date DESC
          LIMIT 1500
        `;
        return json({ ok: true, data: rows }, 200, cors);
      } catch (error) {
        console.error("Player team archive query failed", error);
        return json({ ok: false, error: "Не удалось загрузить историю команд игрока." }, 503, cors);
      }
    }

    if (url.pathname === "/api/team-history") {
      const teamId = String(url.searchParams.get("team_id") || "");
      if (!/^\d+$/.test(teamId)) return json({ ok: false, error: "Некорректная команда." }, 400, cors);
      try {
        const rows = await sql`
          SELECT a.snapshot_date,
                 item->>'name' AS name,
                 item->>'tag' AS tag,
                 item->>'players' AS players,
                 item->'player_photos' AS player_photos,
                 item->>'logo' AS logo,
                 COALESCE((item->>'points')::numeric,0) AS points,
                 COALESCE((item->>'tournament_wins')::integer,0) AS tournament_wins
          FROM public.mvp_daily_archives a
          CROSS JOIN LATERAL jsonb_array_elements(
            CASE WHEN jsonb_typeof(a.snapshot->'teams')='array' THEN a.snapshot->'teams' ELSE '[]'::jsonb END
          ) AS item
          WHERE item->>'id' = ${teamId}
          ORDER BY a.snapshot_date DESC
          LIMIT 1500
        `;
        return json({ ok: true, data: rows }, 200, cors);
      } catch (error) {
        console.error("Team historical snapshots query failed", error);
        return json({ ok: false, error: "Не удалось загрузить историю команды." }, 503, cors);
      }
    }

    if (url.pathname === "/api/team-matches") {
      try {
        const teamId = url.searchParams.get("team_id");
        const rows = teamId
          ? await sql`SELECT * FROM public.team_matches WHERE team_id = ${teamId}::bigint OR opponent_team_id = ${teamId}::bigint ORDER BY played_at DESC LIMIT 500`
          : await sql`SELECT * FROM public.team_matches ORDER BY played_at DESC LIMIT 1000`;
        return json({ ok: true, data: rows }, 200, cors);
      } catch (error) {
        console.error("Team matches query failed", error);
        return json({ ok: false, error: "Could not load team matches" }, 503, cors);
      }
    }

    if (url.pathname === "/api/tournament-organizers") {
      try {
        const user = await getSessionUser(sql, request);
        const rows = await sql`SELECT o.id, o.name, o.slug, o.logo_url, o.description, o.is_active, o.sort_order, o.created_at, o.updated_at,
          CASE WHEN ${user?.id || null}::uuid IS NOT NULL THEN EXISTS (SELECT 1 FROM public.mvp_tournament_organizer_owners own WHERE own.organizer_id=o.id AND own.user_id=${user?.id || null}::uuid) ELSE FALSE END AS is_owner
          FROM public.mvp_tournament_organizers o WHERE o.is_active = true ORDER BY o.sort_order ASC, o.name ASC LIMIT 100`;
        return json({ ok: true, data: rows }, 200, cors);
      } catch (error) {
        console.error("Tournament organizers query failed", error);
        return json({ ok: false, error: "Could not load tournament organizers" }, 503, cors);
      }
    }

    if (url.pathname === "/api/tournaments") {
      try {
        const organizerId = url.searchParams.get("organizer_id");
        let rows;
        try {
          rows = organizerId && /^\d+$/.test(organizerId)
            ? await sql`SELECT id, name, best_of, status, is_active, bracket_data, created_at, updated_at, organizer_id, prize_pool, prize_currency, team_count, description, start_date, end_date, event_status, allow_captain_registration FROM public.mvp_tournaments WHERE organizer_id = ${organizerId}::bigint ORDER BY CASE WHEN event_status = 'completed' THEN 1 ELSE 0 END, start_date ASC NULLS LAST, updated_at DESC LIMIT 500`
            : await sql`SELECT id, name, best_of, status, is_active, bracket_data, created_at, updated_at, organizer_id, prize_pool, prize_currency, team_count, description, start_date, end_date, event_status, allow_captain_registration FROM public.mvp_tournaments ORDER BY updated_at DESC LIMIT 500`;
        } catch (optionalColumnError) {
          // Backward compatibility if the optional captain-registration migration is not installed.
          rows = organizerId && /^\d+$/.test(organizerId)
            ? await sql`SELECT id, name, best_of, status, is_active, bracket_data, created_at, updated_at, organizer_id, prize_pool, prize_currency, team_count, description, start_date, end_date, event_status, FALSE AS allow_captain_registration FROM public.mvp_tournaments WHERE organizer_id = ${organizerId}::bigint ORDER BY CASE WHEN event_status = 'completed' THEN 1 ELSE 0 END, start_date ASC NULLS LAST, updated_at DESC LIMIT 500`
            : await sql`SELECT id, name, best_of, status, is_active, bracket_data, created_at, updated_at, organizer_id, prize_pool, prize_currency, team_count, description, start_date, end_date, event_status, FALSE AS allow_captain_registration FROM public.mvp_tournaments ORDER BY updated_at DESC LIMIT 500`;
        }
        return json({ ok: true, data: rows }, 200, cors);
      } catch (error) {
        console.error("Tournaments query failed", error);
        return json({ ok: false, error: "Could not load tournaments" }, 503, cors);
      }
    }

    if (url.pathname === "/api/season-state") {
      try {
        const rows = await sql`SELECT active_year, updated_at FROM public.mvp_season_state WHERE id = 1 LIMIT 1`;
        return json({ ok: true, data: rows[0] || null }, 200, cors);
      } catch (error) {
        console.error("Season state query failed", error);
        return json({ ok: false, error: "Could not load season state" }, 503, cors);
      }
    }

    if (url.pathname === "/api/season-archives") {
      try {
        const rows = await sql`SELECT season_year, created_at, note FROM public.mvp_season_archives ORDER BY season_year ASC LIMIT 100`;
        return json({ ok: true, data: rows }, 200, cors);
      } catch (error) {
        console.error("Season archives query failed", error);
        return json({ ok: false, error: "Could not load season archives" }, 503, cors);
      }
    }

    if (url.pathname === "/api/season-archive") {
      const year = Number(url.searchParams.get("year"));
      if (!Number.isInteger(year) || year < 2000 || year > 2200) {
        return json({ ok: false, error: "A valid year is required" }, 400, cors);
      }
      try {
        const cached=await archiveRead(sql,env.MVP_ASSETS,"season",String(year),cors);
        if(cached)return cached;
        const rows = await sql`SELECT snapshot FROM public.mvp_season_archives WHERE season_year = ${year} LIMIT 1`;
        return json({ ok: true, data: rows[0] || null }, 200, cors);
      } catch (error) {
        console.error("Season archive query failed", error);
        return json({ ok: false, error: "Could not load season archive" }, 503, cors);
      }
    }

    if (url.pathname === "/api/daily-archive-dates") {
      try {
        const rows = await sql`SELECT snapshot_date FROM public.mvp_daily_archives ORDER BY snapshot_date ASC LIMIT 5000`;
        return json({ ok: true, data: rows }, 200, cors);
      } catch (error) {
        console.error("Daily archive dates query failed", error);
        return json({ ok: false, error: "Could not load daily archive dates" }, 503, cors);
      }
    }

    if (url.pathname === "/api/daily-archive") {
      const date = url.searchParams.get("date");
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return json({ ok: false, error: "A valid date is required" }, 400, cors);
      }
      try {
        const cached=await archiveRead(sql,env.MVP_ASSETS,"day",date,cors);
        if(cached)return cached;
        // Daily snapshots may contain multi-megabyte base64 photos repeated in site_news.
        // Keep the historical news text, but omit duplicated image payloads from this endpoint
        // so the response stays below Cloudflare's response-size limits.
        const rows = await sql`SELECT
          CASE
            WHEN snapshot ? 'site_news' AND jsonb_typeof(snapshot->'site_news') = 'array'
            THEN jsonb_set(
              snapshot,
              '{site_news}',
              COALESCE((
                SELECT jsonb_agg(item - 'player_photo_url' - 'team_logo' - 'from_team_logo' - 'to_team_logo')
                FROM jsonb_array_elements(snapshot->'site_news') AS item
              ), '[]'::jsonb)
            )
            ELSE snapshot
          END AS snapshot
          FROM public.mvp_daily_archives
          WHERE snapshot_date = ${date}::date
          LIMIT 1`;
        return json({ ok: true, data: rows[0] || null }, 200, cors);
      } catch (error) {
        console.error("Daily archive query failed", error);
        return json({ ok: false, error: "Could not load daily archive" }, 503, cors);
      }
    }

    if (url.pathname === "/api/site-brand") {
      try {
        const rows = await sql`SELECT setting_key, setting_value FROM public.mvp_site_settings WHERE setting_key IN ('site_logo_url', 'site_background_url', 'player_profile_background_url', 'site_ad_left_url', 'site_ad_right_url', 'site_ad_left_target', 'site_ad_right_target', 'site_ad_top_url', 'site_ad_top_target', 'site_ad_sides_enabled', 'site_ad_top_enabled', 'site_holiday_theme_enabled', 'site_esports_theme_enabled', 'homepage_config')`;
        return json({ ok: true, data: rows }, 200, cors);
      } catch (error) {
        console.error("Site brand query failed", error);
        return json({ ok: false, error: "Could not load site branding" }, 503, cors);
      }
    }

    if (url.pathname === "/api/trophy-catalog") {
      try {
        const rows = await sql`SELECT id, name, description, image_url, is_featured, is_mvp, created_at FROM public.mvp_trophy_catalog ORDER BY created_at DESC LIMIT 100`;
        return json({ ok: true, data: rows }, 200, cors);
      } catch (error) {
        console.error("Trophy catalog query failed", error);
        return json({ ok: false, error: "Could not load trophy catalog" }, 503, cors);
      }
    }

    if (url.pathname === "/api/mvp-top-kd") {
      try {
        const rows = await sql`
          WITH all_stats AS (
            SELECT player_id, COALESCE(kills,0)::bigint AS kills, COALESCE(deaths,0)::bigint AS deaths FROM public.cstt_season_player_rows





          ), totals AS (
            SELECT player_id, SUM(kills)::bigint AS kills, SUM(deaths)::bigint AS deaths, COUNT(*)::int AS matches
            FROM all_stats GROUP BY player_id
          )
          SELECT p.id::text AS id,p.nickname,p.photo_url,t.kills,t.deaths,
            CASE WHEN t.deaths>0 THEN t.kills::float8/t.deaths::float8 ELSE t.kills::float8 END AS kd,
            t.matches
          FROM totals t JOIN public.cs2_players p ON p.id=t.player_id
          WHERE COALESCE(p.is_banned,false)=false
          ORDER BY kd DESC,t.kills DESC,p.nickname ASC
          LIMIT 10
        `;
        return json({ok:true,data:rows},200,cors);
      } catch(error) {
        console.error("All-time MVP K/D ranking failed",error);
        return json({ok:false,error:"Could not load all-time K/D ranking"},503,cors);
      }
    }

    if (url.pathname === "/api/tournament-results") {
      const tournamentId = url.searchParams.get("tournament_id");
      const tournamentName = String(url.searchParams.get("tournament_name") || "").trim().slice(0,160);
      if (!tournamentId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(tournamentId)) {
        return json({ ok: false, error: "A valid tournament_id is required" }, 400, cors);
      }
      try {
        let tournaments = await sql`SELECT id, name, best_of, bracket_data, organizer_id, prize_pool, prize_currency, team_count, description, start_date, end_date, event_status FROM public.mvp_tournaments WHERE id::text = ${tournamentId} LIMIT 1`;
        // Older trophy records can retain an outdated tournament UUID. Resolve them by
        // their stored tournament name instead of showing an empty "Tournament not found" page.
        if (!tournaments.length && tournamentName) {
          tournaments = await sql`SELECT id, name, best_of, bracket_data, organizer_id, prize_pool, prize_currency, team_count, description, start_date, end_date, event_status FROM public.mvp_tournaments WHERE lower(trim(name)) = lower(trim(${tournamentName})) OR lower(trim(COALESCE(bracket_data->'trophy'->>'name',''))) = lower(trim(${tournamentName})) ORDER BY updated_at DESC LIMIT 1`;
        }
        if (!tournaments.length) return json({ ok: false, error: "Tournament not found" }, 404, cors);
        const tournament = tournaments[0];
        const rosters = await sql`SELECT team_id, player_id, player_nickname, team_name, captured_at FROM public.mvp_tournament_team_players WHERE tournament_id = ${tournament.id}::uuid ORDER BY team_name, player_nickname`;
        const stats = await sql`
          SELECT s.player_id, COALESCE(p.nickname, 'Игрок #' || s.player_id::text) AS nickname,
                 SUM(s.kills)::int AS kills, SUM(s.deaths)::int AS deaths,
                 SUM(s.assists)::int AS assists, COUNT(DISTINCT s.match_id)::int AS maps,
                 CASE WHEN SUM(s.deaths) > 0
                      THEN ROUND(SUM(s.kills)::numeric / SUM(s.deaths), 2)
                      ELSE SUM(s.kills)::numeric END AS kd
          FROM public.match_player_stats s
          JOIN public.team_matches m ON m.id = s.match_id
          LEFT JOIN public.cs2_players p ON p.id = s.player_id
          WHERE lower(trim(m.tournament_name)) = lower(trim(${tournament.name}))
          GROUP BY s.player_id, p.nickname
          ORDER BY kd DESC, SUM(s.kills) DESC, nickname ASC
          LIMIT 200
        `;
        return json({ ok: true, data: { tournament, rosters, stats } }, 200, cors);
      } catch (error) {
        console.error("Tournament results query failed", error);
        return json({ ok: false, error: "Could not load tournament results" }, 503, cors);
      }
    }

    if (url.pathname === "/api/player-trophies") {
      const playerId = url.searchParams.get("player_id");
      if (!playerId || !/^\d+$/.test(playerId)) return json({ ok: false, error: "A valid player_id is required" }, 400, cors);
      try {
        const rows = await sql`SELECT id, player_id, team_id, place, tournament_name, awarded_at, custom_trophy_name, custom_trophy_image_url, custom_trophy_description, custom_trophy_is_featured, tournament_id FROM public.player_trophies WHERE player_id = ${playerId}::bigint ORDER BY awarded_at DESC LIMIT 300`;
        return json({ ok: true, data: rows }, 200, cors);
      } catch (error) {
        console.error("Player trophies query failed", error);
        return json({ ok: false, error: "Could not load player trophies" }, 503, cors);
      }
    }

    if (url.pathname === "/api/team-trophies") {
      const teamId = url.searchParams.get("team_id");
      if (!teamId || !/^\d+$/.test(teamId)) return json({ ok: false, error: "A valid team_id is required" }, 400, cors);
      try {
        const rows = await sql`
          SELECT id, team_id, place, tournament_name, awarded_at,
                 custom_trophy_name, custom_trophy_image_url,
                 custom_trophy_description, custom_trophy_is_featured,
                 tournament_id
          FROM (
            SELECT pt.*,
              ROW_NUMBER() OVER (
                PARTITION BY
                  COALESCE(pt.tournament_id::text, lower(trim(COALESCE(pt.tournament_name,'')))),
                  COALESCE(pt.place,0),
                  lower(trim(COALESCE(pt.custom_trophy_name,''))),
                  COALESCE(pt.custom_trophy_image_url,'')
                ORDER BY pt.awarded_at DESC NULLS LAST, pt.id DESC
              ) AS duplicate_number
            FROM public.player_trophies pt
            WHERE pt.team_id = ${teamId}::bigint
          ) deduplicated
          WHERE duplicate_number = 1
          ORDER BY awarded_at DESC NULLS LAST, id DESC
          LIMIT 100
        `;
        return json({ ok: true, data: rows }, 200, cors);
      } catch (error) {
        console.error("Team trophies query failed", error);
        return json({ ok: false, error: "Could not load team trophies" }, 503, cors);
      }
    }

    if (url.pathname === "/api/player-prize-money") {
      const playerId = url.searchParams.get("player_id");
      if (!playerId || !/^\d+$/.test(playerId)) return json({ ok: false, error: "A valid player_id is required" }, 400, cors);
      try {
        const rows = await sql`SELECT id, player_id, team_id, tournament_name, amount, currency, awarded_at FROM public.player_prize_money WHERE player_id = ${playerId}::bigint ORDER BY awarded_at DESC LIMIT 300`;
        return json({ ok: true, data: rows }, 200, cors);
      } catch (error) {
        console.error("Player prize money query failed", error);
        return json({ ok: false, error: "Could not load player prize money" }, 503, cors);
      }
    }


    if (url.pathname === "/api/team-rank-history") {
      try {
        const rows = await sql`SELECT team_id, previous_rank, current_rank, movement_delta, changed_at FROM public.mvp_team_rank_history WHERE changed_at >= now() - interval '3 days' ORDER BY changed_at DESC LIMIT 1000`;
        return json({ ok: true, data: rows }, 200, cors);
      } catch (error) {
        console.error("Team rank history query failed", error);
        return json({ ok: false, error: "Could not load team rank history" }, 503, cors);
      }
    }

    if (url.pathname === "/api/player-match-history") {
      const playerId = url.searchParams.get("player_id");
      if (!playerId || !/^\d+$/.test(playerId)) return json({ ok: false, error: "A valid player_id is required" }, 400, cors);
      try {
        const rows = await sql`
          SELECT s.id, s.match_id, s.player_id, s.team_id, s.kills, s.deaths, s.assists, s.kd, s.adr, s.kast, s.rating, s.headshots, s.opening_kills, s.multi_kills, s.cs_metrics, s.created_at,
                 CASE WHEN s.team_id IS NULL THEN NULL ELSE s.team_id = m.team_id END AS player_is_home,
                 m.team_name, m.opponent_name, m.opponent_team_id, m.team_score, m.opponent_score,
                 home_team.name AS home_team_db_name,
                 COALESCE(home_team.logo, home_archive.logo) AS home_team_db_logo,
                 away_team.name AS away_team_db_name,
                 COALESCE(away_team.logo, away_archive.logo) AS away_team_db_logo,
                 m.map_name, m.played_at, m.match_status, m.tournament_name
          FROM public.cstt_season_player_rows s
          LEFT JOIN public.team_matches m ON m.id = s.match_id
          LEFT JOIN public.teams home_team ON home_team.id = m.team_id
          LEFT JOIN public.teams away_team ON away_team.id = m.opponent_team_id
          LEFT JOIN LATERAL (
            SELECT archived_team->>'logo' AS logo
            FROM public.mvp_daily_archives archive
            CROSS JOIN LATERAL jsonb_array_elements(COALESCE(archive.snapshot->'teams', '[]'::jsonb)) AS archived_team
            WHERE lower(btrim(archived_team->>'name')) = lower(btrim(m.team_name))
              AND NULLIF(archived_team->>'logo', '') IS NOT NULL
            ORDER BY ABS(archive.snapshot_date - COALESCE(m.played_at::date, CURRENT_DATE)),
                     archive.snapshot_date DESC
            LIMIT 1
          ) home_archive ON TRUE
          LEFT JOIN LATERAL (
            SELECT archived_team->>'logo' AS logo
            FROM public.mvp_daily_archives archive
            CROSS JOIN LATERAL jsonb_array_elements(COALESCE(archive.snapshot->'teams', '[]'::jsonb)) AS archived_team
            WHERE lower(btrim(archived_team->>'name')) = lower(btrim(m.opponent_name))
              AND NULLIF(archived_team->>'logo', '') IS NOT NULL
            ORDER BY ABS(archive.snapshot_date - COALESCE(m.played_at::date, CURRENT_DATE)),
                     archive.snapshot_date DESC
            LIMIT 1
          ) away_archive ON TRUE
          WHERE s.player_id = ${playerId}::bigint
          ORDER BY m.played_at DESC NULLS LAST, s.created_at DESC
          LIMIT 500
        `;
        return json({ ok: true, data: rows }, 200, cors);
      } catch (error) {
        console.error("Player match history query failed", error);
        return json({ ok: false, error: "Could not load player match history" }, 503, cors);
      }
    }


    if (url.pathname.startsWith("/api/matches/")) {
      const matchId = url.pathname.slice("/api/matches/".length);
      if (!/^\d+$/.test(matchId)) return json({ ok: false, error: "A valid match ID is required" }, 400, cors);
      try {
        let resolvedMatchId = matchId;
        let matchRows = await sql`
          SELECT m.*,
                 home_team.name AS home_team_db_name,
                 home_team.logo AS home_team_db_logo,
                 home_team.country_code AS home_team_country_code,
                 away_team.name AS away_team_db_name,
                 away_team.logo AS away_team_db_logo,
                 away_team.country_code AS away_team_country_code
          FROM public.team_matches m
          LEFT JOIN public.teams home_team ON home_team.id = m.team_id
          LEFT JOIN public.teams away_team ON away_team.id = m.opponent_team_id
          WHERE m.id = ${resolvedMatchId}::bigint
          LIMIT 1
        `;
        // Older player-history URLs accidentally used the stats-row ID. Keep
        // those links working by resolving a stats ID to its parent match ID.
        if (!matchRows.length) {
          const statRows = await sql`
            SELECT match_id
            FROM public.match_player_stats
            WHERE id = ${matchId}::bigint
            LIMIT 1
          `;
          if (statRows.length && statRows[0].match_id != null) {
            resolvedMatchId = String(statRows[0].match_id);
            matchRows = await sql`
              SELECT m.*,
                     home_team.name AS home_team_db_name,
                     home_team.logo AS home_team_db_logo,
                     home_team.country_code AS home_team_country_code,
                     away_team.name AS away_team_db_name,
                     away_team.logo AS away_team_db_logo,
                     away_team.country_code AS away_team_country_code
              FROM public.team_matches m
              LEFT JOIN public.teams home_team ON home_team.id = m.team_id
              LEFT JOIN public.teams away_team ON away_team.id = m.opponent_team_id
              WHERE m.id = ${resolvedMatchId}::bigint
              LIMIT 1
            `;
          }
        }
        if (!matchRows.length) return json({ ok: false, error: "Match not found" }, 404, cors);
        const stats = await sql`
          SELECT s.id, s.match_id, s.team_id, s.player_id, s.kills, s.deaths,
                 s.assists, s.kd, s.adr, s.kast, s.rating, s.headshots, s.opening_kills, s.multi_kills, s.cs_metrics, p.nickname, p.photo_url
          FROM public.match_player_stats s
          LEFT JOIN public.cs2_players p ON p.id = s.player_id
          WHERE s.match_id = ${resolvedMatchId}::bigint
          ORDER BY s.team_id ASC NULLS LAST, p.nickname ASC NULLS LAST, s.id ASC
        `;
        return json({ ok: true, data: { match: matchRows[0], stats } }, 200, cors);
      } catch (error) {
        console.error("Match detail query failed", error);
        return json({ ok: false, error: "Could not load match details" }, 503, cors);
      }
    }

    if (url.pathname === "/api/player-of-week") {
      try {
        const rows = await sql`
          WITH weekly AS (
            SELECT s.player_id,
                   SUM(COALESCE(s.kills, 0))::int AS kills,
                   SUM(COALESCE(s.deaths, 0))::int AS deaths,
                   COUNT(DISTINCT m.id)::int AS maps,
                   MAX(m.played_at) AS latest_match_at,
                   CASE WHEN SUM(COALESCE(s.deaths, 0)) > 0
                     THEN ROUND(SUM(COALESCE(s.kills, 0))::numeric /
                                SUM(COALESCE(s.deaths, 0))::numeric, 2)::float8
                     ELSE SUM(COALESCE(s.kills, 0))::float8
                   END AS kd
            FROM public.cstt_season_player_rows s
            INNER JOIN public.team_matches m ON m.id = s.match_id
            WHERE m.match_status = 'completed'
              AND m.played_at >= now() - interval '7 days'
            GROUP BY s.player_id
            HAVING COUNT(DISTINCT m.id) >= 2
          )
          SELECT p.id::text AS id, p.nickname, p.photo_url, p.country_code,
                 t.name AS team_name, weekly.kills, weekly.deaths,
                 weekly.maps, weekly.kd, weekly.latest_match_at
          FROM weekly
          INNER JOIN public.cs2_players p ON p.id = weekly.player_id
          LEFT JOIN public.teams t ON t.id = p.team_id
          WHERE COALESCE(p.is_banned, false) = false
          ORDER BY weekly.kd DESC, weekly.kills DESC, weekly.maps DESC, p.nickname ASC
          LIMIT 1
        `;
        return json({ ok: true, data: rows[0] || null }, 200, cors);
      } catch (error) {
        console.error("Player of the week query failed", error);
        return json({ ok: false, error: "Could not load player of the week" }, 503, cors);
      }
    }

    if (url.pathname === "/api/matches") {
      try {
        const rows = await sql`SELECT m.id,m.team_id,m.opponent_team_id,m.team_name,m.opponent_name,m.team_score,m.opponent_score,m.map_name,m.played_at,m.match_status,m.tournament_name,m.tournament_id,m.best_of,m.ranking_team_delta,m.ranking_opponent_delta,link.key AS bracket_match_key,COALESCE((bl.setting_value::jsonb->>'allow_bots')='true' AND (COALESCE((bl.setting_value::jsonb->'bot_counts'->>0)::int,0)+COALESCE((bl.setting_value::jsonb->'bot_counts'->>1)::int,0)>0),false) AS has_bots FROM public.team_matches m LEFT JOIN public.mvp_site_settings bl ON bl.setting_key='cstt_match_lobby_v1:'||m.id::text LEFT JOIN public.mvp_tournaments t ON t.id=m.tournament_id LEFT JOIN LATERAL (SELECT key FROM jsonb_each(COALESCE(t.bracket_data->'match_links','{}'::jsonb)) WHERE value->>'match_id'=m.id::text LIMIT 1) link ON TRUE ORDER BY m.played_at ASC LIMIT 500`;
        return json({ ok: true, data: rows }, 200, cors);
      } catch (error) {
        console.error("Matches query failed", error);
        return json({ ok: false, error: "Could not load matches" }, 503, cors);
      }
    }

    if (url.pathname === "/api/tournaments") {
      try {
        const organizerId = url.searchParams.get("organizer_id");
        const rows = organizerId && /^\d+$/.test(organizerId)
          ? await sql`SELECT id, name, best_of, status, is_active, bracket_data, updated_at, organizer_id, prize_pool, prize_currency, team_count, description, start_date, end_date, event_status, allow_captain_registration FROM public.mvp_tournaments WHERE organizer_id = ${organizerId}::bigint ORDER BY CASE WHEN event_status = 'completed' THEN 1 ELSE 0 END, start_date ASC NULLS LAST, updated_at DESC LIMIT 500`
          : await sql`SELECT id, name, best_of, status, is_active, bracket_data, updated_at, organizer_id, prize_pool, prize_currency, team_count, description, start_date, end_date, event_status, allow_captain_registration FROM public.mvp_tournaments ORDER BY updated_at DESC LIMIT 500`;
        return json({ ok: true, data: rows }, 200, cors);
      } catch (error) {
        console.error("Tournaments query failed", error);
        return json({ ok: false, error: "Could not load tournaments" }, 503, cors);
      }
    }

    if (url.pathname === "/api/streams") {
      try {
        const rows = await sql`SELECT id, title, youtube_url, stream_url, platform, avatar_url, is_featured, is_live, is_active, sort_order, created_at, auto_live, stream_role, stream_country, live_viewers, live_video_id, live_probe, live_checked_at FROM public.cs2_streams WHERE is_active = true ORDER BY is_featured DESC, sort_order ASC, created_at DESC LIMIT 100`;
        return json({ ok: true, data: rows }, 200, cors);
      } catch (error) {
        console.error("Streams query failed", error);
        return json({ ok: false, error: "Could not load streams" }, 503, cors);
      }
    }

    if (url.pathname === "/api/live-streams") {
      try {
        const rows = await sql`SELECT id, title, youtube_url, stream_url, platform, avatar_url, is_featured, is_live, is_active, sort_order, created_at, auto_live, stream_role, stream_country, live_viewers, live_video_id, live_probe, live_checked_at FROM public.cs2_streams WHERE is_active = true AND is_live = true AND (NOT auto_live OR live_checked_at > now()-interval '20 minutes') ORDER BY is_featured DESC, sort_order ASC, created_at DESC LIMIT 100`;
        return json({ ok: true, data: rows }, 200, cors);
      } catch (error) {
        console.error("Live streams query failed", error);
        return json({ ok: false, error: "Could not load live streams" }, 503, cors);
      }
    }

    if (url.pathname === "/api/live-matches") {
      try {
        const matches = await sql`SELECT id, server_key, map_name, status, round_number, score_t, score_ct, started_at, updated_at, finished_at FROM public.mvp_live_matches WHERE status IN ('live','finished') ORDER BY started_at DESC LIMIT 12`;
        if (!matches.length) return json({ ok: true, data: { matches: [], players: [], events: [] } }, 200, cors);
        const ids = matches.map(row => row.id);
        const players = await sql`SELECT match_id, steam_id, player_name, team_num, kills, deaths, assists FROM public.mvp_live_players WHERE match_id = ANY(${ids}) ORDER BY kills DESC`;
        const events = await sql`SELECT match_id, event_type, round_number, payload, created_at FROM public.mvp_live_events WHERE match_id = ANY(${ids}) ORDER BY created_at DESC LIMIT 100`;
        return json({ ok: true, data: { matches, players, events } }, 200, cors);
      } catch (error) {
        console.error("Live matches query failed", error);
        return json({ ok: false, error: "Could not load live matches" }, 503, cors);
      }
    }


    if (url.pathname === "/api/player-stats") {
      try {
        const rows = await sql`
          SELECT s.player_id::text AS player_id,
                 (SUM(s.kills)::numeric/GREATEST(SUM(s.deaths),1))::float8 AS average,
                 SUM(COALESCE(s.kills, 0))::int AS kills,
                 SUM(COALESCE(s.deaths, 0))::int AS deaths,
                 SUM(COALESCE(s.assists, 0))::int AS assists,
                 CASE WHEN SUM(COALESCE(s.deaths, 0)) > 0
                   THEN ((SUM(COALESCE(s.kills, 0)) + SUM(COALESCE(s.assists, 0)) * 0.35) / SUM(COALESCE(s.deaths, 0)))::float8
                   ELSE (SUM(COALESCE(s.kills, 0)) + SUM(COALESCE(s.assists, 0)) * 0.35)::float8
                 END AS rating,
                 COUNT(*)::int AS matches,
                 ARRAY_REMOVE(ARRAY_AGG(DISTINCT s.team_id::text), NULL) AS team_ids
          FROM public.cstt_season_player_rows s
          GROUP BY s.player_id
        `;
        return json({ ok: true, data: rows }, 200, cors);
      } catch (error) {
        console.error("Player stats aggregate query failed", error);
        return json({ ok: false, error: "Could not load player statistics" }, 503, cors);
      }
    }

    return json({ ok: false, error: "Not found" }, 404, cors);
  },
};

// Keep production Worker deploys tied to the canonical main branch.

// Public personal-best boards. Keep one pending attempt and one best per user/game.
let arcadeReady;
async function arcadeApi(request,env,cors){
 const sql=getSql(env);
 const reply=(data,status=200)=>json(status===200?{ok:true,data}:{ok:false,error:data},status,{...cors,'Cache-Control':'no-store'});
 try{
  if(!arcadeReady)arcadeReady=sql`CREATE TABLE IF NOT EXISTS public.cstt_arcade (
   account text NOT NULL, game text NOT NULL, attempt text, started timestamptz NOT NULL DEFAULT now(),
   best integer, achieved timestamptz, PRIMARY KEY(account,game))`.catch(err=>{arcadeReady=null;throw err});
  await arcadeReady;
  if(request.method==='GET'){
   const rows=await sql`SELECT game,username,best FROM (
    SELECT a.game,u.username,a.best,row_number() OVER(PARTITION BY a.game ORDER BY a.best,a.achieved,a.account) AS pos
    FROM public.cstt_arcade a JOIN public.mvp_auth_users u ON u.id::text=a.account
    WHERE a.best IS NOT NULL AND u.is_banned IS NOT TRUE AND u.username IS NOT NULL
   ) ranked WHERE pos<=3 ORDER BY game,pos`;
   return reply(rows);
  }
  if(request.method!=='POST')return reply('Method not allowed',405);
  const user=await getSessionUser(sql,request);
  if(!user)return reply('Sign in required',401);
  const {game,action,attempt,score,elapsed}=await request.json().catch(()=>null)||{};
  if(!['reaction','memory'].includes(game))return reply('Invalid game',400);
  const account=String(user.id);
  if(action==='start'){
    const id=crypto.randomUUID();
    const rows=await sql`INSERT INTO public.cstt_arcade AS a(account,game,attempt)
      VALUES(${account},${game},${id}) ON CONFLICT(account,game) DO UPDATE SET
      attempt=excluded.attempt,started=now() WHERE a.started<now()-interval '1 second' RETURNING attempt`;
    return rows.length?reply({attempt:id}):reply('Try again',429);
  }
  if(action!=='finish'||typeof attempt!=='string'||attempt.length!==36||!Number.isInteger(score)||!Number.isInteger(elapsed)||
   elapsed>1800000||(game==='memory'?(score<1200||score!==elapsed):(score<90||elapsed<score*5+1700||elapsed>score*5+9500)))return reply('Invalid result',400);
  const saved=await sql`UPDATE public.cstt_arcade SET attempt=NULL,
   achieved=CASE WHEN best IS NULL OR best>${score} THEN now() ELSE achieved END,
   best=least(best,${score}::integer)
   WHERE account=${account} AND game=${game} AND attempt=${attempt}
   AND extract(epoch FROM now()-started)*1000 BETWEEN ${elapsed-150} AND ${elapsed+12000} RETURNING best`;
  return saved.length?reply(saved[0]):reply('Expired attempt',409);
 }catch(e){console.error('Arcade',e.message);return reply('Leaderboard unavailable',503)}
}
