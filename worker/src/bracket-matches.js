function tournamentWinTarget(bestOf){return Math.floor(Number(bestOf||3)/2)+1;}
function tournamentMatchBestOf(key,tournament){return key==='gf'||key==='gf2'?5:Number(tournament?.best_of||3);}
function resolveSwissTournament(tournament){
  const state=tournament?.bracket_data||{};
  const allSeeds=Array.isArray(state.teams)?state.teams:[];
  const teamCount=Math.max(0,Number(tournament?.team_count||allSeeds.length)||0);
  const seeds=allSeeds.slice(0,teamCount);
  const scores=state.scores&&typeof state.scores==='object'?state.scores:{};
  const bo=Number(tournament?.best_of||state.best_of||3),games={},rounds=[];
  const records=seeds.map((team,index)=>({team,seed:index+1,wins:0,losses:0,buchholz:0,opponents:[],byes:0,status:'active'}));
  const byId=new Map(records.map(record=>[String(record.team.id),record]));
  const playedPairs=new Set(),byeHistory=new Set();
  const pairKey=(a,b)=>[String(a.id),String(b.id)].sort().join('|');
  function makeGame(key,label,a,b){
    const raw=scores[key];let score=null,winner=null,loser=null,stale=false;
    if(raw&&a&&b){
      const sameA=String(raw.team_a_id)===String(a.id),sameB=String(raw.team_b_id)===String(b.id);
      stale=!(sameA&&sameB);
      const sa=Number(raw.a),sb=Number(raw.b),target=tournamentWinTarget(tournamentMatchBestOf(key,tournament));
      const valid=sameA&&sameB&&Number.isInteger(sa)&&Number.isInteger(sb)&&sa>=0&&sb>=0&&sa!==sb&&Math.max(sa,sb)===target&&Math.min(sa,sb)<target;
      if(valid){score={a:sa,b:sb};winner=sa>sb?a:b;loser=sa>sb?b:a;}
      else if(!stale)stale=true;
    }else if(raw)stale=true;
    games[key]={key,label,a,b,score,winner,loser,stale,raw:raw||null};
    return games[key];
  }
  function pairPool(pool){
    const ordered=pool.slice().sort((a,b)=>b.wins-a.wins||a.losses-b.losses||a.seed-b.seed);
    let explored=0;
    function search(left){
      if(!left.length)return [];
      if(++explored>12000)return null;
      const first=left[0],midpoint=Math.ceil(left.length/2);
      const candidates=left.slice(1).sort((a,b)=>{
        const repeatA=playedPairs.has(pairKey(first.team,a.team))?1:0;
        const repeatB=playedPairs.has(pairKey(first.team,b.team))?1:0;
        if(repeatA!==repeatB)return repeatA-repeatB;
        const scoreGapA=Math.abs(first.wins-a.wins)*10+Math.abs(first.losses-a.losses);
        const scoreGapB=Math.abs(first.wins-b.wins)*10+Math.abs(first.losses-b.losses);
        if(scoreGapA!==scoreGapB)return scoreGapA-scoreGapB;
        const crossA=left.indexOf(a)>=midpoint?0:1;
        const crossB=left.indexOf(b)>=midpoint?0:1;
        if(crossA!==crossB)return crossA-crossB;
        return Math.abs(first.seed-a.seed)-Math.abs(first.seed-b.seed)||a.seed-b.seed;
      });
      for(const candidate of candidates){
        if(playedPairs.has(pairKey(first.team,candidate.team)))continue;
        const rest=left.filter(item=>item!==first&&item!==candidate);
        const tail=search(rest);
        if(tail)return [[first,candidate]].concat(tail);
      }
      return null;
    }
    const withoutRematches=search(ordered);
    if(withoutRematches)return withoutRematches;
    const remaining=ordered.slice(),fallback=[];
    while(remaining.length>1){
      const first=remaining.shift();
      remaining.sort((a,b)=>{
        const repeatA=playedPairs.has(pairKey(first.team,a.team))?1:0;
        const repeatB=playedPairs.has(pairKey(first.team,b.team))?1:0;
        return repeatA-repeatB||Math.abs(first.seed-a.seed)-Math.abs(first.seed-b.seed)||a.seed-b.seed;
      });
      fallback.push([first,remaining.shift()]);
    }
    return fallback;
  }
  function buildRoundPairings(active){
    const pool=active.slice().sort((a,b)=>b.wins-a.wins||a.losses-b.losses||a.seed-b.seed);
    let byeTeam=null;
    if(pool.length%2){
      let byeIndex=-1;
      for(let i=pool.length-1;i>=0;i--){
        if(!byeHistory.has(String(pool[i].team.id))){byeIndex=i;break;}
      }
      if(byeIndex<0)byeIndex=pool.length-1;
      byeTeam=pool.splice(byeIndex,1)[0];
    }
    return {pairs:pairPool(pool),byeTeam};
  }
  const hasFullField=teamCount>0&&seeds.length===teamCount;
  if(hasFullField){
    for(let roundNumber=1;roundNumber<=5;roundNumber++){
      const active=records.filter(record=>record.wins<3&&record.losses<3);
      if(!active.length)break;
      if(roundNumber>1){
        const previous=rounds[rounds.length-1];
        if(!previous||previous.keys.some(key=>!games[key]?.winner))break;
      }
      let pairs=[],byeTeam=null;
      if(roundNumber===1){
        const half=seeds.length/2;
        for(let i=0;i<half;i++)pairs.push([records[i],records[i+half]]);
      }else{
        const built=buildRoundPairings(active);
        pairs=built.pairs;byeTeam=built.byeTeam;
      }
      const keys=[],roundGames=[];
      pairs.forEach((pair,index)=>{
        const key='sw'+roundNumber+'m'+(index+1);
        keys.push(key);
        const stageKey=pair[0].wins+'-'+pair[0].losses;
        const match=makeGame(key,'Раунд '+roundNumber+' · матч '+(index+1),pair[0].team,pair[1].team);
        match.stageKey=stageKey;
        roundGames.push(match);
      });
      if(byeTeam){
        byeHistory.add(String(byeTeam.team.id));
        byeTeam.wins++;
        byeTeam.byes++;
      }
      roundGames.forEach(game=>{
        if(!game.winner||!game.loser)return;
        const winner=byId.get(String(game.winner.id)),loser=byId.get(String(game.loser.id));
        if(!winner||!loser)return;
        winner.wins++;loser.losses++;
        winner.opponents.push(String(loser.team.id));loser.opponents.push(String(winner.team.id));
        playedPairs.add(pairKey(game.a,game.b));
      });
      rounds.push({title:'Раунд '+roundNumber,keys,labels:keys.map((_,i)=>'Матч '+(i+1)),byeTeam:byeTeam?byeTeam.team:null});
      if(roundGames.some(game=>!game.winner))break;
      if(records.every(record=>record.wins>=3||record.losses>=3))break;
    }
  }
  records.forEach(record=>{
    record.buchholz=record.opponents.reduce((sum,id)=>sum+(byId.get(id)?.wins||0),0);
    record.status=record.wins>=3?'qualified':record.losses>=3?'eliminated':'active';
  });
  const standings=records.slice().sort((a,b)=>b.wins-a.wins||a.losses-b.losses||b.buchholz-a.buchholz||a.seed-b.seed);
  const complete=hasFullField&&standings.length===teamCount&&standings.every(record=>record.status!=='active');
  return {
    games,champion:null,bestOf:bo,seeds,lowerSeeds:[],upperRounds:[],lowerRounds:[],
    upperSize:teamCount,lowerSize:0,lowerBracketEnabled:false,isSwiss:true,
    swissRounds:rounds,standings,complete,hasFullField,roundCount:rounds.length,
    winsToAdvance:3,lossesToEliminate:3,
    playedMatchCount:Object.values(games).filter(game=>game.winner).length,
    activeCount:standings.filter(record=>record.status==='active').length
  };
}
function resolveTournamentV3(tournament){
  const state=tournament?.bracket_data||{};
  if(state.bracket_format==='swiss')return resolveSwissTournament(tournament);
  const seeds=Array.isArray(state.teams)?state.teams:[];
  const scores=state.scores&&typeof state.scores==='object'?state.scores:{};
  const upperSize=Number(tournament?.team_count||seeds.length)===16?16:8;
  const lowerBracketEnabled=state.lower_bracket_enabled!==false;
  const bo=Number(tournament?.best_of||state.best_of||3),out={};
  function game(key,label,a,b){
    const raw=scores[key];let score=null,winner=null,loser=null,stale=false;
    if(raw&&a&&b){
      const sameA=String(raw.team_a_id)===String(a.id),sameB=String(raw.team_b_id)===String(b.id);
      stale=!(sameA&&sameB);
      const sa=Number(raw.a),sb=Number(raw.b),target=tournamentWinTarget(tournamentMatchBestOf(key,tournament));
      const valid=sameA&&sameB&&Number.isInteger(sa)&&Number.isInteger(sb)&&sa>=0&&sb>=0&&sa!==sb&&Math.max(sa,sb)===target&&Math.min(sa,sb)<target;
      if(valid){score={a:sa,b:sb};winner=sa>sb?a:b;loser=sa>sb?b:a;}else if(!stale)stale=true;
    }else if(raw)stale=true;
    out[key]={key,label,a,b,score,winner,loser,stale,raw:raw||null};
    return out[key];
  }
  const firstPairs=upperSize===16
    ?[[1,16],[8,9],[5,12],[4,13],[3,14],[6,11],[7,10],[2,15]]
    :[[1,8],[4,5],[2,7],[3,6]];
  const upperRounds=[],upperByRound=[];
  let previous=[],upperKey=0;
  for(let r=0;r<Math.log2(upperSize);r++){
    const count=upperSize/Math.pow(2,r+1),keys=[],roundGames=[];
    for(let i=0;i<count;i++){
      const key='u'+(++upperKey);
      const a=r===0?seeds[firstPairs[i][0]-1]||null:previous[i*2]?.winner||null;
      const b=r===0?seeds[firstPairs[i][1]-1]||null:previous[i*2+1]?.winner||null;
      const match=game(key,'Верхняя · раунд '+(r+1)+' · матч '+(i+1),a,b);
      keys.push(key);roundGames.push(match);
    }
    upperRounds.push({title:'Верхняя сетка · раунд '+(r+1),keys,labels:keys.map((_,i)=>'Матч '+(i+1))});
    upperByRound.push(roundGames);previous=roundGames;
  }
  const lowerRounds=[];
  let lowerPrevious=[],lowerKey=0;
  function addLowerRound(title,pairs){
    const keys=[],roundGames=[];
    pairs.forEach((pair,i)=>{
      const key='lb'+(++lowerKey);
      const match=game(key,title+' · матч '+(i+1),pair[0]||null,pair[1]||null);
      keys.push(key);roundGames.push(match);
    });
    lowerRounds.push({title,keys,labels:keys.map((_,i)=>'Матч '+(i+1))});
    lowerPrevious=roundGames;
  }
  if(lowerBracketEnabled&&upperSize===8){
    addLowerRound('Нижняя сетка · раунд 1',[
      [upperByRound[0][0].loser,upperByRound[0][1].loser],
      [upperByRound[0][2].loser,upperByRound[0][3].loser]
    ]);
    addLowerRound('Нижняя сетка · раунд 2',[
      [lowerPrevious[0].winner,upperByRound[1][0].loser],
      [lowerPrevious[1].winner,upperByRound[1][1].loser]
    ]);
    addLowerRound('Нижняя сетка · раунд 3',[[lowerPrevious[0].winner,lowerPrevious[1].winner]]);
    addLowerRound('Нижняя сетка · раунд 4',[[lowerPrevious[0].winner,upperByRound[2][0].loser]]);
  }else if(lowerBracketEnabled){
    addLowerRound('Нижняя сетка · раунд 1',[
      [upperByRound[0][0].loser,upperByRound[0][1].loser],
      [upperByRound[0][2].loser,upperByRound[0][3].loser],
      [upperByRound[0][4].loser,upperByRound[0][5].loser],
      [upperByRound[0][6].loser,upperByRound[0][7].loser]
    ]);
    // Matchups follow the 16-team double-elimination bracket:
    // LB20-23 pair LB16-19 winners against upper quarter-final losers
    // in reverse order (U12, U11, U10, U9).
    addLowerRound('Нижняя сетка · раунд 2',[
      [lowerPrevious[0].winner,upperByRound[1][3].loser],
      [lowerPrevious[1].winner,upperByRound[1][2].loser],
      [lowerPrevious[2].winner,upperByRound[1][1].loser],
      [lowerPrevious[3].winner,upperByRound[1][0].loser]
    ]);
    // LB24-25: winners of the four previous lower-bracket matches.
    addLowerRound('Нижняя сетка · раунд 3',[
      [lowerPrevious[0].winner,lowerPrevious[1].winner],
      [lowerPrevious[2].winner,lowerPrevious[3].winner]
    ]);
    // LB26-27: upper semi-final losers (U13/U14) drop in here.
    addLowerRound('Нижняя сетка · раунд 4',[
      [lowerPrevious[0].winner,upperByRound[2][0].loser],
      [lowerPrevious[1].winner,upperByRound[2][1].loser]
    ]);
    // LB28 is the lower-bracket final. The upper-bracket champion
    // waits for its winner in the grand final; it does not drop here.
    addLowerRound('Нижняя сетка · раунд 5',[[lowerPrevious[0].winner,lowerPrevious[1].winner]]);
  }
  const upperChampion=upperByRound[upperByRound.length-1][0]?.winner||null;
  const lowerChampion=lowerBracketEnabled?(lowerPrevious[0]?.winner||null):null;
  const gf=lowerBracketEnabled?game('gf','Гранд-финал',upperChampion,lowerChampion):null;
  const reset=gf?.winner&&String(gf.winner.id)===String(lowerChampion?.id)
    ?game('gf2','Гранд-финал · переигровка',upperChampion,lowerChampion)
    :null;
  return {
    games:out,champion:reset?reset.winner:(gf?.winner||(!lowerBracketEnabled?upperChampion:null)),bestOf:bo,seeds,
    lowerSeeds:lowerBracketEnabled?upperByRound[0].map(match=>match.loser).filter(Boolean):[],
    upperRounds,lowerRounds,upperSize,lowerSize:lowerBracketEnabled?upperSize/2:0,lowerBracketEnabled
  };
}

