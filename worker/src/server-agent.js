import { getSql } from "./db.js";
import { getSessionUser } from "./auth.js";
import {allReady,getRoster} from "./match-lobby.js";
const KEY="cstt_server_token_v1", HEART="cstt_server_heartbeat_v1", PREFIX="cstt_server_match_v1:";
const json=(data,status,cors)=>new Response(JSON.stringify(data),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store",...cors}});
const ok=(data,cors)=>json({ok:true,data},200,cors);
const fail=(error,status,cors)=>json({ok:false,error},status,cors);
const parse=s=>{try{return JSON.parse(s||"null")}catch{return null}};
const hash=async s=>Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(s))),x=>x.toString(16).padStart(2,"0")).join("");
const same=(a,b)=>{if(typeof a!=="string"||typeof b!=="string"||a.length!==b.length)return false;let r=0;for(let i=0;i<a.length;i++)r|=a.charCodeAt(i)^b.charCodeAt(i);return r===0};
const maps=new Set(["de_mirage","de_dust2","de_ancient","de_anubis","de_nuke","de_inferno","de_train","de_overpass","de_vertigo","de_cache"]);
const idOk=s=>/^\d{1,18}$/.test(s);
const selectedMap=m=>{const x=String(m||"").toLowerCase().trim().replace(/^de_/,"");return maps.has("de_"+x)?"de_"+x:"de_mirage"};
export async function handleServerAgent(request,env,cors){
 const path=new URL(request.url).pathname;
 if(path==="/api/fair-play/tests")return handleFairPlayTests(request,env,cors);
 if(!["/api/server-manager","/api/server-agent/poll"].includes(path))return null;
 try{
  const sql=getSql(env);
  if(path==="/api/server-manager"){
   const user=await getSessionUser(sql,request);
   if(user?.role!=="admin")return fail("Только администратор.",403,cors);
   if(request.method==="GET"){
    const rows=await sql`SELECT m.id::text AS id,m.team_name,m.opponent_name,m.played_at,m.match_status,m.tournament_name,m.best_of,
       o.name AS organizer_name, EXISTS(SELECT 1 FROM public.mvp_site_settings s WHERE s.setting_key=${PREFIX}||m.id::text AND s.setting_value='enabled') AS assigned
       FROM public.team_matches m JOIN public.mvp_tournaments t ON t.id=m.tournament_id
       LEFT JOIN public.mvp_tournament_organizers o ON o.id=t.organizer_id
       WHERE EXISTS(SELECT 1 FROM jsonb_each(COALESCE(t.bracket_data->'match_links','{}'::jsonb)) l WHERE l.value->>'match_id'=m.id::text)
       AND ((m.match_status='scheduled' AND m.played_at >= now()-interval '2 hours') OR (m.match_status='scheduled' AND EXISTS(SELECT 1 FROM public.mvp_site_settings s WHERE s.setting_key=${PREFIX}||m.id::text AND s.setting_value='enabled')))
       ORDER BY m.played_at ASC LIMIT 150`;
    const settings=await sql`SELECT setting_key,setting_value,updated_at FROM public.mvp_site_settings WHERE setting_key IN (${KEY},${HEART})`;
    const hb=settings.find(x=>x.setting_key===HEART),token=settings.find(x=>x.setting_key===KEY);
    return ok({matches:rows,paired:!!token?.setting_value,heartbeat:hb?{...parse(hb.setting_value),seen_at:hb.updated_at,online:!!token?.setting_value&&new Date(hb.updated_at)>=new Date(token.updated_at)&&Date.now()-new Date(hb.updated_at).getTime()<60000}:null},cors);
   }
   if(request.method!=="POST")return fail("Method not allowed",405,cors);
   const p=await request.json();
   if(p.action==="pair"||p.action==="revoke"){
    const token=p.action==="pair"?"cstt_"+Array.from(crypto.getRandomValues(new Uint8Array(32)),x=>x.toString(16).padStart(2,"0")).join(""):"";
    const value=token?await hash(token):"";
    await sql`INSERT INTO public.mvp_site_settings(setting_key,setting_value,updated_by,updated_at) VALUES(${KEY},${value},${user.id}::uuid,now()) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value,updated_by=excluded.updated_by,updated_at=now()`;
    return ok({token:token||null},cors);
   }
   if(p.action==="assign"){
    const id=String(p.match_id||"");if(!idOk(id)||typeof p.enabled!=="boolean")return fail("Некорректный матч.",400,cors);
    if(p.enabled){
     const rows=await sql`SELECT m.id FROM public.team_matches m JOIN public.mvp_tournaments t ON t.id=m.tournament_id
      WHERE m.id=${id}::bigint AND m.match_status='scheduled' AND m.played_at>=now()-interval '2 hours'
      AND EXISTS(SELECT 1 FROM jsonb_each(COALESCE(t.bracket_data->'match_links','{}'::jsonb)) l WHERE l.value->>'match_id'=m.id::text)`;
     if(!rows.length)return fail("Выбери запланированный матч из сетки.",400,cors);
    }
    await sql`INSERT INTO public.mvp_site_settings(setting_key,setting_value,updated_by,updated_at) VALUES(${PREFIX+id},${p.enabled?"enabled":"disabled"},${user.id}::uuid,now()) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value,updated_by=excluded.updated_by,updated_at=now()`;
    return ok({assigned:p.enabled},cors);
   }
   return fail("Неизвестная операция.",400,cors);
  }
  if(request.method!=="POST")return fail("Method not allowed",405,cors);
  const token=(request.headers.get("authorization")||"").replace(/^Bearer /i,"");
  if(!/^cstt_[a-f0-9]{64}$/.test(token))return fail("Недействительный ключ.",401,cors);
  const rows=await sql`SELECT setting_key,setting_value,updated_at FROM public.mvp_site_settings WHERE setting_key IN (${KEY},${HEART})`;
  const current=rows.find(x=>x.setting_key===KEY),hb=rows.find(x=>x.setting_key===HEART);
  const tokenHash=await hash(token);
  if(!current?.setting_value||!same(current.setting_value,tokenHash))return fail("Ключ отключён или заменён.",401,cors);
  const p=await request.json(),device=String(p.device_id||""),running=String(p.match_id||"");
  if(!/^[a-f0-9]{32}$/.test(device)||running&&!idOk(running))return fail("Некорректный агент.",400,cors);
  const last=parse(hb?.setting_value);
  if(last?.device_id&&last.device_id!==device&&last.state!=="paused"&&new Date(hb.updated_at)>=new Date(current.updated_at)&&Date.now()-new Date(hb.updated_at).getTime()<60000)return fail("Другой менеджер уже подключён.",409,cors);
  const state=["idle","starting","running","ready","stopping","error","paused"].includes(p.state)?p.state:"idle";
  const info={device_id:device,state,match_id:running||null,bot_support:p.bot_support===true,local_port:Number.isInteger(p.local_port)&&p.local_port>=1024&&p.local_port<=65535?p.local_port:null,local_join_enabled:p.local_join_enabled===true,local_join_status:["waiting","requested","failed","disabled"].includes(p.local_join_status)?p.local_join_status:null,message:String(p.message||"").slice(0,200)};
  // A stale or concurrently rotated key cannot refresh the lease.
  const leased=await sql`INSERT INTO public.mvp_site_settings(setting_key,setting_value,updated_at)
    SELECT ${HEART},${JSON.stringify(info)},now() WHERE EXISTS(SELECT 1 FROM public.mvp_site_settings WHERE setting_key=${KEY} AND setting_value=${tokenHash})
    ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value,updated_at=now()
    WHERE (mvp_site_settings.updated_at <= now()-interval '60 seconds' OR mvp_site_settings.updated_at < ${current.updated_at}::timestamptz OR (mvp_site_settings.setting_value::jsonb->>'device_id')=${device} OR (mvp_site_settings.setting_value::jsonb->>'state')='paused')
    RETURNING setting_key`;
  if(!leased.length)return fail("Менеджер уже подключён или ключ заменён.",409,cors);
  let active=null,next=null;
  if(running){
   const match=await sql`SELECT id::text AS id,match_status,played_at FROM public.team_matches WHERE id=${running}::bigint`;
   if(match.length)active=match[0];
  }else if(state==="idle"){
   const found=await sql`SELECT m.id::text AS id,m.team_id::text AS a,m.opponent_team_id::text AS b,m.team_name,m.opponent_name,m.played_at,m.map_name,m.best_of,m.tournament_name,o.name AS organizer_name,o.logo_url AS organizer_logo, v.setting_value AS veto_value,lobby.setting_value AS lobby_value
    FROM public.team_matches m JOIN public.mvp_tournaments t ON t.id=m.tournament_id
    JOIN public.mvp_site_settings s ON s.setting_key=${PREFIX}||m.id::text AND s.setting_value='enabled'
    LEFT JOIN public.mvp_tournament_organizers o ON o.id=t.organizer_id
    LEFT JOIN public.mvp_site_settings v ON v.setting_key='cstt_match_veto_v1:'||m.id::text
    JOIN public.mvp_site_settings lobby ON lobby.setting_key='cstt_match_lobby_v1:'||m.id::text AND (lobby.setting_value::jsonb->>'started'='true' OR COALESCE(lobby.setting_value::jsonb->>'auto_launch','true')='true') AND COALESCE(lobby.setting_value::jsonb->>'paused','false')='false'
    WHERE m.match_status='scheduled' AND m.played_at BETWEEN now()-interval '2 hours' AND now()+interval '15 minutes'
    AND EXISTS(SELECT 1 FROM jsonb_each(COALESCE(t.bracket_data->'match_links','{}'::jsonb)) l WHERE l.value->>'match_id'=m.id::text)
    AND v.setting_value::jsonb->>'status'='complete' AND (${p.bot_support===true}::boolean OR NOT (COALESCE(lobby.setting_value::jsonb->>'allow_bots','false')='true' AND (COALESCE((lobby.setting_value::jsonb->'bot_counts'->>0)::int,0)+COALESCE((lobby.setting_value::jsonb->'bot_counts'->>1)::int,0)>0)))
    ORDER BY m.played_at LIMIT 30`;
   for(const candidate of found){
    const {veto_value,lobby_value,a,b,...match}=candidate;
    const lobby=parse(lobby_value),veto=parse(veto_value);
    if(!a||!b||!allReady(lobby)||lobby.paused||veto?.status!=="complete")continue;
    const series=veto.series;
    if(![1,3,5].includes(Number(match.best_of))||!Array.isArray(series)||series.length!==Number(match.best_of)||new Set(series).size!==series.length||series.some(m=>!maps.has(m)))continue;
    const roster=await getRoster(sql,a,b);
    if(!lobby.lineup.every((side,i)=>side.every(uid=>roster.some(r=>r.id===uid&&r.team_id===[a,b][i]))))continue;
    if(!lobby.started&&lobby.auto_launch===false)continue;
    // Lock the exact ready lineup before delivering a launch request. Pauses,
    // map changes, cancellation and credential rotation invalidate the snapshot.
    const locked=await sql`UPDATE public.mvp_site_settings SET setting_value=${JSON.stringify({...lobby,started:true})},updated_at=now()
      WHERE setting_key=${"cstt_match_lobby_v1:"+match.id} AND setting_value=${lobby_value}
      AND EXISTS(SELECT 1 FROM public.mvp_site_settings WHERE setting_key=${KEY} AND setting_value=${tokenHash})
      AND EXISTS(SELECT 1 FROM public.mvp_site_settings WHERE setting_key=${PREFIX+match.id} AND setting_value='enabled')
      AND EXISTS(SELECT 1 FROM public.mvp_site_settings WHERE setting_key=${"cstt_match_veto_v1:"+match.id} AND setting_value=${veto_value})
      AND EXISTS(SELECT 1 FROM public.team_matches WHERE id=${match.id}::bigint AND match_status='scheduled' AND played_at BETWEEN now()-interval '2 hours' AND now()+interval '15 minutes')
      RETURNING setting_key`;
    if(!locked.length)continue;
    next={...match,map:series[0],series,veto_configured:true,bot_counts:lobby.allow_bots===true?lobby.bot_counts||[0,0]:[0,0],bot_difficulty:lobby.bot_difficulty??1};break;
   }
  }
  return ok({active,next,server_time:new Date().toISOString()},cors);
 }catch(e){console.error("CSTT Server Manager",e?.message||e);return fail("Ошибка Server Manager.",503,cors);}
}

