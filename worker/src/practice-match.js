import {getSql} from "./db.js";
import {getSessionUser} from "./auth.js";
import {handleServerAgent} from "./server-agent.js";

const PRACTICE_CURRENT="cstt_practice_current_v1";
const PRACTICE_SESSION="cstt_practice_session_v1:";
const PRACTICE_HEART="cstt_server_heartbeat_v1";
const PRACTICE_TOKEN="cstt_server_token_v1";
const PRACTICE_MAPS=["de_mirage","de_dust2","de_ancient","de_anubis","de_nuke","de_inferno","de_overpass","de_train","de_vertigo","de_cache"];
const practiceReply=(data,status,cors)=>new Response(JSON.stringify(data),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store",...cors}});
function practiceParse(value){try{return JSON.parse(value||"null")}catch{return null}}
function practiceId(id){return /^99\d{13}$/.test(String(id||""))}
async function practiceCurrent(sql){
 const rows=await sql`SELECT setting_key,setting_value,updated_at FROM public.mvp_site_settings WHERE setting_key IN (${PRACTICE_CURRENT},${PRACTICE_HEART},${PRACTICE_TOKEN})`;
 const row=rows.find(x=>x.setting_key===PRACTICE_CURRENT),h=rows.find(x=>x.setting_key===PRACTICE_HEART),t=rows.find(x=>x.setting_key===PRACTICE_TOKEN);
 const heartbeat=practiceParse(h?.setting_value);
 return {raw:row?.setting_value||null,session:practiceParse(row?.setting_value),heartbeat:heartbeat?{...heartbeat,online:!!t?.setting_value&&new Date(h.updated_at)>=new Date(t.updated_at)&&Date.now()-new Date(h.updated_at).getTime()<60000}:null};
}
function practicePublic(data){
 const s=data.session;const h=data.heartbeat;
 return {practice:s?{...s,owner:undefined,server_state:h?.online&&h.match_id===s.id?h.state:null,expired:s.status==="scheduled"&&Date.now()>Date.parse(s.expires_at)&&h?.match_id!==s.id}:null,heartbeat:h?{online:h.online,state:h.state,match_id:h.match_id,bot_support:h.bot_support===true,local_port:h.local_port??null,local_join_enabled:h.local_join_enabled===true,local_join_status:h.local_join_status??null}:null,pool:PRACTICE_MAPS};
}
export async function handlePracticeRequest(req,env,cors){
 const path=new URL(req.url).pathname;
 if(!["/api/practice-match","/api/server-agent/poll","/api/myhud/results"].includes(path))return null;
 if(path!=="/api/practice-match"&&req.method!=="POST")return null;
 const fail=(error,status=400)=>practiceReply({ok:false,error},status,cors);
 const ok=data=>practiceReply({ok:true,data},200,cors);
 try{
 const sql=getSql(env);
 if(path==="/api/server-agent/poll"){
   // The existing agent endpoint validates the pairing key, takes the lease and prioritizes authorized official matches.
   const copy=req.clone(),original=await handleServerAgent(req,env,cors);
   if(!original||!original.ok)return original;
   const body=await original.json(),p=await copy.json(),d=body.data;
   const cur=await practiceCurrent(sql),s=cur.session;
   if(s&&String(p.match_id||"")===s.id){
     d.active={id:s.id,match_status:s.status,played_at:s.started_at,practice:true};
   }else if(!p.match_id&&p.state==="idle"&&!d.next&&s?.status==="scheduled"&&Date.now()<=Date.parse(s.expires_at)&&(!s.bot_counts?.some(n=>n>0)||p.bot_support===true)){
     d.next={id:s.id,team_name:s.team_name,opponent_name:s.opponent_name,played_at:s.started_at,map:s.series[0],series:s.series,best_of:s.best_of,organizer_name:"CSTT Practice",tournament_name:"Practice Match",practice:true,veto_configured:true,auto_join_local:s.auto_join_local===true,bot_counts:s.bot_counts||[0,0],bot_difficulty:s.bot_difficulty??1};
   }
   return practiceReply(body,original.status,cors);
 }
 if(path==="/api/myhud/results"){
   const copy=req.clone(),raw=await copy.text();if(raw.length>12000)return null;
   let p;try{p=JSON.parse(raw)}catch{return null}
   const linked=String(p?.csttMatchId||"");
   if(linked&&!practiceId(linked))return null;
   const user=await getSessionUser(sql,req);if(!user)return null;
   const end=Date.parse(p?.endedAt||"");const when=Number.isFinite(end)&&end>0&&end<Date.now()+300000?new Date(end).toISOString():new Date().toISOString();
   let rows=[];
   if(practiceId(linked))rows=await sql`SELECT setting_key FROM public.mvp_site_settings WHERE setting_key=${PRACTICE_SESSION+linked}`;
   else if(!linked)rows=await sql`SELECT setting_key FROM public.mvp_site_settings WHERE setting_key LIKE 'cstt_practice_session_v1:%' AND setting_value::jsonb->>'owner'=${String(user.id)} AND (setting_value::jsonb->>'started_at')::timestamptz<=${when}::timestamptz AND ${when}::timestamptz<=COALESCE((setting_value::jsonb->>'ended_at')::timestamptz,now())+interval '10 minutes' LIMIT 1`;
   if(rows.length)return practiceReply({ok:true,practice:true,submission:{status:"practice",id:null},note:"Practice results are not published."},202,cors);
   if(practiceId(linked))return fail("Тренировочный матч не найден.",409);
   return null;
 }
 const user=await getSessionUser(sql,req);if(user?.role!=="admin")return fail("Только администратор.",403);
 const cur=await practiceCurrent(sql);
 if(req.method==="GET")return ok(practicePublic(cur));
 if(req.method!=="POST")return fail("Method not allowed",405);
 const raw=await req.text();if(raw.length>3000)return fail("Слишком большой запрос.",413);
 const p=JSON.parse(raw);
 if(p.action==="start"){
   if(cur.session?.status==="scheduled")return fail("Сначала заверши предыдущую тренировку.",409);
   if(!cur.heartbeat?.online||cur.heartbeat.state!=="idle"||cur.heartbeat.match_id)return fail("Подключи свободный Server Manager.",409);
   const bo=Number(p.best_of),series=p.series;
   if(![1,3,5].includes(bo)||!Array.isArray(series)||series.length!==bo||new Set(series).size!==bo||series.some(m=>!PRACTICE_MAPS.includes(m)))return fail("Выбери разные карты в соответствии с форматом.");
   const bots=p.bot_counts??[0,0],difficulty=p.bot_difficulty??1;if(!Array.isArray(bots)||bots.length!==2||bots.some(n=>!Number.isInteger(n)||n<0||n>5)||!Number.isInteger(difficulty)||difficulty<0||difficulty>3)return fail("Некорректные настройки ботов.");if(bots.some(n=>n>0)&&!cur.heartbeat.bot_support)return fail("Обнови CSTT Server Manager для поддержки ботов.",409);
   const team=String(p.team_name||"").trim().slice(0,60)||"Practice Team";
   const opponent=String(p.opponent_name||"").trim().slice(0,60)||"Training";
   if(team.toLowerCase()===opponent.toLowerCase())return fail("Названия команд должны различаться.");
   const now=new Date(),id="99"+String(now.getTime()),session={id,owner:String(user.id),status:"scheduled",auto_join_local:p.auto_join_local===true,team_name:team,opponent_name:opponent,best_of:bo,series,bot_counts:bots,bot_difficulty:difficulty,started_at:now.toISOString(),expires_at:new Date(now.getTime()+20*60000).toISOString(),ended_at:null};
   const value=JSON.stringify(session);
   const saved=await sql`WITH saved AS (
    INSERT INTO public.mvp_site_settings(setting_key,setting_value,updated_by,updated_at) VALUES(${PRACTICE_CURRENT},${value},${user.id}::uuid,now())
    ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value,updated_by=excluded.updated_by,updated_at=now()
    WHERE mvp_site_settings.setting_value=${cur.raw} AND mvp_site_settings.setting_value::jsonb->>'status'='completed' RETURNING setting_key
   ) INSERT INTO public.mvp_site_settings(setting_key,setting_value,updated_by,updated_at) SELECT ${PRACTICE_SESSION+id},${value},${user.id}::uuid,now() FROM saved RETURNING setting_key`;
   if(!saved.length)return fail("Тренировка уже изменена. Обнови данные.",409);
 }else if(p.action==="stop"){
   const s=cur.session;if(!s||s.status!=="scheduled"||String(p.id)!==s.id)return fail("Тренировка уже завершена или заменена.",409);
   const value=JSON.stringify({...s,status:"completed",ended_at:new Date().toISOString()});
   const saved=await sql`WITH saved AS (UPDATE public.mvp_site_settings SET setting_value=${value},updated_by=${user.id}::uuid,updated_at=now() WHERE setting_key=${PRACTICE_CURRENT} AND setting_value=${cur.raw} RETURNING setting_key)
     UPDATE public.mvp_site_settings SET setting_value=${value},updated_by=${user.id}::uuid,updated_at=now() WHERE setting_key=${PRACTICE_SESSION+s.id} AND EXISTS(SELECT 1 FROM saved) RETURNING setting_key`;
   if(!saved.length)return fail("Тренировка уже изменена.",409);
 }else return fail("Неизвестная операция.");
 return ok(practicePublic(await practiceCurrent(sql)));
 }catch(e){console.error("Practice match",e?.message||e);return fail("Не удалось выполнить операцию Practice Match.",503);}
}