export function verifyLinkedBracket(previous,next){
 const oldLinks=previous.bracket_data?.match_links||{},newLinks=next.bracket_data?.match_links||{};
 const stable=v=>v&&typeof v==='object'?Array.isArray(v)?v.map(stable):Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
 if(JSON.stringify(stable(oldLinks))!==JSON.stringify(stable(newLinks)))throw new Error('Связи матчей изменяются только через Match Manager.');
 if(!Object.keys(oldLinks).length)return;
 const resolved=resolveTournamentV3(next);
 for(const [key,link] of Object.entries(oldLinks)){
  const g=resolved.games[key];
  if(!g?.a||!g?.b||String(g.a.id)!==String(link.team_a_id)||String(g.b.id)!==String(link.team_b_id)||tournamentMatchBestOf(key,next)!==Number(link.best_of))throw new Error('Изменение нарушит ранее привязанный матч '+key+'.');
  if(link.status==='completed'&&(!g.score||Number(g.score.a)!==Number(link.score_a)||Number(g.score.b)!==Number(link.score_b)))throw new Error('Результат связанного матча изменяй через Match Manager.');
  if(link.status==='scheduled'&&g.winner)throw new Error('Заверши связанный матч через Match Manager.');
 }
}
export async function saveBracketMatch(sql,user,p,hasPermission,importData=null){
 if(!user)throw new Error('Требуется вход.');
 const tid=String(p.p_tournament_id||''),key=String(p.p_key||'');
 if(!/^[a-f0-9-]{36}$/i.test(tid)||!/^\w{1,32}$/.test(key))throw new Error('Некорректный матч.');
 const rows=await sql`SELECT t.*, EXISTS(SELECT 1 FROM public.mvp_tournament_organizer_owners o WHERE o.organizer_id=t.organizer_id AND o.user_id=${user.id}::uuid) AS is_owner FROM public.mvp_tournaments t WHERE t.id=${tid}::uuid`;
 const t=rows[0];if(!t||(!t.is_owner&&!hasPermission(user,'manage_matches')))throw new Error('Нет доступа к турниру.');
 if(t.bracket_data?.platform==='faceit')throw new Error('Внешний турнир не поддерживается.');
 const before=resolveTournamentV3(t),g=before.games[key],state=t.bracket_data||{},links=state.match_links||{},old=links[key];
 if(!g?.a||!g?.b||String(g.a.id)===String(g.b.id))throw new Error('Обе команды должны быть определены в сетке.');
 if(g.winner&&!old)throw new Error('Этот матч уже завершён в сетке. Старые результаты не дублируются.');
 const a=String(g.a.id),b=String(g.b.id),bo=tournamentMatchBestOf(key,t),target=tournamentWinTarget(bo);
 if(old&&(String(old.team_a_id)!==a||String(old.team_b_id)!==b||Number(old.best_of)!==bo))throw new Error('Состав связанного матча изменился.');
 if(String(p.p_team_a_id)!==a||String(p.p_team_b_id)!==b)throw new Error('Сетка изменилась, обнови список.');
 const status=String(p.p_status||'scheduled'),sa=Number(p.p_score_a||0),sb=Number(p.p_score_b||0);
 if(!['scheduled','completed'].includes(status)||!Number.isInteger(sa)||!Number.isInteger(sb)||sa<0||sb<0|| (status==='completed'&&(sa===sb||Math.max(sa,sb)!==target||Math.min(sa,sb)>=target)))throw new Error('Проверь счёт для BO'+bo+'.');
 if(old?.status==='completed'&&status!=='completed')throw new Error('Завершённый матч нельзя вернуть в расписание.');
 const date=new Date(p.p_played_at);if(!Number.isFinite(date.getTime()))throw new Error('Укажи дату и время матча.');
 const map=String(p.p_map||'').trim().slice(0,50),scoreA=status==='completed'?sa:0,scoreB=status==='completed'?sb:0;
 const newScores={...(state.scores||{})};
 if(status==='completed')newScores[key]={a:sa,b:sb,team_a_id:a,team_b_id:b,saved_at:new Date().toISOString()};
 const next={...state,scores:newScores};
 const resolved=resolveTournamentV3({...t,bracket_data:next});
 for(const k of Object.keys(newScores))if(!resolved.games[k]||resolved.games[k].stale)delete newScores[k];
 const newLink={team_a_id:a,team_b_id:b,best_of:bo,status,score_a:scoreA,score_b:scoreB,played_at:date.toISOString(),map_name:map};
 // Do not change any already linked downstream participants or scores.
 const otherLinks={...links};delete otherLinks[key];
 verifyLinkedBracket({...t,bracket_data:{...state,match_links:otherLinks}},{...t,bracket_data:{...next,match_links:otherLinks}});
 const final=resolveTournamentV3({...t,bracket_data:next});
 const completed=final.isSwiss?final.complete:!!final.champion;
 const hasResults=Object.values(final.games).some(x=>x.winner);
 const tstatus=completed?'completed':hasResults?'live':t.status;
 const estatus=completed?'completed':hasResults?'live':t.event_status;
 const existingId=String(old?.match_id||p.p_existing_match_id||'');
 if(existingId&&!/^\d+$/.test(existingId))throw new Error('Некорректный ID матча.');
 if(existingId&&Object.entries(links).some(([k,l])=>k!==key&&String(l.match_id)===existingId))throw new Error('Этот матч уже привязан к другой паре.');
 const current=await sql`SELECT id,team_id,opponent_team_id,match_status FROM public.team_matches WHERE tournament_id=${tid}::uuid AND ((team_id=${a}::bigint AND opponent_team_id=${b}::bigint) OR (team_id=${b}::bigint AND opponent_team_id=${a}::bigint))`;
 const linkedIds=new Set(Object.values(links).map(l=>String(l.match_id)));
 if(existingId){
  const found=current.find(m=>String(m.id)===existingId);
  if(!found||String(found.team_id)!==a||String(found.opponent_team_id)!==b||(!old&&found.match_status!=='scheduled'))throw new Error('Можно привязать только подходящий запланированный матч в порядке команд сетки.');
 }else if(current.some(m=>!linkedIds.has(String(m.id))))throw new Error('Для этой пары уже есть отдельный матч. Выбери его из списка, чтобы не начислять очки дважды.');
 // Both records are committed together; the tournament row lock and snapshot check serialize concurrent saves.
 const imported=importData||{ids:[],statRows:[],metadata:{},mapSeries:[]};
 const result=await sql`
 WITH submissions AS MATERIALIZED (SELECT id FROM public.mvp_myhud_result_submissions WHERE id IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(imported.ids)}::jsonb)) AND status='pending' ORDER BY id FOR UPDATE), locked AS MATERIALIZED (
  SELECT id FROM public.mvp_tournaments WHERE id=${tid}::uuid AND bracket_data=${JSON.stringify(state)}::jsonb AND best_of=${t.best_of} AND team_count=${t.team_count} AND (SELECT count(*) FROM submissions)=${imported.ids.length} FOR UPDATE
 ), inserted AS (
  INSERT INTO public.team_matches(team_id,opponent_team_id,team_name,opponent_name,team_score,opponent_score,map_name,played_at,match_status,tournament_id,tournament_name,best_of,created_by)
  SELECT ${a}::bigint,${b}::bigint,${String(g.a.name||'')},${String(g.b.name||'')},${scoreA},${scoreB},${map},${date.toISOString()}::timestamptz,${status},id,${t.name},${bo},${user.id}::uuid FROM locked WHERE ${existingId||null}::bigint IS NULL
  RETURNING id
 ), changed AS (
  UPDATE public.team_matches m SET team_score=${scoreA},opponent_score=${scoreB},map_name=${map},played_at=${date.toISOString()}::timestamptz,match_status=${status},best_of=${bo},tournament_name=${t.name},map_series=CASE WHEN ${!!importData} THEN ${JSON.stringify(imported.mapSeries)}::jsonb ELSE m.map_series END
  FROM locked WHERE m.id=${existingId||null}::bigint AND m.tournament_id=locked.id AND m.team_id=${a}::bigint AND m.opponent_team_id=${b}::bigint AND (${Boolean(old)&&!importData} OR m.match_status='scheduled') RETURNING m.id
 ), saved AS (SELECT id FROM inserted UNION ALL SELECT id FROM changed),
 imported_stats AS (INSERT INTO public.match_player_stats(match_id,player_id,team_id,kills,deaths,assists,kd,adr)
 SELECT saved.id,r.player_id,r.team_id,r.kills,r.deaths,r.assists,r.kd,r.adr FROM saved CROSS JOIN jsonb_to_recordset(${JSON.stringify(imported.statRows)}::jsonb) AS r(player_id bigint,team_id bigint,kills int,deaths int,assists int,kd numeric,adr numeric) RETURNING id),
 reviewed AS (UPDATE public.mvp_myhud_result_submissions s SET status='approved',reviewed_by=${user.id}::uuid,reviewed_at=now(),payload=s.payload||jsonb_build_object('import',(${JSON.stringify(imported.metadata)}::jsonb->s.id::text)||jsonb_build_object('matchId',saved.id::text)) FROM saved WHERE s.id IN(SELECT id FROM submissions) RETURNING s.id)
 UPDATE public.mvp_tournaments t SET bracket_data=jsonb_set(${JSON.stringify(next)}::jsonb,'{match_links}',${JSON.stringify(links)}::jsonb||jsonb_build_object(${key}::text,${JSON.stringify(newLink)}::jsonb||jsonb_build_object('match_id',saved.id::text))),status=${tstatus},event_status=${estatus},updated_at=now()
 FROM locked,saved WHERE t.id=locked.id RETURNING saved.id::text AS match_id,t.bracket_data
 `;
 if(!result.length)throw new Error('Матч изменился в другом окне или уже был сохранён. Обнови страницу.');
 return result[0];
}

