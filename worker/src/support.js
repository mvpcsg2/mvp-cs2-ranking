import { getSql } from "./db.js";
import { getSessionUser } from "./auth.js";

const json=(data,status=200,cors={})=>new Response(JSON.stringify(data),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store",...cors}});
const fail=(error,status=400,cors={})=>json({ok:false,error},status,cors);
const isStaff=user=>Boolean(user&&(user.role==="admin"||(user.role==="moderator"&&user.permissions?.manage_support===true)));
const clean=(value,max)=>String(value??"").trim().slice(0,max);
async function body(request){const raw=await request.text();if(raw.length>12000)throw new Error("Слишком большой запрос.");try{return JSON.parse(raw||"{}");}catch{throw new Error("Некорректный JSON.");}}
async function ticketAccess(sql,user,id){
  const rows=await sql`SELECT id,user_id,status,assigned_to FROM public.support_tickets WHERE id=${id}::bigint LIMIT 1`;
  if(!rows.length)throw new Error("Тикет не найден.");
  if(String(rows[0].user_id)!==String(user.id)&&!isStaff(user))throw new Error("Нет доступа к этому тикету.");
  return rows[0];
}
async function route(request,env,cors,sql){
  const url=new URL(request.url),path=url.pathname,method=request.method;
  const user=await getSessionUser(sql,request);
  if(!user)return fail("Войди в аккаунт CSTT.",401,cors);
  if(path==="/api/support/tickets"&&method==="GET"){
    const rows=isStaff(user)
      ?await sql`SELECT t.id,t.user_id,t.category,t.subject,t.description,t.status,t.assigned_to,t.created_at,t.updated_at,t.closed_at,u.username AS player_name,a.username AS assigned_name,(SELECT m.message FROM public.support_ticket_messages m WHERE m.ticket_id=t.id ORDER BY m.created_at DESC LIMIT 1) AS last_message,(SELECT m.sender_id FROM public.support_ticket_messages m WHERE m.ticket_id=t.id ORDER BY m.created_at DESC LIMIT 1) AS last_sender_id,(SELECT m.created_at FROM public.support_ticket_messages m WHERE m.ticket_id=t.id ORDER BY m.created_at DESC LIMIT 1) AS last_message_at FROM public.support_tickets t JOIN public.mvp_auth_users u ON u.id=t.user_id LEFT JOIN public.mvp_auth_users a ON a.id=t.assigned_to ORDER BY CASE t.status WHEN 'open' THEN 0 WHEN 'claimed' THEN 1 ELSE 2 END,t.updated_at DESC LIMIT 500`
      :await sql`SELECT id,user_id,category,subject,description,status,assigned_to,created_at,updated_at,closed_at,(SELECT message FROM public.support_ticket_messages m WHERE m.ticket_id=t.id ORDER BY created_at DESC LIMIT 1) AS last_message,(SELECT created_at FROM public.support_ticket_messages m WHERE m.ticket_id=t.id ORDER BY created_at DESC LIMIT 1) AS last_message_at FROM public.support_tickets t WHERE user_id=${user.id}::uuid
        AND NOT EXISTS (
          SELECT 1
          FROM public.support_ticket_messages latest
          WHERE latest.ticket_id=t.id
            AND latest.sender_id <> ${user.id}::uuid
            AND latest.created_at < now() - interval '3 days'
            AND NOT EXISTS (
              SELECT 1
              FROM public.support_ticket_messages newer
              WHERE newer.ticket_id=t.id
                AND newer.created_at > latest.created_at
            )
        )
        ORDER BY created_at DESC LIMIT 100`;
    return json({ok:true,tickets:rows},200,cors);
  }
  if(path==="/api/support/tickets"&&method==="POST"){
    const p=await body(request),category=clean(p.category,30),subject=clean(p.subject,120),description=clean(p.description,4000);
    if(!["support","bug","player_report"].includes(category))return fail("Выбери тип обращения.",400,cors);
    if(subject.length<3||description.length<10)return fail("Заполни тему и подробное описание (не менее 10 символов).",400,cors);
    if(category==="player_report"&&clean(p.reported_player,80).length<2)return fail("Укажи ник игрока, на которого отправляется жалоба.",400,cors);
    const fullDescription=category==="player_report"?"Игрок: "+clean(p.reported_player,80)+"\n\n"+description:description;
    const rows=await sql`INSERT INTO public.support_tickets(user_id,category,subject,description) VALUES(${user.id}::uuid,${category},${subject},${fullDescription}) RETURNING id,user_id,category,subject,description,status,assigned_to,created_at,updated_at,closed_at`;
    await sql`INSERT INTO public.support_ticket_messages(ticket_id,sender_id,message) VALUES(${rows[0].id},${user.id}::uuid,${description})`;
    return json({ok:true,ticket:rows[0]},201,cors);
  }
  if(path==="/api/support/tickets/messages"&&method==="GET"){
    const id=String(url.searchParams.get("id")||"");if(!/^\d+$/.test(id))return fail("Некорректный номер тикета.",400,cors);
    await ticketAccess(sql,user,id);
    const messages=await sql`SELECT m.id,m.ticket_id,m.sender_id,m.message,m.created_at,u.username AS sender_name FROM public.support_ticket_messages m JOIN public.mvp_auth_users u ON u.id=m.sender_id WHERE m.ticket_id=${id}::bigint ORDER BY m.created_at ASC LIMIT 500`;
    return json({ok:true,messages},200,cors);
  }
  if(path==="/api/support/tickets/message"&&method==="POST"){
    const p=await body(request),id=String(p.ticket_id||""),message=clean(p.message,4000);
    if(!/^\d+$/.test(id)||!message)return fail("Напиши сообщение.",400,cors);
    const ticket=await ticketAccess(sql,user,id);
    if(ticket.status==="closed")return fail("Тикет закрыт. Создай новое обращение, если нужна дополнительная помощь.",409,cors);
    if(isStaff(user)&&ticket.status==="claimed"&&String(ticket.assigned_to)!==String(user.id)&&user.role!=="admin")return fail("Тикет уже принят другим модератором.",403,cors);
    if(isStaff(user)&&ticket.status==="open"){
      const claimed=await sql`UPDATE public.support_tickets SET status='claimed',assigned_to=${user.id}::uuid,updated_at=now() WHERE id=${id}::bigint AND status='open' RETURNING id`;
      if(!claimed.length){const fresh=await ticketAccess(sql,user,id);if(String(fresh.assigned_to)!==String(user.id))return fail("Тикет уже принял другой модератор.",409,cors);}
    }
    await sql`INSERT INTO public.support_ticket_messages(ticket_id,sender_id,message) VALUES(${id}::bigint,${user.id}::uuid,${message})`;
    await sql`UPDATE public.support_tickets SET updated_at=now() WHERE id=${id}::bigint`;
    return json({ok:true,sent:true},200,cors);
  }
  if(path==="/api/support/tickets/claim"&&method==="POST"){
    if(!isStaff(user))return fail("Нужны права поддержки.",403,cors);
    const p=await body(request),id=String(p.ticket_id||"");if(!/^\d+$/.test(id))return fail("Некорректный тикет.",400,cors);
    const rows=await sql`UPDATE public.support_tickets SET status='claimed',assigned_to=${user.id}::uuid,updated_at=now() WHERE id=${id}::bigint AND status='open' AND assigned_to IS NULL RETURNING id,status,assigned_to`;
    if(!rows.length){const existing=await ticketAccess(sql,user,id);if(existing.status==="claimed"&&String(existing.assigned_to)===String(user.id))return json({ok:true,ticket:existing},200,cors);return fail(existing.status==="closed"?"Тикет уже закрыт.":"Тикет уже принят другим модератором.",409,cors);}
    return json({ok:true,ticket:rows[0]},200,cors);
  }
  if(path==="/api/support/tickets/close"&&method==="POST"){
    if(!isStaff(user))return fail("Нужны права поддержки.",403,cors);
    const p=await body(request),id=String(p.ticket_id||"");if(!/^\d+$/.test(id))return fail("Некорректный тикет.",400,cors);
    const ticket=await ticketAccess(sql,user,id);
    if(ticket.status==="claimed"&&String(ticket.assigned_to)!==String(user.id)&&user.role!=="admin")return fail("Закрыть тикет может назначенный модератор или администратор.",403,cors);
    const rows=await sql`UPDATE public.support_tickets SET status='closed',closed_at=now(),updated_at=now() WHERE id=${id}::bigint AND status<>'closed' RETURNING id,status`;
    if(!rows.length)return fail("Тикет уже закрыт или не найден.",404,cors);
    return json({ok:true,ticket:rows[0]},200,cors);
  }
  return null;
}
export async function handleSupportRequest(request,env,cors){
  if(!new URL(request.url).pathname.startsWith("/api/support/"))return null;
  if(!env.HYPERDRIVE?.connectionString&&!env.DATABASE_URL)return fail("Database connection is not configured",500,cors);
  try{return await route(request,env,cors,getSql(env));}
  catch(error){console.error("Support ticket endpoint failed",error?.message||error);return fail(error?.message||"Ошибка тикета.",400,cors);}
}
