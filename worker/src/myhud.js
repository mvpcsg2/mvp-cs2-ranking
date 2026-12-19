import { saveBracketMatch } from "./bracket-matches.js";
import { getSql } from "./db.js";
import { getSessionUser } from './auth.js';

const reply = (data, status = 200, cors = {}) => new Response(JSON.stringify(data), {status, headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store',...cors}});
const canReview = u => u && (u.role === 'admin' || (u.role === 'moderator' && u.permissions?.manage_matches === true));
const clean = (v, max=100) => String(v ?? '').trim().slice(0,max);
const canBroadcast = u => u && (u.role === 'admin' || (u.role === 'moderator' && (u.permissions?.manage_streams === true || u.permissions?.manage_matches === true)));
const bounded = (v,max) => v == null || v === '' || !Number.isFinite(Number(v)) ? null : Math.max(0,Math.min(max,Math.round(Number(v))));
const streamKey = v => /^\d{1,15}$/.test(String(v ?? '')) && Number(v)>0 ? String(v) : '';
function publicSnapshot(payload) {
  const cleanData=normalize(payload);
  const {teams,...match}=cleanData;
  return {...match,teams:teams.map(({players,...team})=>({...team,players:players.map(({steamId,...p})=>p)}))};
}
function normalize(body) {
  const teams = Array.isArray(body.teams) ? body.teams.slice(0,2) : [];
  if (teams.length !== 2 || !teams.every(t => t && typeof t.name === 'string' && Number.isInteger(Number(t.score)) && Number(t.score)>=0 && Number(t.score)<=100)) throw new Error('Нужны две команды и корректный счёт');
  return {map:clean(body.map,80),bestOf:clean(body.bestOf,10),status:clean(body.status,30),mapPhase:clean(body.mapPhase,20),round:bounded(body.round,1000),timer:bounded(body.timer,3600),teams:teams.map(t=>({name:clean(t.name,80),side:['T','CT'].includes(t.side)?t.side:'',score:Number(t.score),players:(Array.isArray(t.players)?t.players:[]).slice(0,12).map(p=>({name:clean(p.name,80),steamId:clean(p.steamId,30),kills:Math.max(0,Math.min(999,Number(p.kills)||0)),deaths:Math.max(0,Math.min(999,Number(p.deaths)||0)),assists:Math.max(0,Math.min(999,Number(p.assists)||0)),money:bounded(p.money,100000),hp:bounded(p.hp,100),adr:bounded(p.adr,1000)}))}))};
}

const validSteam = v => /^7656119\d{10}$/.test(String(v||'')) ? String(v) : '';
const validId = v => /^\d{1,15}$/.test(String(v||'')) && Number(v)>0 ? String(v) : '';
const validUuid = v => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v||''));
const reviewable = row => row.status==='pending' || (row.status==='approved' && !row.payload?.import);
async function importDirectory(sql) {
  const [players,teams,links]=await Promise.all([
    sql`SELECT id::text AS id,nickname,team_id::text AS team_id,steam_id64 FROM public.cs2_players ORDER BY lower(nickname),id`,
    sql`SELECT id::text AS id,name FROM public.teams WHERE is_closed IS NOT TRUE ORDER BY lower(name),id`,
    sql`SELECT DISTINCT x.key AS steam,x.value AS player_id FROM public.mvp_myhud_result_submissions s CROSS JOIN LATERAL jsonb_each_text(COALESCE(s.payload->'import'->'links','{}'::jsonb)) x WHERE s.status='approved'`
  ]);
  const mapping=new Map(), byPlayer=new Map(), ids=new Set(players.map(p=>p.id));
  const add=(steam,id)=>{if(!validSteam(steam)||!ids.has(id))return; if(!mapping.has(steam))mapping.set(steam,new Set());mapping.get(steam).add(id);if(!byPlayer.has(id))byPlayer.set(id,new Set());byPlayer.get(id).add(steam);};
  for(const p of players)add(p.steam_id64,p.id);
  for(const l of links)add(l.steam,l.player_id);
  const automatic={};
  for(const [steam,values] of mapping){const id=[...values][0];if(values.size===1&&byPlayer.get(id).size===1)automatic[steam]=id;}
  return {players,teams,automatic,mapping,byPlayer};
}
async function importMatch(sql,user,body) {
  const fail=message=>({ok:false,error:message});
  const selections=Array.isArray(body.maps)?body.maps:[];
  const bo=Number(body.bestOf);
  if(![1,3,5].includes(bo)||!selections.length||selections.length>bo||new Set(selections.map(m=>m.id)).size!==selections.length||!selections.every(m=>validUuid(m.id)))return fail('Выбери корректные карты одной серии.');
  const ids=selections.map(m=>m.id);
  const rows=await sql`SELECT id::text AS id,payload,status,created_at FROM public.mvp_myhud_result_submissions WHERE id IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`;
  if(rows.length!==ids.length||rows.some(r=>!reviewable(r)))return fail('Одна из заявок уже обработана. Обнови очередь.');
  const directory=await importDirectory(sql), teamById=new Map(directory.teams.map(t=>[t.id,t])), playerById=new Map(directory.players.map(p=>[p.id,p]));
  const ordered=selections.map(m=>({selected:m,row:rows.find(r=>r.id===m.id)})).sort((a,b)=>new Date(a.row.payload.endedAt||a.row.created_at)-new Date(b.row.payload.endedAt||b.row.created_at));
  const home=validId(ordered[0].selected.teams?.[0]), away=validId(ordered[0].selected.teams?.[1]);
  if(!teamById.has(home)||!teamById.has(away)||home===away)return fail('Выбери две разные команды CSTT.');
  const stats=new Map(), allLinks={}, mapSeries=[], metadata={}, seenMaps=new Set();
  let homeWins=0,awayWins=0;
  for(const {selected,row} of ordered){
    const data=row.payload, teams=data.teams, chosen=selected.teams?.map(validId);
    if(!Array.isArray(teams)||teams.length!==2||!chosen||chosen.length!==2||!chosen.includes(home)||!chosen.includes(away))return fail('Во всех картах должны играть две одинаковые команды.');
    const map=clean(data.map,80);
    if(!map||seenMaps.has(map.toLowerCase()))return fail('Карты серии должны различаться.');
    seenMaps.add(map.toLowerCase());
    const rawScores=teams.map(t=>Number(t.score));
    if(rawScores.some(n=>!Number.isInteger(n)||n<0||n>99)||rawScores[0]===rawScores[1])return fail('Для публикации нужен окончательный счёт карты без ничьей.');
    const a=rawScores[chosen.indexOf(home)],b=rawScores[chosen.indexOf(away)];
    if(homeWins>bo/2||awayWins>bo/2)return fail('В серии есть лишняя карта после определения победителя.');
    if(a>b)homeWins++;else awayWins++;
    mapSeries.push({map_name:map,team_score:a,opponent_score:b,map_order:mapSeries.length+1,winner_team_id:a>b?home:away});
    const seen=new Set(), links={}, mapped=[];
    for(let ti=0;ti<2;ti++){
      const players=teams[ti].players||[], picks=selected.players?.[ti];
      if((!players.length&&!data.botsExcluded)||!Array.isArray(picks)||picks.length!==players.length)return fail('Необходимо сопоставить всех игроков обеих команд.');
      for(let pi=0;pi<players.length;pi++){
        const p=players[pi],id=validId(picks[pi]),steam=validSteam(p.steamId);
        if(!playerById.has(id)||seen.has(id))return fail('Выбери существующего и уникального игрока для каждой строки.');
        seen.add(id);
        if(steam){
          const known=directory.mapping.get(steam), inverse=directory.byPlayer.get(id);
          if((known&&(known.size!==1||!known.has(id)))||(inverse&&(inverse.size!==1||!inverse.has(steam)))||(allLinks[steam]&&allLinks[steam]!==id)||Object.entries(allLinks).some(([s,v])=>v===id&&s!==steam))return fail('Конфликт SteamID для '+p.name+'. Проверь профиль и ранее сохранённую связь.');
          links[steam]=id;allLinks[steam]=id;
        }
        let stat=stats.get(id);
        if(!stat){stat={player_id:id,team_id:chosen[ti],kills:0,deaths:0,assists:0,adrSum:0,adrRounds:0,adrMissing:false};stats.set(id,stat);}
        if(stat.team_id!==chosen[ti])return fail('Игрок не может выступать за обе команды одной серии.');
        for(const k of ['kills','deaths','assists'])stat[k]+=Math.max(0,Math.min(999,Math.round(Number(p[k])||0)));
        const rounds=a+b;
        if(p.adr!=null&&Number.isFinite(Number(p.adr))&&Number(p.adr)>=0&&Number(p.adr)<=300){stat.adrSum+=Number(p.adr)*rounds;stat.adrRounds+=rounds;}else stat.adrMissing=true;
        mapped.push({playerId:id,teamId:chosen[ti],name:p.name,steamId:steam});
      }
    }
    metadata[row.id]={links,mapped};
  }
  if(Math.max(homeWins,awayWins)!==Math.ceil(bo/2))return fail('Серия не завершена: для BO'+bo+' требуется '+Math.ceil(bo/2)+' побед(ы) на картах.');
  const finalA=bo===1?mapSeries[0].team_score:homeWins,finalB=bo===1?mapSeries[0].opponent_score:awayWins;
  const playedAt=ordered[0].row.payload.endedAt||ordered[0].row.created_at;
  const mapName=bo===1?mapSeries[0].map_name:mapSeries.map(m=>m.map_name).join(', ');
  const duplicate=await sql`SELECT id FROM public.team_matches WHERE match_status='completed' AND ((team_id=${home}::bigint AND opponent_team_id=${away}::bigint AND team_score=${finalA} AND opponent_score=${finalB}) OR (team_id=${away}::bigint AND opponent_team_id=${home}::bigint AND team_score=${finalB} AND opponent_score=${finalA})) AND abs(extract(epoch FROM (played_at-${playedAt}::timestamptz)))<43200 AND (best_of=${bo} AND (${bo}>1 OR lower(replace(map_name,'de_',''))=lower(replace(${mapName},'de_','')))) LIMIT 1`;
  if(duplicate.length)return fail('В официальных результатах уже есть похожий матч #'+duplicate[0].id+'. Проверь его; повторный импорт заблокирован.');
  const statRows=[...stats.values()].map(({adrSum,adrRounds,adrMissing,...s})=>({...s,kd:Math.round((s.deaths?s.kills/s.deaths:s.kills)*100)/100,adr:!adrMissing&&adrRounds?Math.round(adrSum/adrRounds*10)/10:null}));
  const linkedIds=new Set(ordered.map(x=>String(x.row.payload.csttMatchId||'')));
  if(linkedIds.size>1)return fail('Нельзя объединять разные матчи CSTT.');
  const linkedId=[...linkedIds][0];
  if(linkedId){
    const found=await sql`SELECT m.*,v.setting_value,t.bracket_data FROM public.team_matches m LEFT JOIN public.mvp_tournaments t ON t.id=m.tournament_id JOIN public.mvp_site_settings v ON v.setting_key='cstt_match_veto_v1:'||m.id::text WHERE m.id=${linkedId}::bigint AND m.match_status='scheduled'`;
    const target=found[0],v=target&&JSON.parse(target.setting_value);
    if(!target||v?.status!=='complete'||Number(target.best_of)!==bo||!([String(target.team_id),String(target.opponent_team_id)].includes(home)&&[String(target.team_id),String(target.opponent_team_id)].includes(away)))return fail('Команды или формат не совпадают с назначенным матчем CSTT.');
    if(mapSeries.some((x,i)=>String(x.map_name).toLowerCase().replace(/^de_/,'')!==v.series[i]?.replace(/^de_/,'')))return fail('Карты должны соответствовать утверждённому порядку CSTT.');
    if(String(target.team_id)!==home){for(const x of mapSeries){[x.team_score,x.opponent_score]=[x.opponent_score,x.team_score];}}
    const key=Object.keys(target.bracket_data?.match_links||{}).find(k=>String(target.bracket_data.match_links[k].match_id)===linkedId);
    if(key){
      const a=String(target.team_id)===home?homeWins:awayWins,b=String(target.team_id)===home?awayWins:homeWins;
      const saved=await saveBracketMatch(sql,user,{p_tournament_id:target.tournament_id,p_key:key,p_team_a_id:String(target.team_id),p_team_b_id:String(target.opponent_team_id),p_status:'completed',p_score_a:a,p_score_b:b,p_played_at:target.played_at,p_map:mapName},()=>true,{ids,statRows,metadata,mapSeries});
      return {ok:true,data:{matchId:saved.match_id}};
    }
    return fail('Связанный матч не входит в сетку. Заверши его через Match Manager; дублирование запрещено.');
  }
  // A single SQL statement is atomic, including the site's ranking trigger and all player statistics.
  const result=await sql`WITH locked AS MATERIALIZED (
    SELECT id FROM public.mvp_myhud_result_submissions WHERE id IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)) AND (status='pending' OR (status='approved' AND NOT(payload ? 'import'))) ORDER BY id FOR UPDATE
  ), created AS (
    INSERT INTO public.team_matches (team_id,opponent_team_id,team_name,opponent_name,team_score,opponent_score,map_name,played_at,created_by,match_status,best_of,map_series)
    SELECT ${home}::bigint,${away}::bigint,${teamById.get(home).name},${teamById.get(away).name},${finalA},${finalB},${mapName},${playedAt}::timestamptz,${user.id}::uuid,'completed',${bo},${JSON.stringify(mapSeries)}::jsonb
    WHERE (SELECT count(*) FROM locked)=${ids.length} RETURNING id
  ), inserted_stats AS (
    INSERT INTO public.match_player_stats (match_id,player_id,team_id,kills,deaths,assists,kd,adr)
    SELECT created.id,s.player_id,s.team_id,s.kills,s.deaths,s.assists,s.kd,s.adr FROM created CROSS JOIN jsonb_to_recordset(${JSON.stringify(statRows)}::jsonb) AS s(player_id bigint,team_id bigint,kills int,deaths int,assists int,kd numeric,adr numeric) RETURNING id
  ), reviewed AS (
    UPDATE public.mvp_myhud_result_submissions s SET status='approved',reviewed_by=${user.id}::uuid,reviewed_at=now(),payload=s.payload||jsonb_build_object('import',(${JSON.stringify(metadata)}::jsonb->s.id::text)||jsonb_build_object('matchId',created.id::text)) FROM created WHERE s.id IN (SELECT id FROM locked) RETURNING s.id
  ) SELECT created.id::text AS "matchId",(SELECT count(*)::int FROM inserted_stats) AS players,(SELECT count(*)::int FROM reviewed) AS maps FROM created`;
  return result.length?{ok:true,data:result[0]}:fail('Заявка была обработана другим администратором. Обнови очередь.');
}

