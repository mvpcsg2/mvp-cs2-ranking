import { verifyLinkedBracket, deleteLinkedBracketMatch } from "./bracket-matches.js";
import { getSql } from "./db.js";
import { getSessionUser } from "./auth.js";

const TABLES = {
  teams: {
    read: ["id","name","tag","points","players","reserve_players","logo","created_at","player_photos","tournament_wins","profile_color","is_banned","ban_reason","social_x_url","social_twitch_url","social_instagram_url","social_youtube_url","social_telegram_url","country_code"],
    write: ["name","tag","points","players","logo","player_photos","tournament_wins","profile_color","created_at","social_x_url","social_twitch_url","social_instagram_url","social_youtube_url","social_telegram_url","country_code"],
    permission: "manage_teams",
  },
  cs2_players: {
    read: ["id","nickname","photo_url","created_at","role","team_id","is_reserve","is_banned","ban_reason","faceit_nickname","steam_id64","faceit_profile_url","faceit_elo","faceit_skill_level","faceit_last_synced_at","country_code","real_name","age","contract_status","top20_history","profile_prize_money","x_url","twitch_url","instagram_url","hltv_url","retired_at"],
    write: ["nickname","photo_url","role","team_id","faceit_nickname","steam_id64","faceit_profile_url","faceit_elo","faceit_skill_level","faceit_last_synced_at","country_code","real_name","age","contract_status","top20_history","profile_prize_money","x_url","twitch_url","instagram_url","hltv_url"],
    permission: "manage_players",
  },
  team_matches: {
    read: ["id","team_id","opponent_team_id","opponent_name","team_score","opponent_score","map_name","played_at","match_status","tournament_name","tournament_id","created_by","ranking_team_delta","ranking_opponent_delta","best_of","map_series","veto_data"],
    write: ["team_id","opponent_team_id","opponent_name","team_score","opponent_score","map_name","played_at","match_status","tournament_name","tournament_id","created_by","best_of","map_series","veto_data"],
    permission: "manage_matches",
  },
  match_player_stats: {
    read: ["id","match_id","team_id","player_id","kills","deaths","assists","kd","created_at","adr","kast","rating","headshots","opening_kills","multi_kills","cs_metrics"],
    write: ["match_id","team_id","player_id","kills","deaths","assists","kd","created_at","adr","kast","rating","headshots","opening_kills","multi_kills"],
    permission: "manage_matches",
  },
  mvp_tournament_organizers: {
    read: ["id","name","slug","logo_url","description","is_active","sort_order","created_at","updated_at","created_by"],
    write: ["name","slug","logo_url","description","is_active","sort_order","created_at","updated_at","created_by"],
    permission: "manage_matches",
  },
  mvp_tournaments: {
    read: ["id","name","best_of","status","is_active","bracket_data","created_at","updated_at","created_by","organizer_id","prize_pool","prize_currency","team_count","description","start_date","end_date","event_status","allow_captain_registration"],
    write: ["name","best_of","status","is_active","bracket_data","created_at","updated_at","created_by","organizer_id","prize_pool","prize_currency","team_count","description","start_date","end_date","event_status","allow_captain_registration"],
    permission: "manage_matches",
  },
  cs2_streams: {
    read: ["id","auto_live","stream_role","stream_country","title","youtube_url","stream_url","platform","avatar_url","is_featured","is_live","is_active","sort_order","created_at","created_by"],
    write: ["auto_live","stream_role","stream_country","title","youtube_url","stream_url","platform","avatar_url","is_featured","is_live","is_active","sort_order","created_at","created_by"],
    permission: "manage_streams",
  },
  mvp_site_news: {
    read: ["id","event_type","player_id","player_name","player_photo_url","team_id","team_name","team_logo","team_snapshot_id","from_team_id","from_team_name","from_team_logo","from_team_snapshot_id","to_team_id","to_team_name","to_team_logo","to_team_snapshot_id","reason","created_at","updated_at"],
    write: [],
    permission: "manage_news",
  },
  mvp_site_settings: {
    read: ["setting_key","setting_value","updated_at","updated_by"],
    privateRead: true,
    write: ["setting_key","setting_value","updated_at","updated_by"],
    permission: "manage_site_settings",
  },
  mvp_trophy_catalog: {
    read: ["id","name","description","image_url","is_featured","is_mvp","created_at"],
    write: ["name","description","image_url","is_featured","is_mvp","created_at","updated_at","created_by"],
    permission: "manage_trophies",
  },
  player_trophies: {
    read: ["id","player_id","team_id","place","tournament_name","tournament_id","awarded_at","custom_trophy_name","custom_trophy_image_url","custom_trophy_description","custom_trophy_is_featured","created_by"],
    write: ["player_id","team_id","place","tournament_name","tournament_id","awarded_at","custom_trophy_name","custom_trophy_image_url","custom_trophy_description","custom_trophy_is_featured","created_by"],
    permission: "manage_trophies",
  },
  player_prize_money: {
    read: ["id","player_id","team_id","tournament_name","amount","currency","awarded_at","created_by"],
    write: ["player_id","team_id","tournament_name","amount","currency","awarded_at","created_by"],
    permission: "manage_trophies",
  },
  mvp_player_mvp_awards: {
    read: ["id","player_id","award_year","tournament_name","tournament_id","trophy_name","trophy_image_url","description","awarded_at","created_by"],
    write: ["player_id","award_year","tournament_name","tournament_id","trophy_name","trophy_image_url","description","awarded_at","created_by"],
    permission: "manage_trophies",
  },
  mvp_editorial_news: {
    read: ["id","title","category","summary","body","image_url","external_url","author_name","published","created_at","updated_at"],
    write: ["title","category","summary","body","image_url","external_url","author_id","author_name","published","created_at","updated_at"],
    permission: "manage_news",
    special: "editorial",
  },
  support_messages: {
    read: ["id","user_id","sender_id","message","created_at"],
    write: ["user_id","sender_id","message","created_at"],
    permission: "manage_support",
    special: "support",
  },
  mvp_team_points_audit: {
    read: ["id","team_name","old_points","new_points","delta","actor_type","actor_username","source","created_at"],
    write: [],
    adminReadOnly: true,
  },
  profiles: {
    read: ["id","email","username","role","permissions","created_at"],
    write: [],
    special: "profiles",
  },
};

