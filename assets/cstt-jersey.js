/* CSTT Jersey Studio - locally composed from the supplied transparent base.
   No player photo is altered, and nothing uploads until selected slots are applied. */
(() => {
  'use strict';
  const TEMPLATE='/assets/cstt-jersey-template.webp';
  const SIZE=900;
  const root=document;
  const $=(node,selector)=>node.querySelector(selector);
  const makeCanvas=(w,h=w)=>{const c=root.createElement('canvas');c.width=w;c.height=h;return c;};
  const getColor=(value,fallback='#202c46')=>/^#[0-9a-f]{6}$/i.test(String(value||''))?String(value):fallback;
  const rgb=color=>[1,3,5].map(i=>parseInt(color.slice(i,i+2),16));
  const mix=(color,other,p)=>'#'+rgb(color).map((v,i)=>Math.round(v*(1-p)+rgb(other)[i]*p).toString(16).padStart(2,'0')).join('');
  const brightness=color=>rgb(color).reduce((a,v,i)=>a+v*[.2126,.7152,.0722][i],0);
  const defaultAccent=base=>brightness(base)>155?mix(base,'#0e2035',.66):mix(base,'#ffffff',.38);
  const contrast=base=>brightness(base)>145?'#182132':'#f3f5ff';
  const cache=new Map();
  function loadImage(src){
    if(!src)return Promise.resolve(null);
    if(cache.has(src))return cache.get(src);
    const task=new Promise(resolve=>{
      const img=new Image();let done=false;
      const finish=value=>{if(done)return;done=true;clearTimeout(timer);img.onload=img.onerror=null;resolve(value);};
      const timer=setTimeout(()=>finish(null),6500);
      if(!/^(data:|blob:)/.test(src))img.crossOrigin='anonymous';
      img.onload=()=>finish(img);img.onerror=()=>finish(null);img.src=src;
    });
    cache.set(src,task);
    if(cache.size>24)cache.delete(cache.keys().next().value);
    task.then(img=>{if(!img&&cache.get(src)===task)cache.delete(src);});
    return task;
  }
  function safeSrc(value){
    const src=String(value||'').trim();if(!src)return '';
    try{
      const url=new URL(src,location.href);
      if(url.protocol==='data:')return /^data:image\/(?:png|webp|jpeg|gif|svg\+xml)[;,]/i.test(url.href)?url.href:'';
      if(!['http:','https:','blob:'].includes(url.protocol))return '';
      if(url.origin==='https://mvp-cs2-api.mvpcsgo2.workers.dev'&&url.pathname.startsWith('/assets/'))url.searchParams.set('cstt_image_cors','2');
      return url.href;
    }catch(_){return '';}
  }
  function drawFit(ctx,img,cx,cy,w,h){
    if(!img)return;
    const iw=img.naturalWidth||img.width,ih=img.naturalHeight||img.height;
    if(!iw||!ih)return;
    const k=Math.min(w/iw,h/ih);
    ctx.drawImage(img,cx-iw*k/2,cy-ih*k/2,iw*k,ih*k);
  }
  function poly(ctx,points,color,alpha=1){
    ctx.save();ctx.globalAlpha=alpha;ctx.fillStyle=color;ctx.beginPath();
    points.forEach(([x,y],i)=>i?ctx.lineTo(x*SIZE,y*SIZE):ctx.moveTo(x*SIZE,y*SIZE));
    ctx.closePath();ctx.fill();ctx.restore();
  }
  function word(ctx,value,x,y,px,color){
    ctx.save();ctx.fillStyle=color;ctx.font='italic 900 '+Math.round(px*SIZE)+'px Arial, sans-serif';
    ctx.textAlign='center';ctx.textBaseline='middle';ctx.fillText(String(value||''),x*SIZE,y*SIZE,SIZE*.24);ctx.restore();
  }
  let baseMask=null;
  function getBase(template){
    if(baseMask&&baseMask.template===template)return baseMask;
    const base=makeCanvas(SIZE),ctx=base.getContext('2d',{willReadFrequently:true});
    ctx.drawImage(template,0,0,SIZE,SIZE);
    const source=ctx.getImageData(0,0,SIZE,SIZE);
    const mask=makeCanvas(SIZE),mc=mask.getContext('2d'),image=mc.createImageData(SIZE,SIZE);
    const pixels=source.data,regions=new Float32Array(SIZE*SIZE);
    for(let i=0,p=0;i<regions.length;i++,p+=4){
      const y=Math.floor(i/SIZE)/SIZE;
      if(y<.365||pixels[p+3]===0)continue;
      const lo=Math.min(pixels[p],pixels[p+1],pixels[p+2]),hi=Math.max(pixels[p],pixels[p+1],pixels[p+2]);
      // Only neutral white cloth from this exact template, never black head/hair/arms.
      const cloth=Math.max(0,Math.min(1,(lo-82)/72))*Math.max(0,Math.min(1,(45-(hi-lo))/25));
      regions[i]=cloth;
      image.data[p]=image.data[p+1]=image.data[p+2]=255;
      image.data[p+3]=Math.round(pixels[p+3]*cloth);
    }
    mc.putImageData(image,0,0);
    baseMask={template,source,mask,regions};return baseMask;
  }
  // V2: fabric design, independently editable print layers, team-specific local drafts.
  const clamp=(n,min,max,fallback=min)=>Number.isFinite(Number(n))?Math.max(min,Math.min(max,Number(n))):fallback;
  const choose=(v,options,fallback)=>options.includes(v)?v:fallback;
  const esc=value=>String(value??'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
  const PATTERNS=[['plain','Чистая'],['chevrons','Шевроны'],['stripes','Диагональ'],['triangles','Геометрия'],['split','Две половины'],['gradient','Градиент'],['waves','Волны'],['grid','Техно-сетка'],['hex','Соты'],['racing','Speed'],['shards','Осколки'],['dots','Пиксели']];
  const LAYERS=[['crest','Логотип команды'],['cstt','CSTT'],['ect','ECT'],['flag','Флаг'],['team','Название команды'],['nickname','Ник игрока'],['number','Номер игрока'],['custom','Доп. надпись']];
  const IMAGE_LAYERS=['crest','cstt','ect','flag'];
  const FONTS=[['sport','Спортивный'],['bold','Жирный'],['condensed','Узкий'],['regular','Обычный'],['mono','Моноширинный']];
  const FONT_MAP={sport:'italic 900',bold:'900',condensed:'800',regular:'500',mono:'700'};
  const FONT_FAMILY={sport:'Arial, sans-serif',bold:'Arial, sans-serif',condensed:'Impact, "Arial Narrow", sans-serif',regular:'Arial, sans-serif',mono:'monospace'};
  const layer=(x,y,size,extra={})=>({x,y,size,rotation:0,opacity:100,enabled:true,mode:'image',tint:'original',matte:'auto',font:'sport',color:'auto',...extra});
  function defaults(team={}){
    const base=getColor(team.profile_color,'#202c46'),accent=defaultAccent(base);
    return {base,accent,sleeve:mix(base,'#020817',.40),collar:accent,side:mix(base,'#020817',.32),pattern:'chevrons',intensity:44,density:5,texture:28,trim:65,light:55,
      teamText:'',customText:'',nickname:false,number:false,layers:{
        crest:layer(50,66,21),cstt:layer(34,56,8,{tint:'original'}),ect:layer(66,56,8,{tint:'auto'}),flag:layer(50,53,6,{matte:'none'}),
        team:layer(50,78,4,{mode:'text'}),nickname:layer(50,85,3.8,{mode:'text',enabled:false}),number:layer(50,91,5,{mode:'text',enabled:false}),custom:layer(50,92,3,{mode:'text',enabled:false})
      }};
  }
  function normalize(value,team={}){
    const d=defaults(team),v=value&&typeof value==='object'?value:{};
    for(const key of ['base','accent','sleeve','collar','side'])d[key]=getColor(v[key],d[key]);
    d.pattern=choose(v.pattern,PATTERNS.map(p=>p[0]),d.pattern);
    for(const key of ['intensity','texture','trim','light'])d[key]=clamp(v[key],0,100,d[key]);
    d.density=Math.round(clamp(v.density,2,12,d.density));
    d.teamText=typeof v.teamText==='string'?v.teamText.slice(0,40):'';d.customText=typeof v.customText==='string'?v.customText.slice(0,40):'';
    for(const [key] of LAYERS){
      const o=v.layers?.[key],a=d.layers[key];if(!o||typeof o!=='object')continue;
      a.x=clamp(o.x,10,90,a.x);a.y=clamp(o.y,44,97,a.y);a.size=clamp(o.size,IMAGE_LAYERS.includes(key)?2:1,IMAGE_LAYERS.includes(key)?43:10,a.size);
      a.rotation=clamp(o.rotation,-180,180,0);a.opacity=clamp(o.opacity,0,100,100);
      a.enabled=typeof o.enabled==='boolean'?o.enabled:a.enabled;
      a.mode=IMAGE_LAYERS.includes(key)&&key!=='flag'?choose(o.mode,['image','text'],'image'):a.mode;
      a.tint=choose(o.tint,['original','auto','white','black'],a.tint);a.matte=choose(o.matte,['auto','none','white','black'],a.matte);
      a.font=choose(o.font,FONTS.map(p=>p[0]),a.font);a.color=o.color==='auto'?'auto':getColor(o.color,'#ffffff');
    }
    return d;
  }
  const presets={
    night:{base:'#101520',accent:'#4985eb',sleeve:'#0a101a',collar:'#4985eb',side:'#141e32',pattern:'racing',intensity:72},
    frost:{base:'#e6e9f0',accent:'#3764a9',sleeve:'#c9d4e5',collar:'#2b4a75',side:'#c6d3e6',pattern:'grid',intensity:38},
    fire:{base:'#19121b',accent:'#f05234',sleeve:'#111019',collar:'#f05234',side:'#371722',pattern:'shards',intensity:75},
    royal:{base:'#201535',accent:'#a275ed',sleeve:'#15101f',collar:'#a275ed',side:'#30204b',pattern:'chevrons',intensity:60},
    midnight:{base:'#08090c',accent:'#dad0b6',sleeve:'#131313',collar:'#cbb688',side:'#1c1b19',pattern:'plain',intensity:0},
    green:{base:'#122c29',accent:'#48c6a9',sleeve:'#0c1519',collar:'#48c6a9',side:'#18433b',pattern:'hex',intensity:45}
  };
  let fabricCache=null;
  function paintFabric(template,d){
    const key=JSON.stringify([d.base,d.accent,d.sleeve,d.collar,d.side,d.pattern,d.intensity,d.density,d.texture,d.trim,d.light]);
    if(fabricCache?.template===template&&fabricCache.key===key)return fabricCache.canvas;
    const {source,mask,regions}=getBase(template),canvas=makeCanvas(SIZE),ctx=canvas.getContext('2d',{willReadFrequently:true});
    const color=makeCanvas(SIZE),o=color.getContext('2d',{willReadFrequently:true});
    o.fillStyle=d.base;o.fillRect(0,0,SIZE,SIZE);
    const strength=d.intensity/100,N=d.density,trim=d.trim/100,A=d.accent;
    // Pattern fields are painted on an opaque fabric map before the original folds are reapplied.
    if(d.pattern==='split'){
      poly(o,[[.5,0],[1,0],[1,1],[.5,1]],A,strength*.85);
    }else if(d.pattern==='gradient'){
      const g=o.createLinearGradient(0,SIZE*.46,SIZE*.75,SIZE);g.addColorStop(0,d.base);g.addColorStop(1,mix(d.base,A,strength));o.fillStyle=g;o.fillRect(0,0,SIZE,SIZE);
    }else if(d.pattern==='chevrons'){
      for(let k=0;k<N+3;k++){const y=.53+k*.52/N;poly(o,[[0,y],[.5,y+.16],[1,y],[1,y+.022],[.5,y+.182],[0,y+.022]],A,strength*.65);}
    }else if(d.pattern==='stripes'){
      for(let k=-N;k<N*2;k++){const x=k/N;poly(o,[[x,.38],[x+.28/N,.38],[x+.55,1],[x+.55+.28/N,1]],A,strength*.7);}
    }else if(d.pattern==='triangles'||d.pattern==='shards'){
      for(let k=0;k<N+3;k++){const x=(k*0.319)%1,y=.48+(k*0.173)%0.47;poly(o,[[x,y],[x+.22,y+.07],[x-.12,y+.23]],A,strength*(d.pattern==='shards'?.38:.22));poly(o,[[1-x,y],[.78-x,y+.04],[1.08-x,y+.22]],A,strength*.28);}
    }else if(d.pattern==='waves'){
      o.save();o.strokeStyle=A;o.globalAlpha=strength*.65;o.lineWidth=SIZE*.013;for(let k=0;k<N+2;k++){const y=SIZE*(.4+k*.58/N);o.beginPath();o.moveTo(0,y);o.bezierCurveTo(SIZE*.3,y-SIZE*.16,SIZE*.66,y+SIZE*.16,SIZE,y);o.stroke();}o.restore();
    }else if(d.pattern==='grid'||d.pattern==='hex'||d.pattern==='dots'){
      o.save();o.strokeStyle=A;o.fillStyle=A;o.globalAlpha=strength*.48;o.lineWidth=2;const step=SIZE/(N*2.7);
      for(let y=SIZE*.43;y<SIZE+step;y+=step)for(let x=0;x<SIZE+step;x+=step){
        if(d.pattern==='dots'){o.fillRect(x,y,step*.20,step*.20);}
        else if(d.pattern==='grid'){o.strokeRect(x,y,step*.95,step*.95);}
        else {const cx=x+((Math.round(y/step)%2)*step*.5);o.beginPath();for(let j=0;j<6;j++){const a=j*Math.PI/3,px=cx+Math.cos(a)*step*.55,py=y+Math.sin(a)*step*.55;j?o.lineTo(px,py):o.moveTo(px,py);}o.closePath();o.stroke();}
      }o.restore();
    }else if(d.pattern==='racing'){
      poly(o,[[.05,.42],[.25,.42],[.94,1],[.70,1]],A,strength*.85);poly(o,[[.29,.42],[.32,.42],[1,1],[.96,1]],A,strength);
    }
    // Separate sleeve panels, collar, side panels and piping. All clipped by the garment mask below.
    poly(o,[[0,.37],[.31,.37],[.39,.51],[.27,.62],[.23,1],[0,1]],d.sleeve,.88);
    poly(o,[[1,.37],[.69,.37],[.61,.51],[.73,.62],[.77,1],[1,1]],d.sleeve,.88);
    poly(o,[[.18,.79],[.25,.70],[.30,1],[.20,1]],d.side,.92);
    poly(o,[[.82,.79],[.75,.70],[.70,1],[.80,1]],d.side,.92);
    const t=.008+trim*.015;
    poly(o,[[.13,.53],[.33,.42],[.39,.48],[.2,.60],[.11,.78],[.11-t,.78],[.2-t,.59]],A,trim);
    poly(o,[[.87,.53],[.67,.42],[.61,.48],[.80,.60],[.89,.78],[.89+t,.78],[.80+t,.59]],A,trim);
    poly(o,[[.25,.72],[.25+t,.72],[.31,1],[.31-t,1]],A,trim);
    poly(o,[[.75,.72],[.75-t,.72],[.69,1],[.69+t,1]],A,trim);
    poly(o,[[.345,.385],[.39,.392],[.50,.482],[.61,.392],[.655,.385],[.635,.426],[.50,.515],[.365,.426]],d.collar,.98);
    const paint=o.getImageData(0,0,SIZE,SIZE).data,output=ctx.createImageData(SIZE,SIZE),pixels=output.data;pixels.set(source.data);
    const tex=d.texture/100,shade=d.light/100;
    for(let i=0,p=0;i<regions.length;i++,p+=4){
      const a=regions[i];if(!a)continue;
      const x=i%SIZE,y=(i/SIZE)|0,l=(source.data[p]+source.data[p+1]+source.data[p+2])/3;
      const weave=(((x+y)&3)===0?1:((x-y)&3)===0?-1:0)*tex*4.5;
      const light=(l/255-1)*(.72+shade*.5),spec=Math.max(0,(l-195)/60)*shade*.12;
      for(let c=0;c<3;c++){const raw=paint[p+c],v=raw*(1+light)+(255-raw)*spec+weave;pixels[p+c]=source.data[p+c]*(1-a)+v*a;}
    }
    ctx.putImageData(output,0,0);
    fabricCache={template,key,canvas};return canvas;
  }
  // Clean only logo matte touching the edge. Transparent marks and interior detail are kept.
  const cleanedCache=new WeakMap();
  function cleanLogo(img,matte='auto',tint='original'){
    if(!img)return null;
    let entries=cleanedCache.get(img);if(!entries){entries=new Map();cleanedCache.set(img,entries);}
    const key=matte+':'+tint;if(entries.has(key))return entries.get(key);
    const iw=img.naturalWidth||img.width,ih=img.naturalHeight||img.height;
    if(!iw||!ih)return null;
    const scale=Math.min(1,420/Math.max(iw,ih)),w=Math.max(1,Math.round(iw*scale)),h=Math.max(1,Math.round(ih*scale));
    const c=makeCanvas(w,h),ctx=c.getContext('2d',{willReadFrequently:true});ctx.drawImage(img,0,0,w,h);
    const id=ctx.getImageData(0,0,w,h),a=id.data,total=w*h;
    let transparent=0;for(let p=3;p<a.length;p+=4)if(a[p]<32)transparent++;
    const corners=[0,w-1,(h-1)*w,h*w-1].map(i=>[a[i*4],a[i*4+1],a[i*4+2],a[i*4+3]]);
    const neutral=corners.every(c=>c[3]>230&&Math.max(...c.slice(0,3))-Math.min(...c.slice(0,3))<28);
    let bg=matte;
    if(bg==='auto')bg=transparent>total*.025?'none':neutral&&corners.every(c=>Math.max(...c.slice(0,3))<65)?'black':neutral&&corners.every(c=>Math.min(...c.slice(0,3))>200)?'white':'none';
    if(bg==='white'||bg==='black'){
      const seen=new Uint8Array(total),queue=new Int32Array(total);let start=0,end=0;
      const visit=i=>{if(i<0||i>=total||seen[i])return;seen[i]=1;const p=i*4,min=Math.min(a[p],a[p+1],a[p+2]),max=Math.max(a[p],a[p+1],a[p+2]);if(a[p+3]<8||(max-min<30&&(bg==='white'?min>215:max<45)))queue[end++]=i;};
      for(let x=0;x<w;x++){visit(x);visit((h-1)*w+x);}for(let y=0;y<h;y++){visit(y*w);visit(y*w+w-1);}
      while(start<end){const i=queue[start++],x=i%w,y=(i/w)|0;a[i*4+3]=0;if(x)visit(i-1);if(x<w-1)visit(i+1);if(y)visit(i-w);if(y<h-1)visit(i+w);}
    }
    let x0=w,y0=h,x1=-1,y1=-1;
    for(let i=0;i<total;i++){const p=i*4;if(a[p+3]>16){const x=i%w,y=(i/w)|0;x0=Math.min(x0,x);y0=Math.min(y0,y);x1=Math.max(x1,x);y1=Math.max(y1,y);if(tint==='white'||tint==='black'){const v=tint==='white'?255:17;a[p]=a[p+1]=a[p+2]=v;}}}
    if(x1<0||y1<0)return null;
    ctx.putImageData(id,0,0);const out=makeCanvas(x1-x0+1,y1-y0+1);out.getContext('2d').drawImage(c,x0,y0,out.width,out.height,0,0,out.width,out.height);
    entries.set(key,out);return out;
  }
  function layerText(key,d,opts){
    if(key==='crest')return opts.tag||opts.name||'TEAM';
    if(key==='cstt'||key==='ect')return key.toUpperCase();
    if(key==='flag')return opts.country||'';
    if(key==='team')return d.teamText||opts.name||opts.tag||'';
    if(key==='nickname')return opts.nickname||'PLAYER';
    if(key==='number')return opts.number||'01';
    return d.customText;
  }
  function render(canvas,opts){
    const d=normalize(opts.design||opts,{profile_color:opts.base});
    canvas.width=canvas.height=SIZE;
    const ctx=canvas.getContext('2d');
    ctx.drawImage(paintFabric(opts.template,d),0,0);
    const overlay=makeCanvas(SIZE),o=overlay.getContext('2d'),{mask,source}=getBase(opts.template);
    const bounds={};
    for(const [key] of LAYERS){
      const a=d.layers[key];if(!a.enabled||a.opacity===0)continue;
      const x=a.x*SIZE/100,y=a.y*SIZE/100,s=a.size*SIZE/100;let w=s,h=s;
      const logo=IMAGE_LAYERS.includes(key)&&a.mode==='image'?opts[key]:null;
      const tint=a.tint==='auto'?(brightness(d.base)>150?'black':'white'):a.tint;
      const img=logo?cleanLogo(logo,a.matte,tint):null;
      o.save();o.translate(x,y);o.rotate(a.rotation*Math.PI/180);o.globalAlpha=a.opacity/100*.98;
      if(img){
        const scale=Math.min(s/img.width,(key==='flag'?s*.68:s)/img.height);w=img.width*scale;h=img.height*scale;
        o.drawImage(img,-w/2,-h/2,w,h);
      }else{
        const str=layerText(key,d,opts);if(!str){o.restore();continue;}
        const font=IMAGE_LAYERS.includes(key)?s*.42:s;
        o.font=FONT_MAP[a.font]+' '+Math.round(font)+'px '+FONT_FAMILY[a.font];o.textAlign='center';o.textBaseline='middle';
        o.fillStyle=a.color==='auto'?contrast(d.base):a.color;
        const maxWidth=SIZE*(IMAGE_LAYERS.includes(key)?a.size/100*1.4:.6);
        w=Math.min(o.measureText(str).width,maxWidth);h=font*1.23;o.fillText(str,0,0,maxWidth);
      }
      o.restore();bounds[key]={x:x/SIZE,y:y/SIZE,w:w/SIZE,h:h/SIZE,rotation:a.rotation};
    }
    // Fabric print follows the original fabric shading instead of sitting as a glossy sticker.
    const print=o.getImageData(0,0,SIZE,SIZE),pixels=print.data;
    for(let p=0;p<pixels.length;p+=4){if(!pixels[p+3])continue;const l=(source.data[p]+source.data[p+1]+source.data[p+2])/3,shade=.72+.28*l/255;pixels[p]*=shade;pixels[p+1]*=shade;pixels[p+2]*=shade;}
    o.putImageData(print,0,0);o.globalCompositeOperation='destination-in';o.drawImage(mask,0,0);ctx.drawImage(overlay,0,0);
    return bounds;
  }
  function downloadFile(name,url){const a=root.createElement('a');a.download=name;a.href=url; a.click();}
  function options(items){return items.map(([v,label])=>'<option value="'+esc(v)+'">'+esc(label)+'</option>').join('');}
  function field(key,label,type,extra=''){return '<label class="j2-field"><span>'+label+'</span><input data-j2-design="'+key+'" type="'+type+'" '+extra+'></label>';}
  function range(key,label,min,max,step=1){return '<label class="j2-range"><span>'+label+' <output data-j2-out="'+key+'"></output></span><input data-j2-design="'+key+'" type="range" min="'+min+'" max="'+max+'" step="'+step+'"></label>';}
  function lrange(key,label,min,max,step=1){return '<label class="j2-range"><span>'+label+' <output data-j2-lout="'+key+'"></output></span><input data-j2-layer="'+key+'" type="range" min="'+min+'" max="'+max+'" step="'+step+'"></label>';}
  function mount(host,config){
    if(!host||host.dataset.jerseyMounted==='true')return;
    host.dataset.jerseyMounted='true';
    host.className='cstt-jersey-studio cstt-jersey-v2';
    const initialTeam=config.getTeam();
    const draftKey=config.draftKey||('cstt-jersey-v2:'+String(initialTeam.id||initialTeam.tag||initialTeam.name||'new'));
    let d=defaults(initialTeam),selected='crest',tab='design',choices=new Set(),lastRoster='',previewSlot=0,loaded=null,bounds={},ready=false,working=false,version=0,undo=[],redo=[],lastSaved='';
    try{const saved=localStorage.getItem(draftKey);if(saved)d=normalize(JSON.parse(saved),initialTeam);}catch(_){}
    host.innerHTML='<header class="j2-header"><div><div class="j2-title">CSTT Jersey Studio</div><small>Редактор игровой формы команды</small></div><div class="j2-head-actions"><button type="button" class="btn" data-j2-act="undo" title="Отменить">↶</button><button type="button" class="btn" data-j2-act="redo" title="Повторить">↷</button><button type="button" class="btn" data-j2-act="reset">Сброс</button></div></header>'+
      '<div class="j2-shell"><div class="j2-preview"><div class="j2-preview-bar"><strong>Предпросмотр</strong><select data-j2-preview aria-label="Игрок для предпросмотра"></select></div><div class="j2-stage" data-backdrop="dark"><canvas width="900" height="900" aria-label="Форма. Выбери объект и перетащи по ткани"></canvas><div class="j2-selection" hidden></div></div><div class="j2-stage-footer"><span data-j2-caption></span><div class="j2-backdrops"><button type="button" data-j2-bg="dark" aria-label="Тёмный фон" title="Тёмный фон"></button><button type="button" data-j2-bg="light" aria-label="Светлый фон" title="Светлый фон"></button><button type="button" data-j2-bg="checker" aria-label="Прозрачный фон" title="Прозрачный фон"></button></div></div><div class="j2-preview-actions"><button type="button" class="btn" data-j2-act="png" disabled>Скачать PNG</button><button type="button" class="btn" data-j2-act="webp" disabled>WebP</button></div></div>'+
      '<div class="j2-panel"><nav class="j2-tabs" aria-label="Настройки формы"><button type="button" data-j2-tab="design">Дизайн</button><button type="button" data-j2-tab="layers">Объекты</button><button type="button" data-j2-tab="players">Игроки</button></nav>'+
      '<section data-j2-page="design"><div class="j2-section-head"><strong>Готовые стили</strong><button class="btn" type="button" data-j2-act="team">Цвет команды</button></div><div class="j2-presets">'+Object.entries(presets).map(([k,p],i)=>'<button type="button" data-j2-preset="'+k+'" style="--preset-base:'+p.base+';--preset-accent:'+p.accent+'"><i></i><span>'+['Night','Frost','Heat','Royal','Elite','Mint'][i]+'</span></button>').join('')+'</div><h4>Цвет ткани</h4><div class="j2-colorgrid">'+field('base','Основа','color')+field('accent','Акцент','color')+field('sleeve','Рукава','color')+field('collar','Воротник','color')+field('side','Боковые панели','color')+'</div><h4>Рисунок и материал</h4><label class="j2-field"><span>Узор</span><select data-j2-design="pattern">'+options(PATTERNS)+'</select></label>'+range('intensity','Насыщенность узора',0,100)+range('density','Плотность узора',2,12)+range('trim','Контраст кантов',0,100)+range('texture','Текстура ткани',0,100)+range('light','Свет и складки',0,100)+'</section>'+
      '<section data-j2-page="layers" hidden><div class="j2-layer-list"></div><div class="j2-section-head"><strong data-j2-layer-title></strong><button class="btn" type="button" data-j2-act="layer-reset">Сбросить объект</button></div><small>Перетаскивай объект на форме или изменяй точные параметры.</small><div class="j2-layout-fields"><label class="j2-field"><span>Показывать</span><input type="checkbox" data-j2-layer="enabled"></label><label class="j2-field" data-j2-image-mode><span>Вид знака</span><select data-j2-layer="mode">'+options([['image','Логотип'],['text','Текст']])+'</select></label><div data-j2-image-opts><label class="j2-field"><span>Фон логотипа</span><select data-j2-layer="matte">'+options([['auto','Автоматически'],['none','Оставить'],['black','Убрать чёрный'],['white','Убрать белый']])+'</select></label><label class="j2-field"><span>Цвет знака</span><select data-j2-layer="tint">'+options([['original','Оригинальный'],['auto','Контрастный'],['white','Белый'],['black','Чёрный']])+'</select></label></div><div data-j2-text-opts><label class="j2-field"><span>Шрифт</span><select data-j2-layer="font">'+options(FONTS)+'</select></label><label class="j2-field"><span>Автоцвет</span><input type="checkbox" data-j2-auto-color></label><label class="j2-field"><span>Цвет текста</span><input type="color" data-j2-layer="color"></label></div><div data-j2-team-text>'+field('teamText','Название','text','maxlength="40" placeholder="Название команды"')+'</div><div data-j2-custom-text>'+field('customText','Надпись','text','maxlength="40" placeholder="Твой текст"')+'</div>'+lrange('x','Позиция X',10,90,.5)+lrange('y','Позиция Y',44,97,.5)+lrange('size','Размер',1,43,.5)+lrange('rotation','Поворот',-180,180,1)+lrange('opacity','Прозрачность',0,100)+'</div><div class="j2-layer-align"><button class="btn" type="button" data-j2-act="center">По центру</button><button class="btn" type="button" data-j2-act="mirror">Отразить по X</button></div></section>'+
      '<section data-j2-page="players" hidden><div class="j2-section-head"><strong>Основной состав</strong><div><button type="button" class="btn" data-j2-act="all">Все</button><button type="button" class="btn" data-j2-act="none">Снять</button></div></div><div class="j2-players"></div><label class="j2-field"><span>Ник на форме каждого игрока</span><input type="checkbox" data-j2-personal="nickname"></label><label class="j2-field"><span>Номер по позиции в составе</span><input type="checkbox" data-j2-personal="number"></label><small>Старые формы конструктора выбраны автоматически. Обычные фотографии заменяются только по твоему выбору и после подтверждения.</small></section>'+
      '<footer class="j2-footer"><div class="j2-template-actions"><button class="btn" type="button" data-j2-act="save">Сохранить шаблон</button><button class="btn" type="button" data-j2-act="export">Экспорт</button><button class="btn" type="button" data-j2-act="import">Импорт</button><input type="file" accept=".json,application/json" data-j2-file hidden></div><div class="j2-apply-row"><span data-j2-count></span><button class="btn primary" type="button" data-j2-act="apply" disabled>Применить к игрокам</button></div><div class="j2-status" role="status" data-j2-status>Загрузка формы…</div></footer></div></div>';
    const canvas=$(host,'canvas'),stage=$(host,'.j2-stage'),outline=$(host,'.j2-selection'),status=$(host,'[data-j2-status]'),players=$(host,'.j2-players'),preview=$(host,'[data-j2-preview]');
    const act=name=>$(host,'[data-j2-act="'+name+'"]');
    if(config.persistImmediately)act('apply').textContent='Применить и сохранить';
    function msg(value){status.textContent=value;}
    function serialize(){return JSON.stringify(d);}
    function checkpoint(){const snapshot=serialize();if(undo.at(-1)!==snapshot){undo.push(snapshot);if(undo.length>45)undo.shift();}redo=[];}
    function updateButtons(){act('undo').disabled=!undo.length||working;act('redo').disabled=!redo.length||working;act('apply').disabled=!ready||working||!choices.size;act('png').disabled=!ready||working;act('webp').disabled=!ready||working;$(host,'[data-j2-count]').textContent='Выбрано: '+choices.size+' / '+config.getRoster().slice(0,5).filter(Boolean).length;}
    function saveDraft(){try{localStorage.setItem(draftKey,serialize());lastSaved=serialize();return true;}catch(_){return false;}}
    let saveTimer;function autosave(){clearTimeout(saveTimer);saveTimer=setTimeout(()=>{if(serialize()!==lastSaved)saveDraft();},350);}
    function syncFields(){
      host.querySelectorAll('[data-j2-design]').forEach(e=>{e.value=d[e.dataset.j2Design];});
      host.querySelectorAll('[data-j2-out]').forEach(e=>e.textContent=d[e.dataset.j2Out]);
      const a=d.layers[selected],isImage=IMAGE_LAYERS.includes(selected);
      $(host,'[data-j2-layer-title]').textContent=LAYERS.find(l=>l[0]===selected)[1];
      host.querySelectorAll('[data-j2-layer]').forEach(e=>{const key=e.dataset.j2Layer;if(key==='size'){e.min=isImage?2:1;e.max=isImage?43:10;}if(e.type==='checkbox')e.checked=!!a[key];else e.value=key==='color'?(a.color==='auto'?contrast(d.base):a.color):a[key];});
      host.querySelectorAll('[data-j2-lout]').forEach(e=>e.textContent=Math.round(a[e.dataset.j2Lout]*10)/10);
      $(host,'[data-j2-image-mode]').hidden=!isImage||selected==='flag';
      $(host,'[data-j2-image-opts]').hidden=!isImage||a.mode!=='image'||selected==='flag';
      $(host,'[data-j2-text-opts]').hidden=isImage&&a.mode==='image';
      $(host,'[data-j2-team-text]').hidden=selected!=='team';$(host,'[data-j2-custom-text]').hidden=selected!=='custom';
      $(host,'[data-j2-auto-color]').checked=a.color==='auto';$(host,'[data-j2-layer="color"]').disabled=a.color==='auto';
      host.querySelectorAll('[data-j2-personal]').forEach(e=>e.checked=d.layers[e.dataset.j2Personal].enabled);
      syncLayerList();updateButtons();
    }
    function syncLayerList(){
      $(host,'.j2-layer-list').innerHTML=LAYERS.map(([key,label])=>'<button type="button" data-j2-select="'+key+'" aria-pressed="'+(selected===key)+'"><span>'+esc(label)+'</span><small>'+(d.layers[key].enabled?'Вкл':'Выкл')+'</small></button>').join('');
    }
    function showTab(next){tab=next;host.querySelectorAll('[data-j2-tab]').forEach(b=>b.setAttribute('aria-selected',String(b.dataset.j2Tab===tab)));host.querySelectorAll('[data-j2-page]').forEach(p=>p.hidden=p.dataset.j2Page!==tab);showOutline();}
    function updateSlots(force=false){
      const roster=config.getRoster().slice(0,5),photos=config.getPhotos(),key=JSON.stringify(roster);
      const effectivePhoto=(name,i)=>config.getProfilePhoto?.(name)||photos[i]||'';
      const isJersey=url=>/\/team-players\/[^/?]+-cstt-jersey-/i.test(String(url||''));
      if(key!==lastRoster){lastRoster=key;choices=new Set();roster.forEach((name,i)=>{const photo=effectivePhoto(name,i);if(name&&(!photo||isJersey(photo)))choices.add(i);});previewSlot=roster.findIndex(Boolean);force=true;}
      if(force){
        players.innerHTML=roster.map((name,i)=>name?'<label class="j2-player"><input type="checkbox" data-j2-player="'+i+'" '+(choices.has(i)?'checked':'')+'><span>'+esc(name)+'</span><small>'+(isJersey(effectivePhoto(name,i))?'Форма':effectivePhoto(name,i)?'Есть фото':'Без фото')+'</small></label>':'').join('')||'<small>В команде пока нет игроков.</small>';
        preview.innerHTML=roster.map((name,i)=>name?'<option value="'+i+'">'+esc(name)+'</option>':'').join('')||'<option value="-1">Образец</option>';preview.value=String(previewSlot);
      }
      updateButtons();
    }
    function renderOpts(slot=previewSlot){const team=config.getTeam(),roster=config.getRoster();return {...loaded,design:d,name:team.name||'',tag:team.tag||'',country:team.country_code||'',nickname:roster[slot]||'PLAYER',number:String(slot>=0?slot+1:1).padStart(2,'0')};}
    function showOutline(){const b=bounds[selected];outline.hidden=tab!=='layers'||!b;if(b){outline.style.left=(b.x*100)+'%';outline.style.top=(b.y*100)+'%';outline.style.width=Math.max(3,b.w*100)+'%';outline.style.height=Math.max(2,b.h*100)+'%';outline.style.transform='translate(-50%,-50%) rotate('+b.rotation+'deg)';}}
    let raf=0;
    function draw(){raf=0;if(!loaded||!host.isConnected)return;try{bounds=render(canvas,renderOpts());ready=true;showOutline();}catch(e){ready=false;msg(e.message||'Не удалось отрисовать форму.');}updateButtons();}
    function schedule(){ready=false;updateButtons();if(!raf)raf=requestAnimationFrame(draw);autosave();}
    async function loadAssets(){
      const id=++version,team=config.getTeam();ready=false;updateSlots(true);updateButtons();msg('Загрузка символики…');
      try{
        const logoUrl=safeSrc(team.logo),brandUrl=safeSrc('/assets/cstt-logo.svg'),ectUrl=config.getEctLogo?await config.getEctLogo().catch(()=> ''):'';
        const [template,crest,cstt,ect,flag]=await Promise.all([loadImage(TEMPLATE),loadImage(logoUrl),loadImage(brandUrl),loadImage(safeSrc(ectUrl)),loadImage(config.getFlagSvg?.(team.country_code)||'')]);
        if(id!==version||!host.isConnected)return;if(!template)throw new Error('Не удалось загрузить шаблон формы.');
        loaded={template,crest,cstt,ect,flag};$(host,'[data-j2-caption]').textContent=(team.name||'Команда')+' · '+(team.country_code||'');
        msg(logoUrl&&!crest?'Логотип недоступен — используется текст команды.':!ect?'Логотип ECT недоступен — используется надпись ECT.':'');
        draw();
      }catch(e){if(id===version){loaded=null;ready=false;msg(e.message||'Ошибка загрузки.');updateButtons();}}
    }
    function edit(fn){if(working)return;checkpoint();fn();syncFields();schedule();}
    function selectLayer(key){if(!d.layers[key])return;selected=key;showTab('layers');syncFields();showOutline();}
    let gesture=null;
    host.addEventListener('pointerdown',e=>{const input=e.target.closest?.('[data-j2-design],[data-j2-layer]');if(!input||!['range','color'].includes(input.type)||working)return;checkpoint();gesture=input;});
    host.addEventListener('focusin',e=>{const input=e.target.closest?.('[data-j2-design],[data-j2-layer]');if(input&&input.type==='text'&&gesture!==input&&!working){checkpoint();gesture=input;}});
    host.addEventListener('input',e=>{
      const el=e.target;if(working)return;
      if(el.dataset.j2Design){const key=el.dataset.j2Design;if(gesture!==el){checkpoint();gesture=el;}d[key]=el.type==='range'?Number(el.value):el.value;const out=$(host,'[data-j2-out="'+key+'"]');if(out)out.textContent=d[key];schedule();}
      if(el.dataset.j2Layer){const key=el.dataset.j2Layer;if(el.type==='checkbox')return;if(gesture!==el){checkpoint();gesture=el;}d.layers[selected][key]=el.type==='range'?Number(el.value):el.value;const out=$(host,'[data-j2-lout="'+key+'"]');if(out)out.textContent=el.value;schedule();}
    });
    host.addEventListener('change',e=>{
      const el=e.target;if(working)return;
      if(el.matches('[data-j2-player]')){const i=Number(el.dataset.j2Player);el.checked?choices.add(i):choices.delete(i);updateButtons();return;}
      if(el.matches('[data-j2-preview]')){previewSlot=Number(el.value);schedule();return;}
      if(el.matches('[data-j2-personal]')){edit(()=>{d.layers[el.dataset.j2Personal].enabled=el.checked;});return;}
      if(el.matches('[data-j2-auto-color]')){edit(()=>{d.layers[selected].color=el.checked?'auto':contrast(d.base);});return;}
      if(el.dataset.j2Layer&&el.type==='checkbox'){edit(()=>{d.layers[selected][el.dataset.j2Layer]=el.checked;});return;}
      if(el.dataset.j2Design||el.dataset.j2Layer){if(gesture!==el){checkpoint();const k=el.dataset.j2Design||el.dataset.j2Layer;const target=el.dataset.j2Design?d:d.layers[selected];target[k]=el.type==='range'?Number(el.value):el.value;}gesture=null;syncFields();schedule();}
    });
    let drag=null;
    function point(e){const r=canvas.getBoundingClientRect();return {x:(e.clientX-r.left)/r.width,y:(e.clientY-r.top)/r.height};}
    canvas.addEventListener('pointerdown',e=>{
      if(!ready||working)return;const p=point(e);
      const hits=Object.entries(bounds).reverse().filter(([key,b])=>Math.abs(p.x-b.x)<=Math.max(.025,b.w/2+.015)&&Math.abs(p.y-b.y)<=Math.max(.018,b.h/2+.015));
      const hit=hits.find(([key])=>key===selected)||hits[0];if(!hit)return;
      e.preventDefault();selectLayer(hit[0]);checkpoint();drag={id:e.pointerId,x:p.x,y:p.y,baseX:d.layers[selected].x,baseY:d.layers[selected].y,key:selected};canvas.setPointerCapture?.(e.pointerId);
    });
    canvas.addEventListener('pointermove',e=>{if(!drag||drag.id!==e.pointerId)return;const p=point(e),a=d.layers[drag.key];a.x=Math.round(clamp(drag.baseX+(p.x-drag.x)*100,10,90)*2)/2;a.y=Math.round(clamp(drag.baseY+(p.y-drag.y)*100,44,97)*2)/2;for(const k of ['x','y']){$(host,'[data-j2-layer="'+k+'"]').value=a[k];$(host,'[data-j2-lout="'+k+'"]').textContent=a[k];}schedule();});
    for(const event of ['pointerup','pointercancel','lostpointercapture'])canvas.addEventListener(event,()=>{drag=null;});
    const filename=()=> 'CSTT-'+String(config.getTeam().tag||config.getTeam().name||'TEAM').replace(/[^a-z0-9_-]/gi,'-').slice(0,40)+'-jersey';
    async function applySelected(){
      if(!ready||working||!choices.size)return;
      const roster=config.getRoster(),indices=[...choices].filter(i=>roster[i]),photos=config.getPhotos();
      if(!indices.length)return;if(indices.some(i=>photos[i]||config.getProfilePhoto?.(roster[i]))&&!confirm('Заменить фотографии выбранных игроков? Остальные останутся без изменений.'))return;
      working=true;host.querySelectorAll('input,select').forEach(el=>{el.dataset.j2WasDisabled=String(el.disabled);el.disabled=true;});updateButtons();msg('Создаю изображения для выбранных игроков…');
      const snapshot=normalize(d,config.getTeam());
      try{
        const out=makeCanvas(SIZE),personal=snapshot.layers.nickname.enabled||snapshot.layers.number.enabled;
        const images={};
        if(personal){for(const i of indices){render(out,{...renderOpts(i),design:snapshot});images[i]=out.toDataURL('image/webp',.94);}}
        else{render(out,{...renderOpts(indices[0]),design:snapshot});const url=out.toDataURL('image/webp',.94);for(const i of indices)images[i]=url;}
        const result=await config.onApply(indices,images);
        saveDraft();updateSlots(true);msg(result?.saved?'Новые формы сохранены в профилях выбранных игроков и рейтинге.':'Формы подготовлены. Нажми «Сохранить» в редакторе команды, чтобы опубликовать их.');
      }catch(e){msg(e.message||'Не удалось применить форму.');}
      finally{working=false;host.querySelectorAll('[data-j2-was-disabled]').forEach(el=>{el.disabled=el.dataset.j2WasDisabled==='true';delete el.dataset.j2WasDisabled;});syncFields();updateButtons();}
    }
    const file=$(host,'[data-j2-file]');
    file.onchange=async()=>{const f=file.files?.[0];file.value='';if(!f||working)return;if(f.size>100000){msg('Файл шаблона слишком большой.');return;}try{const j=JSON.parse(await f.text());if(j.format!=='cstt-jersey-v2'||!j.design)throw new Error('Неверный формат шаблона.');edit(()=>{d=normalize(j.design,config.getTeam());});msg('Шаблон загружен.');}catch(e){msg(e.message||'Не удалось импортировать.');}};
    host.addEventListener('click',e=>{
      const b=e.target.closest?.('button');if(!b||!host.contains(b))return;
      if(b.dataset.j2Tab){showTab(b.dataset.j2Tab);return;}
      if(b.dataset.j2Bg){stage.dataset.backdrop=b.dataset.j2Bg;return;}
      if(b.dataset.j2Select){selectLayer(b.dataset.j2Select);return;}
      if(working)return;
      if(b.dataset.j2Preset){edit(()=>Object.assign(d,presets[b.dataset.j2Preset]));return;}
      const action=b.dataset.j2Act;if(!action)return;
      if(action==='team'){edit(()=>{const a=defaults(config.getTeam());for(const k of ['base','accent','sleeve','collar','side'])d[k]=a[k];});}
      else if(action==='reset'){if(confirm('Сбросить все настройки формы?'))edit(()=>{d=defaults(config.getTeam());});}
      else if(action==='layer-reset'){edit(()=>{d.layers[selected]=defaults(config.getTeam()).layers[selected];});}
      else if(action==='center'){edit(()=>{d.layers[selected].x=50;});}
      else if(action==='mirror'){edit(()=>{d.layers[selected].x=100-d.layers[selected].x;});}
      else if(action==='undo'&&undo.length){redo.push(serialize());d=normalize(JSON.parse(undo.pop()),config.getTeam());syncFields();schedule();}
      else if(action==='redo'&&redo.length){undo.push(serialize());d=normalize(JSON.parse(redo.pop()),config.getTeam());syncFields();schedule();}
      else if(action==='all'||action==='none'){choices=new Set(action==='all'?config.getRoster().slice(0,5).map((n,i)=>n?i:-1).filter(i=>i>=0):[]);updateSlots(true);}
      else if(action==='save'){msg(saveDraft()?'Шаблон сохранён в этом браузере.':'Не удалось сохранить шаблон в браузере. Используй экспорт.');}
      else if(action==='export'){const url=URL.createObjectURL(new Blob([JSON.stringify({format:'cstt-jersey-v2',design:d},null,2)],{type:'application/json'}));downloadFile(filename()+'.json',url);setTimeout(()=>URL.revokeObjectURL(url),2000);}
      else if(action==='import'){file.click();}
      else if((action==='png'||action==='webp')&&ready){const m=action==='png'?'image/png':'image/webp';const url=canvas.toDataURL(m,.95);downloadFile(filename()+(url.startsWith('data:image/webp')?'.webp':'.png'),url);}
      else if(action==='apply')applySelected();
    });
    host.csttRefreshJersey=(syncColor=false)=>{if(syncColor){const a=defaults(config.getTeam());checkpoint();for(const k of ['base','accent','sleeve','collar','side'])d[k]=a[k];syncFields();autosave();}loadAssets();};
    syncFields();showTab('design');loadAssets();
  }
  window.CSTTJersey={mount,render,defaultAccent,defaults,normalize,cleanLogo,presets};
})();