export async function handleMyhudRequest(request,env,cors) {
  const path = new URL(request.url).pathname;
  if (!path.startsWith('/api/myhud/')) return null;
  // Public read-only roster snapshot is handled by index.js against Neon.
  // Let it pass before this module's session requirement; all other MyHUD routes stay authenticated.
  if (path === '/api/myhud/rosters' && request.method === 'GET') return null;
  if (!env.HYPERDRIVE?.connectionString && !env.DATABASE_URL) return reply({ok:false,error:'Database connection is not configured'},503,cors);
  if (!['GET','POST'].includes(request.method)) return reply({ok:false,error:'Method not allowed'},405,cors);
  try {
    const sql=getSql(env);
    // Only explicitly linked, recent snapshots from approved broadcasters are public.
    if(path==='/api/myhud/broadcast' && request.method==='GET'){
      const rows=await sql`SELECT DISTINCT ON (s.id) s.id AS stream_id,l.payload,l.updated_at
        FROM public.mvp_myhud_live l JOIN public.cs2_streams s ON s.id::text=l.payload->>'streamId'
        JOIN public.mvp_auth_users u ON u.id=l.user_id
        WHERE u.is_banned IS NOT TRUE AND u.email_verified_at IS NOT NULL AND (u.role='admin' OR (u.role='moderator' AND (u.permissions->>'manage_streams'='true' OR u.permissions->>'manage_matches'='true'))) AND s.is_active=true AND s.is_live=true AND l.updated_at>now()-interval '45 seconds'
        ORDER BY s.id,l.updated_at DESC LIMIT 100`;
      const data=[];
      for(const row of rows){try{data.push({streamId:String(row.stream_id),updatedAt:row.updated_at,...publicSnapshot(row.payload)});}catch(_){}}
      return reply({ok:true,data},200,cors);
    }
    const user=await getSessionUser(sql,request);
    if (!user) return reply({ok:false,error:'Требуется вход в аккаунт сайта'},401,cors);
    if (path==='/api/myhud/live' && request.method==='POST') {
      const raw=await request.text(); if(raw.length>12000)return reply({ok:false,error:'Payload too large'},413,cors);
      const body=JSON.parse(raw);
      const data=normalize(body);
      if(body.streamId!=null && body.streamId!==''){
        const id=streamKey(body.streamId);
        if(!canBroadcast(user))return reply({ok:false,error:'Только администратор или модератор трансляций может публиковать табло'},403,cors);
        if(!id)return reply({ok:false,error:'Неверный ID трансляции'},400,cors);
        if(!['live','gameover'].includes(String(body.mapPhase||'').toLowerCase()))return reply({ok:false,error:'Матч ещё не идёт'},409,cors);
        const streams=await sql`SELECT id FROM public.cs2_streams WHERE id::text=${id} AND is_active=true AND is_live=true LIMIT 1`;
        if(!streams.length)return reply({ok:false,error:'Трансляция не отмечена LIVE'},409,cors);
        data.streamId=id;
      }
      await sql`INSERT INTO public.mvp_myhud_live (user_id,payload,updated_at) VALUES (${user.id}::uuid,${JSON.stringify(data)}::jsonb,now()) ON CONFLICT (user_id) DO UPDATE SET payload=EXCLUDED.payload,updated_at=now()`;
      return reply({ok:true},200,cors);
    }
    if(path==='/api/myhud/live' && request.method==='GET') {
      const rows=await sql`SELECT user_id,payload,updated_at FROM public.mvp_myhud_live WHERE updated_at > now() - interval '45 seconds' ORDER BY updated_at DESC LIMIT 50`;
      return reply({ok:true,live:rows},200,cors);
    }
    if(path==='/api/myhud/results' && request.method==='POST') {
      const raw=await request.text();if(raw.length>12000)return reply({ok:false,error:'Payload too large'},413,cors);
      const body=JSON.parse(raw);const data=normalize(body);
      if(body.csttMatchId){
        const id=validId(body.csttMatchId);if(!id)return reply({ok:false,error:'Неверный ID CSTT'},400,cors);
        const found=await sql`SELECT m.id,m.best_of,v.setting_value,l.setting_value AS lobby_value FROM public.team_matches m JOIN public.mvp_site_settings v ON v.setting_key='cstt_match_veto_v1:'||m.id::text LEFT JOIN public.mvp_site_settings l ON l.setting_key='cstt_match_lobby_v1:'||m.id::text WHERE m.id=${id}::bigint AND m.match_status='scheduled'`;
        const veto=found[0]&&JSON.parse(found[0].setting_value),map=String(data.map).toLowerCase().replace(/^de_/,'');
        if(!veto||veto.status!=='complete'||!veto.series.some(x=>x.replace(/^de_/,'')===map))return reply({ok:false,error:'Карта не входит в утверждённую серию CSTT'},409,cors);
        data.csttMatchId=id;data.bestOf='BO'+found[0].best_of;const lobby=found[0].lobby_value?JSON.parse(found[0].lobby_value):null;if(lobby?.allow_bots===true&&lobby.bot_counts?.some(n=>n>0)){data.teams=data.teams.map(t=>({...t,players:t.players.filter(player=>validSteam(player.steamId))}));data.botsExcluded=true;}
      }
      const ended=Date.parse(body.endedAt||'');if(Number.isFinite(ended)&&ended<=Date.now()+300000&&ended>0)data.endedAt=new Date(ended).toISOString();
      if(!['gameover','over','ended'].includes(clean(body.mapPhase,20).toLowerCase()))return reply({ok:false,error:'Карта ещё не завершена'},400,cors);
      const key=clean(body.clientMatchId,128);
      if(!/^[a-zA-Z0-9:_-]{12,128}$/.test(key))return reply({ok:false,error:'Некорректный идентификатор матча'},400,cors);
      const rows=await sql`INSERT INTO public.mvp_myhud_result_submissions (user_id,client_match_id,payload) VALUES (${user.id}::uuid,${key},${JSON.stringify(data)}::jsonb) ON CONFLICT (user_id,client_match_id) DO UPDATE SET client_match_id=EXCLUDED.client_match_id RETURNING id,status,created_at`;
      return reply({ok:true,submission:rows[0]},202,cors);
    }
    if(path==='/api/myhud/results' && request.method==='GET') {
      const rows=canReview(user)?await sql`SELECT id,user_id,payload,status,created_at,reviewed_at FROM public.mvp_myhud_result_submissions ORDER BY created_at DESC LIMIT 100`:await sql`SELECT id,payload,status,created_at,reviewed_at FROM public.mvp_myhud_result_submissions WHERE user_id=${user.id}::uuid ORDER BY created_at DESC LIMIT 50`;
      return reply({ok:true,results:rows},200,cors);
    }
    if(path==='/api/myhud/imports' && request.method==='GET'){
      if(user.role!=='admin')return reply({ok:false,error:'Только администратор'},403,cors);
      const [directory,submissions]=await Promise.all([importDirectory(sql),sql`SELECT id::text AS id,payload,status,created_at,reviewed_at FROM public.mvp_myhud_result_submissions ORDER BY (status='pending' OR (status='approved' AND NOT(payload ? 'import'))) DESC,created_at DESC LIMIT 200`]);
      return reply({ok:true,data:{players:directory.players,teams:directory.teams,automatic:directory.automatic,submissions}},200,cors);
    }
    if(path==='/api/myhud/import' && request.method==='POST'){
      if(user.role!=='admin')return reply({ok:false,error:'Только администратор'},403,cors);
      const raw=await request.text();if(raw.length>16000)return reply({ok:false,error:'Payload too large'},413,cors);
      const result=await importMatch(sql,user,JSON.parse(raw));return reply(result,result.ok?200:409,cors);
    }
    if(path==='/api/myhud/review' && request.method==='POST') {
      if(!canReview(user))return reply({ok:false,error:'Недостаточно прав'},403,cors);
      const raw=await request.text();if(raw.length>2000)return reply({ok:false,error:'Payload too large'},413,cors);
      const body=JSON.parse(raw);if(!['approved','rejected'].includes(body.status)||! /^[0-9a-f-]{36}$/i.test(body.id||''))return reply({ok:false,error:'Некорректные данные'},400,cors);
      if(body.status==='approved')return reply({ok:false,error:'Открой CSTT → MyHUD Matches и сопоставь игроков перед публикацией.'},409,cors);
      const rows=await sql`UPDATE public.mvp_myhud_result_submissions SET status=${body.status},reviewed_by=${user.id}::uuid,reviewed_at=now() WHERE id=${body.id}::uuid AND status='pending' RETURNING id,status`;
      if(!rows.length)return reply({ok:false,error:'Заявка не найдена или уже рассмотрена'},409,cors);
      return reply({ok:true,submission:rows[0],note:'Подтверждение сохраняет решение; запись в официальный рейтинг выполняется отдельным этапом.'},200,cors);
    }
    return reply({ok:false,error:'Not found'},404,cors);
  } catch(error) {console.error('MyHUD API',error);return reply({ok:false,error:'Ошибка обработки запроса'},500,cors);}
}
