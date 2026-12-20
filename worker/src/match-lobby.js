import { getSql } from "./db.js";
import { getSessionUser } from "./auth.js";
export const LOBBY_PREFIX="cstt_match_lobby_v1:";
const reply=(data,status,cors)=>new Response(JSON.stringify(data),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store",...cors}});
const parse=v=>{try{return JSON.parse(v||"null")}catch{return null}};
const validId=s=>/^\d{1,15}$/.test(s);
export function lobbyBotCounts(state){return state?.allow_bots===true&&Array.isArray(state.bot_counts)&&state.bot_counts.length===2&&state.bot_counts.every(n=>Number.isInteger(n)&&n>=0&&n<=5)?state.bot_counts:[0,0];}
export function allReady(state){const bots=lobbyBotCounts(state);return !!state&&state.lineup?.length===2&&state.lineup.every((a,i)=>Array.isArray(a)&&a.length+bots[i]===5&&new Set(a).size===a.length)&&new Set(state.lineup.flat()).size===state.lineup.flat().length&&state.lineup.flat().every(id=>state.ready?.includes(id));}
export function vetoAllowed(state){return allReady(state)&&!state.paused&&!state.started;}
export function selectDefaultLineup(roster,ids){return ids.map(id=>roster.filter(p=>p.team_id===id&&!p.reserve).slice(0,5).map(p=>p.id));}
export async function lobbyGate(sql,id){const rows=await sql`SELECT setting_value FROM public.mvp_site_settings WHERE setting_key=${LOBBY_PREFIX+id}`;return {raw:rows[0]?.setting_value||null,state:parse(rows[0]?.setting_value)};}
export async function getRoster(sql,a,b){
 return await sql`WITH candidates AS (
 SELECT m.user_id AS id,m.team_id,COALESCE(m.is_reserve,false) AS reserve,m.avatar_url AS avatar,0 AS priority,m.joined_at AS entered
 FROM public.mvp_team_memberships m WHERE m.status='active' AND m.team_id IN (${a}::bigint,${b}::bigint)
 UNION ALL SELECT p.auth_user_id,p.team_id,COALESCE(p.is_reserve,false),p.photo_url,1,p.created_at
 FROM public.cs2_players p WHERE p.auth_user_id IS NOT NULL AND p.retired_at IS NULL AND NOT COALESCE(p.is_banned,false) AND p.team_id IN (${a}::bigint,${b}::bigint)
 ), chosen AS (SELECT DISTINCT ON (id) * FROM candidates ORDER BY id,priority,entered,team_id)
 SELECT c.id::text AS id,c.team_id::text AS team_id,u.username AS name,c.reserve,COALESCE(NULLIF(c.avatar,''),p.photo_url,'') AS avatar,
 EXISTS(SELECT 1 FROM public.mvp_team_captains x WHERE x.user_id=c.id AND x.team_id=c.team_id) AS captain
 FROM chosen c JOIN public.mvp_auth_users u ON u.id=c.id AND NOT COALESCE(u.is_banned,false) AND u.email_verified_at IS NOT NULL
 LEFT JOIN LATERAL (SELECT photo_url FROM public.cs2_players WHERE auth_user_id=c.id AND team_id=c.team_id AND retired_at IS NULL ORDER BY id LIMIT 1) p ON true
 ORDER BY c.reserve,c.entered,c.id`;
}
export async function handleLobby(req,env,cors){
 const url=new URL(req.url);if(url.pathname!=="/api/match-lobby"&&url.pathname!=="/api/my-match-lobbies")return null;
 const fail=(error,status=400)=>reply({ok:false,error},status,cors);
 try{
 const sql=getSql(env),user=await getSessionUser(sql,req);
 if(!user)return fail("Требуется вход.",401);
 if(url.pathname==="/api/my-match-lobbies"){
 if(req.method!=="GET")return fail("Method not allowed",405);
 const rows=await sql`WITH myteams AS (
 SELECT team_id FROM public.mvp_team_memberships WHERE user_id=${user.id}::uuid AND status='active'
 UNION SELECT team_id FROM public.cs2_players WHERE auth_user_id=${user.id}::uuid AND retired_at IS NULL AND NOT COALESCE(is_banned,false)
 ) SELECT m.id::text AS id,m.team_name,m.opponent_name,m.played_at,m.best_of,s.setting_value AS lobby
 FROM public.team_matches m LEFT JOIN public.mvp_site_settings s ON s.setting_key=${LOBBY_PREFIX}||m.id::text
 WHERE m.match_status='scheduled' AND m.opponent_team_id IS NOT NULL AND m.played_at>=now()-interval '2 hours'
 AND (m.team_id IN (SELECT team_id FROM myteams) OR m.opponent_team_id IN (SELECT team_id FROM myteams))
 ORDER BY m.played_at LIMIT 50`;
 return reply({ok:true,data:rows.map(({lobby,...m})=>{const state=parse(lobby);return {...m,ready:(state?.ready?.length||0)+lobbyBotCounts(state).reduce((a,b)=>a+b,0),started:!!state?.started,checkedIn:state?.ready?.includes(user.id)||false};})},200,cors);
 }
 const id=url.searchParams.get("match_id")||"";if(!validId(id))return fail("Неверный ID матча.");
 const rows=await sql`SELECT m.id::text AS id,m.team_id::text AS a,m.opponent_team_id::text AS b,m.team_name,m.opponent_name,m.played_at,m.best_of,m.match_status,m.tournament_name,
 t.logo AS home_logo,o.logo AS away_logo,v.setting_value AS veto,s.setting_value AS lobby,
 EXISTS(SELECT 1 FROM public.mvp_site_settings h WHERE h.setting_key='cstt_server_heartbeat_v1' AND h.updated_at>now()-interval '60 seconds' AND h.setting_value::jsonb->>'match_id'=m.id::text) AS running,
 EXISTS(SELECT 1 FROM public.mvp_site_settings h JOIN public.mvp_site_settings k ON k.setting_key='cstt_server_token_v1' AND k.setting_value<>'' WHERE h.setting_key='cstt_server_heartbeat_v1' AND h.updated_at>=k.updated_at AND h.updated_at>now()-interval '60 seconds' AND h.setting_value::jsonb->>'match_id'=m.id::text AND h.setting_value::jsonb->>'state'='ready') AS server_ready,
 EXISTS(SELECT 1 FROM public.mvp_site_settings h WHERE h.setting_key='cstt_server_match_v1:'||m.id::text AND h.setting_value='enabled') AS assigned
 FROM public.team_matches m LEFT JOIN public.teams t ON t.id=m.team_id LEFT JOIN public.teams o ON o.id=m.opponent_team_id
 LEFT JOIN public.mvp_site_settings v ON v.setting_key='cstt_match_veto_v1:'||m.id::text
 LEFT JOIN public.mvp_site_settings s ON s.setting_key=${LOBBY_PREFIX}||m.id::text WHERE m.id=${id}::bigint`;
 const m=rows[0];if(!m||!m.a||!m.b)return fail("Матч не найден или нет двух команд.",404);
 const roster=await getRoster(sql,m.a,m.b),admin=user.role==="admin",member=roster.some(p=>p.id===user.id);
 if(!member&&!admin)return fail("Лобби доступно только участникам и администратору.",403);
 const stored=parse(m.lobby),state=stored||{lineup:selectDefaultLineup(roster,[m.a,m.b]),ready:[],paused:false,started:false};
 const allowed=new Set(roster.map(p=>p.id)),side=[m.a,m.b];
 // Changes to the team roster invalidate stale lineup entries until admin reselects.
 const lineupValid=state.lineup.every((ids,i)=>ids.every(uid=>roster.some(p=>p.id===uid&&p.team_id===side[i])));
 const veto=parse(m.veto),editable=m.match_status==="scheduled"&&!m.running&&!state.started;
 const response=next=>reply({ok:true,data:{match:{id,teams:[{id:m.a,name:m.team_name,logo:m.home_logo},{id:m.b,name:m.opponent_name,logo:m.away_logo}],date:m.played_at,bo:Number(m.best_of||1),event:m.tournament_name,status:m.match_status,running:m.running,serverReady:!!m.server_ready,assigned:m.assigned},roster,admin,viewer:user.id,state:next,allReady:lineupValid&&allReady(next),veto:veto?{status:veto.status,mode:veto.mode,series:veto.series||[],moves:veto.history?.length||0}:null,editable}},200,cors);
 if(req.method==="GET")return response(state);
 if(req.method!=="POST")return fail("Method not allowed",405);
 const raw=await req.text();if(raw.length>4000)return fail("Слишком большой запрос.",413);
 const p=JSON.parse(raw);let next={...state};
 if(!editable&&!(admin&&p.action==="cancel_start"&&state.started&&!m.running&&m.match_status==="scheduled"))return fail("Лобби уже запущено или матч завершён.",409);
 if(p.action==="ready"||p.action==="leave"){
 if(!lineupValid||!state.lineup.flat().includes(user.id)||state.paused)return fail("Ты не в утверждённом составе или лобби приостановлено.",403);
 if(p.action==="leave"&&veto?.history?.length)return fail("Выбор карт уже начался. Обратись к администратору.",409);
 next.ready=p.action==="ready"?[...new Set([...state.ready,user.id])]:state.ready.filter(x=>x!==user.id);
 }else if(admin&&p.action==="lineup"){
 if(veto?.history?.length)return fail("Нельзя менять состав после начала выбора карт.",409);
 if(!Array.isArray(p.lineup)||p.lineup.length!==2||p.lineup.some((a,i)=>!Array.isArray(a)||a.length>5||new Set(a).size!==a.length||a.some(id=>!allowed.has(id)||!roster.some(r=>r.id===id&&r.team_id===side[i])))||new Set(p.lineup.flat()).size!==p.lineup.flat().length)return fail("Некорректный состав.");
 next.lineup=p.lineup;next.ready=[];next.bot_counts=lobbyBotCounts(state).map((n,i)=>Math.min(n,5-p.lineup[i].length));
 }else if(admin&&p.action==="bot_settings"){
 if(veto?.history?.length)return fail("Нельзя менять ботов после начала выбора карт.",409);
 if(typeof p.enabled!=="boolean"||!Number.isInteger(p.difficulty)||p.difficulty<0||p.difficulty>3)return fail("Некорректные настройки ботов.");
 next.allow_bots=p.enabled;next.bot_difficulty=p.difficulty;next.bot_counts=p.enabled?lobbyBotCounts(state):[0,0];
 }else if(admin&&(p.action==="bot_add"||p.action==="bot_remove")){
 if(state.allow_bots!==true||veto?.history?.length)return fail("Сначала разреши ботов; после начала выбора карт состав блокируется.",409);
 if(![0,1].includes(p.side))return fail("Некорректная команда.");
 const n=lobbyBotCounts(state).slice();n[p.side]+=p.action==="bot_add"?1:-1;
 if(n[p.side]<0||n[p.side]+state.lineup[p.side].length>5)return fail("Нет свободного места.",409);
 next.bot_counts=n;
 }else if(admin&&p.action==="cancel_start"){next.started=false;next.paused=true;}
 else if(admin&&p.action==="auto_launch"){if(typeof p.enabled!=="boolean")return fail("Некорректная настройка.");next.auto_launch=p.enabled;}
 else if(admin&&p.action==="pause")next.paused=!!p.value;
 else if(admin&&p.action==="reset"){next.ready=[];next.paused=false;}
 else if(admin&&p.action==="start"){
 if(!lineupValid||!vetoAllowed(state)||veto?.status!=="complete")return fail("Нужны заполненные составы, готовность реальных игроков и утверждённые карты.",409);
 next.started=true;
 }else return fail("Операция недоступна.",403);
 const saved=await sql`INSERT INTO public.mvp_site_settings(setting_key,setting_value,updated_by,updated_at)
 SELECT ${LOBBY_PREFIX+id},${JSON.stringify(next)},${user.id}::uuid,now() WHERE EXISTS(SELECT 1 FROM public.team_matches WHERE id=${id}::bigint AND match_status='scheduled')
 ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value,updated_by=excluded.updated_by,updated_at=now()
 WHERE mvp_site_settings.setting_value=${m.lobby||null} RETURNING setting_key`;
 if(!saved.length)return fail("Лобби изменилось. Обнови данные и повтори.",409);
 return response(next);
 }catch(e){console.error("match lobby",e?.message||e);return fail("Не удалось открыть лобби.",503);}
}
