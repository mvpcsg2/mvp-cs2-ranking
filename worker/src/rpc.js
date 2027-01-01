import { saveBracketMatch } from "./bracket-matches.js";
import { getSql } from "./db.js";
import { getSessionUser } from "./auth.js";

const json=(data,status=200,cors={})=>new Response(JSON.stringify(data),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store",...cors}});
const fail=(error,status=400,cors={})=>json({ok:false,error},status,cors);
const PERMISSIONS=["manage_teams","manage_matches","manage_players","manage_trophies","manage_streams","manage_support","manage_bans","manage_news","manage_site_settings","manage_tournament_applications","manage_team_applications"];
const hasPermission=(user,name)=>Boolean(user&&(user.role==="admin"||(user.role==="moderator"&&user.permissions?.[name]===true)));
const isAdmin=user=>Boolean(user&&user.role==="admin");
const cleanPermissions=value=>Object.fromEntries(PERMISSIONS.map(key=>[key,value?.[key]===true]));

function parseBool(value){return value===true||value===1||value==="true";}
// Production RPC dispatcher: keep this file in the Worker deployment path.
async function runRpc(sql,user,name,args,env){
  const p=args||{};
  switch(name){
    case "save_bracket_match": return await saveBracketMatch(sql,user,p,hasPermission);

    case "is_current_user_banned":
      return Boolean(user?.is_banned);

    case "admin_rename_player": {
      if(!hasPermission(user,"manage_players"))throw new Error("Нет разрешения на управление игроками.");
      const id=String(p.p_player_id||"");
      const nickname=String(p.p_new_nickname||"").trim();
      if(!/^\d+$/.test(id)||nickname.length<2||nickname.length>32)throw new Error("Некорректный ID игрока или ник.");
      const rows=await sql`UPDATE public.cs2_players SET nickname=${nickname} WHERE id=${id}::bigint RETURNING id,nickname,photo_url`;
      if(!rows.length)throw new Error("Игрок не найден.");
      return rows[0];
    }

    case "admin_list_synthetic_players": {
      if(!isAdmin(user))throw new Error("Список искусственных профилей доступен только администратору.");
      return await sql`
        SELECT p.id,p.nickname,p.steam_id64,p.team_id,t.name AS team_name,p.created_at,
          (SELECT count(*)::int FROM public.match_player_stats s WHERE s.player_id=p.id) AS match_stats,
          (SELECT count(*)::int FROM public.player_trophies pt WHERE pt.player_id=p.id) AS trophies,
          (SELECT count(*)::int FROM public.player_prize_money pm WHERE pm.player_id=p.id) AS prize_rows
        FROM public.cs2_players p
        LEFT JOIN public.teams t ON t.id=p.team_id
        WHERE p.auth_user_id IS NULL
        ORDER BY p.created_at DESC NULLS LAST,p.id DESC
        LIMIT 1000
      `;
    }

    case "admin_link_synthetic_player": {
      if(!isAdmin(user))throw new Error("Объединять искусственные профили с аккаунтами может только администратор.");
      const id=String(p.p_player_id||"");
      const email=String(p.p_email||"").trim().toLowerCase();
      if(!/^\d+$/.test(id)||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||email.length>254)throw new Error("Укажи корректный ID профиля и email аккаунта.");
      const rows=await sql`SELECT public.mvp_admin_link_synthetic_player(${id}::bigint,${email}) AS linked`;
      if(!rows.length||!rows[0].linked)throw new Error("Не удалось объединить профили.");
      return rows[0].linked;
    }

    case "admin_delete_synthetic_player": {
      if(!isAdmin(user))throw new Error("Удалять искусственные профили может только администратор.");
      const id=String(p.p_player_id||"");
      if(!/^\d+$/.test(id))throw new Error("Некорректный ID профиля.");
      const rows=await sql`
        WITH target AS MATERIALIZED (
          SELECT p.id,p.nickname,p.team_id
          FROM public.cs2_players p
          WHERE p.id=${id}::bigint
            AND p.auth_user_id IS NULL
          FOR UPDATE
        ),
        team_tokens AS (
          SELECT t.id AS team_id,s.value,s.ordinality
          FROM public.teams t
          CROSS JOIN LATERAL regexp_split_to_table(COALESCE(t.players,''),'[,;|\\n\\r·•]+')
            WITH ORDINALITY AS s(value,ordinality)
        ),
        cleaned_teams AS (
          UPDATE public.teams t
          SET players=COALESCE((
                SELECT string_agg(btrim(s.value),', ' ORDER BY s.ordinality)
                FROM regexp_split_to_table(COALESCE(t.players,''),'[,;|\\n\\r·•]+')
                  WITH ORDINALITY AS s(value,ordinality)
                WHERE btrim(s.value)<>''
                  AND lower(btrim(s.value))<>lower(btrim(target.nickname))
              ),''),
              reserve_players=COALESCE((
                SELECT string_agg(btrim(s.value),', ' ORDER BY s.ordinality)
                FROM regexp_split_to_table(COALESCE(t.reserve_players,''),'[,;|\\n\\r·•]+')
                  WITH ORDINALITY AS s(value,ordinality)
                WHERE btrim(s.value)<>''
                  AND lower(btrim(s.value))<>lower(btrim(target.nickname))
              ),''),
              player_photos=CASE
                WHEN jsonb_typeof(t.player_photos)='array'
                  AND EXISTS (
                    SELECT 1 FROM team_tokens s
                    WHERE s.team_id=t.id AND lower(btrim(s.value))=lower(btrim(target.nickname))
                  )
                THEN COALESCE((
                  SELECT jsonb_agg(photo.value ORDER BY photo.ordinality)
                  FROM jsonb_array_elements(t.player_photos) WITH ORDINALITY AS photo(value,ordinality)
                  WHERE photo.ordinality NOT IN (
                    SELECT s.ordinality FROM team_tokens s
                    WHERE s.team_id=t.id AND lower(btrim(s.value))=lower(btrim(target.nickname))
                  )
                ),'[]'::jsonb)
                ELSE t.player_photos
              END
          FROM target
          WHERE (target.team_id IS NOT NULL AND t.id=target.team_id)
             OR (target.team_id IS NULL AND (
               EXISTS (
                 SELECT 1 FROM regexp_split_to_table(COALESCE(t.players,''),'[,;|\\n\\r·•]+') AS s(value)
                 WHERE lower(btrim(s.value))=lower(btrim(target.nickname))
               )
               OR EXISTS (
                 SELECT 1 FROM regexp_split_to_table(COALESCE(t.reserve_players,''),'[,;|\\n\\r·•]+') AS s(value)
                 WHERE lower(btrim(s.value))=lower(btrim(target.nickname))
               )
             ))
          RETURNING t.id
        ),
        deleted AS (
          DELETE FROM public.cs2_players p
          USING target
          WHERE p.id=target.id
            AND (SELECT count(*) FROM cleaned_teams)>=0
          RETURNING p.id,p.nickname
        )
        SELECT deleted.id,deleted.nickname FROM deleted
      `;
      if(!rows.length)throw new Error("Профиль не найден или защищён: к нему привязан зарегистрированный Steam-аккаунт.");
      return rows[0];
    }

    case "admin_set_player_ban": {
      if(!hasPermission(user,"manage_bans"))throw new Error("Нет разрешения на блокировку игроков.");
      const id=String(p.p_player_id||"");
      if(!/^\d+$/.test(id))throw new Error("Некорректный ID игрока.");
      const banned=parseBool(p.p_banned),reason=banned?String(p.p_reason||"").trim().slice(0,500):"";
      if(banned&&!reason)throw new Error("Укажи причину блокировки.");
      const rows=await sql`UPDATE public.cs2_players SET is_banned=${banned},ban_reason=${reason} WHERE id=${id}::bigint RETURNING id,nickname,is_banned,ban_reason`;
      if(!rows.length)throw new Error("Игрок не найден.");
      return rows[0];
    }

    case "admin_set_team_ban": {
      if(!hasPermission(user,"manage_bans"))throw new Error("Нет разрешения на блокировку команд.");
      const id=String(p.p_team_id||"");
      if(!/^\d+$/.test(id))throw new Error("Некорректный ID команды.");
      const banned=parseBool(p.p_banned),reason=banned?String(p.p_reason||"").trim().slice(0,500):"";
      if(banned&&!reason)throw new Error("Укажи причину блокировки.");
      const rows=await sql`UPDATE public.teams SET is_banned=${banned},ban_reason=${reason} WHERE id=${id}::bigint RETURNING id,name,is_banned,ban_reason`;
      if(!rows.length)throw new Error("Команда не найдена.");
      return rows[0];
    }

    case "admin_save_team": {
      if(!hasPermission(user,"manage_teams"))throw new Error("Нет разрешения на управление командами.");
      const name=String(p.p_name||"").trim();
      if(name.length<2||name.length>80)throw new Error("Название команды должно содержать от 2 до 80 символов.");
      const banned=parseBool(p.p_is_banned);
      if(banned&&!hasPermission(user,"manage_bans"))throw new Error("Нет разрешения на блокировку команд.");
      const id=p.p_team_id==null?null:String(p.p_team_id);
      if(id!==null&&!/^\d+$/.test(id))throw new Error("Некорректный ID команды.");
      const rawPhotos=Array.isArray(p.p_player_photos)?p.p_player_photos.slice(0,5):[];
      // Photos are optional. Preserve player-slot positions when some photos exist;
      // send an empty JSON array when none were uploaded.
      const photos=rawPhotos.some(photo=>typeof photo==="string"&&photo.trim())
        ?Array.from({length:5},(_,i)=>typeof rawPhotos[i]==="string"&&rawPhotos[i].trim()?rawPhotos[i].trim():null)
        :[];
      const profileColor=String(p.p_profile_color||"#8295b4").trim().toLowerCase();
      if(!/^#[0-9a-f]{6}$/.test(profileColor))throw new Error("Укажи корректный HEX-цвет команды.");
      const rows=await sql`
        SELECT to_jsonb(public.mvp_admin_save_team(
          ${id}::bigint,
          ${name},
          ${String(p.p_tag||"").trim().slice(0,20)},
          ${Math.max(0,Math.floor(Number(p.p_points)||0))},
          ${String(p.p_players||"").slice(0,4000)},
          ${String(p.p_reserve_players||"").slice(0,4000)},
          ${String(p.p_logo||"").slice(0,2000)},
          ${JSON.stringify(photos)}::jsonb,
          ${Math.max(0,Math.floor(Number(p.p_tournament_wins)||0))},
          ${profileColor},
          ${banned},
          ${banned?String(p.p_ban_reason||"").trim().slice(0,500):""}
        )) AS saved
      `;
      const saved=rows?.[0]?.saved;
      if(!saved)throw new Error("Не удалось сохранить команду.");
      return saved;
    }

    case "organizer_create": {
      if(!isAdmin(user))throw new Error("Создавать турнирные компании и назначать лидеров может только администратор.");
      const name=String(p.p_name||"").trim();
      const slug=String(p.p_slug||"").trim().toLowerCase();
      const description=String(p.p_description||"").trim().slice(0,800);
      const logo=String(p.p_logo_url||"").trim().slice(0,2000);
      const email=String(p.p_leader_email||"").trim().toLowerCase();
      if(name.length<2||name.length>80)throw new Error("Название компании должно содержать от 2 до 80 символов.");
      if(!/^[a-z0-9-]{2,80}$/.test(slug))throw new Error("Короткий код: только латинские буквы, цифры и дефис (2–80 символов).");
      if(!/^\S+@\S+\.\S+$/.test(email)||email.length>254)throw new Error("Укажи email будущего лидера компании.");
      if(logo&&!/^https:\/\//i.test(logo))throw new Error("Ссылка на логотип должна начинаться с https://.");
      const target=await sql`SELECT id FROM public.mvp_auth_users WHERE lower(email)=${email} AND email_verified_at IS NOT NULL AND is_banned=false LIMIT 1`;
      if(!target.length)throw new Error("Лидер не найден. Укажи email подтверждённого аккаунта CSTT без блокировки.");
      const rows=await sql`
        WITH created AS (
          INSERT INTO public.mvp_tournament_organizers(name,slug,logo_url,description,is_active,sort_order,created_by)
          VALUES(${name},${slug},${logo},${description},true,100,${user.id}::uuid)
          RETURNING id,name,slug,logo_url,description,is_active,sort_order,created_at,updated_at
        ), membership AS (
          INSERT INTO public.mvp_tournament_organizer_owners(organizer_id,user_id,assigned_by)
          SELECT id,${target[0].id}::uuid,${user.id}::uuid FROM created
          RETURNING organizer_id
        )
        SELECT created.*,true AS is_owner FROM created JOIN membership ON membership.organizer_id=created.id
      `;
      if(!rows.length)throw new Error("Не удалось создать турнирную компанию и назначить лидера.");
      return rows[0];
    }

    case "admin_organizer_set_leader": {
      if(!isAdmin(user))throw new Error("Только администратор может назначать лидера компании.");
      const id=String(p.p_organizer_id||"");
      const email=String(p.p_email||"").trim().toLowerCase();
      if(!/^\d+$/.test(id)||!/^\S+@\S+\.\S+$/.test(email)||email.length>254)throw new Error("Укажи корректные компанию и email лидера.");
      const target=await sql`SELECT id,username FROM public.mvp_auth_users WHERE lower(email)=${email} AND email_verified_at IS NOT NULL AND is_banned=false LIMIT 1`;
      if(!target.length)throw new Error("Пользователь не найден. Нужен подтверждённый аккаунт CSTT без блокировки.");
      const rows=await sql`
        WITH removed AS (
          DELETE FROM public.mvp_tournament_organizer_owners
          WHERE organizer_id=${id}::bigint AND user_id<>${target[0].id}::uuid
          RETURNING organizer_id
        ), assigned AS (
          INSERT INTO public.mvp_tournament_organizer_owners(organizer_id,user_id,assigned_by)
          SELECT o.id,${target[0].id}::uuid,${user.id}::uuid
          FROM public.mvp_tournament_organizers o
          WHERE o.id=${id}::bigint
          ON CONFLICT(organizer_id,user_id) DO UPDATE SET assigned_by=EXCLUDED.assigned_by
          RETURNING organizer_id
        )
        SELECT u.id,u.username FROM public.mvp_auth_users u JOIN assigned a ON true
        WHERE u.id=${target[0].id}::uuid
      `;
      if(!rows.length)throw new Error("Компания не найдена или лидер не назначен.");
      return rows[0];
    }

    case "organizer_get_owners": {
      if(!user)throw new Error("Требуется вход.");
      const id=String(p.p_organizer_id||"");
      if(!/^\d+$/.test(id))throw new Error("Некорректная компания.");
      const access=await sql`SELECT 1 FROM public.mvp_tournament_organizer_owners WHERE organizer_id=${id}::bigint AND user_id=${user.id}::uuid LIMIT 1`;
      if(!access.length&&!hasPermission(user,"manage_matches"))throw new Error("Управлять владельцами может только владелец компании.");
      return await sql`
        SELECT u.id,u.username,o.created_at
        FROM public.mvp_tournament_organizer_owners o
        JOIN public.mvp_auth_users u ON u.id=o.user_id
        WHERE o.organizer_id=${id}::bigint
        ORDER BY o.created_at ASC
      `;
    }

    case "organizer_add_owner": {
      throw new Error("Совладельцев добавлять нельзя. Назначить или заменить единственного лидера может только администратор.");
    }

    case "organizer_update": {
      if(!user)throw new Error("Требуется вход.");
      const id=String(p.p_organizer_id||"");
      const name=String(p.p_name||"").trim();
      const slug=String(p.p_slug||"").trim().toLowerCase();
      const description=String(p.p_description||"").trim().slice(0,800);
      const logo=String(p.p_logo_url||"").trim().slice(0,2000);
      if(!/^\d+$/.test(id)||name.length<2||name.length>80||! /^[a-z0-9-]{2,80}$/.test(slug))throw new Error("Проверь название компании и короткий код.");
      const access=await sql`SELECT 1 FROM public.mvp_tournament_organizer_owners WHERE organizer_id=${id}::bigint AND user_id=${user.id}::uuid LIMIT 1`;
      if(!access.length&&!hasPermission(user,"manage_matches"))throw new Error("Изменять компанию может только её владелец.");
      if(logo&&!/^https:\/\//i.test(logo))throw new Error("Ссылка на логотип должна начинаться с https://.");
      const rows=await sql`UPDATE public.mvp_tournament_organizers SET name=${name},slug=${slug},logo_url=${logo},description=${description},updated_at=now() WHERE id=${id}::bigint RETURNING id,name,slug,logo_url,description,is_active,sort_order,created_at,updated_at`;
      if(!rows.length)throw new Error("Компания не найдена.");
      return rows[0];
    }

    case "admin_get_team_captain": {
      if(!hasPermission(user,"manage_teams"))throw new Error("Нет разрешения на управление командами.");const id=String(p.p_team_id||"");if(!/^[0-9]+$/.test(id))throw new Error("Некорректная команда.");
      const rows=await sql`SELECT u.email,u.username FROM public.mvp_team_captains c JOIN public.mvp_auth_users u ON u.id=c.user_id WHERE c.team_id=${id}::bigint LIMIT 1`;return rows[0]||null;
    }
    case "admin_assign_team_captain": {
      if(!hasPermission(user,"manage_teams"))throw new Error("Нет разрешения на управление командами.");const id=String(p.p_team_id||""),email=String(p.p_email||"").trim().toLowerCase();if(!/^[0-9]+$/.test(id))throw new Error("Некорректная команда.");
      if(!email){await sql`DELETE FROM public.mvp_team_captains WHERE team_id=${id}::bigint`;await sql`UPDATE public.mvp_team_memberships SET role='player' WHERE team_id=${id}::bigint AND role='captain' AND status='active'`;return null;}
      const rows=await sql`SELECT id,email,username FROM public.mvp_auth_users WHERE lower(email)=${email} AND email_verified_at IS NOT NULL AND is_banned=false LIMIT 1`;if(!rows.length)throw new Error("Пользователь не найден или email не подтверждён.");
      const synced=await sql`SELECT public.mvp_sync_team_captain(${id}::bigint,${rows[0].id}::uuid,${user.id}::uuid) AS result`;return {...rows[0],captain_sync:synced[0].result};
    }
    case "captain_get_my_team": {
      if(!user)throw new Error("Требуется вход.");const requested=String(p.p_team_id||"");if(requested&&!/^\d+$/.test(requested))throw new Error("Некорректная команда.");const rows=await sql`SELECT t.id,t.name,t.tag,t.players,t.logo,t.player_photos,t.country_code,t.academy_parent_id FROM public.mvp_team_management_captains c JOIN public.teams t ON t.id=c.team_id WHERE c.user_id=${user.id}::uuid AND (${requested||null}::bigint IS NULL OR t.id=${requested||null}::bigint) ORDER BY t.academy_parent_id NULLS FIRST,t.id LIMIT 1`;return rows[0]||null;
    }
    case "captain_save_my_team": {
      if(!user)throw new Error("Требуется вход.");
      const name=String(p.p_name||"").trim(),tag=String(p.p_tag||"").trim().slice(0,12),players=String(p.p_players||""),logo=String(p.p_logo||"").slice(0,2000),photos=Array.isArray(p.p_player_photos)?p.p_player_photos.slice(0,5).map(photo=>typeof photo==="string"?photo:""):[];
      if(name.length<2||name.length>80)throw new Error("Проверь название команды.");
      const requested=String(p.p_team_id||"");if(requested&&!/^\d+$/.test(requested))throw new Error("Некорректная команда.");
      // Captain profile editor edits appearance only. Membership and reserves belong to their dedicated endpoints.
      const result=await sql`
        WITH target AS MATERIALIZED (
          SELECT t.id,t.players,t.player_photos FROM public.teams t
          JOIN public.mvp_team_management_captains c ON c.team_id=t.id
          WHERE c.user_id=${user.id}::uuid AND COALESCE(t.players,'')=${players}
            AND (${requested||null}::bigint=t.id OR (${requested||null}::bigint IS NULL AND t.id=(SELECT c2.team_id FROM public.mvp_team_management_captains c2 JOIN public.teams t2 ON t2.id=c2.team_id WHERE c2.user_id=${user.id}::uuid ORDER BY t2.academy_parent_id NULLS FIRST,t2.id LIMIT 1)))
          FOR UPDATE OF t
        ), updated AS (
          UPDATE public.teams t
          SET name=${name},tag=${tag},logo=${logo},player_photos=${JSON.stringify(photos)}::jsonb
          FROM target WHERE t.id=target.id
          RETURNING t.id,t.name,t.tag,t.players,t.logo,t.player_photos
        ), slots AS (
          SELECT target.id,lower(btrim(r.nickname)) AS nickname,r.ord,
            COALESCE(updated.player_photos->>((r.ord-1)::int),'') AS photo
          FROM target JOIN updated ON updated.id=target.id
          CROSS JOIN LATERAL regexp_split_to_table(COALESCE(target.players,''),'[,;\n\r·•|]+') WITH ORDINALITY AS r(nickname,ord)
          WHERE r.ord<=5 AND btrim(r.nickname)<>'' AND updated.player_photos->>((r.ord-1)::int) IS DISTINCT FROM target.player_photos->>((r.ord-1)::int)
        ), player_updates AS (
          UPDATE public.cs2_players cp SET photo_url=slots.photo
          FROM slots WHERE cp.team_id=slots.id AND cp.is_reserve=false AND lower(btrim(cp.nickname))=slots.nickname
          RETURNING cp.id
        )
        SELECT updated.* FROM updated
      `;
      if(!result.length)throw new Error("Команда не найдена или состав изменился. Открой редактор заново.");
      return result[0];
    }
    case "captain_save_my_team_socials": {
      if(!user)throw new Error("Требуется вход.");
      const requestedTeamId=String(p.p_team_id||"");
      if(!/^\d+$/.test(requestedTeamId))throw new Error("Не удалось определить команду для сохранения соцсетей.");
      const own=await sql`SELECT team_id FROM public.mvp_team_management_captains WHERE user_id=${user.id}::uuid AND team_id=${requestedTeamId}::bigint LIMIT 1`;
      const isOwnTeam=Boolean(own.length);
      if(!isOwnTeam&&!hasPermission(user,"manage_teams"))throw new Error("Редактировать ссылки может только капитан этой команды или администратор с правом управления командами.");
      const targetTeamId=isOwnTeam?String(own[0].team_id):requestedTeamId;
      const cleanUrl=value=>{
        const raw=String(value||"").trim().slice(0,500);
        if(!raw)return "";
        let parsed;try{parsed=new URL(raw);}catch{throw new Error("Укажи полную ссылку, начинающуюся с https://");}
        if(!["https:","http:"].includes(parsed.protocol)||!parsed.hostname.includes("."))throw new Error("Разрешены только обычные веб-ссылки.");
        return parsed.toString();
      };
      const x=cleanUrl(p.p_x),twitch=cleanUrl(p.p_twitch),instagram=cleanUrl(p.p_instagram),youtube=cleanUrl(p.p_youtube),telegram=cleanUrl(p.p_telegram);
      const rows=await sql`UPDATE public.teams SET social_x_url=${x},social_twitch_url=${twitch},social_instagram_url=${instagram},social_youtube_url=${youtube},social_telegram_url=${telegram} WHERE id=${targetTeamId}::bigint RETURNING id,social_x_url,social_twitch_url,social_instagram_url,social_youtube_url,social_telegram_url`;
      return rows[0]||null;
    }
    case "captain_tournament_teams":
    case "captain_apply_tournament": {
      if(!user)throw new Error("Требуется вход.");const id=String(p.p_tournament_id||"");if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))throw new Error("Некорректный турнир.");
      if(name==="captain_tournament_teams"){
        return await sql`SELECT c.team_id::text AS id, t.name, t.academy_parent_id IS NOT NULL AS academy,
          a.status AS application_status
          FROM public.mvp_team_management_captains c
          JOIN public.teams t ON t.id=c.team_id
          JOIN public.mvp_tournaments e ON e.id=${id}::uuid
          LEFT JOIN public.mvp_tournament_applications a ON a.tournament_id=e.id AND a.team_id=c.team_id
          WHERE c.user_id=${user.id}::uuid AND e.allow_captain_registration
            AND e.event_status<>'completed' AND coalesce(e.bracket_data->>'platform','cstt')='cstt'
          ORDER BY academy,t.name,c.team_id`;
      }
      const teamId=String(p.p_team_id||"");
      if(!/^[1-9][0-9]{0,17}$/.test(teamId))throw new Error("Выбери команду для заявки.");
      const inserted=await sql`INSERT INTO public.mvp_tournament_applications(tournament_id,team_id,captain_user_id)
        SELECT e.id,c.team_id,c.user_id FROM public.mvp_team_management_captains c
        JOIN public.mvp_tournaments e ON e.id=${id}::uuid
        WHERE c.user_id=${user.id}::uuid AND c.team_id=${teamId}::bigint
          AND e.allow_captain_registration AND e.event_status<>'completed'
          AND coalesce(e.bracket_data->>'platform','cstt')='cstt'
          AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(e.bracket_data->'teams','[]')||coalesce(e.bracket_data->'lower_teams','[]')) x WHERE x->>'id'=c.team_id::text)
        ON CONFLICT(tournament_id,team_id) DO NOTHING RETURNING id,status`;
      if(!inserted.length)throw new Error("Проверь права капитана и статус регистрации. Возможно, команда уже в сетке или заявка подана.");
      return inserted[0];
    }
    case "admin_list_tournament_applications": {
      if(!hasPermission(user,"manage_tournament_applications"))throw new Error("Нет разрешения на просмотр заявок турнира.");const rows=await sql`SELECT a.id,a.tournament_id,a.team_id,a.status,a.created_at,a.reviewed_at,a.admin_note,t.name tournament_name,tm.name team_name,u.email captain_email FROM public.mvp_tournament_applications a JOIN public.mvp_tournaments t ON t.id=a.tournament_id JOIN public.teams tm ON tm.id=a.team_id JOIN public.mvp_auth_users u ON u.id=a.captain_user_id ORDER BY a.created_at DESC LIMIT 500`;return rows;
    }
    case "admin_delete_tournament_application": {
      if(!isAdmin(user))throw new Error("Только администратор может удалять заявки.");
      const id=String(p.p_application_id||"");
      if(!/^[0-9]+$/.test(id))throw new Error("Некорректный номер заявки.");
      // Removing an approved request only removes its application history.
      // The team deliberately remains in the tournament bracket.
      const rows=await sql`DELETE FROM public.mvp_tournament_applications WHERE id=${id}::bigint RETURNING id,status`;
      if(!rows.length)throw new Error("Заявка не найдена или уже удалена.");
      return rows[0];
    }
    case "admin_delete_team": {
      if(!isAdmin(user))throw new Error("Удалять команды может только администратор.");
      const id=String(p.p_team_id||"");
      if(!/^[0-9]+$/.test(id))throw new Error("Некорректный ID команды.");
      const rows=await sql`
        WITH detached AS (
          UPDATE public.cs2_players SET team_id=NULL WHERE team_id=${id}::bigint
        ), deleted AS (
          DELETE FROM public.teams WHERE id=${id}::bigint RETURNING id,name
        )
        SELECT * FROM deleted
      `;
      if(!rows.length)throw new Error("Команда не найдена.");
      return rows[0];
    }
    case "admin_review_tournament_application": {
      if(!hasPermission(user,"manage_tournament_applications"))throw new Error("Нет разрешения на рассмотрение заявок турнира.");
      const id=String(p.p_application_id||""),status=String(p.p_status||"");
      if(!/^[0-9]+$/.test(id)||!["approved","rejected"].includes(status))throw new Error("Некорректное решение.");
      const note=String(p.p_admin_note||"").slice(0,500);
      if(status==="rejected"){
        const rows=await sql`UPDATE public.mvp_tournament_applications SET status='rejected',reviewed_at=now(),reviewed_by=${user.id}::uuid,admin_note=${note} WHERE id=${id}::bigint AND status='pending' RETURNING id,status`;
        if(!rows.length)throw new Error("Заявка уже рассмотрена.");
        return rows[0];
      }
      // Approved teams always enter the upper bracket. Lower-bracket places are
      // derived automatically from first-round upper-bracket losers by the client resolver.
      const rows=await sql`
        WITH locked AS (
          SELECT a.id AS application_id,a.team_id,t.id AS tournament_id,
                 t.team_count,t.event_status,t.bracket_data,
                 tm.name,tm.tag,tm.logo
          FROM public.mvp_tournament_applications a
          JOIN public.mvp_tournaments t ON t.id=a.tournament_id
          JOIN public.teams tm ON tm.id=a.team_id
          WHERE a.id=${id}::bigint AND a.status='pending'
          FOR UPDATE OF a,t
        ),
        prepared AS (
          SELECT *,COALESCE(bracket_data->'teams','[]'::jsonb) AS upper_teams,
                   COALESCE(bracket_data->'lower_teams','[]'::jsonb) AS lower_teams
          FROM locked
        ),
        placed AS (
          UPDATE public.mvp_tournaments t
          SET bracket_data=jsonb_set(COALESCE(p.bracket_data,'{}'::jsonb),'{teams}',
                p.upper_teams||jsonb_build_array(jsonb_build_object('id',p.team_id::text,'name',p.name,'tag',COALESCE(p.tag,''),'logo',COALESCE(p.logo,''))),true)
          FROM prepared p
          WHERE t.id=p.tournament_id
            AND p.event_status<>'completed'
            AND NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements(p.upper_teams||p.lower_teams) existing
              WHERE existing->>'id'=p.team_id::text
            )
            AND jsonb_array_length(p.upper_teams)<CASE WHEN p.bracket_data->>'bracket_format'='swiss' THEN LEAST(32,GREATEST(8,COALESCE(p.team_count,8))) ELSE LEAST(16,GREATEST(8,COALESCE(p.team_count,8))) END
          RETURNING t.id
        )
        UPDATE public.mvp_tournament_applications a
        SET status='approved',reviewed_at=now(),reviewed_by=${user.id}::uuid,admin_note=${note}
        FROM locked l,placed p
        WHERE a.id=l.application_id AND p.id=l.tournament_id
        RETURNING a.id,a.status
      `;
      if(!rows.length)throw new Error("Не удалось добавить команду: заявка уже рассмотрена, турнир завершён, команда уже в сетке или свободных мест больше нет.");
      return rows[0];
    }
    case "admin_set_moderator_by_email": {
      if(!isAdmin(user))throw new Error("Назначать модераторов может только администратор.");
      const email=String(p.p_email||"").trim().toLowerCase();
      if(!email.includes("@"))throw new Error("Некорректный email.");
      if(email.toLowerCase()===String(env.AUTH_ADMIN_EMAIL||"").toLowerCase())throw new Error("Главного администратора нельзя изменить.");
      const permissions=cleanPermissions(p.p_permissions);
      const rows=await sql`UPDATE public.mvp_auth_users SET role='moderator',permissions=${JSON.stringify(permissions)}::jsonb,updated_at=now() WHERE lower(email)=${email} RETURNING id,email,username,role,permissions`;
      if(!rows.length)throw new Error("Пользователь не найден. Он должен сначала зарегистрироваться и подтвердить email.");
      return rows[0];
    }

    case "admin_ban_email": {
      if(!isAdmin(user))throw new Error("Блокировать аккаунты может только администратор.");
      const email=String(p.p_email||"").trim().toLowerCase();
      if(!email.includes("@"))throw new Error("Некорректный email.");
      if(email===String(env.AUTH_ADMIN_EMAIL||"").trim().toLowerCase())throw new Error("Главного администратора нельзя заблокировать.");
      const reason=String(p.p_reason||"").trim().slice(0,500);
      const rows=await sql`UPDATE public.mvp_auth_users SET is_banned=true,ban_reason=${reason},updated_at=now() WHERE lower(email)=${email} RETURNING id,email,is_banned`;
      if(!rows.length)throw new Error("Аккаунт с таким email не найден в Neon.");
      await sql`DELETE FROM public.mvp_auth_sessions WHERE user_id=${rows[0].id}::uuid`;
      return rows[0];
    }

    case "admin_unban_email": {
      if(!isAdmin(user))throw new Error("Снимать блокировки может только администратор.");
      const email=String(p.p_email||"").trim().toLowerCase();
      const rows=await sql`UPDATE public.mvp_auth_users SET is_banned=false,ban_reason=NULL,updated_at=now() WHERE lower(email)=${email} RETURNING id,email,is_banned`;
      if(!rows.length)throw new Error("Аккаунт не найден в Neon.");
      return rows[0];
    }

    case "admin_list_accounts": {
      if(!hasPermission(user,"manage_support"))throw new Error("Нет доступа к управлению аккаунтами.");
      return await sql`SELECT id AS user_id,email,username,role,permissions,is_banned,created_at FROM public.mvp_auth_users ORDER BY created_at DESC LIMIT 500`;
    }

    case "admin_update_account_access": {
      if(!isAdmin(user))throw new Error("Изменять роли может только администратор.");
      const id=String(p.p_user_id||"");
      const role=String(p.p_role||"player");
      if(!/^[0-9a-f-]{36}$/i.test(id)||!["player","moderator"].includes(role))throw new Error("Недопустимая роль или ID пользователя.");
      const target=await sql`SELECT email,role FROM public.mvp_auth_users WHERE id=${id}::uuid LIMIT 1`;
      if(!target.length)throw new Error("Пользователь не найден.");
      if(String(target[0].email).toLowerCase()===String(env.AUTH_ADMIN_EMAIL||"").toLowerCase())throw new Error("Нельзя изменить права главного администратора.");
      const permissions=role==="moderator"?cleanPermissions(p.p_permissions):{};
      const rows=await sql`UPDATE public.mvp_auth_users SET role=${role},permissions=${JSON.stringify(permissions)}::jsonb,updated_at=now() WHERE id=${id}::uuid RETURNING id AS user_id,email,username,role,permissions,is_banned`;
      return rows[0];
    }

    case "admin_list_banned_emails": {
      if(!hasPermission(user,"manage_bans"))throw new Error("Нет доступа к списку блокировок.");
      return await sql`SELECT email, COALESCE(ban_reason,'Аккаунт заблокирован администратором') AS reason FROM public.mvp_auth_users WHERE is_banned=true ORDER BY email LIMIT 500`;
    }

    case "admin_award_player_trophy": {
      if(!hasPermission(user,"manage_trophies"))throw new Error("Нет разрешения на выдачу кубков.");
      const playerId=String(p.p_player_id||"");
      const place=Number(p.p_place);
      const tournamentName=String(p.p_tournament_name||"").trim().slice(0,100);
      const teamId=String(p.p_team_id||"");
      const tournamentId=String(p.p_tournament_id||"");
      const customTrophyId=String(p.p_custom_trophy_id||"");
      if(!/^\d+$/.test(playerId)||!Number.isInteger(place)||place<1||place>16||!tournamentName)throw new Error("Проверь игрока, место и название события.");
      if(teamId&&!/^\d+$/.test(teamId))throw new Error("Некорректная команда.");
      if(tournamentId&&!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(tournamentId))throw new Error("Некорректный турнир.");
      const player=await sql`SELECT id FROM public.cs2_players WHERE id=${playerId}::bigint LIMIT 1`;
      if(!player.length)throw new Error("Игрок не найден.");
      if(teamId){const team=await sql`SELECT id FROM public.teams WHERE id=${teamId}::bigint LIMIT 1`;if(!team.length)throw new Error("Команда не найдена.");}
      if(tournamentId){const tournament=await sql`SELECT id FROM public.mvp_tournaments WHERE id=${tournamentId}::uuid LIMIT 1`;if(!tournament.length)throw new Error("Турнир не найден.");}
      let custom=null;
      if(customTrophyId){
        if(!/^\d+$/.test(customTrophyId))throw new Error("Некорректный собственный кубок.");
        const rows=await sql`SELECT id,name,description,image_url,is_featured FROM public.mvp_trophy_catalog WHERE id=${customTrophyId}::bigint LIMIT 1`;
        if(!rows.length)throw new Error("Кубок не найден в каталоге.");
        custom=rows[0];
      }
      const rows=await sql`INSERT INTO public.player_trophies(
        player_id,team_id,place,tournament_name,created_by,
        custom_trophy_name,custom_trophy_image_url,custom_trophy_description,custom_trophy_is_featured,tournament_id
      ) VALUES(
        ${playerId}::bigint,${teamId?Number(teamId):null},${place},${tournamentName},${user.id}::uuid,
        ${custom?.name||null},${custom?.image_url||null},${custom?.description||null},${!!custom?.is_featured},${tournamentId||null}::uuid
      ) RETURNING id,player_id,team_id,place,tournament_name,tournament_id,custom_trophy_name,custom_trophy_image_url,custom_trophy_description,custom_trophy_is_featured,awarded_at`;
      return rows[0];
    }

    case "admin_award_tournament_placements": {
      if(!user)throw new Error("Требуется вход.");
      const tournamentId=String(p.p_tournament_id||"");
      if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(tournamentId))throw new Error("Некорректный турнир.");
      const access=await sql`SELECT t.organizer_id,
        EXISTS(SELECT 1 FROM public.mvp_tournament_organizer_owners o WHERE o.organizer_id=t.organizer_id AND o.user_id=${user.id}::uuid) AS is_owner
        FROM public.mvp_tournaments t WHERE t.id=${tournamentId}::uuid LIMIT 1`;
      if(!access.length)throw new Error("Турнир не найден.");
      if(!access[0].is_owner&&!hasPermission(user,"manage_matches"))throw new Error("Нет разрешения фиксировать результаты турнира.");
      const placements=Array.isArray(p.p_placements)?p.p_placements:[];
      if(placements.length>32)throw new Error("Слишком много команд в итоговой таблице.");
      const rows=await sql`SELECT public.mvp_award_tournament_placements(${tournamentId}::uuid,${JSON.stringify(placements)}::jsonb) AS result`;
      return rows?.[0]?.result||null;
    }

    case "mvp_wipe_and_advance_season": {
      if(!isAdmin(user))throw new Error("Годовой архив и вайп может выполнять только главный администратор.");
      const nextYear=Number(p.p_next_year);
      if(!Number.isInteger(nextYear)||nextYear<2020||nextYear>2200)throw new Error("Некорректный год сезона.");
      // This operation intentionally calls a dedicated database function so the archive,
      // score reset, and season switch remain atomic. The Neon auth SQL migration installs this function.
      const rows=await sql`SELECT public.mvp_wipe_and_advance_season(${nextYear}) AS result`;
      return rows?.[0]?.result||null;
    }

    default:
      throw new Error("Эта административная операция ещё не перенесена.");
  }
}

export async function handleRpcRequest(request,env,cors){
  const url=new URL(request.url);
  if(url.pathname!=="/api/data/rpc")return null;
  if(request.method!=="POST")return fail("Method not allowed",405,cors);
  if (!env.HYPERDRIVE?.connectionString && !env.DATABASE_URL)return fail("Database connection is not configured",500,cors);
  try{
    const body=await request.json();
    const name=String(body.name||"");
    if(!/^[a-z_]{2,80}$/.test(name))return fail("Некорректное имя операции.",400,cors);
    const sql=getSql(env);
    const user=await getSessionUser(sql,request);
    const data=await runRpc(sql,user,name,body.args||{},env);
    return json({ok:true,data},200,cors);
  }catch(error){
    console.error("RPC request failed",error?.message||error);
    return fail(error?.message||"Ошибка операции.",400,cors);
  }
}
