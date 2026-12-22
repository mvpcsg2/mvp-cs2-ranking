/* CSTT Draft: бесплатная рулетка игроков (виртуальная, только для веселья).
   Берёт игроков из списка на странице и добавляет выпавшего обычной кнопкой. */
(() => {
  const CARD = 132, WIN = 40;
  const $$ = s => [...document.querySelectorAll(s)];

  const addButton = () => $$('button').find(b => b.textContent.trim() === 'Добавить игрока');
  const playerSelect = () => $$('select').find(s => [...s.options].some(o => o.text.includes('K/D')));
  const freeSlots = () => {
    const m = document.body.innerText.match(/Свободных мест:\s*(\d+)/);
    return m ? +m[1] : null;
  };

  const color = text => {
    const kd = parseFloat((text.split('K/D')[1] || '').replace(',', '.'));
    if (isNaN(kd)) return '#8a94a6';
    return kd < 0.8 ? '#e5646e' : kd < 1 ? '#c5cddb' : kd < 1.3 ? '#5fd39a' : '#f0c24b';
  };

  const css = document.createElement('style');
  css.textContent = `
  .rl-open{width:100%;margin:10px 0 0;padding:12px;border:0;border-radius:6px;background:#e99a55;color:#17120c;font-weight:800;cursor:pointer}
  .rl-back{position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;background:rgba(5,9,18,.88)}
  .rl-box{width:min(760px,94vw);padding:20px;border:1px solid #3a4a66;border-radius:10px;background:#172235;color:#fff;text-align:center}
  .rl-window{position:relative;overflow:hidden;height:120px;margin:16px 0;background:#0d1524}
  .rl-window:after{content:"";position:absolute;left:50%;top:0;bottom:0;width:3px;margin-left:-1px;background:#e99a55}
  .rl-strip{display:flex;height:100%}
  .rl-card{flex:0 0 ${CARD - 8}px;margin:8px 4px;display:flex;flex-direction:column;justify-content:center;border-bottom:5px solid;background:#22314b;overflow:hidden;font-weight:700;font-size:14px}
  .rl-card small{margin-top:6px;font-weight:400;opacity:.8}
  .rl-result{min-height:26px;font-size:18px;font-weight:800}
  .rl-box button{margin:10px 6px 0;padding:10px 20px;border:1px solid #3a4a66;border-radius:6px;background:#22314b;color:#fff;font-weight:700;cursor:pointer}
  .rl-box button.rl-main{background:#e99a55;border-color:#e99a55;color:#17120c}
  .rl-box button:disabled{opacity:.45;cursor:default}`;
  document.head.appendChild(css);

  function card(text) {
    const [name, kd] = text.split(' · ');
    const el = document.createElement('div');
    el.className = 'rl-card';
    el.style.borderColor = color(text);
    el.textContent = name;
    const small = document.createElement('small');
    small.textContent = kd || '';
    el.appendChild(small);
    return el;
  }

  function open() {
    const back = document.createElement('div');
    back.className = 'rl-back';
    back.innerHTML = `<div class="rl-box" role="dialog" aria-modal="true" aria-label="Рулетка игроков">
      <h3>Рулетка игроков CSTT</h3>
      <div class="rl-window"><div class="rl-strip"></div></div>
      <div class="rl-result" aria-live="polite"></div>
      <button class="rl-main rl-spin">Крутить</button>
      <button class="rl-take" disabled>Взять в состав</button>
      <button class="rl-close">Закрыть</button></div>`;
    document.body.appendChild(back);
    const q = s => back.querySelector(s);
    const strip = q('.rl-strip'), result = q('.rl-result');
    const spin = q('.rl-spin'), take = q('.rl-take');
    let winner = null;

    q('.rl-close').onclick = () => back.remove();

    spin.onclick = () => {
      const select = playerSelect();
      const list = select ? [...select.options].filter(o => o.value && !o.disabled) : [];
      if (freeSlots() === 0) return void (result.textContent = 'Состав уже полный: 5 из 5.');
      if (!list.length) return void (result.textContent = 'Нет доступных игроков.');

      const random = () => list[Math.floor(Math.random() * list.length)];
      winner = random();
      strip.style.transition = 'none';
      strip.style.transform = 'translateX(0)';
      strip.replaceChildren(...Array.from({ length: WIN + 6 }, (_, i) =>
        card((i === WIN ? winner : random()).text)));
      strip.offsetWidth; // применить начальную позицию до анимации

      const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
      const ms = calm ? 0 : 4500;
      const shift = WIN * CARD + CARD / 2 - q('.rl-window').clientWidth / 2;
      strip.style.transition = `transform ${ms}ms cubic-bezier(.12,.7,.1,1)`;
      strip.style.transform = `translateX(${-shift}px)`;
      spin.disabled = take.disabled = true;
      result.textContent = '';

      setTimeout(() => {
        result.textContent = 'Выпал: ' + winner.text;
        result.style.color = color(winner.text);
        spin.disabled = take.disabled = false;
        spin.textContent = 'Крутить ещё';
      }, ms + 100);
    };

    take.onclick = () => {
      const select = playerSelect();
      if (!select || !winner) return;
      // такой способ установки значения замечают и React, и обычный JS
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, winner.value);
      select.dispatchEvent(new Event('input', { bubbles: true }));
      select.dispatchEvent(new Event('change', { bubbles: true }));
      take.disabled = true;
      setTimeout(() => {
        const add = addButton();
        if (add && !add.disabled) {
          add.click();
          result.textContent = 'Игрок добавлен в состав.';
          winner = null;
        } else {
          result.textContent = 'Не получилось добавить игрока.';
        }
      }, 50);
    };
  }

  // Страницы переключаются без перезагрузки, поэтому следим за появлением раздела Draft
  function mount() {
    const add = addButton();
    if (!add || !playerSelect() || document.querySelector('.rl-open')) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'rl-open';
    button.textContent = '🎰 Крутить рулетку (бесплатно)';
    button.onclick = open;
    add.parentElement.insertAdjacentElement('afterend', button);
  }
  new MutationObserver(mount).observe(document.body, { childList: true, subtree: true });
  mount();
})();
