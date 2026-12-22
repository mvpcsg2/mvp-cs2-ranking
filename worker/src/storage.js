import { getSql } from "./db.js";
import { getSessionUser } from "./auth.js";

const json=(data,status=200,cors={})=>new Response(JSON.stringify(data),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store",...cors}});
const fail=(error,status=400,cors={})=>json({ok:false,error},status,cors);
const MAX_BYTES=8*1024*1024;
const MUSIC_MAX_BYTES=30*1024*1024;
const TYPES=new Set(["image/png","image/jpeg","image/webp","image/gif"]);

function decodeAssetPath(path){
  try{
    const decoded=path.split("/").map(part=>decodeURIComponent(part));
    if(decoded.length!==2||decoded.some(part=>!part||part==="."||part===".."||part.includes("/")||part.includes("\\")))return "";
    if(!/^[a-z0-9._-]{1,120}$/i.test(decoded[1]))return "";
    const prefixAliases={"team-logo":"team-logos","team-player":"team-players"};
    const prefix=prefixAliases[decoded[0]]||decoded[0];
    if(!["site-logo","site-background","player-trophies","team-logos","team-players","team-request-logos","tournament-organizers","social-posts","homepage-featured","music"].includes(prefix))return "";
    return prefix+"/"+decoded[1];
  }catch{return "";}
}
async function allowed(sql,user,prefix){
  if(!user)return false;
  if(prefix==="team-request-logos"||prefix==="social-posts")return Boolean(user.email_verified_at);
  if(user.role==="admin")return true;
  if(user.role==="moderator"){
    if(prefix==="player-trophies")return user.permissions?.manage_trophies===true;
    if(prefix==="team-logos"||prefix==="team-players")return user.permissions?.manage_teams===true;
    if(prefix==="tournament-organizers")return user.permissions?.manage_matches===true;
    return prefix!=="music"&&user.permissions?.manage_site_settings===true;
  }
  if((prefix==="team-logos"||prefix==="team-players")&&user.email){
    const rows=await sql`
      SELECT 1 FROM public.mvp_team_captains c
      JOIN public.mvp_auth_users u ON u.id=c.user_id
      WHERE lower(u.email)=lower(${user.email}) AND u.email_verified_at IS NOT NULL LIMIT 1
    `;
    if(rows.length)return true;
  }
  return false;
}
async function musicAdmin(request,env){
  if(!env.HYPERDRIVE?.connectionString&&!env.DATABASE_URL)throw new Error("Database connection is not configured");
  const sql=getSql(env);
  const user=await getSessionUser(sql,request);
  return user?.role==="admin"?{sql,user}:null;
}
function musicUrl(request,key){
  const origin=new URL(request.url).origin;
  return origin+"/assets/"+key.split("/").map(encodeURIComponent).join("/");
}
// Browsers and operating systems report several MIME aliases for the same audio file.
const AUDIO_FORMATS={
  mp3:{ext:"mp3",mime:"audio/mpeg",aliases:["audio/mp3","audio/x-mp3","audio/mpeg3","audio/x-mpeg-3"]},
  m4a:{ext:"m4a",mime:"audio/mp4",aliases:["audio/x-m4a","audio/m4a","audio/x-mp4","video/mp4","application/mp4"]},
  ogg:{ext:"ogg",mime:"audio/ogg",aliases:["application/ogg","audio/x-ogg"]},
  oga:{ext:"ogg",mime:"audio/ogg",aliases:["application/ogg","audio/x-ogg"]},
  wav:{ext:"wav",mime:"audio/wav",aliases:["audio/x-wav","audio/wave","audio/vnd.wave"]},
  aac:{ext:"aac",mime:"audio/aac",aliases:["audio/x-aac","audio/aacp"]},
  webm:{ext:"webm",mime:"audio/webm",aliases:["video/webm"]},
  flac:{ext:"flac",mime:"audio/flac",aliases:["audio/x-flac"]}
};
async function detectAudio(file){
  const suffix=String(file.name||"").toLowerCase().split(".").pop();
  const format=Object.hasOwn(AUDIO_FORMATS,suffix)?AUDIO_FORMATS[suffix]:null;
  if(!format)return null;
  const type=String(file.type||"").split(";")[0].trim().toLowerCase();
  if(type&&type!=="application/octet-stream"&&type!==format.mime&&!format.aliases.includes(type))return null;
  const h=new Uint8Array(await file.slice(0,64).arrayBuffer());
  const at=(offset,word)=>Array.from(word).every((c,i)=>h[offset+i]===c.charCodeAt(0));
  const frame=h[0]===255&&(h[1]&224)===224;
  const valid={
    mp3:at(0,"ID3")||frame,
    m4a:at(4,"ftyp"),
    ogg:at(0,"OggS"),
    wav:at(0,"RIFF")&&at(8,"WAVE"),
    aac:at(0,"ADIF")||at(0,"ID3")||(h[0]===255&&(h[1]&246)===240),
    webm:h[0]===26&&h[1]===69&&h[2]===223&&h[3]===163,
    flac:at(0,"fLaC")||at(0,"ID3")
  };
  return valid[format.ext]?format:null;
}

export async function handleStorageRequest(request,env,cors){
  const url=new URL(request.url);
  if(url.pathname==="/api/music/settings"&&request.method==="GET"){
    try{
      const sql=getSql(env);
      const rows=await sql`SELECT setting_value FROM public.mvp_site_settings WHERE setting_key='music_enabled' LIMIT 1`;
      const value=rows[0]?.setting_value;
      const enabled=value==null?true:!["false","0","off","disabled"].includes(String(value).trim().toLowerCase());
      return json({ok:true,data:{enabled}},200,cors);
    }catch(error){console.error("Music settings read failed",error?.message||error);return fail("Не удалось загрузить настройки музыки.",503,cors);}
  }
  if(url.pathname==="/api/music/settings"&&request.method==="POST"){
    try{
      const auth=await musicAdmin(request,env);
      if(!auth)return fail("Изменять настройки музыки может только администратор.",403,cors);
      const body=await request.json();
      if(typeof body.enabled!=="boolean")return fail("Некорректное значение настройки.",400,cors);
      await auth.sql`INSERT INTO public.mvp_site_settings (setting_key,setting_value,updated_at,updated_by)
        VALUES ('music_enabled',${String(body.enabled)},now(),${auth.user.id}::uuid)
        ON CONFLICT (setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value,updated_at=now(),updated_by=EXCLUDED.updated_by`;
      return json({ok:true,data:{enabled:body.enabled}},200,cors);
    }catch(error){console.error("Music settings update failed",error?.message||error);return fail("Не удалось сохранить настройку музыки.",500,cors);}
  }
  if(url.pathname==="/api/music/tracks"&&request.method==="GET"){
    try{
      const sql=getSql(env);
      const rows=await sql`SELECT id,title,artist,playlist_name,object_key,mime_type,file_size,created_at FROM public.mvp_music_tracks WHERE is_published=true ORDER BY playlist_name ASC,created_at ASC`;
      return json({ok:true,data:rows.map(row=>({...row,audio_url:musicUrl(request,row.object_key)}))},200,cors);
    }catch(error){console.error("Music library read failed",error?.message||error);return fail("Не удалось загрузить музыкальную библиотеку.",503,cors);}
  }
  if(url.pathname==="/api/music/upload"){
    if(request.method!=="POST")return fail("Method not allowed",405,cors);
    if(!env.MVP_ASSETS)return fail("Cloudflare R2 binding MVP_ASSETS is not configured.",503,cors);
    try{
      const auth=await musicAdmin(request,env);
      if(!auth)return fail("Загружать музыку может только администратор.",403,cors);
      const form=await request.formData();
      const file=form.get("file");
      const title=String(form.get("title")||"").trim().slice(0,120);
      const artist=String(form.get("artist")||"").trim().slice(0,120);
      const playlist=String(form.get("playlist")||"Общее").trim().slice(0,80)||"Общее";
      if(!file||typeof file.arrayBuffer!=="function")return fail("Выбери аудиофайл.",400,cors);
      if(!title)return fail("Укажи название трека.",400,cors);
      if(file.size===0||file.size>MUSIC_MAX_BYTES)return fail("Файл пустой или превышает 30 МБ.",413,cors);
      const format=await detectAudio(file);
      if(!format)return fail("Формат не поддерживается или файл повреждён. Используй MP3, M4A, OGG, WAV, AAC, WEBM или FLAC.",415,cors);
      const {ext,mime:type}=format;
      const key="music/"+crypto.randomUUID()+"."+ext;
      await env.MVP_ASSETS.put(key,await file.arrayBuffer(),{httpMetadata:{contentType:type,cacheControl:"public, max-age=31536000, immutable"}});
      try{
        const rows=await auth.sql`INSERT INTO public.mvp_music_tracks (title,artist,playlist_name,object_key,mime_type,file_size,created_by) VALUES (${title},${artist},${playlist},${key},${type},${file.size},${auth.user.id}::uuid) RETURNING id,title,artist,playlist_name,object_key,mime_type,file_size,created_at`;
        const track=rows[0];
        return json({ok:true,data:{...track,audio_url:musicUrl(request,key)}},201,cors);
      }catch(error){await env.MVP_ASSETS.delete(key);throw error;}
    }catch(error){console.error("Music upload failed",error?.message||error);return fail(error?.message||"Не удалось загрузить трек.",500,cors);}
  }
  if(url.pathname.startsWith("/api/music/tracks/")&&request.method==="DELETE"){
    try{
      const auth=await musicAdmin(request,env);
      if(!auth)return fail("Удалять музыку может только администратор.",403,cors);
      const id=url.pathname.slice("/api/music/tracks/".length);
      if(!/^[0-9a-f-]{36}$/i.test(id))return fail("Некорректный ID трека.",400,cors);
      const rows=await auth.sql`DELETE FROM public.mvp_music_tracks WHERE id=${id}::uuid RETURNING object_key`;
      if(!rows.length)return fail("Трек не найден.",404,cors);
      await env.MVP_ASSETS?.delete(rows[0].object_key);
      return json({ok:true,data:{deleted:true}},200,cors);
    }catch(error){console.error("Music track deletion failed",error?.message||error);return fail("Не удалось удалить трек.",500,cors);}
  }
  if(url.pathname==="/api/storage/upload"){
    if(request.method!=="POST")return fail("Method not allowed",405,cors);
    if(!env.MVP_ASSETS)return fail("Cloudflare R2 binding MVP_ASSETS is not configured.",503,cors);
    const key=decodeAssetPath(url.searchParams.get("path")||"");
    if(!key)return fail("Некорректный путь к файлу.",400,cors);
    const prefix=key.split("/")[0];
    if(!env.HYPERDRIVE?.connectionString&&!env.DATABASE_URL)return fail("Database connection is not configured",500,cors);
    const sql=getSql(env);
    const sqlUser=await getSessionUser(sql,request);
    if(!(await allowed(sql,sqlUser,prefix)))return fail("Недостаточно прав для загрузки файла.",403,cors);
    const type=(request.headers.get("content-type")||"").split(";")[0].trim().toLowerCase();
    if(!TYPES.has(type))return fail("Поддерживаются только PNG, JPG, WebP и GIF.",415,cors);
    const buffer=await request.arrayBuffer();
    if(buffer.byteLength===0||buffer.byteLength>MAX_BYTES)return fail("Файл пустой или превышает 8 МБ.",413,cors);
    await env.MVP_ASSETS.put(key,buffer,{httpMetadata:{contentType:type,cacheControl:"public, max-age=31536000, immutable"}});
    return json({ok:true,data:{path:key}},201,cors);
  }
  if(url.pathname.startsWith("/assets/")&&request.method==="GET"){
    // Public, unauthenticated assets must send a consistent CORS header even when
    // initially requested without Origin by a normal <img> tag (immutable caches).
    const publicCors={...cors,"access-control-allow-origin":"*"};
    if(!env.MVP_ASSETS)return fail("Cloudflare R2 binding MVP_ASSETS is not configured.",503,publicCors);
    const key=decodeAssetPath(url.pathname.slice("/assets/".length));
    if(!key)return fail("Not found",404,publicCors);
    const object=await env.MVP_ASSETS.get(key);
    if(!object)return fail("Not found",404,publicCors);
    const headers=new Headers(publicCors);
    object.writeHttpMetadata(headers);
    headers.set("access-control-allow-origin","*");
    headers.set("etag",object.httpEtag);
    headers.set("cache-control","public, max-age=31536000, immutable");
    headers.set("x-content-type-options","nosniff");
    if(key.startsWith("music/"))headers.set("accept-ranges","bytes");
    return new Response(object.body,{headers});
  }
  return null;
}
