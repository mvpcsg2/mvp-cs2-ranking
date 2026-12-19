import { lobbyGate, vetoAllowed, lobbyBotCounts } from "./match-lobby.js";
import { getSql } from "./db.js";
import { getSessionUser } from "./auth.js";
export const VETO_PREFIX="cstt_match_veto_v1:";
export const MAP_POOL=["de_mirage","de_dust2","de_ancient","de_anubis","de_nuke","de_inferno","de_overpass","de_train","de_vertigo","de_cache"];
export function steps(bo){return (bo===1?["ban","ban","ban","ban","ban","ban"]:bo===3?["ban","ban","pick","pick","ban","ban"]:["ban","ban","pick","pick","pick","pick"]).map((action,i)=>({action,side:i%2}));}
export function advance(v,map,side){
 const turn=steps(v.bo)[v.history.length];
 if(v.status!=="open"||v.mode!=="captains"||!turn||turn.side!==side||!v.pool.includes(map)||v.history.some(x=>x.map===map))throw Error("Этот ход недоступен.");
 const history=[...v.history,{...turn,map}],series=history.filter(x=>x.action==="pick").map(x=>x.map);
 if(history.length===6){series.push(v.pool.find(m=>!history.some(x=>x.map===m)));return {...v,history,series,status:"complete"};}
 return {...v,history,series};
}
const reply=(data,status,cors)=>new Response(JSON.stringify(data),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store",...cors}});
export async function handleMatchVeto(req,env,cors){
 if(new URL(req.url).pathname!=="/api/match-veto")return null;
 const fail=(error,status=400)=>reply({ok:false,error},status,cors);
 try{
 const sql=getSql(env),id=new URL(req.url).searchParams.get("match_id")||"";
 if(!/^\d{1,15}$/.test(id))return fail("Некорректный ID матча.");
 const user=await getSessionUser(sql,req);
 const rows=await sql`SELECT m.id::text AS id,m.team_id::text AS a,m.opponent_team_id::text AS b,m.team_name,m.opponent_name,m.match_status,m.best_of,
 s.setting_value AS value,
 EXISTS(SELECT 1 FROM public.mvp_site_settings h WHERE h.setting_key='cstt_server_heartbeat_v1' AND h.updated_at>now()-interval '60 seconds' AND h.setting_value::jsonb->>'match_id'=m.id::text) AS running
 FROM public.team_matches m LEFT JOIN public.mvp_site_settings s ON s.setting_key=${VETO_PREFIX}||m.id::text WHERE m.id=${id}::bigint`;
 const m=rows[0];if(!m)return fail("Матч не найден.",404);
 const bo=Number(m.best_of||1),admin=user?.role==="admin";
 const clubs=user?await sql`SELECT team_id::text AS id FROM public.mvp_team_captains WHERE user_id=${user.id}::uuid AND team_id IN (${m.a}::bigint,${m.b}::bigint)`:[];
 const sides=clubs.map(c=>c.id===m.a?0:1);
 const v=m.value?JSON.parse(m.value):null;
 const lobby=await lobbyGate(sql,id),canPick=vetoAllowed(lobby.state);
 const editable=m.match_status==="scheduled"&&!m.running;
 const result=(state)=>reply({ok:true,data:{match:{id,teams:[m.team_name,m.opponent_name],bo,editable,canPick,allowBots:lobbyBotCounts(lobby.state).some(n=>n>0)},state,admin:!!admin,sides,turn:state?.status==="open"?steps(bo)[state.history.length]:null,pool:MAP_POOL}},200,cors);
 if(req.method==="GET")return result(v);
 if(req.method!=="POST")return fail("Method not allowed",405);
 if(!user||(!admin&&!sides.length))return fail("Только администратор или капитаны матча.",403);
 if(!editable)return fail("Матч уже начался или сервер запущен.",409);
 if(![1,3,5].includes(bo))return fail("Поддерживаются BO1, BO3, BO5.");
 const raw=await req.text();if(raw.length>3000)return fail("Слишком большой запрос.",413);
 const p=JSON.parse(raw);let next;
 if(p.action==="configure"&&admin){
 if(v?.status==="complete"||v?.history?.length)return fail("Начатый выбор карт нельзя перезаписать.",409);
 const pool=p.pool;
 if(!Array.isArray(pool)||pool.length!==7||new Set(pool).size!==7||pool.some(x=>!MAP_POOL.includes(x)))return fail("Выбери ровно 7 разных карт.");
 if(p.mode==="manual"){
 const series=p.series;
 if(!Array.isArray(series)||series.length!==bo||new Set(series).size!==bo||series.some(x=>!pool.includes(x)))return fail("Выбери карты серии в нужном порядке.");
 next={bo,pool,mode:"manual",history:[],series,status:"complete"};
 }else if(p.mode==="captains")next={bo,pool,mode:"captains",history:[],series:[],status:"open"};
 else return fail("Неизвестный режим.");
 }else if(p.action==="move"&&v){
 if(!canPick)return fail("Сначала все 10 игроков должны подтвердить готовность в лобби.",409);
 const turn=steps(bo)[v.history.length];if(!turn||(!sides.includes(turn.side)&&!(admin&&lobbyBotCounts(lobby.state).some(n=>n>0))))return fail("Сейчас ход другого капитана.",403);
 try{next=advance(v,p.map,turn.side);}catch(e){return fail(e.message,409);}
 }else return fail("Операция недоступна.",403);
 const value=JSON.stringify(next),key=VETO_PREFIX+id;
 const saved=await sql`INSERT INTO public.mvp_site_settings(setting_key,setting_value,updated_by,updated_at)
 SELECT ${key},${value},${user.id}::uuid,now() WHERE EXISTS(SELECT 1 FROM public.team_matches WHERE id=${id}::bigint AND match_status='scheduled' AND best_of=${bo}) AND (${p.action!=="move"}::boolean OR EXISTS(SELECT 1 FROM public.mvp_site_settings WHERE setting_key='cstt_match_lobby_v1:'||${id} AND setting_value=${lobby.raw}))
 ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value,updated_by=excluded.updated_by,updated_at=now()
 WHERE mvp_site_settings.setting_value=${m.value||null} RETURNING setting_key`;
 if(!saved.length)return fail("Выбор изменился. Обнови данные.",409);
 return result(next);
 }catch(e){console.error("match veto",e?.message);return fail("Не удалось выполнить выбор карт.",503);}
}