/** Delete a linked match without deleting the bracket slot or invalidating later results. */
export async function deleteLinkedBracketMatch(sql,match,tournament){
 const id=String(match.id),tid=String(tournament.id);
 const state=tournament.bracket_data||{},links=state.match_links||{};
 const entries=Object.entries(links).filter(([,link])=>String(link.match_id)===id);
 if(entries.length!==1)throw new Error('Неоднозначная связь матча. Обратись к администратору.');
 const [key,link]=entries[0];
 if(link.status!==match.match_status)throw new Error('Статус матча и сетки не совпадает. Обнови страницу.');
 if(match.match_status==='completed'&&(tournament.status==='completed'||tournament.event_status==='completed'))throw new Error('Нельзя удалить результат завершённого турнира: могут быть выданы награды.');
 const otherLinks={...links};delete otherLinks[key];
 const scores={...(state.scores||{})};delete scores[key];
 const next={...state,scores,match_links:otherLinks};
 // Preserve all other linked matches and any independently recorded scores.
 verifyLinkedBracket({...tournament,bracket_data:{...state,match_links:otherLinks}},{...tournament,bracket_data:next});
 const before=resolveTournamentV3(tournament),after=resolveTournamentV3({...tournament,bracket_data:next});
 for(const k of Object.keys(scores)){
  const old=before.games[k],now=after.games[k];
  if(old?.winner&&(!now?.winner||String(old.winner.id)!==String(now.winner.id)||String(old.a?.id)!==String(now.a?.id)||String(old.b?.id)!==String(now.b?.id)))throw new Error('Сначала необходимо удалить зависимые результаты следующих этапов.');
 }
 // Match, bracket and controls must change in one statement. The same lock order
 // as saveBracketMatch prevents concurrent bracket edits from resurrecting a link.
 const deleted=await sql`
 WITH locked AS MATERIALIZED (
  SELECT id FROM public.mvp_tournaments WHERE id=${tid}::uuid AND bracket_data=${JSON.stringify(state)}::jsonb AND best_of=${tournament.best_of} AND team_count=${tournament.team_count} AND status IS NOT DISTINCT FROM ${tournament.status} AND event_status IS NOT DISTINCT FROM ${tournament.event_status} FOR UPDATE
 ), target AS MATERIALIZED (
  SELECT m.id FROM public.team_matches m JOIN locked ON locked.id=m.tournament_id
  WHERE m.id=${id}::bigint AND m.match_status=${match.match_status}
  AND NOT EXISTS(SELECT 1 FROM public.mvp_site_settings h WHERE h.setting_key='cstt_server_heartbeat_v1' AND h.updated_at>now()-interval '60 seconds' AND h.setting_value::jsonb->>'match_id'=m.id::text)
  FOR UPDATE OF m
 ), removed AS (
  DELETE FROM public.team_matches m USING target WHERE m.id=target.id RETURNING m.*
 ), cleaned AS (
  DELETE FROM public.mvp_site_settings s USING removed WHERE s.setting_key IN ('cstt_server_match_v1:'||removed.id::text,'cstt_match_veto_v1:'||removed.id::text,'cstt_match_lobby_v1:'||removed.id::text) RETURNING s.setting_key
 ), updated AS (
  UPDATE public.mvp_tournaments t SET bracket_data=${JSON.stringify(next)}::jsonb,updated_at=now() FROM locked,removed WHERE t.id=locked.id RETURNING t.id
 )
 SELECT removed.* FROM removed JOIN updated ON true
 `;
 if(!deleted.length)throw new Error('Матч изменился либо используется Server Manager. Останови сервер и обнови список.');
 return deleted[0];
}