const IDENT = /^[a-z_][a-z0-9_]*$/i;
const quoteIdent = value => {
  if (!IDENT.test(value)) throw new Error("Invalid SQL identifier");
  return '"' + value + '"';
};
const json = (data, status=200, cors={}) => new Response(JSON.stringify(data), {
  status, headers: { "content-type":"application/json; charset=utf-8", "cache-control":"no-store", ...cors },
});
const fail = (message, status=400, cors={}) => json({ ok:false, error:message }, status, cors);

function hasPermission(user, permission) {
  return Boolean(user && (user.role === "admin" || (user.role === "moderator" && user.permissions?.[permission] === true)));
}
function normalizeFilters(input) {
  if (!Array.isArray(input)) return [];
  if (input.length > 30) throw new Error("Слишком много условий запроса.");
  return input.map(item => {
    const column = String(item?.column || "");
    const op = String(item?.op || "eq").toLowerCase();
    if (!IDENT.test(column) || !["eq","neq","gt","gte","lt","lte","in","is"].includes(op)) throw new Error("Недопустимое условие запроса.");
    return { column, op, value:item.value };
  });
}
function buildWhere(filters, orFilters, params, allowed) {
  const clauses=[];
  const add=(column,op,value)=>{
    if(!allowed.includes(column)) throw new Error("Недопустимое поле фильтра: "+column);
    const ident=quoteIdent(column);
    if(op==="in"){
      if(!Array.isArray(value)||value.length>500)throw new Error("Некорректный список фильтра.");
      if(!value.length){clauses.push("FALSE");return;}
      const marks=value.map(v=>{params.push(v);return "$"+params.length;});
      clauses.push(ident+" IN ("+marks.join(",")+")");
    }else if(op==="is" && value===null){clauses.push(ident+" IS NULL");}
    else if(op==="eq" && value===null){clauses.push(ident+" IS NULL");}
    else if(op==="neq" && value===null){clauses.push(ident+" IS NOT NULL");}
    else{
      const operator={eq:"=",neq:"<>",gt:">",gte:">=",lt:"<",lte:"<="}[op];
      if(!operator)throw new Error("Недопустимый оператор фильтра.");
      params.push(value);clauses.push(ident+" "+operator+" $"+params.length);
    }
  };
  for(const filter of normalizeFilters(filters)) add(filter.column,filter.op,filter.value);
  if(Array.isArray(orFilters)&&orFilters.length){
    if(orFilters.length>10)throw new Error("Слишком много OR-условий.");
    const pieces=[];
    for(const filter of orFilters){
      const before=clauses.length;
      const temp=[];
      add(filter.column,filter.op,filter.value);
      temp.push(clauses.pop());
      if(before!==clauses.length)throw new Error("Invalid OR condition");
      pieces.push(temp[0]);
    }
    clauses.push("("+pieces.join(" OR ")+")");
  }
  return clauses.length ? " WHERE "+clauses.join(" AND ") : "";
}
function writeParameter(table,column,value,params) {
  const matchJson=table==="team_matches"&&["map_series","veto_data"].includes(column);
  if(matchJson&&!Array.isArray(value))throw new Error("Карты и veto должны быть массивами.");
  // The player-country column uses an empty string for "not specified".
  // Accept null from older profile forms without violating its NOT NULL constraint.
  const normalized=table==="cs2_players"&&column==="country_code"&&value===null?"":value;
  params.push(matchJson?JSON.stringify(normalized):normalized);
  return "$"+params.length+(matchJson?"::jsonb":"");
}
function validatePayload(payload, writable) {
  const rows=Array.isArray(payload)?payload:[payload];
  if(!rows.length||rows.length>100)throw new Error("Некорректное количество строк.");
  for(const row of rows){
    if(!row||typeof row!=="object"||Array.isArray(row))throw new Error("Некорректная запись.");
    for(const key of Object.keys(row)){
      if(!writable.includes(key))throw new Error("Запись в поле "+key+" запрещена.");
    }
  }
  const columns=[...new Set(rows.flatMap(row=>Object.keys(row)))];
  if(!columns.length)throw new Error("Нет данных для записи.");
  return {rows,columns};
}
async function replaceMatchStats(sql,body,user,cors) {
  if(!user)return fail("Требуется вход в аккаунт.",401,cors);
  if(!hasPermission(user,"manage_matches"))return fail("Недостаточно прав для изменения данных.",403,cors);
  const matchId=String(body.match_id||"");
  const rows=body.values;
  const validId=value=>/^[1-9][0-9]{0,18}$/.test(String(value||""));
  if(!validId(matchId)||!Array.isArray(rows)||rows.length<2||rows.length>10)return fail("Некорректный состав матча.",400,cors);
  const seen=new Set(),normalized=[];
  for(const row of rows){
    if(!row||!validId(row.player_id)||!validId(row.team_id)||String(row.match_id)!==matchId||seen.has(String(row.player_id)))return fail("Некорректный или повторяющийся игрок.",400,cors);
    seen.add(String(row.player_id));
    const numbers={};
    for(const key of ["kills","deaths","assists","headshots","opening_kills","multi_kills","adr","kast","rating"]){
      const value=row[key],optional=!["kills","deaths","assists"].includes(key);
      if(optional&&value==null){numbers[key]=null;continue;}
      const max={kills:999,deaths:999,assists:999,headshots:999,opening_kills:99,multi_kills:99,adr:300,kast:100,rating:5}[key];
      if(typeof value!=="number"||!Number.isFinite(value)||value<0||value>max||(!["adr","kast","rating"].includes(key)&&!Number.isInteger(value)))return fail("Некорректное значение статистики: "+key,400,cors);
      numbers[key]=value;
    }
    const kd=Math.round((numbers.deaths?numbers.kills/numbers.deaths:numbers.kills)*100)/100;
    const m=row.cs_metrics;
    if(m!=null){
      const limits={rounds:999,entries:999,trades:999,clutches:999,awp:999,utility:99999,openingDeaths:999,tRating:5,ctRating:5,swing:100};
      if(typeof m!=="object"||Array.isArray(m))return fail("Проверь показатели игрока.",400,cors);
      for(const [key,v] of Object.entries(m)){
        if(!Object.hasOwn(limits,key)||!Number.isFinite(v)||v<(key==="rounds"?1:key==="swing"?-100:0)||v>limits[key]||(!["tRating","ctRating","swing"].includes(key)&&!Number.isInteger(v)))return fail("Некорректный показатель: "+key,400,cors);
      }
      if([m.awp,m.trades,m.entries,numbers.headshots,numbers.opening_kills].some(x=>x>numbers.kills)||m.openingDeaths>numbers.deaths||(m.rounds&&[m.clutches,numbers.multi_kills,numbers.deaths].some(x=>x>m.rounds)))return fail("Проверь число раундов, убийств и смертей.",400,cors);
    }
    normalized.push({cs_metrics:m??null,player_id:String(row.player_id),team_id:String(row.team_id),...numbers,kd});
  }
  const result=await sql.query(`WITH incoming AS MATERIALIZED (
  SELECT * FROM jsonb_to_recordset($2::jsonb) AS r(player_id bigint,team_id bigint,kills integer,deaths integer,assists integer,kd numeric,adr numeric,kast numeric,rating numeric,headshots integer,opening_kills integer,multi_kills integer,cs_metrics jsonb)
), target AS MATERIALIZED (
  SELECT id,team_id,opponent_team_id FROM public.team_matches WHERE id=$1::bigint FOR UPDATE
), valid_target AS MATERIALIZED (
  SELECT t.id FROM target t
  WHERE t.team_id IS NOT NULL AND t.opponent_team_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM incoming i WHERE i.team_id NOT IN (t.team_id,t.opponent_team_id))
    AND EXISTS (SELECT 1 FROM incoming i WHERE i.team_id=t.team_id)
    AND EXISTS (SELECT 1 FROM incoming i WHERE i.team_id=t.opponent_team_id)
), keep AS MATERIALIZED (
  SELECT min(s.id) AS id,s.player_id FROM public.match_player_stats s
  JOIN valid_target t ON t.id=s.match_id JOIN incoming i ON i.player_id=s.player_id GROUP BY s.player_id
), updated AS (
  UPDATE public.match_player_stats s SET team_id=i.team_id,kills=i.kills,deaths=i.deaths,assists=i.assists,kd=i.kd,adr=i.adr,kast=i.kast,rating=i.rating,headshots=i.headshots,opening_kills=i.opening_kills,multi_kills=i.multi_kills,cs_metrics=COALESCE(i.cs_metrics,s.cs_metrics)
  FROM keep k JOIN incoming i ON i.player_id=k.player_id WHERE s.id=k.id RETURNING s.id
), removed AS (
  DELETE FROM public.match_player_stats s USING valid_target t WHERE s.match_id=t.id AND NOT EXISTS (SELECT 1 FROM keep k WHERE k.id=s.id) RETURNING s.id
), inserted AS (
  INSERT INTO public.match_player_stats (match_id,player_id,team_id,kills,deaths,assists,kd,adr,kast,rating,headshots,opening_kills,multi_kills,cs_metrics)
  SELECT t.id,i.player_id,i.team_id,i.kills,i.deaths,i.assists,i.kd,i.adr,i.kast,i.rating,i.headshots,i.opening_kills,i.multi_kills,i.cs_metrics FROM valid_target t CROSS JOIN incoming i
  WHERE NOT EXISTS (SELECT 1 FROM keep k WHERE k.player_id=i.player_id) RETURNING id
)
SELECT (SELECT count(*)::int FROM valid_target) AS valid,(SELECT count(*)::int FROM updated)+(SELECT count(*)::int FROM inserted) AS saved,(SELECT count(*)::int FROM removed) AS removed`,[matchId,JSON.stringify(normalized)]);
  if(Number(result[0]?.valid)!==1)return fail("Матч не найден или команды изменились. Обнови редактор.",409,cors);
  return json({ok:true,data:result[0]},200,cors);
}
async function resolveMatchPlayer(sql,body,user,cors) {
  if(!user)return fail("Требуется вход в аккаунт.",401,cors);
  if(!hasPermission(user,"manage_matches"))return fail("Недостаточно прав для изменения данных.",403,cors);
  const nickname=typeof body.nickname==="string"?body.nickname.trim():"";
  if(!nickname||nickname.length>50)return fail("Некорректный ник игрока.",400,cors);
  const find=()=>sql.query("SELECT id::text AS id,nickname FROM public.cs2_players WHERE lower(btrim(nickname))=lower(btrim($1::text)) LIMIT 1",[nickname]);
  let rows=await find();
  if(rows.length)return json({ok:true,data:rows[0]},200,cors);
  // Creating a new profile still requires the separate player-management permission.
  if(!hasPermission(user,"manage_players"))return fail("Игрок «"+nickname+"» не найден. Создать новый профиль может администратор или модератор с правом управления игроками.",403,cors);
  const photo=typeof body.photo_url==="string"?body.photo_url:"";
  rows=await sql.query("INSERT INTO public.cs2_players (nickname,photo_url) VALUES ($1,$2) ON CONFLICT (lower(btrim(nickname))) DO NOTHING RETURNING id::text AS id,nickname",[nickname,photo]);
  if(!rows.length)rows=await find();
  if(!rows.length)return fail("Не удалось найти или создать игрока «"+nickname+"». Повтори попытку.",409,cors);
  return json({ok:true,data:rows[0]},200,cors);
}
async function runQuery(sql, body, user, cors) {
  if(body.action==="resolve_match_player"){
    if(body.table!=="cs2_players")return fail("Недопустимая операция.",400,cors);
    return resolveMatchPlayer(sql,body,user,cors);
  }
  if(body.action==="replace_match_stats"){
    if(body.table!=="match_player_stats")return fail("Недопустимая операция.",400,cors);
    return replaceMatchStats(sql,body,user,cors);
  }
  const requestedTable=String(body.table||"");
  const config=TABLES[requestedTable];
  if(!config) return fail("Таблица не разрешена для API.",403,cors);
  const table=requestedTable==="profiles"?"mvp_auth_users":requestedTable;
  const isRead=body.action==="select";
  if(!["select","insert","update","delete","upsert"].includes(body.action))return fail("Недопустимая операция.",400,cors);

  // The audit journal must never be readable by non-admins or mutable through the generic API.
  if(config.adminReadOnly){
    if(!user)return fail("Требуется вход в аккаунт.",401,cors);
    if(user.role!=="admin" || !isRead)return fail("История очков доступна только администратору и только для чтения.",403,cors);
  }

  if(requestedTable==="profiles"){
    if(!user)return fail("Требуется вход в аккаунт.",401,cors);
    if(!hasPermission(user,"manage_support") && !(body.filters||[]).some(f=>f.column==="id"&&f.op==="eq"&&String(f.value)===String(user.id))){
      return fail("Нет доступа к профилям других пользователей.",403,cors);
    }
  }else if(config.special==="support"){
    if(!user)return fail("Требуется вход в аккаунт.",401,cors);
    if(body.action==="insert"){
      const rows=Array.isArray(body.values)?body.values:[body.values];
      if(rows.length>20||rows.some(row=>!row||String(row.sender_id)!==String(user.id)||(!hasPermission(user,"manage_support")&&String(row.user_id)!==String(user.id)))){
        return fail("Нет прав для отправки сообщения в этот чат.",403,cors);
      }
    }else if(!hasPermission(user,"manage_support") && !(body.filters||[]).some(f=>f.column==="user_id"&&f.op==="eq"&&String(f.value)===String(user.id))){
      return fail("Нет доступа к этому чату.",403,cors);
    }
  }else if(!isRead && !hasPermission(user,config.permission) && !(requestedTable==="mvp_tournaments"&&user)){
    return fail("Недостаточно прав для изменения данных.",403,cors);
  }

  if(body.action==="select"){
    if(config.privateRead && !hasPermission(user,config.permission))return fail("Недостаточно прав для чтения этих настроек.",403,cors);
    const columns=body.columns==="*"||!body.columns?config.read:body.columns;
    if(!Array.isArray(columns)||!columns.length||columns.some(c=>!config.read.includes(c)))return fail("Запрошены недоступные поля.",403,cors);
    if(requestedTable==="profiles" && !hasPermission(user,"manage_support") && columns.some(c=>!["id","email","username","role","permissions","created_at"].includes(c)))return fail("Нет доступа к полям профиля.",403,cors);
    const params=[];
    const where=buildWhere(body.filters,body.orFilters,params,config.read);
    let enforcedWhere=where;
    if(config.special==="editorial" && !hasPermission(user,"manage_news")){
      params.push(true);
      const publishedFilter = "published = $" + params.length;
      enforcedWhere = enforcedWhere ? enforcedWhere + " AND " + publishedFilter : " WHERE " + publishedFilter;
    }
    const orders=Array.isArray(body.orders)?body.orders:[];
    if(orders.length>5)return fail("Слишком много сортировок.",400,cors);
    const orderSql=orders.map(o=>{
      if(!config.read.includes(o.column))throw new Error("Недопустимое поле сортировки.");
      return quoteIdent(o.column)+(o.ascending===false?" DESC":" ASC");
    });
    const limit=Math.min(Math.max(Number(body.limit)||100,1),2000);
    const query="SELECT "+columns.map(quoteIdent).join(", ")+" FROM public."+quoteIdent(table)+enforcedWhere+(orderSql.length?" ORDER BY "+orderSql.join(", "):"")+" LIMIT "+limit;
    const rows=await sql.query(query,params);
    if(requestedTable==="support_messages"&&!hasPermission(user,"manage_support")&&rows.some(row=>String(row.user_id)!==String(user.id)))return fail("Нет доступа к этому чату.",403,cors);
    return json({ok:true,data:rows},200,cors);
  }

  if(!user)return fail("Требуется вход в аккаунт.",401,cors);
  if(config.special && !["support","editorial"].includes(config.special))return fail("Операция запрещена.",403,cors);
  if(!config.special && !hasPermission(user,config.permission) && !(requestedTable==="mvp_tournaments"&&user))return fail("Недостаточно прав для изменения данных.",403,cors);
  if(config.special==="support" && body.action!=="insert" && !hasPermission(user,"manage_support"))return fail("Изменение сообщений доступно только службе поддержки.",403,cors);
  if(body.action==="insert"||body.action==="upsert"){
    const {rows,columns}=validatePayload(body.values,config.write);
    if(requestedTable==="mvp_tournaments"&&rows.some(row=>Object.keys(row.bracket_data?.match_links||{}).length))return fail("Связи матчей создаются только через Match Manager.",403,cors);
    if(requestedTable==="mvp_tournaments"&&!hasPermission(user,config.permission)){
      if(body.action==="upsert")return fail("Для турниров компании используй обычное создание записи.",403,cors);
      const organizerIds=[...new Set(rows.map(row=>String(row.organizer_id||"")))];
      if(!organizerIds.length||organizerIds.some(id=>!/^[0-9]+$/.test(id)))return fail("Укажи турнирную компанию.",400,cors);
      const organizerMarks=organizerIds.map((_,i)=>"$"+(i+2)).join(",");
      const owned=await sql.query("SELECT organizer_id::text AS organizer_id FROM public.mvp_tournament_organizer_owners WHERE user_id=$1::uuid AND organizer_id IN ("+organizerMarks+")",[user.id,...organizerIds]);
      if(owned.length!==organizerIds.length)return fail("Создавать турниры можно только в своей компании.",403,cors);
    }
    if(body.action==="upsert"&&!Array.isArray(body.conflictColumns))return fail("Для upsert требуется ключ конфликта.",400,cors);
    const params=[];
    const valuesSql=rows.map(row=>"("+columns.map(column=>{
      return writeParameter(requestedTable,column,Object.hasOwn(row,column)?row[column]:null,params);
    }).join(", ")+")").join(", ");
    let query="INSERT INTO public."+quoteIdent(table)+" ("+columns.map(quoteIdent).join(", ")+") VALUES "+valuesSql;
    if(body.action==="upsert"){
      const conflicts=body.conflictColumns;
      if(!conflicts.length||conflicts.some(c=>!config.write.includes(c)))return fail("Недопустимый ключ upsert.",400,cors);
      const updates=columns.filter(c=>!conflicts.includes(c));
      query+=" ON CONFLICT ("+conflicts.map(quoteIdent).join(", ")+") ";
      query+=updates.length?"DO UPDATE SET "+updates.map(c=>quoteIdent(c)+" = EXCLUDED."+quoteIdent(c)).join(", "):"DO NOTHING";
    }
    const returning=body.returning==="*"?config.read:(Array.isArray(body.returning)?body.returning:config.read.filter(c=>c==="id"));
    if(returning.some(c=>!config.read.includes(c)))return fail("Недопустимые возвращаемые поля.",400,cors);
    query+=" RETURNING "+(returning.length?returning.map(quoteIdent).join(", "):"1 AS ok");
    const result=await sql.query(query,params);
    return json({ok:true,data:result},200,cors);
  }

  if(body.action==="update"||body.action==="delete"){
    const params=[];
    let where=buildWhere(body.filters,body.orFilters,params,config.read);
    if(!where)return fail("Массовое изменение без фильтра запрещено.",400,cors);
    if(requestedTable==="mvp_tournaments"&&!hasPermission(user,config.permission)){
      if(body.action==="update"&&Object.hasOwn(body.values||{},"organizer_id"))return fail("Нельзя переносить турнир в другую компанию.",403,cors);
      const affected=await sql.query("SELECT DISTINCT organizer_id::text AS organizer_id FROM public.mvp_tournaments"+where,params);
      if(!affected.length)return fail("Турнир не найден или у тебя нет прав на него.",403,cors);
      const ids=[...new Set(affected.map(row=>String(row.organizer_id||"")))];
      const organizerMarks=ids.map((_,i)=>"$"+(i+2)).join(",");
      const owned=await sql.query("SELECT organizer_id::text AS organizer_id FROM public.mvp_tournament_organizer_owners WHERE user_id=$1::uuid AND organizer_id IN ("+organizerMarks+")",[user.id,...ids]);
      if(owned.length!==ids.length)return fail("Управлять можно только турнирами своей компании.",403,cors);
    }
    // Prevent generic mutations from bypassing the atomic bracket match manager.
    if(requestedTable==="mvp_tournaments"){
      const affected=await sql.query("SELECT id,bracket_data,best_of,team_count,organizer_id FROM public.mvp_tournaments"+where,params);
      for(const row of affected){
        const links=row.bracket_data?.match_links||{};
        if(body.action==="delete"&&Object.keys(links).length)return fail("Турнир содержит связанные матчи.",409,cors);
        if(body.action==="update")verifyLinkedBracket(row,{...row,...body.values});
      }
      if(affected.length===1){params.push(JSON.stringify(affected[0].bracket_data));where+=" AND bracket_data = $"+params.length+"::jsonb";}
    }
    if(requestedTable==="team_matches"){
      const affected=await sql.query("SELECT * FROM public.team_matches"+where,params);
      for(const row of affected){
        if(!row.tournament_id)continue;
        const linked=await sql`SELECT t.id,t.bracket_data,t.best_of,t.team_count,t.status,t.event_status FROM public.mvp_tournaments t WHERE t.id=${row.tournament_id}::uuid AND EXISTS(SELECT 1 FROM jsonb_each(COALESCE(t.bracket_data->'match_links','{}'::jsonb)) l WHERE l.value->>'match_id'=${String(row.id)})`;
        if(linked.length&&body.action==="delete"){
          if(affected.length!==1||body.orFilters?.length||body.filters?.length!==1||body.filters[0].column!=="id"||body.filters[0].op!=="eq"||String(body.filters[0].value)!==String(row.id))return fail("Связанные матчи удаляются только по одному.",409,cors);
          const returning=body.returning==="*"?config.read:(Array.isArray(body.returning)?body.returning:config.read.filter(c=>c==="id"));
          if(returning.some(c=>!config.read.includes(c)))return fail("Недопустимые возвращаемые поля.",400,cors);
          try{
            const removed=await deleteLinkedBracketMatch(sql,row,linked[0]);
            return json({ok:true,data:[returning.length?Object.fromEntries(returning.map(c=>[c,removed[c]])):{ok:1}]},200,cors);
          }catch(error){return fail(error?.message||"Не удалось удалить связанный матч.",409,cors);}
        }
        if(linked.length&&["team_id","opponent_team_id","team_score","opponent_score","match_status","tournament_id","best_of"].some(k=>Object.hasOwn(body.values||{},k)&&String(body.values[k])!==String(row[k])))return fail("Матч связан с турнирной сеткой. Изменяй результат через Match Manager.",409,cors);
      }
    }
    let query;
    if(body.action==="update"){
      const payload=body.values;
      if(!payload||typeof payload!=="object"||Array.isArray(payload))return fail("Некорректные данные обновления.",400,cors);
      const columns=Object.keys(payload);
      if(!columns.length||columns.some(c=>!config.write.includes(c)))return fail("Запрошено изменение недоступного поля.",403,cors);
      const set=columns.map(column=>quoteIdent(column)+" = "+writeParameter(requestedTable,column,payload[column],params)).join(", ");
      query="UPDATE public."+quoteIdent(table)+" SET "+set+where;
    }else{
      query="DELETE FROM public."+quoteIdent(table)+where;
    }
    const returning=body.returning==="*"?config.read:(Array.isArray(body.returning)?body.returning:config.read.filter(c=>c==="id"));
    if(returning.some(c=>!config.read.includes(c)))return fail("Недопустимые возвращаемые поля.",400,cors);
    query+=" RETURNING "+(returning.length?returning.map(quoteIdent).join(", "):"1 AS ok");
    const result=await sql.query(query,params);
    if(requestedTable==="mvp_tournaments"&&!result.length)return fail("Турнир изменился в другом окне. Обнови страницу.",409,cors);
    return json({ok:true,data:result},200,cors);
  }
  return fail("Недопустимая операция.",400,cors);
}

export async function handleDataRequest(request, env, cors) {
  const url=new URL(request.url);
  if(url.pathname!=="/api/data/query")return null;
  if(request.method!=="POST")return fail("Method not allowed",405,cors);
  if (!env.HYPERDRIVE?.connectionString && !env.DATABASE_URL)return fail("Database connection is not configured",500,cors);
  try{
    const text=await request.text();
    if(text.length>250000)return fail("Слишком большой запрос.",413,cors);
    const body=JSON.parse(text||"{}");
    const sql=getSql(env);
    const user=await getSessionUser(sql,request);
    return await runQuery(sql,body,user,cors);
  }catch(error){
    console.error("Data API request failed",error?.message||error);
    return fail(error?.message||"Ошибка запроса к базе.",400,cors);
  }
}