/* Explicit synthetic events only. No player identification, no verdicts. */
const FAIR_TEST_KEY="cstt_fairplay_tests_v1";
async function handleFairPlayTests(request,env,cors){
 try{
  const sql=getSql(env);
  if(request.method==="GET"){
   const user=await getSessionUser(sql,request);
   if(user?.role!=="admin")return fail("Только администратор.",403,cors);
   const rows=await sql`SELECT setting_value FROM public.mvp_site_settings WHERE setting_key=${FAIR_TEST_KEY}`;
   const parsed=parse(rows[0]?.setting_value);
   const events=Array.isArray(parsed)?parsed.filter(e=>e?.kind==="test"&&/^[a-f0-9]{32}$/.test(e.id||"")).slice(0,30):[];
   return ok({events},cors);
  }
  if(request.method!=="POST")return fail("Method not allowed",405,cors);
  const token=(request.headers.get("authorization")||"").replace(/^Bearer /i,"");
  if(!/^cstt_[a-f0-9]{64}$/.test(token))return fail("Недействительный ключ.",401,cors);
  const tokenHash=await hash(token);
  const keys=await sql`SELECT setting_value FROM public.mvp_site_settings WHERE setting_key=${KEY}`;
  if(!same(keys[0]?.setting_value,tokenHash))return fail("Ключ отключён или заменён.",401,cors);
  if(Number(request.headers.get("content-length")||0)>512)return fail("Invalid event",400,cors);
  let p;try{const raw=await request.text();if(raw.length>512)return fail("Invalid event",400,cors);p=JSON.parse(raw)}catch{return fail("Invalid event",400,cors)}
  if(!p||p.kind!=="test"||typeof p.id!=="string"||!/^[a-f0-9]{32}$/.test(p.id)||Object.keys(p).some(k=>!["kind","id"].includes(k)))return fail("Invalid event",400,cors);
  const event={id:p.id,kind:"test",received_at:new Date().toISOString()};
  const entry=JSON.stringify([event]);
  const written=await sql`INSERT INTO public.mvp_site_settings(setting_key,setting_value,updated_at)
   SELECT ${FAIR_TEST_KEY},${entry},now() WHERE EXISTS(SELECT 1 FROM public.mvp_site_settings WHERE setting_key=${KEY} AND setting_value=${tokenHash})
   ON CONFLICT(setting_key) DO UPDATE SET
   setting_value=(SELECT jsonb_agg(x.value ORDER BY x.ordinality)::text FROM jsonb_array_elements(excluded.setting_value::jsonb||mvp_site_settings.setting_value::jsonb) WITH ORDINALITY AS x(value,ordinality) WHERE x.ordinality<=30),
   updated_at=now()
   WHERE mvp_site_settings.updated_at<=now()-interval '10 seconds'
   AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(mvp_site_settings.setting_value::jsonb) x WHERE x->>'id'=${p.id})
   RETURNING setting_key`;
  if(!written.length)return fail("Событие уже принято или требуется пауза.",409,cors);
  return ok({event},cors);
 }catch(e){console.error("Fair Play test journal",e?.message||e);return fail("Журнал временно недоступен.",503,cors)}
}
