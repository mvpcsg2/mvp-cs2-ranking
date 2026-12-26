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
  function render(canvas,opts){
    canvas.width=canvas.height=SIZE;
    const ctx=canvas.getContext('2d',{willReadFrequently:true});
    const {source,mask,regions}=getBase(opts.template);
    const base=getColor(opts.base),accent=getColor(opts.accent,defaultAccent(base));
    const ink=contrast(base),values=rgb(base),data=ctx.createImageData(SIZE,SIZE);
    data.data.set(source.data);
    for(let i=0,p=0;i<regions.length;i++,p+=4){
      const a=regions[i];if(!a)continue;
      const l=(source.data[p]+source.data[p+1]+source.data[p+2])/3;
      const shine=Math.max(0,(l-198)/57)*.115;
      for(let c=0;c<3;c++){
        const shade=values[c]*(l/255)+(255-values[c])*shine;
        data.data[p+c]=source.data[p+c]*(1-a)+shade*a;
      }
    }
    ctx.putImageData(data,0,0);
    const overlay=makeCanvas(SIZE),o=overlay.getContext('2d');
    // Angular shoulder and side details, clipped to cloth.
    const deep=mix(base,'#020817',.52),glow=mix(accent,'#ffffff',.22);
    poly(o,[[.09,.39],[.335,.39],[.395,.50],[.235,.56],[.09,.80]],deep,.64);
    poly(o,[[.91,.39],[.665,.39],[.605,.50],[.765,.56],[.91,.80]],deep,.64);
    poly(o,[[.145,.48],[.34,.425],[.38,.47],[.195,.56],[.11,.79],[.085,.76]],accent,.93);
    poly(o,[[.855,.48],[.66,.425],[.62,.47],[.805,.56],[.89,.79],[.915,.76]],accent,.93);
    poly(o,[[.18,.78],[.255,.73],[.305,1],[.22,1]],deep,.75);
    poly(o,[[.82,.78],[.745,.73],[.695,1],[.78,1]],deep,.75);
    poly(o,[[.252,.74],[.268,.748],[.315,1],[.30,1]],accent,.92);
    poly(o,[[.748,.74],[.732,.748],[.685,1],[.70,1]],accent,.92);
    if(opts.pattern==='chevrons'){
      for(let k=0;k<6;k++){
        const y=.70+k*.065;
        poly(o,[[.23,y],[.50,y+.12],[.77,y],[.77,y+.026],[.50,y+.147],[.23,y+.026]],accent,.10+k*.012);
      }
    }else if(opts.pattern==='stripes'){
      for(let k=-2;k<8;k++){
        const x=k*.115;
        poly(o,[[x,.71],[x+.045,.71],[x+.40,1.05],[x+.355,1.05]],accent,.16);
      }
    }else if(opts.pattern==='triangles'){
      for(let k=0;k<4;k++){
        const offset=k*.075;
        poly(o,[[.25+offset,.74+offset*.17],[.48+offset,.91],[.34+offset,1]],accent,.13);
      }
    }
    // Logos and flag are all above pattern and inside the shirt.
    if(opts.crest){
      o.save();o.shadowColor='rgba(0,0,0,.32)';o.shadowBlur=SIZE*.009;
      drawFit(o,opts.crest,SIZE*.50,SIZE*.665,SIZE*.225,SIZE*.178);o.restore();
    }else word(o,opts.tag||'TEAM',.50,.665,.068,ink);
    if(opts.crest&&opts.tag)word(o,opts.tag,.50,.768,.024,ink);
    if(opts.partners){
      if(opts.cstt)drawFit(o,opts.cstt,SIZE*.328,SIZE*.557,SIZE*.066,SIZE*.057);
      word(o,'CSTT',.328,opts.cstt? .595:.566,.019,ink);
      if(opts.ect)drawFit(o,opts.ect,SIZE*.672,SIZE*.557,SIZE*.080,SIZE*.057);
      else word(o,'ECT',.672,.563,.032,ink);
    }
    if(opts.flagEnabled&&opts.country){
      if(opts.flag)drawFit(o,opts.flag,SIZE*.5,SIZE*.541,SIZE*.050,SIZE*.031);
      else word(o,opts.country,.50,.541,.026,ink);
    }
    // Subtle shoulder highlight and collar reflect the same fabric color.
    poly(o,[[.347,.385],[.388,.394],[.50,.484],[.612,.394],[.653,.385],[.635,.421],[.50,.515],[.365,.421]],glow,.47);
    o.globalCompositeOperation='destination-in';o.drawImage(mask,0,0);
    ctx.drawImage(overlay,0,0);
    return canvas;
  }
  const esc=value=>String(value??'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
  function mount(host,config){
    if(!host||host.dataset.jerseyMounted==='true')return;
    host.dataset.jerseyMounted='true';
    const team=config.getTeam();
    host.className='cstt-jersey-studio';
    host.innerHTML='<header class="cstt-jersey-top"><div><strong>Конструктор формы</strong><small>Фирменная форма команды · прозрачный фон</small></div><button class="btn" type="button" data-jersey-sync>Цвет команды</button></header>'+
      '<div class="cstt-jersey-layout"><div class="cstt-jersey-display"><canvas width="900" height="900" aria-label="Предпросмотр игровой формы"></canvas><div class="cstt-jersey-preview-caption"></div></div>'+
      '<div class="cstt-jersey-controls"><label>Основной цвет <input type="color" data-jersey-base value="'+getColor(team.profile_color)+'"></label>'+
      '<label>Цвет деталей <input type="color" data-jersey-accent value="'+defaultAccent(getColor(team.profile_color))+'"></label>'+
      '<label>Узор <select data-jersey-pattern><option value="chevrons">Шевроны</option><option value="stripes">Диагональ</option><option value="triangles">Геометрия</option><option value="plain">Минимализм</option></select></label>'+
      '<div class="cstt-jersey-switches"><label><input type="checkbox" data-jersey-partners checked> Знаки CSTT и ECT</label><label><input type="checkbox" data-jersey-flag checked> Флаг команды</label></div>'+
      '<div class="cstt-jersey-slots"><strong>Применить к игрокам</strong><div data-jersey-players></div><small>Игроки с фотографиями не выбраны по умолчанию.</small></div>'+
      '<div class="cstt-jersey-actions"><button class="btn primary" type="button" data-jersey-apply disabled>Применить форму</button><button class="btn" type="button" data-jersey-download disabled>Скачать PNG</button></div><div role="status" data-jersey-status>Загрузка шаблона…</div>'+
      '</div></div>';
    const canvas=$(host,'canvas'),base=$(host,'[data-jersey-base]'),accent=$(host,'[data-jersey-accent]'),apply=$(host,'[data-jersey-apply]'),download=$(host,'[data-jersey-download]'),status=$(host,'[data-jersey-status]'),players=$(host,'[data-jersey-players]');
    let loaded=null,revision=0,ready=false,working=false,choices=new Set(),lastTeamKey='';
    function updateSlots(){
      const roster=config.getRoster(),photos=config.getPhotos();
      const names=roster.slice(0,5),key=JSON.stringify(names);
      if(key!==lastTeamKey){
        lastTeamKey=key;choices=new Set();
        players.innerHTML=names.map((name,i)=>{
          const current=photos[i]||'';
          const profilePhoto=config.getProfilePhoto?config.getProfilePhoto(name):'';
          const filled=Boolean(current||profilePhoto);
          if(!filled)choices.add(i);
          return '<label class="cstt-jersey-slot"><input type="checkbox" data-jersey-player="'+i+'" '+(!filled?'checked':'')+'><span>'+esc(name)+'</span><small>'+(filled?'Есть фото':'Без фото')+'</small></label>';
        }).join('')||'<small>В команде пока нет игроков.</small>';
        players.querySelectorAll('input').forEach(input=>input.onchange=()=>{const i=Number(input.dataset.jerseyPlayer);if(input.checked)choices.add(i);else choices.delete(i);refreshButtons();});
      }
    }
    function refreshButtons(){apply.disabled=!ready||working||!choices.size;download.disabled=!ready||working;}
    function teamFlag(team){
      if(!team.country_code||!config.getFlagSvg)return Promise.resolve(null);
      const svg=config.getFlagSvg(team.country_code);
      return loadImage(svg||'');
    }
    async function update(){
      const id=++revision,team=config.getTeam(),baseColor=getColor(base.value);
      ready=false;refreshButtons();updateSlots();
      $(host,'.cstt-jersey-preview-caption').textContent=(team.name||'Команда')+' · '+(team.country_code||'');
      try{
        const logoUrl=safeSrc(team.logo),brandUrl=safeSrc('/assets/cstt-logo.svg');
        const ectUrl=config.getEctLogo?await config.getEctLogo().catch(()=> ''):'';
        const [template,crest,cstt,ect,flag]=await Promise.all([loadImage(TEMPLATE),loadImage(logoUrl),loadImage(brandUrl),loadImage(safeSrc(ectUrl)),teamFlag(team)]);
        if(id!==revision||!host.isConnected)return;
        if(!template)throw new Error('Не удалось загрузить шаблон формы.');
        loaded={template,crest,cstt,ect,flag,base:baseColor,accent:getColor(accent.value,defaultAccent(baseColor)),
          country:String(team.country_code||'').toUpperCase(),tag:String(team.tag||team.name||'TEAM').slice(0,12),pattern:$(host,'[data-jersey-pattern]').value,
          partners:$(host,'[data-jersey-partners]').checked,flagEnabled:$(host,'[data-jersey-flag]').checked};
        render(canvas,loaded);
        ready=true;status.textContent=logoUrl&&!crest?'Логотип не загрузился — временно используется тег.':'';
      }catch(e){if(id===revision){ready=false;status.textContent=e.message||'Ошибка создания формы.';}}
      refreshButtons();
    }
    let timer;function schedule(){clearTimeout(timer);revision++;ready=false;refreshButtons();timer=setTimeout(update,80);}
    base.oninput=()=>{accent.value=defaultAccent(getColor(base.value));schedule();};
    accent.oninput=schedule;
    host.querySelectorAll('select,input[type="checkbox"]:not([data-jersey-player])').forEach(el=>el.onchange=schedule);
    $(host,'[data-jersey-sync]').onclick=()=>{base.value=getColor(config.getTeam().profile_color);accent.value=defaultAccent(base.value);schedule();};
    apply.onclick=async()=>{
      if(!ready||working||!loaded)return;
      const indices=[...choices].filter(i=>config.getRoster()[i]);
      if(!indices.length)return;
      const roster=config.getRoster(),photos=config.getPhotos();
      if(indices.some(i=>photos[i]||config.getProfilePhoto?.(roster[i]))&&!confirm('Заменить фотографии выбранных игроков на новую форму? Остальные фотографии не изменятся.'))return;
      working=true;refreshButtons();status.textContent='Подготавливаю форму…';
      try{
        // One shared immutable image for all selected player slots.
        const url=canvas.toDataURL('image/webp',.94);
        await config.onApply(indices,url);
        status.textContent='Форма добавлена к выбранным игрокам. Нажми «Сохранить» в редакторе команды.';
      }catch(e){status.textContent=e.message||'Не удалось применить форму.';}
      finally{working=false;refreshButtons();}
    };
    download.onclick=()=>{if(!ready)return;const a=root.createElement('a');a.download='CSTT-'+String(config.getTeam().tag||'TEAM').replace(/[^a-z0-9_-]/gi,'-')+'-jersey.png';a.href=canvas.toDataURL('image/png');a.click();};
    host.csttRefreshJersey=(syncColor=false)=>{if(syncColor){base.value=getColor(config.getTeam().profile_color);accent.value=defaultAccent(base.value);}update();};
    update();
  }
  window.CSTTJersey={mount,render,defaultAccent};
})();
