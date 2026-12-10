// Plugin „JustBot (Discord)” – sterowanie muzyką bota JustBot na kanale głosowym Discorda.
// Bot wystawia lokalne API (domyślnie http://127.0.0.1:47852). Klucz z komendy /justmusic łączy wtyczkę
// z Twoim kontem Discord – bot gra tam, gdzie jesteś na kanale głosowym.

const D = { url: 'http://127.0.0.1:47852', key: '', pauseLocal: true, badge: true };

export default function activate(api) {
  const { h, esc, fmtTime } = api;
  const cfg = () => ({ ...D, ...api.storage.get('cfg', {}) });
  const setCfg = (patch) => api.storage.set('cfg', { ...cfg(), ...patch });
  const base = () => cfg().url.replace(/\/+$/, '');

  let st = null;            // ostatni stan z bota
  let stAt = 0;             // kiedy przyszedł (do płynnego paska postępu)
  let connected = false;
  let error = '';
  let es = null;
  let retry = 3000;
  let retryTimer = null;
  let stopped = false;
  const redraws = new Set();
  const refresh = () => { for (const r of redraws) { try { r(); } catch (e) { console.error(e); } } drawBadge(); };

  // ---------- połączenie ----------
  function connect() {
    if (stopped) return;
    clearTimeout(retryTimer);
    try { es?.close(); } catch {}
    es = null;
    const key = cfg().key.trim();
    if (!key) { connected = false; error = 'Brak klucza – wpisz /justmusic na Discordzie i wklej klucz w ustawieniach wtyczki.'; refresh(); return; }
    es = new EventSource(`${base()}/events?key=${encodeURIComponent(key)}`);
    es.onopen = () => { connected = true; error = ''; retry = 3000; refresh(); };
    es.onmessage = (ev) => {
      try { st = JSON.parse(ev.data); stAt = Date.now(); } catch { return; }
      refresh();
    };
    es.onerror = async () => {
      const was = connected;
      connected = false;
      try { es.close(); } catch {}
      es = null;
      // 401 – zły klucz (EventSource nie podaje kodu, więc sprawdzamy zwykłym zapytaniem)
      try {
        const r = await fetch(`${base()}/state`, { headers: { Authorization: `Bearer ${key}` } });
        error = r.status === 401 ? (await r.json()).error : '';
      } catch { error = 'JustBot jest wyłączony albo zły adres.'; }
      if (was || error) refresh();
      retryTimer = setTimeout(connect, retry);
      retry = Math.min(30000, retry * 1.5);
    };
  }

  async function cmd(body, { quiet = false } = {}) {
    try {
      const r = await fetch(`${base()}/cmd`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg().key.trim()}` },
        body: JSON.stringify(body),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || 'Błąd');
      st = j; stAt = Date.now();
      refresh();
      return true;
    } catch (e) {
      if (!quiet) api.ui.toast(`JustBot: ${e.message === 'Failed to fetch' ? 'brak połączenia z botem' : e.message}`, { error: true });
      return false;
    }
  }

  // utwór JustMusic → to, co rozumie bot
  const out = (t) => ({
    title: t.title || '', artist: t.artist || '', duration: t.duration || 0,
    thumb: /^https:/.test(t.thumb || '') ? t.thumb : '', ytId: t.ytId || (t.source === 'youtube' && /^yt:/.test(t.id) ? t.id.slice(3) : null),
  });

  const position = () => {
    const p = st?.player;
    if (!p?.current) return 0;
    return Math.min(p.current.duration || Infinity, p.position + (p.paused ? 0 : (Date.now() - stAt) / 1000));
  };

  // ---------- przeniesienie bieżącej muzyki na Discorda ----------
  async function sendCurrent() {
    const cur = api.player.current;
    if (!cur) return api.ui.toast('Nic teraz nie gra w JustMusic.');
    if (!st?.voice) return api.ui.toast('Wejdź na kanał głosowy na serwerze z JustBotem.', { error: true });
    const q = api.player.queue;
    const idx = Math.max(0, q.findIndex((t) => t.id === cur.id));
    const tracks = [cur, ...q.slice(idx + 1, idx + 200)].map(out);
    const ok = await cmd({ cmd: 'play', replace: true, tracks, at: Math.floor(api.player.time || 0) });
    if (!ok) return;
    if (cfg().pauseLocal && api.player.playing) api.player.pause();
    api.ui.toast(`🎧 Gra teraz na Discordzie: #${st.voice.channel}`);
  }

  const btn = api.ui.addPlayerButton({ id: 'send', icon: 'discord', title: 'Przenieś na Discorda (JustBot)', onClick: sendCurrent });

  // ---------- menu utworów ----------
  api.ui.addTrackMenuItem({ label: 'Zagraj na Discordzie (JustBot)', icon: 'discord', onClick: (tracks) => cmd({ cmd: 'play', replace: true, tracks: tracks.slice(0, 500).map(out) }) });
  api.ui.addTrackMenuItem({
    label: 'Dodaj do kolejki JustBota', icon: 'queue',
    onClick: async (tracks) => { if (await cmd({ cmd: 'enqueue', tracks: tracks.slice(0, 500).map(out) })) api.ui.toast(`Dodano do kolejki JustBota: ${tracks.length} utw.`); },
  });

  // ---------- polecenia (skróty klawiszowe) ----------
  api.commands.register({ id: 'send', label: 'JustBot: przenieś muzykę na Discorda', run: sendCurrent });
  api.commands.register({ id: 'toggle', label: 'JustBot: pauza / wznów', run: () => cmd({ cmd: 'toggle' }) });
  api.commands.register({ id: 'skip', label: 'JustBot: następny utwór', run: () => cmd({ cmd: 'skip' }) });
  api.commands.register({ id: 'prev', label: 'JustBot: poprzedni utwór', run: () => cmd({ cmd: 'prev' }) });
  api.commands.register({ id: 'stop', label: 'JustBot: zatrzymaj', run: () => cmd({ cmd: 'stop' }) });

  // ---------- znacznik na pasku tytułu ----------
  const badge = api.ui.addTitlebarItem({ id: 'jb', icon: 'discord', text: 'JustBot', title: 'JustBot', onClick: () => api.ui.openView('main') });
  function drawBadge() {
    const p = st?.player;
    const show = cfg().badge && connected && !!p?.current;
    badge.show(show);
    btn.setActive(show && p?.here);
    if (show) badge.set({ text: `${p.paused ? '⏸' : '🎧'} ${p.current.title}`.slice(0, 40), title: `JustBot gra na #${p.channel}: ${p.current.artist ? p.current.artist + ' – ' : ''}${p.current.title}` });
  }

  // ---------- widok ----------
  api.ui.addView({
    id: 'main', title: 'JustBot', icon: 'discord',
    render(el) {
      const box = h('div.jb');
      el.append(box);
      let alive = true;
      let searchQ = '';
      let results = [];
      let tick = null;
      let lastSig = '';

      const thumb = (t) => h('img', { src: t?.thumb || '', alt: '', loading: 'lazy' });
      const item = (t, n, actions) => h('div.jb-item', null,
        n != null ? h('span.jb-n', { text: String(n) }) : null, thumb(t),
        h('div.jb-t', null, h('b', { text: t.title }), h('small', { text: t.artist || '' })),
        h('span.jb-d', { text: t.duration ? fmtTime(t.duration) : '' }), ...actions);

      function header() {
        const sub = !cfg().key ? 'Brak klucza – wpisz /justmusic na Discordzie i wklej klucz w Ustawienia → Pluginy → JustBot.'
          : !connected ? (error || 'Łączę z JustBotem…')
          : !st?.voice ? `Połączono jako ${st?.user?.name || '…'}. Wejdź na kanał głosowy na serwerze z JustBotem.`
          : `Połączono jako ${st.user.name} · ${st.voice.guild} · 🔊 ${st.voice.channel}`;
        return [h('h1', null, st?.bot?.avatar ? h('img', { src: st.bot.avatar, alt: '' }) : null, 'JustBot'), h('p.jb-sub', { text: sub })];
      }

      function draw() {
        if (!alive) return;
        const p = st?.player;
        const sig = JSON.stringify([connected, error, st && { ...st, player: p && { ...p, position: 0 } }, searchQ, results.length]);
        if (sig === lastSig && box.childElementCount) return updateProgress();
        lastSig = sig;
        box.replaceChildren(...header());

        if (!connected || !st?.voice) {
          if (!cfg().key) box.append(api.ui.button('Otwórz ustawienia wtyczki', { primary: true, onClick: () => api.ui.navigate('settings', 'plugins') }));
          return;
        }
        if (p && !p.here) {
          box.append(h('div.jb-empty', { text: `JustBot gra teraz na innym kanale (#${p.channel}). Dołącz tam, żeby sterować.` }));
          return;
        }

        if (p?.current) {
          const c = p.current;
          const range = h('input', { type: 'range', min: '0', max: String(c.duration || 1), value: String(Math.floor(position())), disabled: !c.duration });
          range.addEventListener('change', () => cmd({ cmd: 'seek', value: Number(range.value) }));
          const cur = h('span', { text: fmtTime(position()) });
          box._progress = { range, cur, dur: c.duration };
          const ib = (icon, title, fn, on = false) => { const b = api.ui.iconButton(icon, title, fn); if (on) b.classList.add('on'); return b; };
          box.append(h('div.jb-card', null,
            h('img.jb-cover', { src: c.thumb || '', alt: '' }),
            h('div.jb-info', null,
              h('div.jb-title', { text: c.title, title: c.title }),
              h('div.jb-artist', { text: c.artist || '' }),
              h('div.jb-progress', null, cur, range, h('span', { text: c.duration ? fmtTime(c.duration) : 'na żywo' })),
              h('div.jb-controls', null,
                ib('prev', 'Poprzedni', () => cmd({ cmd: 'prev' })),
                ib(p.paused ? 'play' : 'pause', p.paused ? 'Wznów' : 'Pauza', () => cmd({ cmd: 'toggle' })),
                ib('next', 'Następny', () => cmd({ cmd: 'skip' })),
                ib('x', 'Zatrzymaj i wyjdź z kanału', () => cmd({ cmd: 'stop' })),
                ib('repeat', `Pętla: ${{ off: 'wyłączona', queue: 'kolejka', track: 'utwór' }[p.loop]}`, () => cmd({ cmd: 'loop', value: { off: 'queue', queue: 'track', track: 'off' }[p.loop] }), p.loop !== 'off'),
                ib('shuffle', 'Pomieszaj kolejkę', () => cmd({ cmd: 'shuffle' })),
                api.ui.button('Weź z powrotem do JustMusic', { icon: 'download', onClick: takeBack }),
              ))));

          const vol = h('input.jb-vol', { type: 'range', min: '0', max: '200', step: '5', value: String(p.volume) });
          api.ui.rangeFill(vol);
          const volLbl = h('span', { text: `${p.volume}%` });
          vol.addEventListener('input', () => { volLbl.textContent = `${vol.value}%`; api.ui.rangeFill(vol); });
          vol.addEventListener('change', () => cmd({ cmd: 'volume', value: Number(vol.value) }));
          box.append(h('div.jb-row', null,
            h('label', null, api.icon ? h('span', { html: api.icon('volume') }) : null, vol, volLbl),
            h('label', null, 'Filtr', api.ui.select(Object.entries(st.filters || {}), p.filter, (v) => cmd({ cmd: 'filter', value: v }))),
            h('label', null, api.ui.switch(p.autoplay, (v) => cmd({ cmd: 'autoplay', value: v })), 'Autoodtwarzanie'),
          ));
        } else {
          box.append(h('div.jb-empty', null,
            h('p', { text: 'JustBot nic teraz nie gra.' }),
            api.player.current ? api.ui.button(`Przenieś „${api.player.current.title}” na Discorda`, { primary: true, icon: 'discord', onClick: sendCurrent }) : null));
        }

        // kolejka
        if (p?.queue?.length) {
          box.append(h('h3', null, `Kolejka (${p.queueLength})`, ' ', api.ui.button('Wyczyść', { onClick: () => cmd({ cmd: 'clear' }) })));
          const list = h('div.jb-list');
          p.queue.forEach((t, k) => list.append(item(t, k + 1, [
            api.ui.iconButton('play', 'Zagraj teraz', () => cmd({ cmd: 'jump', index: k })),
            api.ui.iconButton('trash', 'Usuń z kolejki', () => cmd({ cmd: 'remove', index: k })),
          ].filter(Boolean))));
          if (p.queueLength > p.queue.length) list.append(h('small', { style: 'opacity:.6; padding: 4px 10px', text: `…i jeszcze ${p.queueLength - p.queue.length}` }));
          box.append(list);
        }

        // wyszukiwarka
        const input = h('input.input', { type: 'search', placeholder: 'Szukaj na YouTube i dodaj do JustBota…', value: searchQ });
        const go = async () => {
          searchQ = input.value.trim();
          if (!searchQ) { results = []; lastSig = ''; return draw(); }
          try { results = await api.library.search(searchQ, 12); } catch (e) { api.ui.toast(e.message, { error: true }); results = []; }
          lastSig = '';
          draw();
        };
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
        box.append(h('div.jb-search', null, input, api.ui.button('Szukaj', { icon: 'search', onClick: go })));
        if (results.length) {
          const list = h('div.jb-list');
          for (const t of results) list.append(item(t, null, [
            api.ui.iconButton('play', 'Zagraj teraz na Discordzie', () => cmd({ cmd: 'play', replace: true, tracks: [out(t)] })),
            api.ui.iconButton('plus', 'Dodaj do kolejki', async () => { if (await cmd({ cmd: 'enqueue', tracks: [out(t)] })) api.ui.toast(`Dodano: ${t.title}`); }),
          ]));
          box.append(list);
        }
      }

      function updateProgress() {
        const pr = box._progress;
        if (!pr || document.activeElement === pr.range) return;
        const pos = position();
        pr.range.value = String(Math.floor(pos));
        pr.cur.textContent = fmtTime(pos);
      }

      redraws.add(draw);
      draw();
      tick = setInterval(updateProgress, 500);
      return () => { alive = false; redraws.delete(draw); clearInterval(tick); };
    },
  });

  // utwór z bota z powrotem do JustMusic (od tego samego miejsca)
  async function takeBack() {
    const p = st?.player;
    if (!p?.current) return;
    const pos = position();
    const toJm = (t) => (t.ytId
      ? { id: 'yt:' + t.ytId, source: 'youtube', ytId: t.ytId, title: t.title, artist: t.artist, duration: t.duration, thumb: t.thumb }
      : null);
    const tracks = [p.current, ...p.queue].map(toJm).filter(Boolean);
    if (!tracks.length) return api.ui.toast('Tego utworu nie da się przenieść do JustMusic.', { error: true });
    await cmd({ cmd: 'stop' });
    api.player.play(tracks, 0);
    if (p.current.ytId) setTimeout(() => api.player.seek(pos), 1500);
  }

  // ---------- ustawienia ----------
  api.ui.addSettings((el) => {
    const c = cfg();
    const key = h('input.input', { type: 'password', value: c.key, placeholder: 'jb_…', style: 'width: 260px' });
    key.addEventListener('change', () => { setCfg({ key: key.value.trim() }); retry = 3000; connect(); });
    const url = h('input.input', { type: 'text', value: c.url, style: 'width: 260px' });
    url.addEventListener('change', () => { setCfg({ url: url.value.trim() || D.url }); retry = 3000; connect(); });
    el.append(
      api.ui.settingRow('Klucz JustBota', 'Wpisz <b>/justmusic</b> na Discordzie i wklej tutaj klucz. Łączy wtyczkę z Twoim kontem – bot gra tam, gdzie jesteś na kanale głosowym.', key),
      api.ui.settingRow('Adres bota', 'Domyślnie http://127.0.0.1:47852 (bot na tym komputerze).', url),
      api.ui.settingRow('Pauzuj JustMusic po przeniesieniu', 'Po „Przenieś na Discorda” muzyka w aplikacji się zatrzyma', api.ui.switch(c.pauseLocal, (v) => setCfg({ pauseLocal: v }))),
      api.ui.settingRow('Znacznik na pasku tytułu', 'Pokazuje, co gra JustBot', api.ui.switch(c.badge, (v) => { setCfg({ badge: v }); drawBadge(); })),
      api.ui.settingRow('Stan', esc(connected ? (st?.voice ? `Połączono · ${st.voice.guild} · #${st.voice.channel}` : `Połączono jako ${st?.user?.name || '…'} – nie jesteś na kanale głosowym`) : (error || 'Brak połączenia'))),
    );
  });

  connect();
  drawBadge();

  return () => {
    stopped = true;
    clearTimeout(retryTimer);
    try { es?.close(); } catch {}
  };
}
