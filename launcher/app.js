// The VI:MP window. It knows nothing about the game: it asks `host` for everything, the program that shows it
// (vimp.exe with a WebView). Without a host (opened in a browser) it uses sample data, for design work.
//
// Contract with the host (docs/IDENTITY.md):
//   host -> window:  window.vimp.state({ profile, game, client, vicehook, servers: [...] })
//                    window.vimp.server({ id, ...fields })        one server that changed (ping, players)
//                    window.vimp.notice({ kind: 'ok'|'bad'|'info', text })   a short notice, bottom left
//   window -> host:  { cmd: 'play', id } | { cmd: 'direct', addr } | { cmd: 'fav', id, on, name }
//                    { cmd: 'copy', text } | { cmd: 'win', what: 'min'|'max'|'close'|'drag' }
//                    { cmd: 'open', link: 'discord'|'fluxer'|'github' } opens one of the footer's links in the
//                    browser, by name: the host has the addresses and opens nothing else
//                    { cmd: 'host_save', name, port, lan, max, password, spawn, resources, ensure, convars, tickHz, range, start }
//                    (ensure: one resource a line; convars: one key=value a line) | { cmd: 'host_stop' }
//                    { cmd: 'play', id, password }: password only for a locked server
//                    { cmd: 'manual', host, port, name } adds a server by hand | { cmd: 'manual', addr, on: false } removes it
//                    { cmd: 'manual_clear' } removes every server added by hand
//                    { cmd: 'recent_remove', addr } takes one out of Recent | { cmd: 'recent_remove', all: true } empties it
//                    (state.servers[].manual: the address it was added as, or null)
//   Where a server comes from (Servers' tabs): servers[].public (on the masterlist), .manual, .local (this PC),
//                    .lan (local network), .fav, .recent, and .from: fav|manual|public|scan|recent, the first of them.
//                    state.publicList: { open, tried, count, error } how the last masterlist fetch went
//                    { cmd: 'public', on } the page shows Servers > Public (or left it): only then does the host
//                    fetch the masterlist (on opening the tab, every minute while open, and on Refresh) and ask
//                    its servers; meanwhile state.servers has none of them and publicList.count is the last count
//   vimp:// links:   window.vimp.link({ addr }) a link named that server (cli/src/link.rs): a public server with no
//                    password, room and the same version is joined at once; any other is shown with its Connect button.
//                    The page answers { cmd: 'link_seen' }; the host repeats it until then
//                    { cmd: 'refresh' } | { cmd: 'ready' } | { cmd: 'settings', language, name, larp, game, resolution, ... }
//                    { cmd: 'profile', name, remove } | { cmd: 'browse', what: 'larp'|'game'|'resources' }
//   state.host: the Host server screen's server.cfg; state.hosting: the server this window runs (or null)
//   host -> window:  window.vimp.picked({ what, path })   the file picked after 'browse'
//   Microphone and speakers (Settings): { cmd: 'audio_devices' } -> window.vimp.audio({ inputs, outputs: [{ id, name, default }] })
//                    { cmd: 'mic_test', on, input, output, monitor, gain } -> window.vimp.level(0..1) 25 times a second (-1: failed)
//                    { cmd: 'sound_test', output }   a two-note chime on those speakers
//   Updates (GitHub releases): { cmd: 'update_check' } | { cmd: 'update_install' } | { cmd: 'update_restart' }
//                    | { cmd: 'update_resume' }   (a pinned version: the pin goes and updates are back on)
//                    -> window.vimp.update({ status, current, latest, beta, page, notes, progress, error, mode, channel })
//                    status: checking|current|available|pinned|downloading|installing|restarting|updated|error|off|dev
//                    (updated: the new files are in place but it could not restart by itself: Restart now)
//                    (pin: the version picked to stay on, or null; pinned: a newer one is out, but it stays)
//   Versions (Settings > Updates > Version to play, and a server that runs another version):
//                    { cmd: 'versions', force } -> window.vimp.versions({ current, channel, pin, dev, stable, staging,
//                    list: [{ v, beta, date, page }], error })   stable/staging: what each would install
//                    { cmd: 'version_use', to: 'stable'|'staging'|'<version>' }: installs it, older ones too, and
//                    restarts. stable/staging follow that channel from then on; a version stays (pin) until the next pick
//   Quick setup (first run): state.setup is true until it is finished or skipped, while there is no game folder.
//                    { cmd: 'setup_check', seq, larp, game, runtime, name } -> window.vimp.setupCheck({ seq,
//                      layer: { ok, text, family, label, root, mods, other }, game: { ok, text, path, auto, warn },
//                      client: { ok, text }, name: { ok, text, value } })   nothing is saved
//                    { cmd: 'setup_scan' } -> window.vimp.setupFound([{ family, label, root, exe }])   builds on this PC
//                    Save: { cmd: 'settings', larp, game, runtime, name, setup: 'done' } | Skip: { cmd: 'setup_done' }
//                    { cmd: 'browse', what, runtime }: runtime narrows the picker to that build's program
//   Resources (resources.vimp.app): { cmd: 'hub', force } -> window.vimp.hub({ base, tried, error, busy, current, resdir,
//                    personal, resources: [{ name, title, kind, personal, summary, official, downloads, tags, version, size,
//                    minVimp, dependencies, installed, own, ensured }] })   installed: the version the hub put here, or null;
//                    own: a folder of that name the hub did not put there (never replaced); ensured: in server.cfg's start list
//                    { cmd: 'hub_install', name } (what it needs too, then ensured) | { cmd: 'hub_remove', name } (to a backup)
//                    -> window.vimp.hubJob({ name, text, busy }) while it works, then a notice and window.vimp.hub(...)
//                    { cmd: 'hub_open', name } opens its page on the hub (no name: the hub itself)
(() => {
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const webview = window.chrome && window.chrome.webview;
  const send = (m) => (window.ipc ? window.ipc.postMessage(JSON.stringify(m)) : webview ? webview.postMessage(m) : sample(m));

  // ---- languages ----
  // Every text the page shows is a key in launcher/locales/en.json; t(<key>) gives it in the language picked in
  // Settings (config.ini language=, empty: Windows' own), and in English when that language does not have it yet.
  // {name} in a text is filled from t's second argument. Plurals: key.one, key.other (and key.few, key.many...
  // where a language has them, Intl.PluralRules' names), through tn(<key>, n). How to add a language:
  // docs/TRANSLATING.md.
  const I18N = { en: {}, cur: {}, code: 'en', pref: null, list: [], plural: null };
  const fill = (s, v) => (v ? s.replace(/\{(\w+)\}/g, (m, k) => (v[k] != null ? v[k] : m)) : s);
  const t = (k, v) => fill(I18N.cur[k] ?? I18N.en[k] ?? k, v);
  // The same, with every {value} made safe for innerHTML (names, addresses and errors come from servers).
  const th = (k, v) => t(k, v && Object.fromEntries(Object.entries(v).map(([a, b]) => [a, esc(b)])));
  const tn = (k, n, v) => {
    const f = `${k}.${(I18N.plural || (I18N.plural = new Intl.PluralRules(I18N.code))).select(n)}`;
    return t(f in I18N.cur || f in I18N.en ? f : `${k}.other`, { n, ...v });
  };
  // Which file: the one picked, else the first of Windows' languages (navigator.languages) that has one; pt-PT
  // takes pt-BR when there is no pt-PT, and the other way round.
  const pickLang = (pref) => {
    const codes = I18N.list.map((x) => x.code), low = codes.map((c) => c.toLowerCase());
    for (const w of (pref ? [pref] : [...(navigator.languages || []), navigator.language]).filter(Boolean)) {
      const i = low.indexOf(w.toLowerCase());
      if (i >= 0) return codes[i];
      const base = w.toLowerCase().split('-')[0], j = low.findIndex((c) => c.split('-')[0] === base);
      if (j >= 0) return codes[j];
    }
    return 'en';
  };
  const getJson = (f) => fetch(`locales/${f}.json`).then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
  async function loadLang(pref) {
    I18N.pref = pref || '';
    if (!I18N.list.length) { const l = await getJson('languages'); I18N.list = Array.isArray(l) && l.length ? l : [{ code: 'en', name: 'English' }]; }
    if (!Object.keys(I18N.en).length) I18N.en = await getJson('en');
    const code = pickLang(I18N.pref);
    I18N.cur = code === 'en' ? I18N.en : await getJson(code);
    I18N.code = code; I18N.plural = null;
    document.documentElement.lang = code;
    // index.html's own texts: data-i18n (the text), data-i18n-title, data-i18n-placeholder.
    document.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
    document.querySelectorAll('[data-i18n-title]').forEach((el) => { el.title = t(el.dataset.i18nTitle); });
    document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => { el.placeholder = t(el.dataset.i18nPlaceholder); });
  }

  // The community, in the footer: [name sent in 'open', label, address shown on hover]. The host keeps the
  // same list (LINKS in cli/src/window.rs).
  const LINKS = [['discord', 'Discord', 'discord.gg/PAAVfqVw6M'], ['fluxer', 'Fluxer', 'fluxer.gg/d1mOVKb1'], ['github', 'GitHub', 'github.com/bcortezf/VI-MP']];
  // A server's mode: [its name, its css class]. The three known ones are translated; any other is shown as it comes.
  const modeOf = (k) => (['rp', 'free', 'races'].includes(k) ? [t(`mode.${k}`), k] : [k || '', '']);
  // [id, filter]: the label is t('filter.<id>').
  const FILTERS = [
    ['all', () => true], ['rp', (s) => s.mode === 'rp'], ['free', (s) => s.mode === 'free'],
    ['races', (s) => s.mode === 'races'], ['room', (s) => s.players < s.slots],
    ['open', (s) => !s.locked],
  ];
  // Servers' tabs: by where a server comes from (Public, Added, Local), then your own lists (Favorites,
  // Recent). A server can be in more than one (a public server you also added and starred).
  // [id, filter]: the label is t('source.<id>').
  const SOURCES = [
    ['public', (s) => !!s.public],
    ['added', (s) => !!s.manual],
    ['local', (s) => (s.local || s.lan) && s.from !== 'recent'],
    ['favorites', (s) => !!s.fav],
    ['recent', (s) => !!s.recent],
  ];
  // Your own lists: never picked by themselves as the first tab.
  const MINE = ['favorites', 'recent'];
  let savedSrc = null;
  try { savedSrc = localStorage.getItem('vimp.source'); } catch (_) { /* no storage */ }
  const st = { servers: [], sel: null, view: 'all', src: SOURCES.some((x) => x[0] === savedSrc) ? savedSrc : null, filter: 'all', q: '', info: {}, update: null, updHidden: false, confirm: null, versions: null, verAsked: false, verPick: null, verConfirm: null, gone: { manual: new Set(), recent: new Set() }, join: null, joinTick: null };
  // The made-up steps of the join screen until the host says how far it is: join.step<n> and join.step<n>.sub.
  const JOIN_STEPS = [1, 2, 3, 4];
  const JOIN_PHASE = ['client', 'client', 'launch', 'network'];

  const pingClass = (p) => (p == null ? '' : p < 80 ? 'p-ok' : p < 160 ? 'p-warn' : 'p-bad');
  const alive = (s) => s.ping != null;
  const inSource = (k) => SOURCES.find((x) => x[0] === k)[1];
  // The list the current view or tab shows, before the mode filter and the search.
  const inView = (s) => inSource(st.src || 'public')(s);
  const onTab = (k) => st.view === 'all' && (st.src || 'public') === k;
  const inRecent = () => onTab('recent');
  // Which rows have a remove button: Added (out of the list for good) and Recent (forget it).
  const removable = (s) => (onTab('added') && !!s.manual) || (inRecent() && s.recent);
  // Until a tab is picked: the first one with something in it.
  const pickSource = () => {
    if (st.src) return;
    const s = SOURCES.find((x) => !MINE.includes(x[0]) && st.servers.some(x[1]));
    if (s) st.src = s[0];
  };
  const setSource = (k) => {
    st.src = k; st.confirm = null;
    try { localStorage.setItem('vimp.source', k); } catch (_) { /* no storage */ }
    drawList();
  };

  // Servers the list keeps on top by default, right after the official ones, when they are online: by address.
  const PINNED = ['57.129.122.212:30140']; // UL-RP.COM | Ultimate Roleplay
  const pinned = (s) => (PINNED.includes(String(s.addr || '').toLowerCase()) ? 1 : 0);

  function visible() {
    const f = FILTERS.find((x) => x[0] === st.filter)[1];
    const q = st.q.trim().toLowerCase();
    return st.servers
      .filter(inView)
      .filter(f)
      .filter((s) => !q || [s.name, s.sub, s.addr, ...(s.resources || [])].join(' ').toLowerCase().includes(q))
      .sort((a, b) => alive(b) - alive(a) || !!b.official - !!a.official || pinned(b) - pinned(a) || !!b.fav - !!a.fav || b.players - a.players);
  }

  function drawList() {
    const rows = visible();
    if (!rows.some((s) => s.id === st.sel)) st.sel = rows.length ? rows[0].id : null;
    const inAdded = st.view === 'all' && st.src === 'added';
    $('#rows').innerHTML = rows.map((s) => {
      const m = modeOf(s.mode);
      const full = s.players >= s.slots;
      const rm = removable(s) ? `<span class="rm" data-rm title="${esc(t(inRecent() ? 'list.rm.recent' : 'list.rm.added'))}">✕</span>` : '';
      return `<tr data-id="${esc(s.id)}" class="${s.id === st.sel ? 'sel' : ''} ${alive(s) ? '' : 'offline'}">
        <td><span class="fav ${s.fav ? 'on' : ''}" data-fav title="${esc(t(s.fav ? 'list.fav.off' : 'list.fav.on'))}">${s.fav ? '★' : '☆'}</span></td>
        <td class="name"><b>${esc(s.name)}</b>${s.official ? `<span class="tag official" title="${esc(t('tag.official.title'))}">${esc(t('tag.official'))}</span>` : ''}${s.locked ? `<span class="lock">${esc(t('tag.locked'))}</span>` : ''}${s.otherVersion ? `<span class="tag warn" title="${th('list.otherversion', { version: s.version, mine: st.info.clientVersion || t('list.otherversion.unknown') })}">v${esc(s.version)}</span>` : ''}${s.manual && !inAdded ? `<span class="tag" title="${esc(t('tag.added.title'))}">${esc(t('tag.added'))}</span>` : ''}<small>${esc(s.sub || s.addr)}${s.version && !s.otherVersion ? ` · v${esc(s.version)}` : ''}</small></td>
        <td class="mode ${m[1]}">${esc(m[0])}</td>
        <td><div class="players"><span class="num">${alive(s) ? `${s.players}<em>/${s.slots}</em>` : '–'}</span>
          <div class="slots ${full ? 'full' : ''}"><i style="width:${alive(s) ? Math.round((100 * s.players) / Math.max(1, s.slots)) : 0}%"></i></div></div></td>
        <td class="r"><span class="ping ${pingClass(s.ping)}">${alive(s) ? `${s.ping}<small>${esc(t('unit.ms'))}</small>` : '–'}</span></td>
        <td class="x">${rm}</td></tr>`;
    }).join('');
    const empty = $('#empty');
    empty.hidden = rows.length > 0;
    if (!rows.length) empty.innerHTML = emptyText();
    const shown = st.servers.filter(inView), on = shown.filter(alive);
    $('#count').textContent = t('list.count', { online: on.length, playing: on.reduce((n, s) => n + s.players, 0) });
    $('#filters').innerHTML = FILTERS.map((f) => `<span data-f="${f[0]}" class="${f[0] === st.filter ? 'on' : ''}">${esc(t(`filter.${f[0]}`))}</span>`).join('');
    $('#sources').hidden = st.view !== 'all';
    // (After the first state: until then the tab is not picked yet.)
    const pubOn = !!st.got && st.view === 'all' && (st.src || 'public') === 'public';
    if (pubOn !== st.pubOn) { st.pubOn = pubOn; send({ cmd: 'public', on: pubOn }); }
    $('#sources').innerHTML = SOURCES.map(([k, f]) => `<a data-src="${k}" class="${k === (st.src || 'public') ? 'on' : ''}${k === MINE[0] ? ' mine' : ''}">${esc(t(`source.${k}`))}<em>${k === 'public' ? publicCount() : st.servers.filter(f).length}</em></a>`).join('')
      + `<span class="src-note">${esc(sourceNote())}</span>`;
    // Remove all (Added) or Clear (Recent), when there is something to take out.
    const clr = $('#btn-clear');
    const n = shown.filter(removable).length;
    clr.hidden = !n;
    clr.textContent = t(inRecent() ? 'list.clear.recent' : 'list.clear.added');
    if (!n && st.confirm) st.confirm = null;
    drawConfirm();
    drawDetail();
  }
  // Public's number: the list's own, the last one fetched while the tab is closed (nothing until it is opened).
  const publicCount = () => {
    const p = st.info.publicList || {};
    return p.open ? st.servers.filter(inSource('public')).length : p.tried ? p.count : '';
  };
  // A line under the tabs: what the tab is.
  function sourceNote() {
    if ((st.src || 'public') === 'public') {
      const p = st.info.publicList || {};
      return p.error ? t('note.public.error', { error: p.error }) : t('note.public');
    }
    return t(`note.${['added', 'favorites', 'recent'].includes(st.src) ? st.src : 'local'}`);
  }
  function emptyText() {
    const searching = st.q.trim() || st.filter !== 'all';
    // empty.<case> is the title, empty.<case>.sub the line under it.
    const say = (k, v) => `<b>${esc(t(`empty.${k}`))}</b>${th(`empty.${k}.sub`, v)}`;
    if (searching && st.servers.some(inView)) return say('nomatch');
    if (['favorites', 'recent', 'added', 'local'].includes(st.src)) return say(st.src);
    const p = st.info.publicList || {};
    if (!p.tried) return say('loading');
    if (p.error && !p.count) return say('nopublic', { error: p.error });
    return say('public');
  }
  // Remove all / Clear recent, asked first.
  function drawConfirm() {
    const el = $('#confirm'), c = st.confirm;
    el.hidden = !c;
    if (!c) { el.innerHTML = ''; return; }
    const n = st.servers.filter(inView).filter(removable).length;
    const favs = st.servers.filter(inView).filter((s) => removable(s) && s.fav).length;
    el.innerHTML = c === 'recent'
      ? `<div><b>${esc(t('confirm.recent'))}</b><span>${esc(tn('confirm.recent.sub', n))}</span></div>
         <div class="btn2 danger" id="confirm-ok">${esc(t('list.clear.recent'))}</div><div class="btn2 ghost" id="confirm-no">${esc(t('common.cancel'))}</div>`
      : `<div><b>${esc(tn('confirm.added', n))}</b><span>${esc(t('confirm.added.sub'))}${favs ? ` ${esc(tn('confirm.added.favs', favs))}` : ''}</span></div>
         <div class="btn2 danger" id="confirm-ok">${esc(t('list.clear.added'))}</div><div class="btn2 ghost" id="confirm-no">${esc(t('common.cancel'))}</div>`;
  }
  // What was just removed: a state the host was already making may still have it. Kept out until a state
  // comes without it.
  const hide = (list) => {
    ['manual', 'recent'].forEach((k) => {
      const key = (s) => (k === 'manual' ? s.manual : s.addr);
      const still = new Set(list.filter((s) => s[k]).map(key));
      st.gone[k].forEach((a) => { if (!still.has(a)) st.gone[k].delete(a); });
      list.forEach((s) => { if (s[k] && st.gone[k].has(key(s))) s[k] = k === 'manual' ? null : false; });
    });
    return list;
  };
  const removeOne = (s) => {
    if (!s) return;
    if (inRecent()) send({ cmd: 'recent_remove', addr: s.addr });
    else if (s.manual) send({ cmd: 'manual', addr: s.manual, on: false });
    // Gone from the list now; the host's next state agrees (see hide()).
    const i = st.servers.indexOf(s);
    if (inRecent()) { st.gone.recent.add(s.addr); s.recent = false; } else { st.gone.manual.add(s.manual); s.manual = null; }
    if (st.sel === s.id) { const v = visible(); st.sel = v.length ? v[Math.min(i, v.length - 1)].id : null; }
    drawList();
  };
  const clearAll = () => {
    const c = st.confirm; st.confirm = null;
    if (c === 'recent') { send({ cmd: 'recent_remove', all: true }); st.servers.forEach((s) => { if (s.recent) st.gone.recent.add(s.addr); s.recent = false; }); }
    else { send({ cmd: 'manual_clear' }); st.servers.forEach((s) => { if (s.manual) st.gone.manual.add(s.manual); s.manual = null; }); }
    drawList();
  };

  function drawDetail() {
    const s = st.servers.find((x) => x.id === st.sel);
    const d = $('#detail');
    if (!s) { d.innerHTML = ''; return; }
    const m = modeOf(s.mode);
    const can = alive(s) && s.players < s.slots;
    const res = s.resources || [];
    const who = alive(s) ? s.who || [] : [];
    // Up to 10 names (two columns of five); the ping only when the server gives one.
    const shown = who.slice(0, 10);
    const more = Math.max(s.players || 0, who.length) - shown.length;
    d.innerHTML = `
      <div class="photo" style="${s.photo ? `background-image:url('${esc(s.photo)}')` : ''}"><div class="over"><div class="mode">${esc([m[0], s.language].filter(Boolean).join(' · '))}${s.official ? `<span class="tag official">${esc(t('tag.official'))}</span>` : ''}</div><h2>${esc(s.name)}</h2></div></div>
      <div class="stripe"><i></i><i></i><i></i></div>
      <div class="body-pane">
        <div class="stats">
          <div><small>${esc(t('stat.players'))}</small><b>${alive(s) ? `${s.players}<em>/${s.slots}</em>` : '–'}</b></div>
          <div><small>${esc(t('stat.ping'))}</small><b class="${pingClass(s.ping)}">${alive(s) ? `${s.ping}<em> ${esc(t('unit.ms'))}</em>` : '–'}</b></div>
          <div><small>${esc(t('stat.resources'))}</small><b>${res.length}</b></div>
          <div><small>${esc(t('stat.version'))}</small><b class="${s.otherVersion ? 'warn' : ''}" style="font-size:20px">${s.version ? esc(s.version) : '–'}</b></div>
        </div>
        <p>${esc(s.description || t(alive(s) ? 'detail.nodesc' : 'detail.noanswer'))}</p>
        ${s.otherVersion && s.version ? serverVersion(s) : ''}
        ${res.length ? `<div><h3>${esc(t('detail.resources'))}</h3><div class="resources">${res.slice(0, 5).map((r) => `<span>${esc(r)}</span>`).join('')}${res.length > 5 ? `<span>+${res.length - 5}</span>` : ''}</div></div>` : ''}
        ${shown.length ? `<div><h3>${esc(t('detail.playing'))}</h3><div class="who">${shown.map((p) => `<div>${esc(p.name)}${p.ping > 0 ? ` <span>${p.ping} ${esc(t('unit.ms'))}</span>` : ''}</div>`).join('')}${more > 0 ? `<div>${esc(tn('detail.more', more))}</div>` : ''}</div></div>` : ''}
      </div>
      <div class="enter">
        ${s.locked && can ? `<label class="field pw"><input id="join-pw" type="password" placeholder="${esc(t('detail.password'))}" spellcheck="false"></label>` : ''}
        <div class="connect ${can ? '' : 'no'}" id="connect"><span>${esc(t(!alive(s) ? 'detail.connect.noanswer' : can ? 'detail.connect' : 'detail.connect.full'))}</span><small>${can ? esc(t('key.enter')) : ''}</small></div>
        <div class="btn2" id="copy">${esc(t('detail.copy'))}</div>
        ${inRecent() && s.recent ? `<div class="btn2 rm" id="rm-one" title="${esc(t('list.rm.recent'))}">${esc(t('detail.forget'))}</div>`
          : s.manual ? `<div class="btn2 rm" id="rm-one" title="${esc(t('detail.remove.title'))}">${esc(t('common.remove'))}</div>` : ''}
      </div>`;
  }

  // ---- settings ----
  // Functions, not lists: their labels follow the language.
  const GAME_DEFAULT = () => ['', t('opt.default')];
  const OPTS = () => ({
    resolution: [GAME_DEFAULT(), ['1920x1080', '1920 × 1080'], ['2560x1440', '2560 × 1440'], ['3440x1440', '3440 × 1440'], ['3840x2160', '3840 × 2160']],
    upscaler: [GAME_DEFAULT(), ['off', t('opt.off')], ['dlss', 'DLSS'], ['fsr', 'FSR'], ['dittosr', 'DittoSR']],
    quality: [GAME_DEFAULT(), ...['native', 'quality', 'balanced', 'performance', 'ultra-performance'].map((k) => [k, t(`opt.quality.${k}`)])],
    fg: [GAME_DEFAULT(), ['off', t('opt.off')], ['2x', '2×'], ['3x', '3×'], ['4x', '4×']],
    controls: [GAME_DEFAULT(), ['mnk', t('opt.controls.mnk')], ['pad', t('opt.controls.pad')]],
    runtime: [['', t('opt.runtime.auto')], ['larp', t('opt.runtime.larp')], ['victory', t('opt.runtime.victory')], ['darner', 'Darner'], ['custom', t('opt.runtime.custom')]],
    skip_intro: [['on', t('opt.intro.on')], ['off', t('opt.intro.off')]],
    auto_update: [['auto', t('opt.update.auto')], ['notify', t('opt.update.notify')], ['off', t('opt.update.off')]],
    update_channel: [['stable', t('opt.channel.stable')], ['beta', t('opt.channel.beta')]],
    language: [['', t('opt.language.auto')], ...I18N.list.map((x) => [x.code, x.name])],
  });
  // In game (the client's vimp.ini; the game's F2 menu has the same rows and picks a change up while playing).
  // [key, its options]: the label is t('game.<key>'), the hint t('game.<key>.hint') where there is one.
  const ONOFF = () => [['1', t('opt.on')], ['0', t('opt.off')]];
  const PCT = (vs) => vs.map((v) => [String(v), Math.round(v * 100) + '%']);
  const GAME = () => [
    ['debug', ONOFF()],
    ['tags', ONOFF()],
    ['tag_range', [50, 100, 150, 250, 500].map((v) => [String(v), t('unit.m', { n: v })])],
    ['players_list', ONOFF()],
    ['notices', ONOFF()],
    ['chat', ONOFF()],
    ['ui_scale', PCT([0.75, 0.9, 1, 1.1, 1.25, 1.5])],
    ['voice', ONOFF()],
    ['voice_mode', [['ptt', t('opt.voice.ptt')], ['open', t('opt.voice.open')]]],
    ['voice_volume', PCT([0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2])],
    ['mic_gain', PCT([0.5, 0.75, 1, 1.5, 2, 3])],
  ];
  const gamePick = (g, [k, opts]) => {
    const cur = g[k] ?? '', label = esc(t(`game.${k}`)), hint = `game.${k}.hint` in I18N.en ? esc(t(`game.${k}.hint`)) : '';
    const list = opts.some(([val]) => val === cur) || cur === '' ? opts : [[cur, cur], ...opts];
    return `<div class="row"><label for="g-${k}">${label}</label>
      <select id="g-${k}" data-game>${list.map(([val, l]) => `<option value="${esc(val)}" ${cur === val ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select><span></span>
      ${hint ? `<div class="hint">${hint}</div>` : ''}</div>`;
  };
  function drawSettings() {
    const v = st.info.settings || {};
    const text = (k, label, hint, browse) => `<div class="row"><label for="s-${k}">${label}</label>
      <label class="field"><input id="s-${k}" value="${esc(v[k])}" spellcheck="false"></label>${browse ? `<div class="btn2" data-browse="${k}">${esc(t('common.browse'))}</div>` : '<span></span>'}
      ${hint ? `<div class="hint">${hint}</div>` : ''}</div>`;
    const pick = (k, label, hint) => `<div class="row"><label for="s-${k}">${label}</label>
      <select id="s-${k}">${OPTS()[k].map(([val, l]) => `<option value="${val}" ${(v[k] || ({ skip_intro: 'on', auto_update: 'auto', update_channel: 'stable' }[k] || '')) === val ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select><span></span>
      ${hint ? `<div class="hint">${hint}</div>` : ''}</div>`;
    // set.<key> is a row's label, set.<key>.hint the line under it.
    const lh = (k) => [esc(t(`set.${k}`)), `set.${k}.hint` in I18N.en ? esc(t(`set.${k}.hint`)) : ''];
    $('#settings').innerHTML = `<h1>${esc(t('nav.settings'))}</h1>
      <div class="row"><label>${esc(t('set.setup'))}</label><span class="note">${esc(t('set.setup.hint'))}</span><div class="btn2" id="s-setup">${esc(t('set.setup.run'))}</div></div>
      <h2>${esc(t('set.h.language'))}</h2>${pick('language', ...lh('language'))}
      <h2>${esc(t('set.h.profile'))}</h2>${text('name', ...lh('name'))}
      <h2>${esc(t('set.h.game'))}</h2>${text('larp', ...lh('larp'), true)}
      ${pick('runtime', ...lh('runtime'))}
      ${text('game', ...lh('game'), true)}
      <h2>${esc(t('set.h.graphics'))}</h2><div class="hint">${esc(t('set.h.graphics.hint'))}</div>${pick('resolution', ...lh('resolution'))}${pick('upscaler', ...lh('upscaler'))}${pick('quality', ...lh('quality'))}
      ${pick('fg', ...lh('fg'))}${pick('controls', ...lh('controls'))}
      ${pick('skip_intro', ...lh('skip_intro'))}
      <h2>${esc(t('set.h.updates'))}</h2>${pick('auto_update', ...lh('auto_update'))}
      ${pick('update_channel', ...lh('update_channel'))}
      <div class="row"><label>${esc(t('set.version'))}</label><span class="note" id="upd-note">${esc(updNote())}</span><div class="btn2" id="upd-check2">${esc(t('set.version.check'))}</div></div>
      <div id="ver-row">${versionRow()}</div>
      <h2>${esc(t('set.h.ingame'))}</h2>${v.ingame ? `<div class="hint">${esc(t('set.h.ingame.hint'))}</div>` + GAME().map((r) => gamePick(v.ingame, r)).join('') + audioRows(v.ingame) : `<div class="hint">${esc(t('set.h.ingame.none'))}</div>`}
      <div class="save"><div class="connect" id="s-save"><span>${esc(t('common.save'))}</span></div></div>`;
  }
  // ---- microphone and speakers ----
  // Device ids are Windows' (the game's vimp.ini keeps the same ones); '' follows Windows' default.
  const devPick = (g, k, label, list, hint) => {
    const cur = g[k] ?? '';
    const def = (list || []).find((d) => d.default);
    const opts = [['', def ? t('audio.default.named', { name: def.name }) : t('audio.default')], ...(list || []).map((d) => [d.id, d.name])];
    if (cur && !opts.some(([id]) => id === cur)) opts.push([cur, t(list ? 'audio.gone' : 'audio.saved')]);
    return `<div class="row"><label for="g-${k}">${label}</label>
      <select id="g-${k}" data-game data-dev>${opts.map(([id, l]) => `<option value="${esc(id)}" ${cur === id ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select><span></span>
      ${hint ? `<div class="hint">${hint}</div>` : ''}</div>`;
  };
  const audioRows = (g) => {
    const a = st.audio || {};
    return `<h2>${esc(t('audio.h'))}</h2>
      ${devPick(g, 'voice_input_device', esc(t('audio.mic')), a.inputs, esc(t('audio.mic.hint')))}
      ${devPick(g, 'voice_output_device', esc(t('audio.out')), a.outputs, esc(t('audio.out.hint')))}
      <div class="row"><label>${esc(t('audio.mictest'))}</label>
        <div class="meter" id="a-meter">${'<i></i>'.repeat(30)}</div>
        <div class="btn2 ${st.micOn ? 'on' : ''}" id="a-mic">${esc(t(st.micOn ? 'audio.stop' : 'audio.test'))}</div>
        <div class="hint"><label class="check"><input type="checkbox" id="a-monitor" ${st.monitor ? 'checked' : ''}> ${esc(t('audio.monitor'))}</label> · ${esc(t('audio.mictest.hint'))}</div></div>
      <div class="row"><label>${esc(t('audio.outtest'))}</label><span class="note">${esc(t('audio.outtest.hint'))}</span><div class="btn2" id="a-play">${esc(t('audio.play'))}</div></div>`;
  };
  const micTest = (on) => {
    st.micOn = on;
    const v = (id) => ($(id) || {}).value || '';
    send(on ? { cmd: 'mic_test', on: true, input: v('#g-voice_input_device'), output: v('#g-voice_output_device'), monitor: !!st.monitor, gain: v('#g-mic_gain') || '1' } : { cmd: 'mic_test', on: false });
    const b = $('#a-mic'); if (b) { b.textContent = t(on ? 'audio.stop' : 'audio.test'); b.classList.toggle('on', on); }
    if (!on) drawLevel(0);
  };
  const drawLevel = (x) => {
    const bars = document.querySelectorAll('#a-meter i');
    const lit = Math.round(Math.max(0, x) * bars.length);
    bars.forEach((b, i) => { b.className = i < lit ? (i / bars.length < 0.65 ? 'ok' : i / bars.length < 0.85 ? 'warn' : 'bad') : ''; });
  };

  const saveSettings = () => {
    const m = { cmd: 'settings' };
    ['language', 'name', 'larp', 'runtime', 'game', 'resolution', 'upscaler', 'quality', 'fg', 'controls', 'skip_intro', 'auto_update', 'update_channel'].forEach((k) => { m[k] = $(`#s-${k}`).value; });
    document.querySelectorAll('[data-game]').forEach((el) => { m[el.id.slice(2)] = el.value; });
    send(m);
  };


  // ---- host server ----
  // The form lives in st.hf while the screen is open: the state that comes every few seconds only
  // updates the status column, not what is being typed.
  const fmtUp = (s) => (s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`);
  function openHost() {
    const h = st.info.host || {};
    const sp = String(h.spawn || h.defaultSpawn || '').split(',').map((x) => x.trim());
    st.hf = { ...h, advOpen: !!st.advOpen, spawnParts: [0, 1, 2, 3].map((i) => sp[i] ?? (i === 3 ? '0' : '')), ensure: [...(h.ensure || [])], convars: (h.convars || []).map((c) => [...c]), errors: {} };
    drawHost();
  }
  function drawHost() {
    const f = st.hf;
    const err = (k) => (f.errors[k] ? `<div class="hint err">${esc(f.errors[k])}</div>` : '');
    const bad = (k) => (f.errors[k] ? 'bad' : '');
    const running = st.info.hosting && st.info.hosting.running;
    const hint = (k) => `<div class="hint">${esc(t(k))}</div>`;
    $('#host-form').innerHTML = `<h1>${esc(t('nav.host'))}</h1>
      <p class="lead">${t('host.lead')}</p>
      <h2>${esc(t('host.h.server'))}</h2>
      <div class="row"><label for="h-name">${esc(t('host.name'))}</label><label class="field ${bad('name')}"><input id="h-name" value="${esc(f.name)}" maxlength="64" spellcheck="false"></label><span></span>
        ${err('name') || hint('host.name.hint')}</div>
      <div class="row"><label for="h-password">${esc(t('host.password'))}</label><label class="field ${bad('password')}"><input id="h-password" type="password" value="${esc(f.password)}" maxlength="64" placeholder="${esc(t('host.password.none'))}" spellcheck="false"></label><div class="btn2" id="h-showpw">${esc(t('host.password.show'))}</div>
        ${err('password') || hint('host.password.hint')}</div>
      <h2>${esc(t('host.h.network'))}</h2>
      <div class="row"><label for="h-port">${esc(t('host.port'))}</label><label class="field ${bad('port')}" style="width:140px"><input id="h-port" type="number" min="1" max="65535" value="${esc(f.port)}"></label><span></span>
        ${err('port') || hint('host.port.hint')}</div>
      <div class="row"><label>${esc(t('host.who'))}</label><div class="seg" id="h-lan"><span data-lan="0" class="${f.lan ? '' : 'on'}">${esc(t('host.who.pc'))}</span><span data-lan="1" class="${f.lan ? 'on' : ''}">${esc(t('host.who.net'))}</span></div><span></span>
        ${hint(f.lan ? 'host.who.net.hint' : 'host.who.pc.hint')}</div>
      <h2>${esc(t('host.h.players'))}</h2>
      <div class="row"><label for="h-max">${esc(t('host.max'))}</label><label class="field ${bad('max')}" style="width:140px"><input id="h-max" type="number" min="1" max="255" value="${esc(f.max)}"></label><span></span>
        ${err('max') || hint('host.max.hint')}</div>
      <div class="row"><label>${esc(t('host.spawn'))}</label><div class="xyz">${['X', 'Y', 'Z', t('host.spawn.heading')].map((l, i) => `<label class="field ${bad('spawn')}"><em>${esc(l)}</em><input id="h-sp${i}" value="${esc(f.spawnParts[i])}" spellcheck="false"></label>`).join('')}</div><div class="btn2" id="h-spreset">${esc(t('host.spawn.default'))}</div>
        ${err('spawn') || hint('host.spawn.hint')}</div>
      <h2>${esc(t('host.h.resources'))}</h2>
      <div class="row"><label for="h-res">${esc(t('host.folder'))}</label><label class="field ${bad('resources')}"><input id="h-res" value="${esc(f.resources)}" placeholder="${f.resdir ? th('host.folder.default', { path: f.resdir }) : ''}" spellcheck="false"></label><div class="btn2" data-browse="res">${esc(t('common.browse'))}</div>
        ${err('resources') || hint('host.folder.hint')}</div>
      <div class="row" style="margin-bottom:0"><label>${esc(t('host.start.order'))}</label><span></span><span></span></div>
      <div class="ensure" id="h-ensure"></div>
      <div class="avail" id="h-avail"></div>
      ${err('ensure')}
      <h2>${esc(t('host.h.convars'))}</h2>
      <div class="convars" id="h-convars"></div>
      ${err('convars')}
      ${drawAdvanced(f, err, bad)}
      <div class="host-actions">
        <div class="btn2" id="h-back">${esc(t('common.back'))}</div><div class="btn2" id="h-save">${esc(t('common.save'))}</div>
        <span class="path" title="${esc(f.path || '')}">${esc(f.path || '')}</span>
        <div class="connect" id="h-start"><span>${esc(t(running ? 'host.restart' : 'host.start'))}</span></div>
      </div>`;
    drawEnsure(); drawConvars(); drawHostStatus();
  }
  // Advanced: the tick rate and the range (vimp_tick_hz, vimp_range), folded unless open or changed.
  function drawAdvanced(f, err, bad) {
    const a = f.advanced || { tickHz: [10, 20, 30], range: [50, 300, 1000] };
    const changed = Number(f.tickHz) !== a.tickHz[1] || Number(f.range) !== a.range[1];
    const open = f.advOpen || !!(f.errors.tickHz || f.errors.range);
    return `<h2 class="adv-head ${open ? 'open' : ''}" id="h-adv"><i class="chev">▸</i>${esc(t('host.adv'))}<small>${open ? '' : changed ? `${esc(f.tickHz)} Hz · ${esc(t('unit.m', { n: f.range }))}` : esc(t('host.adv.defaults'))}</small></h2>
      <div class="adv-body" ${open ? '' : 'hidden'}>
      <div class="row"><label for="h-hz">${esc(t('host.tick'))}</label><label class="field ${bad('tickHz')}" style="width:140px"><input id="h-hz" type="number" min="${a.tickHz[0]}" max="${a.tickHz[2]}" value="${esc(f.tickHz)}"><span class="unit">HZ</span></label><span></span>
        ${err('tickHz') || `<div class="hint">${esc(t('host.tick.hint', { min: a.tickHz[0], max: a.tickHz[2], def: a.tickHz[1] }))}</div>`}</div>
      <div class="row"><label for="h-range">${esc(t('host.range'))}</label><label class="field ${bad('range')}" style="width:140px"><input id="h-range" type="number" min="${a.range[0]}" max="${a.range[2]}" step="10" value="${esc(f.range)}"><span class="unit">M</span></label><div class="btn2" id="h-advreset">${esc(t('host.adv.defaults'))}</div>
        ${err('range') || `<div class="hint">${esc(t('host.range.hint', { min: a.range[0], max: a.range[2], def: a.range[1] }))}</div>`}</div>
      </div>`;
  }
  function drawEnsure() {
    const f = st.hf;
    const avail = f.available || [];
    $('#h-ensure').innerHTML = f.ensure.length
      ? f.ensure.map((r, i) => `<div class="res" data-i="${i}"><span><b>${esc(r)}</b>${avail.includes(r) ? '' : `<span class="missing">${esc(t('host.res.missing'))}</span>`}</span>
          <i data-mv="-1" title="${esc(t('host.res.up'))}">▲</i><i data-mv="1" title="${esc(t('host.res.down'))}">▼</i><i class="x" data-rm title="${esc(t('host.res.rm'))}">✕</i></div>`).join('')
      : `<div class="none">${esc(t('host.res.none'))}</div>`;
    const rest = avail.filter((r) => !f.ensure.includes(r));
    $('#h-avail').innerHTML = `<small>${esc(t(avail.length ? 'host.res.avail' : 'host.res.empty'))}</small>${rest.map((r) => `<span data-add="${esc(r)}">${esc(r)}</span>`).join('')}
      <label class="field"><input id="h-addres" placeholder="${esc(t('host.res.add'))}" spellcheck="false"></label>`;
  }
  function syncConvars() {
    document.querySelectorAll('#h-convars .cv').forEach((row, i) => { st.hf.convars[i] = [row.querySelector('.k').value, row.querySelector('.v').value]; });
  }
  function drawConvars() {
    $('#h-convars').innerHTML = st.hf.convars.map(([k, v]) => `<div class="cv"><label class="field"><input class="k" value="${esc(k)}" placeholder="${esc(t('host.cv.key'))}" spellcheck="false"></label>
      <label class="field"><input class="v" value="${esc(v)}" placeholder="${esc(t('host.cv.value'))}" spellcheck="false"></label><i data-cvrm title="${esc(t('common.remove'))}">✕</i></div>`).join('')
      + `<div class="btn2" id="h-addcv">${esc(t('host.cv.add'))}</div><div class="hint" style="margin-top:8px;color:var(--mist-2);font-size:12px">${esc(t('host.cv.hint'))}</div>`;
  }
  function drawHostStatus() {
    if (st.view !== 'host') return;
    const h = st.info.hosting;
    const run = h && h.running;
    const srv = run && st.servers.find((s) => s.local && String(s.addr).endsWith(`:${h.port}`));
    const state = run ? ['on', t('host.st.running')] : h && h.exit ? ['bad', t('host.st.stopped')] : ['', t('host.st.stopped')];
    $('#host-status').innerHTML = `
      <div class="head"><small>${esc(t('host.st.yours'))}</small><div class="state ${state[0]}"><i></i>${esc(state[1])}</div>
        <span class="who">${run ? `<b>${esc(h.name)}</b> · ${esc(h.addr)}` : h && h.exit ? `${esc(h.name)} ${esc(h.exit)}.` : esc(t('host.st.off'))}</span></div>
      <div class="stripe"><i></i><i></i><i></i></div>
      ${run ? `<div class="stats" style="margin-top:18px"><div><small>${esc(t('stat.players'))}</small><b>${srv && srv.ping != null ? `${srv.players}<em>/${srv.slots}</em>` : '–'}</b></div>
        <div><small>${esc(t('host.port'))}</small><b>${esc(h.port)}</b></div><div><small>${esc(t('host.st.uptime'))}</small><b>${fmtUp(h.uptime || 0)}</b></div></div>` : ''}
      <div class="body">
        ${run ? '' : `<p>${esc(t('host.st.how'))}</p>`}
        ${h && h.log && h.log.length ? `<h3>${esc(t('host.st.log'))}</h3><div class="log">${h.log.map((l) => `<span>${esc(l)}</span>`).join('')}</div>` : ''}
      </div>
      <div class="enter">${run ? `<div class="btn2" id="h-play">${esc(t('host.st.play'))}</div><div class="btn2 stop" id="h-stop">${esc(t('host.st.stop'))}</div>` : ''}</div>`;
    const lg = document.querySelector('#host-status .log'); if (lg) lg.scrollTop = lg.scrollHeight;
  }
  // Reads the form into st.hf, checks it here (the host checks again), and marks what is wrong.
  function readHost() {
    const f = st.hf;
    syncConvars();
    f.name = $('#h-name').value; f.password = $('#h-password').value; f.port = $('#h-port').value; f.max = $('#h-max').value;
    if ($('#h-hz')) { f.tickHz = $('#h-hz').value; f.range = $('#h-range').value; }
    f.resources = $('#h-res').value; f.spawnParts = [0, 1, 2, 3].map((i) => $(`#h-sp${i}`).value.trim());
    const e = {};
    if (!f.name.trim()) e.name = t('host.err.name');
    const port = Number(f.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) e.port = t('host.err.port');
    const max = Number(f.max);
    if (!Number.isInteger(max) || max < 1 || max > 255) e.max = t('host.err.max');
    if (f.spawnParts.slice(0, 3).some((v) => v === '' || !Number.isFinite(Number(v))) || (f.spawnParts[3] !== '' && !Number.isFinite(Number(f.spawnParts[3])))) e.spawn = t('host.err.spawn');
    const a = f.advanced || { tickHz: [10, 20, 30], range: [50, 300, 1000] };
    const hz = Number(f.tickHz), range = Number(f.range);
    if (!Number.isInteger(hz) || hz < a.tickHz[0] || hz > a.tickHz[2]) e.tickHz = t('host.err.tick', { min: a.tickHz[0], max: a.tickHz[2] });
    if (!Number.isInteger(range) || range < a.range[0] || range > a.range[2]) e.range = t('host.err.range', { min: a.range[0], max: a.range[2] });
    const word = /^[A-Za-z0-9_.:-]+$/;
    const cv = f.convars.filter(([k, v]) => k.trim() || v.trim());
    const badk = cv.find(([k]) => !word.test(k.trim()));
    if (badk) e.convars = t('host.err.convar', { name: badk[0] });
    f.errors = e;
    return Object.keys(e).length === 0;
  }
  function saveHost(start) {
    if (!readHost()) { drawHost(); return; }
    const f = st.hf;
    const sp = f.spawnParts[3] === '' ? f.spawnParts.slice(0, 3) : f.spawnParts;
    send({ cmd: 'host_save', name: f.name.trim(), port: String(Number(f.port)), lan: !!f.lan, max: String(Number(f.max)), password: f.password,
      spawn: sp.join(','), resources: f.resources.trim(), ensure: f.ensure.join('\n'),
      convars: f.convars.filter(([k, v]) => k.trim() || v.trim()).map(([k, v]) => `${k.trim()}=${v}`).join('\n'),
      tickHz: String(Number(f.tickHz)), range: String(Number(f.range)), start: !!start });
    drawHost();
  }
  function showView(view) {
    st.view = view;
    st.confirm = null;
    document.querySelectorAll('#nav a').forEach((a) => a.classList.toggle('on', a.dataset.view === view));
    const set = view === 'settings', host = view === 'host', res = view === 'resources';
    const m = document.querySelector('main');
    m.classList.toggle('only-settings', set); m.classList.toggle('only-host', host); m.classList.toggle('only-res', res);
    $('#settings').hidden = !set; $('#hostpage').hidden = !host; $('#resources').hidden = !res;
    if (!set && st.micOn) micTest(false);
    if (res) { drawResources(); send({ cmd: 'hub', force: false }); return; }
    if (set) { send({ cmd: 'audio_devices' }); askVersions(); st.verPick = null; if (st.verConfirm && st.verConfirm.from === 'settings') st.verConfirm = null; }
    if (set) drawSettings(); else if (host) openHost();
    else { $('#title').textContent = t('nav.servers'); drawList(); }
  }

  // ---- resources (resources.vimp.app) ----
  // The label is t('hub.kind.<id>').
  const HUB_KINDS = ['all', 'official', 'server', 'personal', 'installed'];
  const kb = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
  function drawResources() {
    const k = st.hubKind || 'all';
    $('#resources').innerHTML = `<h1>${esc(t('nav.resources'))}</h1>
      <p class="lead">${t('hub.lead')}</p>
      <div class="hub-bar">
        <label class="field"><input id="hub-q" placeholder="${esc(t('hub.search'))}" spellcheck="false" value="${esc(st.hubQ || '')}"></label>
        <div class="filters">${HUB_KINDS.map((id) => `<span data-hubkind="${id}" class="${k === id ? 'on' : ''}">${esc(t(`hub.kind.${id}`))}</span>`).join('')}</div>
        <div class="btn2 sm" id="hub-refresh"><i class="spin">↻</i><span>${esc(t('common.refresh'))}</span></div>
        <div class="btn2 sm" id="hub-site" title="${esc(t('hub.publish.title'))}">${esc(t('hub.publish'))}</div>
      </div>
      <div class="hub-grid" id="hub-grid"></div>
      <div class="hub-where" id="hub-where"></div>`;
    $('#hub-q').addEventListener('input', (e) => { st.hubQ = e.target.value; drawHubGrid(); });
    drawHubGrid();
  }
  function hubButton(r) {
    const job = st.hubJob && st.hubJob.name === r.name;
    if (job) return `<div class="btn2 busy"><i class="spin">↻</i>&nbsp;${esc(st.hubJob.text || t('hub.working'))}</div>`;
    const busy = st.hub && st.hub.busy ? ' busy' : '';
    if (r.own) return `<div class="btn2 busy" title="${th('hub.own.title', { name: r.name })}">${esc(t('hub.own'))}</div>`;
    if (r.minVimp && cmpVer(r.minVimp, (st.hub || {}).current) > 0) return `<div class="btn2 busy">${th('hub.needs', { version: r.minVimp })}</div>`;
    if (r.installed && cmpVer(r.installed, r.version) === 0) return `<div class="btn2 ok-btn busy">✓ ${esc(t('hub.installed'))}</div><div class="btn2 sm ghost${busy}" data-hubrm="${esc(r.name)}" title="${esc(t('hub.remove.title'))}">${esc(t('common.remove'))}</div>`;
    if (r.installed) return `<div class="btn2 install${busy}" data-hubin="${esc(r.name)}">${th('hub.update', { version: r.version })}</div><div class="btn2 sm ghost${busy}" data-hubrm="${esc(r.name)}">${esc(t('common.remove'))}</div>`;
    return `<div class="btn2 install${busy}" data-hubin="${esc(r.name)}">${esc(t('hub.install'))}</div>`;
  }
  function drawHubGrid() {
    const grid = $('#hub-grid'); if (!grid) return;
    const d = st.hub;
    const where = $('#hub-where');
    if (!d || !d.tried) { grid.innerHTML = `<div class="empty"><b>${esc(t('hub.loading'))}</b></div>`; where.textContent = ''; return; }
    const k = st.hubKind || 'all', q = (st.hubQ || '').trim().toLowerCase();
    const keep = { all: () => true, official: (r) => r.official, server: (r) => !r.personal, personal: (r) => r.personal, installed: (r) => !!r.installed }[k];
    const rows = d.resources.filter(keep).filter((r) => !q || [r.name, r.title, r.summary, ...r.tags].join(' ').toLowerCase().includes(q));
    const err = d.error ? `<div class="hub-err">${th('hub.err', { error: d.error })}${d.resources.length ? ` ${esc(t('hub.err.last'))}` : ''}</div>` : '';
    grid.innerHTML = err + (rows.length ? rows.map((r) => `<div class="hub-card">
        <div class="hub-tags"><span class="tag ${r.personal ? 'personal' : 'server'}">${esc(t(r.personal ? 'tag.personal' : 'tag.server'))}</span>${r.official ? `<span class="tag official">${esc(t('tag.official'))}</span>` : ''}${r.ensured ? `<span class="tag" title="${esc(t('tag.ensured.title'))}">${esc(t('tag.ensured'))}</span>` : ''}</div>
        <h3>${esc(r.title)}</h3>
        <p>${esc(r.summary)}</p>
        <div class="hub-meta"><span>v${esc(r.version)}</span><span>${kb(r.size)}</span><span>${esc(tn('hub.downloads', r.downloads))}</span>${r.dependencies.length ? `<span title="${esc(t('hub.deps.title'))}">${th('hub.deps', { list: r.dependencies.join(', ') })}</span>` : ''}</div>
        <div class="hub-act">${hubButton(r)}<a class="hub-page" data-hubpage="${esc(r.name)}" title="${esc(t('hub.page.title'))}">${esc(t('hub.page'))} ↗</a></div>
      </div>`).join('') : `<div class="empty"><b>${esc(t(d.resources.length ? 'empty.nomatch' : 'hub.none'))}</b>${d.resources.length ? esc(t('hub.nomatch.sub')) : ''}</div>`);
    where.innerHTML = th('hub.where', { server: d.resdir, personal: d.personal });
  }

  // ---- profiles ----
  function drawProfiles() {
    const cur = st.info.profile;
    $('#profiles').innerHTML = (st.info.profiles || [cur]).map((p) => `<div class="who-row ${p === cur ? 'on' : ''}" data-profile="${esc(p)}">
      <div class="av">${esc(p.charAt(0).toUpperCase())}</div><b>${esc(p)}</b>${p === cur ? '' : '<span class="x" data-remove>✕</span>'}</div>`).join('')
      + `<label class="field"><input id="new-profile" placeholder="${esc(t('profile.new'))}" spellcheck="false" maxlength="24"></label>`;
  }

  // ---- quick setup (first run) ----
  // What Connect needs, one step at a time, each ticked off when the host finds it: the build ("port") that starts
  // the game, its folder, the game and a name. It opens by itself on the first run and from Settings.
  // The labels are t('su.step<n>').
  const SETUP_STEPS = [1, 2, 3, 4, 5];
  // [id, name, description, program]: the description is t('su.build.<id or unsure>'), and so is the name of "Not sure".
  const BUILDS = () => [
    ['larp', 'larp', t('su.build.larp'), 'bin\\larp.exe · vodka.exe · minixs.exe · ' + t('su.build.anyfork')],
    ['victory', 'VIctory', t('su.build.victory'), 'victory.exe'],
    ['darner', 'Darner', t('su.build.darner'), 'bin\\darner.exe'],
    ['', t('su.build.unsure.name'), t('su.build.unsure'), t('su.build.any')],
  ];
  const buildName = (k) => (BUILDS().find((b) => b[0] === k) || [])[1] || k;
  // Where the folder is, for each build: t('su.folder.<id or unsure>') (with <b>).
  // Whether step i is done: a build picked, then what the host's last check says.
  const suOk = (i) => {
    const s = st.setup, c = s.check || {};
    if (i === 0) return s.runtime != null;
    if (i === 4) return [0, 1, 2, 3].every(suOk);
    return !!(c[['', 'layer', 'game', 'name'][i]] || {}).ok;
  };
  const suReach = (i) => i <= st.setup.step || [...Array(i).keys()].every(suOk);
  const suCanNext = () => {
    const s = st.setup;
    return s.step === 0 ? suOk(0) : !s.pending && suOk(s.step);
  };
  function openSetup(manual) {
    const v = st.info.settings || {};
    if (st.micOn) micTest(false);
    st.setupSeen = true;
    st.setup = { step: 0, manual: !!manual, runtime: manual ? (v.runtime === 'custom' ? '' : v.runtime || '') : null,
      larp: v.larp || '', game: v.game || '', name: v.name || st.info.profile || '', check: null, seq: 0, pending: false, found: null };
    send({ cmd: 'setup_scan' });
    setupCheck();
    drawSetup();
  }
  const closeSetup = () => { clearTimeout(st.setupT); st.setup = null; drawSetup(); };
  // The host checks everything the setup has; an answer to an older question (typed over since) is dropped.
  const setupCheck = () => {
    const s = st.setup; if (!s) return;
    clearTimeout(st.setupT);
    s.seq += 1; s.pending = true;
    send({ cmd: 'setup_check', seq: s.seq, larp: s.larp, game: s.game, runtime: s.runtime || '', name: s.name });
  };
  const setupCheckSoon = () => { st.setup.pending = true; drawSetupLive(); clearTimeout(st.setupT); st.setupT = setTimeout(setupCheck, 250); };

  function suRail() {
    const s = st.setup, c = s.check || {};
    const L = c.layer || {}, G = c.game || {}, N = c.name || {};
    const sub = [
      s.runtime == null ? '' : s.runtime === '' && L.ok ? t('su.found.build', { build: buildName(L.family) }) : buildName(s.runtime),
      L.ok ? L.root : '', G.ok ? (G.auto ? t('su.found.auto') : String(G.path).split('\\').pop()) : '', N.ok ? N.value : '', '',
    ];
    return SETUP_STEPS.map((n, i) => {
      const label = esc(t(`su.step${n}`));
      const ok = suOk(i), cur = i === s.step;
      return `<div class="su-step ${ok ? 'ok' : ''} ${cur ? 'cur' : ''} ${!cur && suReach(i) ? 'go' : ''}" data-su-step="${i}">
        <span class="n">${ok ? '✓' : i + 1}</span><div><b>${label}</b>${sub[i] ? `<em title="${esc(sub[i])}">${esc(sub[i])}</em>` : ''}</div></div>`;
    }).join('');
  }
  // The line under a field: ✓ found, ✕ what is wrong, or checking.
  function suStatus(key, empty) {
    const s = st.setup, c = (s.check || {})[key];
    if (empty) return `<div class="su-status"><i class="ic">·</i><div>${empty}</div></div>`;
    if (s.pending || !c) return `<div class="su-status wait"><i class="ic">…</i><div>${esc(t('su.checking'))}</div></div>`;
    const more = key === 'layer' && c.ok ? `<small>${th('su.mods', { path: c.mods })}</small>` : '';
    const sw = key === 'layer' && !c.ok && c.other ? `<div class="btn2" data-su-switch="${esc(c.other)}">${th('su.use', { build: buildName(c.other) })}</div>` : '';
    const kind = c.ok ? (c.warn ? 'warn' : 'ok') : 'bad';
    return `<div class="su-status ${kind}"><i class="ic">${{ ok: '✓', warn: '!', bad: '✕' }[kind]}</i><div>${esc(c.text)}${more}</div>${sw}</div>`;
  }
  const suLive = () => {
    const s = st.setup;
    if (s.step === 1) return suStatus('layer', s.larp.trim() ? '' : esc(t('su.folder.empty')));
    return s.step === 2 ? suStatus('game') : s.step === 3 ? suStatus('name') : '';
  };
  const suField = (k, ph, browse, more = '') => `<div class="su-field"><label class="field"><input id="su-${k}" value="${esc(st.setup[k])}" placeholder="${esc(ph)}" spellcheck="false" ${more}></label>${browse ? `<div class="btn2" data-su-browse="${k}">${esc(t('common.browse'))}</div>` : ''}</div>`;
  function suBody() {
    const s = st.setup, c = s.check || {};
    const head = (q, lead) => `<div class="su-kicker">${esc(t('su.kicker', { n: s.step + 1, of: SETUP_STEPS.length }))}</div><h2 class="su-q">${q}</h2><p class="su-lead">${lead}</p>`;
    if (s.step === 0) {
      const f = s.found;
      return `${head(esc(t('su.q1')), esc(t('su.q1.lead')))}
        <div class="su-builds">${BUILDS().map(([k, n, d, exe]) => `<div class="su-build ${s.runtime === k ? 'on' : ''} ${k ? '' : 'unsure'}" data-build="${k}">
          <b>${esc(n)}</b><span>${esc(d)}</span><small>${esc(exe)}</small><i class="tick">✓</i></div>`).join('')}</div>
        <div class="su-found">${f == null ? `<h3>${esc(t('su.scan'))}</h3>`
          : f.length ? `<h3>${esc(t('su.scan.found'))}</h3>${f.map((x, i) => `<div class="su-hit"><div><b>${esc(x.label)}</b><small>${esc(x.root)}</small></div><div class="btn2" data-su-use="${i}">${esc(t('su.scan.use'))}</div></div>`).join('')}` : ''}</div>`;
    }
    if (s.step === 1) return `${head(s.runtime ? th('su.q2', { build: buildName(s.runtime) }) : esc(t('su.q2.any')), t(`su.folder.${['larp', 'victory', 'darner'].includes(s.runtime) ? s.runtime : 'unsure'}`))}
      ${suField('larp', 'C:\\Games\\larp', true)}<div id="su-live">${suLive()}</div>`;
    if (s.step === 2) return `${head(esc(t('su.q3')), t('su.q3.lead'))}
      ${suField('game', (c.game || {}).auto ? t('su.game.auto') : 'D:\\GTA VI\\game_scarlett_master.exe', true)}<div id="su-live">${suLive()}</div>`;
    if (s.step === 3) return `${head(esc(t('su.q4')), esc(t('su.q4.lead')))}
      ${suField('name', t('su.name'), false, 'maxlength="24"')}<div id="su-live">${suLive()}</div>`;
    const L = c.layer || {}, G = c.game || {}, C = c.client || {}, N = c.name || {};
    const line = (ok, label, val, small, go) => `<div class="line"><i class="ic ${ok ? 'ok' : 'bad'}">${ok ? '✓' : '✕'}</i><b>${esc(label)}</b>
      <span>${esc(val)}${small ? `<small>${esc(small)}</small>` : ''}</span>${go == null ? '<i></i>' : `<a data-su-step="${go}">${esc(t('su.change'))}</a>`}</div>`;
    const all = suOk(4) && C.ok;
    return `${head(esc(t(all ? 'su.q5' : 'su.q5.not')), esc(t(all ? 'su.q5.lead' : 'su.q5.not.lead')))}
      <div class="su-summary">
        ${line(L.ok, t('su.step1'), L.ok ? L.label : buildName(s.runtime), L.ok && s.runtime === '' ? t('su.sum.infolder') : '', 0)}
        ${line(L.ok, t('su.step2'), L.ok ? L.root : L.text || t('su.sum.notpicked'), '', 1)}
        ${line(G.ok, t('su.step3'), G.ok ? G.path : G.text || t('su.sum.notfound'), G.ok && G.auto ? t('su.found.auto') : '', 2)}
        ${line(C.ok, t('su.sum.client'), C.text || t('su.sum.client.first'), '', null)}
        ${line(N.ok, t('su.step4'), N.ok ? N.value : N.text || t('su.sum.notset'), '', 3)}
      </div>
      <p class="su-note">${esc(t('su.sum.later'))}</p>`;
  }
  const suActions = () => `<a class="skip" id="su-skip" title="${esc(t(st.setup.manual ? 'su.close.title' : 'su.skip.title'))}">${esc(t(st.setup.manual ? 'su.close' : 'su.skip'))}</a>
    ${st.setup.step ? `<div class="btn2" id="su-back">${esc(t('common.back'))}</div>` : ''}
    <div class="connect ${suCanNext() ? '' : 'no'}" id="su-next"><span>${esc(t(st.setup.step === SETUP_STEPS.length - 1 ? 'common.save' : 'su.next'))}</span><small>${esc(t('key.enter'))}</small></div>`;
  function drawSetup() {
    const el = $('#setup'), s = st.setup;
    document.body.classList.toggle('in-setup', !!s);
    if (!s) { el.hidden = true; el.innerHTML = ''; return; }
    el.hidden = false;
    el.innerHTML = `<div class="su-card">
      <aside class="su-rail"><div class="stripe"><i></i><i></i><i></i></div>
        <div class="su-brand"><small>${esc(t('set.setup'))}</small><b>${esc(t('su.brand'))}</b></div>
        <div class="su-steps" id="su-steps">${suRail()}</div>
        <div class="su-foot">${esc(t('su.foot'))}</div></aside>
      <section class="su-body" id="su-body">${suBody()}</section>
      <div class="su-actions" id="su-actions">${suActions()}</div></div>`;
    const inp = el.querySelector('.su-field input');
    if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
  }
  // After a check, or while typing: the ticks, the line under the field and Next, not the field itself.
  function drawSetupLive() {
    const s = st.setup; if (!s) return;
    $('#su-steps').innerHTML = suRail();
    $('#su-actions').innerHTML = suActions();
    if (s.step === 0 || s.step === 4) { $('#su-body').innerHTML = suBody(); return; }
    $('#su-live').innerHTML = suLive();
    const g = $('#su-game'); if (g) g.placeholder = ((s.check || {}).game || {}).auto ? t('su.game.auto') : 'D:\\GTA VI\\game_scarlett_master.exe';
  }
  const suGo = (i) => { const s = st.setup; if (i !== s.step && suReach(i)) { s.step = i; drawSetup(); } };
  function suNext() {
    const s = st.setup;
    if (!suCanNext()) return;
    if (s.step === SETUP_STEPS.length - 1) return suSave();
    // From the build to its folder: one found on this PC is filled in already.
    if (s.step === 0 && !s.larp.trim()) {
      const hit = (s.found || []).find((x) => !s.runtime || x.family === s.runtime);
      if (hit) { s.larp = hit.root; setupCheck(); }
    }
    s.step += 1;
    drawSetup();
  }
  function suSave() {
    const s = st.setup, c = s.check;
    send({ cmd: 'settings', larp: c.layer.root, game: s.game.trim(), runtime: s.runtime || '', name: c.name.value, setup: 'done' });
    closeSetup();
    showView('all');
  }
  function setupClick(tg) {
    const s = st.setup;
    const step = tg.closest('[data-su-step]'); if (step) return suGo(Number(step.dataset.suStep));
    const b = tg.closest('[data-build]');
    if (b) { if (s.runtime !== b.dataset.build) { s.runtime = b.dataset.build; setupCheck(); } return drawSetup(); }
    const use = tg.closest('[data-su-use]');
    if (use) { const x = s.found[Number(use.dataset.suUse)]; Object.assign(s, { runtime: x.family, larp: x.root, step: 1 }); setupCheck(); return drawSetup(); }
    const sw = tg.closest('[data-su-switch]'); if (sw) { s.runtime = sw.dataset.suSwitch; setupCheck(); return drawSetup(); }
    const br = tg.closest('[data-su-browse]'); if (br) return send({ cmd: 'browse', what: br.dataset.suBrowse, runtime: s.runtime || '' });
    if (tg.closest('#su-back')) { s.step = Math.max(0, s.step - 1); return drawSetup(); }
    if (tg.closest('#su-next')) return suNext();
    if (tg.closest('#su-skip')) { if (!s.manual) send({ cmd: 'setup_done' }); return closeSetup(); }
  }

  function drawFooter() {
    const i = st.info;
    $('#profile').textContent = i.profile || t('profile.player');
    $('#av').textContent = (i.profile || '?').trim().charAt(0).toUpperCase();
    $('#footer').innerHTML = `
      <span><i class="p" style="${i.game ? '' : 'background:var(--danger)'}"></i>${i.game ? th('foot.game', { game: i.game }) : t('foot.nogame', { setup: `<a class="upd" id="f-setup">${esc(t('foot.nogame.link'))}</a>` })}</span>
      ${i.client ? `<span>${th('foot.client', { client: i.client })}</span>` : ''}${i.vicehook ? `<span ${/^missing:/.test(i.vicehook) ? 'style="color:var(--danger)"' : ''}>ViceHook <b>${esc(i.vicehook)}</b></span>` : ''}
      ${updFooter()}<span class="links">${LINKS.map(([k, label, addr]) => `<a data-open="${k}" title="${addr}">${label}</a>`).join('')}</span>
      <span class="end">${esc(t('foot.fan'))}</span>`;
  }

  // ---- updates ----
  const pct = (p) => `${Math.round((p || 0) * 100)}%`;
  function updNote() {
    const u = st.update; if (!u) return '';
    // upd.<status>: {cur} is upd.you, {latest} the new version.
    const v = { current: u.current, latest: u.latest, progress: pct(u.progress), error: u.error || t('upd.noanswer') };
    const cur = t('upd.you', v);
    const k = u.status === 'current' && u.pin ? 'current.pin' : u.status;
    return ['checking', 'current', 'current.pin', 'available', 'pinned', 'downloading', 'installing', 'restarting', 'updated', 'error', 'off', 'dev'].includes(k)
      ? t(`upd.${k}`, { ...v, cur }) : cur;
  }
  function updFooter() {
    const u = st.update; if (!u) return '';
    const v = { version: u.latest, progress: pct(u.progress) };
    const link = u.status === 'available' ? `<a class="upd new" id="upd-install">${th('hub.update', v)}</a>`
      : u.status === 'pinned' ? `<span class="upd-pin">${th('updf.out', v)}</span> · <a class="upd new" id="upd-resume" title="${esc(t('updf.resume.title'))}">${esc(t('updf.resume'))}</a>`
      : u.pin && u.status === 'current' ? `<a class="upd" id="upd-resume" title="${esc(t('updf.resume.title'))}">${esc(t('updf.resume'))}</a>`
      : u.status === 'downloading' ? `<a class="upd">${th('updf.downloading', v)}</a>`
      : u.status === 'updated' ? `<a class="upd new" id="upd-restart">${th('updf.restart', v)}</a>`
      : u.status === 'installing' || u.status === 'restarting' ? `<a class="upd">${esc(t(u.status === 'installing' ? 'updf.installing' : 'upd.restarting'))}</a>`
      : u.status === 'checking' ? `<a class="upd">${esc(t('updf.checking'))}</a>` : u.status === 'dev' ? `<a class="upd">${esc(t('updf.dev'))}</a>` : `<a class="upd" id="upd-check">${esc(t('updf.check'))}</a>`;
    const chip = u.pin ? ` <em class="beta pin" title="${esc(t('updf.pin.title'))}">${esc(t('updf.pin'))}</em>`
      : u.channel === 'beta' ? ` <em class="beta">${esc(t('updf.beta'))}</em>` : '';
    return `<span>VI:MP <a class="ver" data-veropen title="${esc(t('ver.label'))}"><b>v${esc(u.current)}</b></a>${chip} · ${link}</span>`;
  }

  // ---- version to play (Settings > Updates, and a server that runs another version) ----
  const bare = (v) => String(v || '').trim().replace(/^v/i, '');
  // Semver order, as cli/src/update.rs: 0.2.8-beta.2 < 0.2.8-beta.10 < 0.2.8.
  const cmpVer = (a, b) => {
    const parse = (v) => { const [core, pre] = bare(v).split('+')[0].split(/-(.*)/s); return [core.split('.').map((n) => Number(n) || 0), pre ? pre.split('.') : []]; };
    const [an, ap] = parse(a), [bn, bp] = parse(b);
    for (let i = 0; i < Math.max(an.length, bn.length); i++) { const d = (an[i] || 0) - (bn[i] || 0); if (d) return Math.sign(d); }
    if (!ap.length || !bp.length) return ap.length === bp.length ? 0 : ap.length ? -1 : 1;
    for (let i = 0; i < Math.min(ap.length, bp.length); i++) {
      const x = ap[i], y = bp[i], nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
      const d = nx && ny ? Number(x) - Number(y) : nx ? -1 : ny ? 1 : x < y ? -1 : x > y ? 1 : 0;
      if (d) return Math.sign(d);
    }
    return Math.sign(ap.length - bp.length);
  };
  const sameVer = (a, b) => !!bare(a) && !!bare(b) && cmpVer(a, b) === 0;
  // What a pick installs: stable / staging are the newest release of that channel.
  const verOf = (pick) => { const v = st.versions || {}; return pick === 'stable' ? v.stable : pick === 'staging' ? v.staging : pick; };
  // The pick the settings say now: the pinned version, else the channel.
  const verNow = () => { const v = st.versions || {}; return v.pin ? bare(v.pin) : v.channel === 'beta' ? 'staging' : 'stable'; };
  // A server's version as a pick: its channel when it is the newest of it, so VI:MP keeps following.
  const pickFor = (ver) => { const v = st.versions || {}; return sameVer(ver, v.stable) ? 'stable' : sameVer(ver, v.staging) ? 'staging' : bare(ver); };
  const askVersions = (force) => { st.verAsked = true; send({ cmd: 'versions', force: !!force }); };
  const hosting = () => !!(st.info.hosting && st.info.hosting.running);
  function verConfirm(c) {
    const cur = (st.versions || {}).current || st.info.clientVersion;
    const back = cur && cmpVer(c.v, cur) < 0;
    // ver.restart: {older} is ver.restart.older or nothing, {again} ver.restart.again or nothing.
    return `<div class="ver-confirm"><span>${th('ver.restart', { version: bare(c.v), older: back ? t('ver.restart.older') : '', again: c.from === 'server' ? t('ver.restart.again') : '' }).replace('{b}', '<b>').replace('{/b}', '</b>')} ${esc(t(hosting() ? 'ver.stay.hosting' : 'ver.stay'))}</span>
      <div class="btn2 sm" id="ver-yes">${esc(t('ver.switch'))}</div><div class="btn2 sm ghost" id="ver-no">${esc(t('common.cancel'))}</div></div>`;
  }
  function versionRow() {
    const v = st.versions, label = `<label for="s-version">${esc(t('ver.label'))}</label>`;
    if (!v) return `<div class="row">${label}<select id="s-version" disabled><option>${esc(t('ver.asking'))}</option></select><span></span></div>`;
    if (!(v.list || []).length) return `<div class="row">${label}<span class="note err">${th('ver.err', { error: v.error || t('ver.err.none') })}</span><div class="btn2" id="ver-retry">${esc(t('ver.retry'))}</div></div>`;
    const pick = st.verPick || verNow(), target = verOf(pick);
    const yours = (x) => (sameVer(x, v.current) ? ` · ${t('ver.yours')}` : '');
    const opt = ([val, l]) => `<option value="${esc(val)}" ${val === pick ? 'selected' : ''}>${esc(l)}</option>`;
    const main = [v.stable && ['stable', `${t('ver.stable')} · v${v.stable}${yours(v.stable)}`], v.staging && ['staging', `${t('ver.staging')} · v${v.staging}${yours(v.staging)}`]].filter(Boolean);
    const others = v.list.map((r) => [r.v, `v${r.v} · ${t(r.beta ? 'ver.kind.beta' : 'ver.kind.stable')}${r.date ? ` · ${r.date}` : ''}${yours(r.v)}`]);
    // In use: this version, picked the way the settings already say. The same version picked another way (a
    // pin, or following a channel) only changes the settings.
    const inUse = sameVer(target, v.current) && pick === verNow();
    const c = st.verConfirm && st.verConfirm.from === 'settings' ? st.verConfirm : null;
    const sw = esc(t('ver.switch'));
    const btn = v.dev ? `<div class="btn2 off" title="${esc(t('ver.dev'))}">${sw}</div>`
      : inUse ? `<div class="btn2 off">${esc(t('ver.inuse'))}</div>`
      : c ? `<div class="btn2 off">${sw}</div>`
      : `<div class="btn2" id="ver-use">${sameVer(target, v.current) ? esc(t('ver.use')) : sw}</div>`;
    const back = target && cmpVer(target, v.current) < 0;
    const what = pick === 'stable' || pick === 'staging'
      ? t(`ver.what.${pick}${back ? '.back' : ''}`)
      : t('ver.what.pin', { version: pick });
    const resume = v.pin && !c ? ` <a class="upd" id="ver-resume">${esc(t('updf.resume'))}</a>` : '';
    return `<div class="row">${label}<select id="s-version">${main.map(opt).join('')}<optgroup label="${esc(t('ver.other'))}">${others.map(opt).join('')}</optgroup></select>${btn}
      ${c ? verConfirm(c) : `<div class="hint">${esc(what)}${resume} ${esc(t('ver.hint'))}</div>`}</div>`;
  }
  function drawVersionRow() { const el = $('#ver-row'); if (el) el.innerHTML = versionRow(); }
  // In a server's details: it runs another version than yours, and a button to play that one.
  function serverVersion(s) {
    const v = st.versions;
    if (!v && !st.verAsked) askVersions();
    const mine = (v && v.current) || st.info.clientVersion || '';
    const known = !!v && (v.list || []).some((r) => sameVer(r.v, s.version));
    const c = st.verConfirm && st.verConfirm.from === 'server' && sameVer(st.verConfirm.v, s.version) ? st.verConfirm : null;
    const note = (k, x) => `<span class="note">${th(k, x)}</span>`;
    const act = c ? '' : !v ? note('vm.looking')
      : !(v.list || []).length ? note('vm.err', { error: v.error || t('upd.noanswer') })
      : v.dev ? note('vm.dev')
      : known ? `<div class="btn2 sm" id="srv-ver" data-v="${esc(s.version)}">${th('vm.play', { version: s.version })}</div>`
      : note('vm.unknown');
    return `<div class="vermatch"><div class="vm-row"><div><b>${th('vm.runs', { version: s.version })}</b><span>${th('upd.you', { current: mine }).replace(/\.$/, '')}</span></div>${act}</div>${c ? verConfirm(c) : ''}</div>`;
  }
  function drawUpdate() {
    const u = st.update || {}, bar = $('#updbar');
    const busy = ['downloading', 'installing', 'restarting'].includes(u.status);
    if (u.status === 'updated') {
      bar.hidden = false;
      bar.innerHTML = `<div class="upd-head"><b>VI:MP v${esc(u.latest)}</b>${u.beta ? `<em class="beta">${esc(t('updf.beta'))}</em>` : ''}<span>${esc(t('updb.installed'))}</span></div>
        <div class="upd-btns"><div class="connect" id="upd-restart2"><span>${esc(t('updb.restart'))}</span></div></div>`;
      return;
    }
    if (!(busy || (u.status === 'available' && !st.updHidden))) { bar.hidden = true; return; }
    // The release notes: their first lines, as text.
    const notes = String(u.notes || '').split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).map((l) => l.replace(/^[#>*\-\s]+/, '').trim()).filter(Boolean).slice(0, 4);
    bar.hidden = false;
    bar.innerHTML = `<div class="upd-head"><b>VI:MP v${esc(u.latest)}</b>${u.beta ? `<em class="beta">${esc(t('updf.beta'))}</em>` : ''}<span>${esc(busy ? updNote() : t('updb.out', { current: u.current }))}</span></div>
      ${busy ? `<div class="upd-bar"><i style="width:${u.status === 'downloading' ? pct(u.progress) : '100%'}"></i></div>`
        : `${notes.length ? `<ul>${notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
        ${u.error ? `<div class="upd-err">${esc(u.error)}</div>` : ''}
        <div class="upd-btns"><div class="connect" id="upd-install2"><span>${esc(t('updb.now'))}</span></div><div class="btn2 ghost" id="upd-later">${esc(t('updb.later'))}</div></div>
        <div class="upd-foot">${esc(t(hosting() ? 'updb.foot.hosting' : 'updb.foot'))}</div>`}`;
  }

  // The phase: join.phase.<id>. The page's own steps say theirs; the host's (in English) are read.
  const joinMode = () => {
    const k = (() => {
      if (st.join.error) return 'refused';
      if (st.join.phase) return st.join.phase;
      const s = String(st.join.step || '').toLowerCase();
      if (s.includes('download') || s.includes('resource') || s.includes('loading')) return 'resources';
      if (s.includes('install') || s.includes('prepar')) return 'client';
      if (s.includes('game') || s.includes('start') || s.includes('finish')) return 'launch';
      return 'network';
    })();
    return t(`join.phase.${k}`);
  };
  const drawJoin = () => {
    const el = $('#joinflow');
    if (!st.join || !st.join.active) { if (el) el.hidden = true; return; }
    el.hidden = false;
    el.classList.toggle('err', !!st.join.error);
    const pct = Math.round(Math.min(100, Math.max(0, (st.join.progress || 0) * 100)));
    const log = st.join.log || [];
    const step = st.join.step || t('join.step4');
    const name = st.join.server || st.join.addr || t('join.server');
    const m = st.join.mode ? modeOf(st.join.mode) : [joinMode(), ''];
    const modeLine = [m[0], st.join.language].filter(Boolean).join(' · ') || joinMode();
    const res = st.join.resources || [];
    const photo = st.join.photo ? `background-image:url('${esc(st.join.photo)}')` : '';
    el.innerHTML = `<div class="join-backdrop" aria-hidden="true"></div>
      <aside class="detail join-panel">
      <div class="photo" style="${photo}"><div class="over"><div class="mode">${esc(modeLine)}</div><h2>${esc(name)}</h2></div></div>
      <div class="stripe"><i></i><i></i><i></i></div>
      <div class="body-pane">
        <div class="stats">
          <div><small>${esc(t('join.progress'))}</small><b class="num">${pct}<em>%</em></b></div>
          <div><small>${esc(t('stat.resources'))}</small><b>${res.length || st.join.resourceCount || 0}</b></div>
          <div><small>${esc(t('join.phase'))}</small><b style="font-size:22px">${esc(joinMode())}</b></div>
        </div>
        <p>${esc(st.join.sub || step)}</p>
        ${res.length ? `<div><h3>${esc(t('detail.resources'))}</h3><div class="resources">${res.slice(0, 5).map((r) => `<span>${esc(r)}</span>`).join('')}${res.length > 5 ? `<span>+${res.length - 5}</span>` : ''}</div></div>` : ''}
        <div><h3>${esc(t('join.log'))}</h3><div class="join-log">${log.length ? log.map((l, i) => `<div class="${i === log.length - 1 ? 'cur' : ''}">${esc(l)}</div>`).join('') : `<div class="cur">${esc(t('join.waiting'))}</div>`}</div></div>
        <div class="join-bar"><div class="slots"><i style="width:${pct}%"></i></div></div>
      </div>
      <div class="enter"><div class="connect no"><span>${esc(step)}</span><small class="num">${pct}%</small></div></div>
      </aside>`;
  };
  const endJoin = (err) => {
    clearInterval(st.joinTick);
    st.joinTick = null;
    if (err) {
      st.join = { ...(st.join || {}), active: true, error: true, sub: err, step: t('join.failed'), progress: 1 };
      drawJoin();
      setTimeout(() => { st.join = null; drawJoin(); }, 9000);
      return;
    }
    if (st.join) {
      st.join.progress = 1;
      st.join.step = t('join.ingame'); st.join.phase = 'launch';
      st.join.sub = t('join.ingame.sub');
      st.join.log = [...(st.join.log || []), t('join.handoff')];
      drawJoin();
    }
    setTimeout(() => { st.join = null; drawJoin(); }, 5000);
  };
  const startJoin = (s) => {
    const res = (s.resources || []).filter(Boolean);
    st.join = {
      active: true, server: s.name, addr: s.addr, resources: res, resourceCount: res.length,
      photo: s.photo, mode: s.mode, language: s.language,
      progress: 0.06, step: t('join.step1'), sub: t('join.step1.sub'), phase: JOIN_PHASE[0],
      log: [t('join.log.to', { addr: s.addr }), t('join.log.server', { name: s.name })], resIdx: 0, tick: 0,
    };
    drawJoin();
    clearInterval(st.joinTick);
    st.joinTick = setInterval(() => {
      if (!st.join || !st.join.active || st.join.error) return;
      st.join.tick += 1;
      const n = st.join.tick;
      const base = Math.min(0.75, 0.08 + n * 0.016);
      if (n <= JOIN_STEPS.length) {
        st.join.step = t(`join.step${n}`);
        st.join.sub = t(`join.step${n}.sub`);
        st.join.phase = JOIN_PHASE[n - 1];
        st.join.log.push(st.join.step + '…');
      } else if (res.length && st.join.resIdx < res.length) {
        const r = res[st.join.resIdx++];
        st.join.step = t('join.downloading'); st.join.phase = 'resources';
        st.join.sub = t('join.fetching', { name: r });
        st.join.log.push(t('join.log.downloading', { name: r }));
      } else {
        st.join.step = t('join.loading'); st.join.phase = 'resources';
        st.join.sub = t('join.loading.sub');
        st.join.progress = Math.min(0.9, (st.join.progress || 0) + 0.015);
      }
      st.join.progress = Math.max(st.join.progress || 0, base);
      if (st.join.log.length > 14) st.join.log = st.join.log.slice(-14);
      drawJoin();
    }, 520);
  };
  const connect = () => {
    const s = st.servers.find((x) => x.id === st.sel);
    if (!s || !alive(s) || s.players >= s.slots) return;
    const pw = s.locked ? ($('#join-pw') || {}).value || '' : '';
    if (s.locked && !pw) { $('#join-pw').focus(); return window.vimp.notice({ kind: 'info', text: t('toast.password', { name: s.name }) }); }
    startJoin(s);
    const payload = { cmd: 'play', id: s.id, serverName: s.name, resources: (s.resources || []).join('\n') };
    if (s.locked) payload.password = pw;
    send(payload);
  };
  // Refresh: the host asks every server again and answers with a new state; the button spins until then
  // (or 5 s, if no answer comes).
  const refresh = () => {
    if (st.refreshing) return;
    st.refreshing = setTimeout(doneRefresh, 5000);
    $('#btn-refresh').classList.add('busy'); $('#btn-refresh span').textContent = t('list.refreshing');
    send({ cmd: 'refresh' });
  };
  const doneRefresh = () => {
    clearTimeout(st.refreshing); st.refreshing = null;
    $('#btn-refresh').classList.remove('busy'); $('#btn-refresh span').textContent = t('common.refresh');
  };
  const toggleAdd = (on) => {
    const el = $('#addsrv'); el.hidden = on === undefined ? !el.hidden : !on;
    if (!el.hidden) $('#add-host').focus();
  };
  const addServer = () => {
    const host = $('#add-host').value.trim();
    if (!host) { $('#add-host').focus(); return; }
    send({ cmd: 'manual', host, port: $('#add-port').value.trim(), name: $('#add-name').value.trim() });
    st.added = host.includes(':') ? host : `${host}:${$('#add-port').value.trim() || 7788}`;
    st.gone.manual.delete(st.added);
    // Show it where it lands: Servers > Added.
    if (st.view !== 'all') showView('all');
    setSource('added');
    ['#add-host', '#add-port', '#add-name'].forEach((k) => { $(k).value = ''; });
    toggleAdd(false);
  };
  // A vimp:// link (vimp.app's Join button): show that server with its Connect button, never join by itself
  // (any page can open a link). Not listed (yet): wait for the Public list a little, then Direct connect.
  const findLink = () => {
    const l = st.link;
    if (!l) return;
    if (st.setup) { l.at = Date.now(); return; }
    const a = l.addr.toLowerCase();
    const s = st.servers.find((x) => [x.addr, x.id, x.manual].some((v) => (v || '').toLowerCase() === a));
    if (s) {
      st.q = ''; $('#search').value = ''; st.filter = 'all';
      if (st.view !== 'all') showView('all');
      st.sel = s.id;
      setSource(s.public ? 'public' : s.manual ? 'added' : (s.local || s.lan) && s.from !== 'recent' ? 'local' : s.fav ? 'favorites' : 'recent');
      // A public server (the masterlist's: vimp.app's Join) that needs nothing from the player: join at once,
      // as its Connect button would. Its ping can come a moment after the list: wait for it (10 s at most).
      const auto = s.public && !s.locked && !s.otherVersion && !(st.join && st.join.active);
      if (auto && !alive(s) && Date.now() - l.at < 10000) return;
      st.link = null;
      if (auto && alive(s) && s.players < s.slots) return connect();
      window.vimp.notice({ kind: 'info', text: t('toast.link', { name: s.name }) });
      return;
    }
    if (st.view !== 'all') showView('all');
    if ((st.src || 'public') !== 'public') setSource('public');
    if (Date.now() - l.at < 10000) return;
    st.link = null;
    $('#direct').value = l.addr; $('#direct').focus();
    window.vimp.notice({ kind: 'info', text: t('toast.link.direct', { addr: l.addr }) });
  };
  const direct = () => {
    const a = $('#direct').value.trim();
    if (!a) return;
    startJoin({ name: a, addr: a, resources: [] });
    send({ cmd: 'direct', addr: a, serverName: a });
  };

  document.addEventListener('click', (e) => {
    const tg = e.target;
    // The quick setup covers the window: only it and the window buttons answer.
    if (st.setup) {
      const w = tg.closest('[data-win]'); if (w) return send({ cmd: 'win', what: w.dataset.win });
      if (tg.closest('#setup')) setupClick(tg);
      return;
    }
    if (tg.closest('#s-setup') || tg.closest('#f-setup')) return openSetup(true);
    const tr = tg.closest('tr[data-id]');
    if (tg.closest('[data-fav]') && tr) {
      const s = st.servers.find((x) => x.id === tr.dataset.id); s.fav = !s.fav; send({ cmd: 'fav', id: s.id, on: s.fav, name: s.name }); drawList(); return;
    }
    if (tg.closest('[data-rm]') && tr) return removeOne(st.servers.find((x) => x.id === tr.dataset.id));
    if (tr) { st.sel = tr.dataset.id; drawList(); return; }
    if (tg.closest('[data-f]')) { st.filter = tg.closest('[data-f]').dataset.f; drawList(); return; }
    if (tg.closest('[data-src]')) return setSource(tg.closest('[data-src]').dataset.src);
    if (tg.closest('[data-open]')) return send({ cmd: 'open', link: tg.closest('[data-open]').dataset.open });
    if (tg.closest('#btn-clear')) { st.confirm = st.confirm ? null : inRecent() ? 'recent' : 'added'; drawConfirm(); return; }
    if (tg.closest('#confirm-ok')) return clearAll();
    if (tg.closest('#confirm-no')) { st.confirm = null; return drawConfirm(); }
    const nav = tg.closest('#nav a');
    if (nav) return showView(nav.dataset.view);
    if (st.view === 'resources') {
      const hk = tg.closest('[data-hubkind]'); if (hk) { st.hubKind = hk.dataset.hubkind; return drawResources(); }
      if (tg.closest('#hub-refresh')) { tg.closest('#hub-refresh').classList.add('busy'); return send({ cmd: 'hub', force: true }); }
      if (tg.closest('#hub-site')) return send({ cmd: 'hub_open' });
      const pg = tg.closest('[data-hubpage]'); if (pg) return send({ cmd: 'hub_open', name: pg.dataset.hubpage });
      const inst = tg.closest('[data-hubin]:not(.busy)');
      if (inst) { st.hubJob = { name: inst.dataset.hubin, text: t('hub.downloading') }; drawHubGrid(); return send({ cmd: 'hub_install', name: inst.dataset.hubin }); }
      const rm = tg.closest('[data-hubrm]:not(.busy)'); if (rm) return send({ cmd: 'hub_remove', name: rm.dataset.hubrm });
    }
    if (st.view === 'host') {
      const f = st.hf;
      if (tg.closest('#h-back')) return showView('all');
      if (tg.closest('#h-save')) return saveHost(false);
      if (tg.closest('#h-start')) return saveHost(true);
      if (tg.closest('#h-stop')) return send({ cmd: 'host_stop' });
      if (tg.closest('#h-play')) { const h = st.info.hosting; return send({ cmd: 'play', id: `127.0.0.1:${h.port}`, password: f.password || '' }); }
      if (tg.closest('#h-showpw')) { const i = $('#h-password'); i.type = i.type === 'password' ? 'text' : 'password'; tg.closest('#h-showpw').textContent = t(i.type === 'password' ? 'host.password.show' : 'host.password.hide'); return; }
      if (tg.closest('#h-adv')) { readHost(); f.errors = {}; f.advOpen = st.advOpen = !f.advOpen; return drawHost(); }
      if (tg.closest('#h-advreset')) { const a = f.advanced || { tickHz: [10, 20, 30], range: [50, 300, 1000] }; $('#h-hz').value = a.tickHz[1]; $('#h-range').value = a.range[1]; return; }
      if (tg.closest('#h-spreset')) { (f.defaultSpawn || '').split(',').forEach((v, i) => { $(`#h-sp${i}`).value = v.trim(); }); return; }
      const lan = tg.closest('[data-lan]'); if (lan) { readHost(); f.errors = {}; f.lan = lan.dataset.lan === '1'; return drawHost(); }
      const add = tg.closest('[data-add]'); if (add) { f.ensure.push(add.dataset.add); return drawEnsure(); }
      const res = tg.closest('#h-ensure .res');
      if (res) {
        const i = Number(res.dataset.i);
        if (tg.closest('[data-rm]')) { f.ensure.splice(i, 1); return drawEnsure(); }
        const mv = tg.closest('[data-mv]');
        if (mv) { const j = i + Number(mv.dataset.mv); if (j >= 0 && j < f.ensure.length) [f.ensure[i], f.ensure[j]] = [f.ensure[j], f.ensure[i]]; return drawEnsure(); }
        return;
      }
      if (tg.closest('#h-addcv')) { syncConvars(); f.convars.push(['', '']); drawConvars(); const k = document.querySelectorAll('#h-convars .k'); k[k.length - 1].focus(); return; }
      if (tg.closest('[data-cvrm]')) { syncConvars(); f.convars.splice([...document.querySelectorAll('#h-convars .cv')].indexOf(tg.closest('.cv')), 1); return drawConvars(); }
      if (tg.closest('[data-browse="res"]')) return send({ cmd: 'browse', what: 'resources' });
    }
    if (tg.closest('#upd-check') || tg.closest('#upd-check2')) { st.updHidden = false; return send({ cmd: 'update_check' }); }
    if (tg.closest('#upd-restart') || tg.closest('#upd-restart2')) return send({ cmd: 'update_restart' });
    if (tg.closest('#upd-install') || tg.closest('#upd-install2')) { st.updHidden = false; return send({ cmd: 'update_install' }); }
    if (tg.closest('#upd-resume') || tg.closest('#ver-resume')) { st.updHidden = false; st.verPick = null; return send({ cmd: 'update_resume' }); }
    if (tg.closest('#upd-later')) { st.updHidden = true; return drawUpdate(); }
    if (tg.closest('[data-veropen]')) { if (st.view !== 'settings') showView('settings'); const r = $('#ver-row'); if (r) r.scrollIntoView({ block: 'center' }); return; }
    if (tg.closest('#ver-retry')) { st.versions = null; drawVersionRow(); return askVersions(true); }
    if (tg.closest('#ver-use')) {
      const p = ($('#s-version') || {}).value; if (!p) return;
      st.verPick = p;
      // Only the settings change (same version): no restart, nothing to confirm.
      if (sameVer(verOf(p), (st.versions || {}).current)) { st.verPick = null; return send({ cmd: 'version_use', to: p }); }
      st.verConfirm = { to: p, v: verOf(p), from: 'settings' }; return drawVersionRow();
    }
    if (tg.closest('#srv-ver')) { const v = tg.closest('#srv-ver').dataset.v; st.verConfirm = { to: pickFor(v), v, from: 'server' }; return drawDetail(); }
    if (tg.closest('#ver-yes')) { const c = st.verConfirm; st.verConfirm = null; st.verPick = null; drawVersionRow(); drawDetail(); if (c) send({ cmd: 'version_use', to: c.to }); return; }
    if (tg.closest('#ver-no')) { st.verConfirm = null; drawVersionRow(); return drawDetail(); }
    if (tg.closest('#s-save')) return saveSettings();
    if (tg.closest('#a-mic')) return micTest(!st.micOn);
    if (tg.closest('#a-play')) return send({ cmd: 'sound_test', output: ($('#g-voice_output_device') || {}).value || '' });
    const br = tg.closest('[data-browse]'); if (br) return send({ cmd: 'browse', what: br.dataset.browse });
    const pr = tg.closest('[data-profile]');
    if (pr) { send({ cmd: 'profile', name: pr.dataset.profile, remove: !!tg.closest('[data-remove]') }); $('#profiles').hidden = true; return; }
    if (tg.closest('#profiles')) return;
    if (tg.closest('#profile-btn')) { drawProfiles(); $('#profiles').hidden = !$('#profiles').hidden; if (!$('#profiles').hidden) $('#new-profile').focus(); return; }
    $('#profiles').hidden = true;
    if (tg.closest('#connect')) return connect();
    if (tg.closest('#copy')) { const s = st.servers.find((x) => x.id === st.sel); if (s) send({ cmd: 'copy', text: s.addr }); return; }
    if (tg.closest('#btn-direct')) return direct();
    if (tg.closest('#btn-refresh')) return refresh();
    if (tg.closest('#btn-add')) return toggleAdd();
    if (tg.closest('#add-ok')) return addServer();
    if (tg.closest('#add-cancel')) return toggleAdd(false);
    if (tg.closest('#rm-one')) return removeOne(st.servers.find((x) => x.id === st.sel));
    const w = tg.closest('[data-win]'); if (w) send({ cmd: 'win', what: w.dataset.win });
  });
  document.addEventListener('dblclick', (e) => {
    if (st.setup && e.target.closest('#setup')) { if (e.target.closest('[data-build]')) suNext(); return; }
    if (e.target.closest('tr[data-id]')) return connect();
    if (e.target.closest('.titlebar') && !e.target.closest('nav, .profile, .win')) send({ cmd: 'win', what: 'max' });
  });
  // The title bar moves the window (the host has no frame of its own).
  document.addEventListener('mousedown', (e) => {
    if (e.button === 0 && e.detail === 1 && e.target.closest('.titlebar') && !e.target.closest('nav, .profile, .win')) send({ cmd: 'win', what: 'drag' });
  });
  $('#search').addEventListener('input', (e) => { st.q = e.target.value; drawList(); });
  // The quick setup's fields: checked a moment after the typing stops.
  document.addEventListener('input', (e) => {
    const k = st.setup && { 'su-larp': 'larp', 'su-game': 'game', 'su-name': 'name' }[e.target.id];
    if (k) { st.setup[k] = e.target.value; setupCheckSoon(); }
  });
  // Another microphone or speakers, hearing yourself or the gain: the running test follows.
  document.addEventListener('change', (e) => {
    if (e.target.id === 's-version') { st.verPick = e.target.value; st.verConfirm = null; drawVersionRow(); return; }
    if (e.target.id === 'a-monitor') st.monitor = e.target.checked;
    if (st.micOn && (e.target.id === 'a-monitor' || e.target.matches('[data-dev]') || e.target.id === 'g-mic_gain')) micTest(true);
  });
  document.addEventListener('keydown', (e) => {
    if (st.setup) { if (e.key === 'Enter') { e.preventDefault(); suNext(); } return; }
    if (e.ctrlKey && e.key.toLowerCase() === 'k') { e.preventDefault(); $('#search').focus(); return; }
    if (e.target.id === 'direct') { if (e.key === 'Enter') direct(); return; }
    if (e.target.id === 'new-profile') {
      if (e.key === 'Enter' && e.target.value.trim()) { send({ cmd: 'profile', name: e.target.value.trim() }); $('#profiles').hidden = true; }
      if (e.key === 'Escape') $('#profiles').hidden = true;
      return;
    }
    if (e.target.id === 'h-addres' && e.key === 'Enter') {
      const n = e.target.value.trim();
      if (n && !st.hf.ensure.includes(n)) { st.hf.ensure.push(n); drawEnsure(); $('#h-addres').focus(); }
      return;
    }
    if (e.target.closest && e.target.closest('#addsrv')) { if (e.key === 'Enter') addServer(); if (e.key === 'Escape') toggleAdd(false); return; }
    if (e.target.id === 'join-pw') { if (e.key === 'Enter') connect(); return; }
    if (st.view === 'settings' || st.view === 'host') return;
    // Remove all waits for its button: Escape cancels, nothing else does anything meanwhile.
    if (st.confirm) { if (e.key === 'Escape') { st.confirm = null; drawConfirm(); } return; }
    if (e.key === 'Delete' && e.target.tagName !== 'INPUT') { const s = st.servers.find((x) => x.id === st.sel); if (s && removable(s)) removeOne(s); return; }
    if (e.key === 'Enter') return connect();
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const v = visible(); const i = v.findIndex((s) => s.id === st.sel);
      const n = v[Math.min(v.length - 1, Math.max(0, i + (e.key === 'ArrowDown' ? 1 : -1)))];
      if (n) { st.sel = n.id; drawList(); e.preventDefault(); }
    }
  });

  window.vimp = {
    state(e) {
      st.info = e; st.servers = hide(e.servers || []);
      // Another language picked (Settings, or config.ini by hand): everything is drawn again in it.
      const lang = (e.settings || {}).language || '';
      if (lang !== I18N.pref) {
        try { localStorage.setItem('vimp.lang', lang); } catch (_) { /* no storage */ }
        loadLang(lang).then(() => { drawFooter(); drawUpdate(); if (st.setup) drawSetup(); showView(st.view); });
      }
      if (st.refreshing) doneRefresh();
      pickSource(); st.got = true;
      // A server just added: select it, so its details (and Remove) show.
      if (st.added) { const s = st.servers.find((x) => x.manual === st.added); if (s) { st.sel = s.id; st.added = null; } }
      drawFooter();
      // First run: the quick setup, once per window (Skip leaves it for good).
      if (e.setup && !st.setupSeen && !st.setup) openSetup(false);
      document.querySelector('#nav a[data-view="host"]').classList.toggle('live-on', !!(e.hosting && e.hosting.running));
      if (st.view === 'host' && st.hf) {
        // What the folder holds may have changed (saved, or resources added by hand).
        const h = e.host || {};
        if (($('#h-res') || {}).value === (h.resources || '')) { st.hf.available = h.available || []; st.hf.resdir = h.resdir; drawEnsure(); }
        st.hf.path = h.path;
        const btn = document.querySelector('#h-start span'); if (btn) btn.textContent = t(e.hosting && e.hosting.running ? 'host.restart' : 'host.start');
        drawHostStatus();
      } else if (st.view !== 'settings') drawList();
      findLink();
    },
    link(l) {
      send({ cmd: 'link_seen' });
      if (!l || !l.addr) return;
      st.link = { addr: String(l.addr), at: Date.now() };
      if (st.got) findLink();
      setTimeout(findLink, 10500);
    },
    audio(a) {
      st.audio = a;
      if (st.view !== 'settings' || !(st.info.settings || {}).ingame) return;
      // Fill the two lists in place: the rest of the form may hold changes not saved yet.
      const g = { ...st.info.settings.ingame };
      ['voice_input_device', 'voice_output_device'].forEach((k) => { const el = $(`#g-${k}`); if (el) g[k] = el.value; });
      const tmp = document.createElement('div');
      tmp.innerHTML = audioRows(g);
      ['voice_input_device', 'voice_output_device'].forEach((k) => { const el = $(`#g-${k}`), nu = tmp.querySelector(`#g-${k}`); if (el && nu) el.replaceWith(nu); });
    },
    level(x) {
      if (x < 0) { st.micOn = false; const b = $('#a-mic'); if (b) { b.textContent = t('audio.test'); b.classList.remove('on'); } return drawLevel(0); }
      drawLevel(x);
    },
    setupCheck(c) {
      const s = st.setup;
      if (!s || c.seq !== s.seq) return;
      s.check = c; s.pending = false;
      drawSetupLive();
    },
    setupFound(list) {
      if (!st.setup) return;
      st.setup.found = list || [];
      if (st.setup.step === 0) drawSetupLive();
    },
    picked(p) {
      if (st.setup && (p.what === 'larp' || p.what === 'game')) {
        st.setup[p.what] = p.path;
        const i = $(`#su-${p.what}`); if (i) i.value = p.path;
        setupCheck(); drawSetupLive(); return;
      }
      if (p.what === 'resources') { const i = $('#h-res'); if (i) { i.value = p.path; st.hf.resources = p.path; } return; }
      const i = $(`#s-${p.what}`); if (i) i.value = p.path;
    },
    join(j) {
      if (!st.join) return;
      if (j.active === false) return endJoin();
      // The host says how far it really is (the resources it downloads first): the made-up steps stop.
      clearInterval(st.joinTick);
      st.joinTick = null;
      if (j.step) { st.join.step = j.step; st.join.phase = null; }
      if (j.sub) st.join.sub = j.sub;
      if (j.progress != null) st.join.progress = j.progress;
      if (j.log && j.log.length) st.join.log = j.log.slice(-14);
      drawJoin();
    },
    notice(n) {
      if (st.join) {
        if (n.kind === 'bad') return endJoin(n.text);
        if (n.kind === 'ok' && /game|starting/i.test(n.text || '')) {
          st.join.progress = Math.max(st.join.progress || 0, 0.94);
          st.join.log = [...(st.join.log || []), n.text];
          drawJoin();
        }
      }
      const el = document.createElement('div');
      el.className = `toast ${n.kind || 'info'}`; el.textContent = n.text;
      $('#toasts').appendChild(el);
      setTimeout(() => { el.classList.add('gone'); setTimeout(() => el.remove(), 450); }, n.kind === 'bad' ? 9000 : 5000);
    },
    update(u) {
      const was = st.update && st.update.status;
      st.update = u;
      if (u.status === 'available' && was !== 'available' && was !== 'checking') st.updHidden = false;
      drawFooter(); drawUpdate();
      const n = $('#upd-note'); if (n) n.textContent = updNote();
      // config.ini changed under the form (a version picked: channel, or auto -> notify for a pin): Settings
      // follows, so Save does not write the old values back. Only what changed there, not what is being edited.
      const had = st.updCfg; st.updCfg = { mode: u.mode, channel: u.channel };
      if (had) [['mode', 'auto_update'], ['channel', 'update_channel']].forEach(([k, id]) => {
        const el = $(`#s-${id}`);
        if (u[k] && had[k] !== u[k] && el) el.value = u[k];
        if (u[k] && st.info.settings) st.info.settings[id] = u[k];
      });
    },
    versions(v) {
      st.versions = v;
      drawVersionRow();
      if (st.view !== 'settings' && st.view !== 'host') drawDetail();
    },
    hub(d) {
      st.hub = d;
      if (!d.busy) st.hubJob = null;
      const r = $('#hub-refresh'); if (r) r.classList.remove('busy');
      if (st.view === 'resources') drawHubGrid();
    },
    hubJob(j) { st.hubJob = j.busy ? j : null; if (st.view === 'resources') drawHubGrid(); },
    server(s) { const i = st.servers.findIndex((x) => x.id === s.id); if (i < 0) st.servers.push(s); else Object.assign(st.servers[i], s); drawList(); },
  };

  // The texts first (the language last used: config.ini's arrives with the first state), then the host.
  let lastLang = null;
  try { lastLang = localStorage.getItem('vimp.lang'); } catch (_) { /* no storage */ }
  // Opened in a browser: ?lang=es shows the page in that language.
  if (!webview && !window.ipc) lastLang = new URLSearchParams(location.search).get('lang') || '';
  loadLang(lastLang).then(() => {
  if (webview) { webview.addEventListener('message', (e) => { const m = e.data; if (m && window.vimp[m.fn]) window.vimp[m.fn](m.arg); }); send({ cmd: 'ready' }); }
  else {
    // Sample data, and a pretend host that keeps it (opened in a browser, for design work).
    window.vimp.update({ status: 'available', current: '0.2.8-beta.5', latest: '0.2.8-beta.6', mode: 'auto', channel: 'beta', pin: null, beta: true,
      page: 'https://github.com/bcortezf/VI-MP/releases/tag/v0.2.8-beta.6',
      notes: "## What's new\n- Updates itself from GitHub\n- Voice: mic test in Settings\n- Fixes for the server list" });
    window.vimp.audio({ inputs: [{ id: 'mic-1', name: 'Headset Microphone (Arctis 7 Chat)', default: true }, { id: 'mic-2', name: 'Microphone (Realtek(R) Audio)' }],
      outputs: [{ id: 'spk-1', name: 'Speakers (Realtek(R) Audio)', default: true }, { id: 'spk-2', name: 'Headphones (Arctis 7 Game)' }] });
    sampleState();
    // ?sample=pinned: a version picked to stay on, with a newer one out.
    if (new URLSearchParams(location.search).get('sample') === 'pinned') {
      st.sample.current = '0.2.6';
      window.vimp.update({ status: 'pinned', current: '0.2.6', latest: '0.2.7', mode: 'notify', channel: 'stable', pin: '0.2.6', beta: false, page: '', notes: '' });
      sampleState();
    }
  }
  });

  // ---- sample data (no host) ----
  // ?sample=empty: nothing at all; ?sample=offline: the masterlist does not answer.
  function sampleData() {
    const kind = new URLSearchParams(location.search).get('sample') || '';
    const pub = (x) => ({ public: true, from: 'public', ...x });
    const servers = kind === 'empty' ? [] : [
      { id: 'home', name: 'Home', addr: '192.168.1.10:7788', sub: '192.168.1.10:7788 · local network', mode: 'free', players: 3, slots: 32, ping: 2, fav: true, recent: true, lan: true, from: 'fav' },
      pub({ id: 'stable', official: true, version: '0.2.8-beta.5', name: 'VI:MP Public Server #1 (Stable)', addr: '201.188.198.177:7788', sub: '201.188.198.177:7788 · internet', mode: 'free', players: 4, slots: 32, ping: 62 }),
      pub({ id: 'leonida', version: '0.2.8-beta.5', name: 'Leonida Roleplay', addr: '203.0.113.7:7788', sub: '203.0.113.7:7788 · internet', mode: 'rp', language: 'English', players: 48, slots: 64, ping: 38, fav: true, recent: true, from: 'fav',
        description: 'Roleplay across all of Leonida. Proximity voice, radio and phone. Bring your character or make one when you arrive.',
        resources: ['pma-voice', 'chat', 'spawnmanager', 'economy', 'jobs', ...Array(18).fill('x')],
        who: [{ name: 'Lucia', ping: 12 }, { name: 'Mateo', ping: 44 }, { name: 'Sofia', ping: 31 }, { name: 'Tomas R.', ping: 58 }, { name: 'Vale', ping: 27 }] }),
      { id: 'friend', name: "Lucia's server", addr: 'play.example.com:7788', sub: 'play.example.com:7788 · internet', mode: 'free', players: 2, slots: 32, ping: 74, manual: 'play.example.com:7788', from: 'manual' },
      { id: 'm2', name: '198.51.100.40:7788', addr: '198.51.100.40:7788', sub: '198.51.100.40:7788 · internet', mode: 'free', players: 0, slots: 0, ping: null, manual: '198.51.100.40:7788', from: 'manual' },
      { id: 'm3', name: 'Garage (Nico)', addr: '198.51.100.77:7790', sub: '198.51.100.77:7790 · internet', mode: 'free', players: 0, slots: 0, ping: null, manual: '198.51.100.77:7790', from: 'manual', fav: true },
      pub({ id: 'ocean', version: '0.2.7', name: 'Ocean Beach Freeroam', addr: '203.0.113.9:7788', sub: 'no police · free cars · events every hour', mode: 'free', players: 31, slots: 48, ping: 61, manual: '203.0.113.9:7788' }),
      pub({ id: 'drag', name: 'Port Gellhorn Drag Club', addr: '203.0.113.3:7788', sub: 'quarter-mile races · leaderboard', mode: 'races', players: 16, slots: 16, ping: 112, locked: true }),
      pub({ id: 'grass', version: '0.2.8-beta.7', name: 'Grassrivers Survival', addr: '198.51.100.2:7788', sub: 'swamp · survival', mode: 'Survival', players: 22, slots: 40, ping: 148 }),
      pub({ id: 'nights', name: 'Vice City Nights', addr: '198.51.100.1:7788', sub: 'serious roleplay · waiting list', mode: 'rp', players: 20, slots: 64, ping: 203 }),
      { id: 'local', name: 'Test server', addr: '127.0.0.1:7799', sub: '127.0.0.1:7799 · this PC', mode: 'free', players: 3, slots: 8, ping: 0, recent: true, local: true, from: 'scan' },
      pub({ id: 'keys', name: 'Keys Cruisers', addr: '198.51.100.22:7788', sub: 'no answer since yesterday', mode: 'free', players: 0, slots: 32, ping: null, fav: true, from: 'fav' }),
      { id: 'old', name: '198.51.100.90:7788', addr: '198.51.100.90:7788', sub: '198.51.100.90:7788 · internet', mode: 'free', players: 0, slots: 0, ping: null, recent: true, from: 'recent' },
    ];
    const publicList = kind === 'offline' ? { open: true, tried: true, count: 0, error: 'Could not resolve host: masterlist.vimp.app' } : { open: true, tried: true, count: servers.filter((x) => x.public).length, error: null };
    if (kind === 'offline') servers.forEach((x) => { x.public = false; });
    return { servers, publicList, current: '0.2.8-beta.5' };
  }
  function sampleState() {
    if (!st.sample) st.sample = sampleData();
    const d = st.sample;
    // ?setup: a first run, with the quick setup.
    if (st.sampleSetup == null) st.sampleSetup = new URLSearchParams(location.search).has('setup');
    window.vimp.state({ profile: 'Alex', setup: st.sampleSetup, settings: { language: st.sampleLang ?? I18N.pref, name: 'Alex', update_channel: (st.update || {}).channel || 'stable', ingame: { debug: '0', tags: '1', tag_range: '150', players_list: '1', notices: '1', chat: '1', ui_scale: '1', voice: '1', voice_mode: 'ptt', voice_volume: '1', mic_gain: '1', voice_input_device: 'mic-2', voice_output_device: '' } },
      game: 'larp 1.3.0 · GTA VI 1.0.2.1', client: 'vimp.asi 0.1 installed', vicehook: '0.3.2',
      host: { name: "Alex's server", port: 7788, lan: false, max: 32, password: '', spawn: '-2283.9,-5936.5,2.9,0', defaultSpawn: '-2283.9,-5936.5,2.9,0', resources: '',
        ensure: ['chat', 'hello'], convars: [['game_mode', 'freeroam']], path: 'C:\\Users\\alex\\AppData\\Roaming\\ViMP\\server\\server.cfg', saved: true,
        resdir: 'C:\\Users\\alex\\AppData\\Roaming\\ViMP\\server\\resources', available: ['chat', 'hello', 'pma-voice', 'spawnmanager'],
        tickHz: 20, range: 300, advanced: { tickHz: [10, 20, 30], range: [50, 300, 1000] } },
      hosting: null, publicList: d.publicList, clientVersion: d.current,
      servers: d.servers.map((x) => ({ ...x, otherVersion: !!x.version && !sameVer(x.version, d.current) })).filter((x) => x.fav || x.manual || x.public || x.recent || x.local || x.lan) });
  }
  // GitHub's releases, as the host would list them (?sample=noversions: GitHub does not answer).
  function sampleVersions() {
    const d = st.sample, u = st.update || {};
    const head = { current: d.current, channel: u.channel || 'stable', pin: u.pin || null, dev: false };
    if (new URLSearchParams(location.search).get('sample') === 'noversions') return { ...head, list: [], error: 'GitHub said too many checks from this network; try again in an hour' };
    const list = [6, 5, 4, 3, 2, 1].map((n) => ({ v: `0.2.8-beta.${n}`, beta: true, date: '2026-12-12' }))
      .concat([{ v: '0.2.7', beta: false, date: '2026-12-12' }], [10, 9, 8, 7].map((n) => ({ v: `0.2.7-beta.${n}`, beta: true, date: '2026-12-12' })),
        [{ v: '0.2.6', beta: false, date: '2026-12-11' }, { v: '0.2.5', beta: false, date: '2026-12-11' }, { v: '0.2.4', beta: false, date: '2026-12-10' }]);
    return { ...head, stable: '0.2.7', staging: '0.2.8-beta.6', list };
  }
  // A pretend switch: download, restart, and the new version's state.
  function sampleSwitch(to) {
    const d = st.sample, v = verOf(to) || to, u = st.update || {};
    const channel = to === 'staging' ? 'beta' : to === 'stable' ? 'stable' : u.channel, pin = to === 'stable' || to === 'staging' ? null : v;
    const done = () => {
      d.current = v;
      window.vimp.update({ status: 'current', current: v, mode: pin ? 'notify' : 'auto', channel, pin });
      window.vimp.versions(sampleVersions()); sampleState();
    };
    if (sameVer(v, d.current)) { window.vimp.notice({ kind: 'ok', text: `You have VI:MP ${v} already.` }); return setTimeout(done, 100); }
    window.vimp.notice({ kind: 'info', text: `Switching to VI:MP ${v}...` });
    let p = 0;
    const tick = () => {
      p = Math.min(1, p + 0.25);
      window.vimp.update({ ...u, status: p < 1 ? 'downloading' : 'restarting', latest: v, progress: p, beta: /-/.test(v) });
      if (p < 1) setTimeout(tick, 300); else setTimeout(done, 700);
    };
    tick();
  }
  // The quick setup on sample data: a folder is the build its name says (larp, vodka, raptor, victory, darner);
  // VODKA knows the game, the others need it picked.
  function sampleSetup(m) {
    const later = (f) => setTimeout(f, 180);
    if (m.cmd === 'setup_scan') {
      later(() => window.vimp.setupFound([{ family: 'larp', label: 'vodka · VODKA', root: 'C:\\Games\\VODKA', exe: 'C:\\Games\\VODKA\\vodka.exe' }]));
    } else if (m.cmd === 'browse' && (m.what === 'larp' || m.what === 'game')) {
      const path = m.what === 'game' ? 'D:\\XboxGames\\GTA VI\\Content\\game_scarlett_master.exe'
        : { victory: 'C:\\Games\\VIctory-Raptor', darner: 'C:\\Games\\Darner' }[m.runtime] || 'C:\\Larp';
      later(() => window.vimp.picked({ what: m.what, path }));
    } else if (m.cmd === 'setup_check') {
      const p = m.larp.trim(), names = { larp: 'larp', victory: 'VIctory', darner: 'Darner' };
      const fam = /vodka|larp|minixs/i.test(p) ? 'larp' : /raptor|victory/i.test(p) ? 'victory' : /darner/i.test(p) ? 'darner' : null;
      let layer;
      if (!p) layer = { ok: false, text: 'No folder yet.', other: null };
      else if (!fam) layer = { ok: false, text: `${p} is not a game folder VI:MP knows: no bin\\larp.exe, vodka.exe, bin\\darner.exe or victory.exe`, other: null };
      else if (m.runtime && m.runtime !== fam) layer = { ok: false, text: `This is a ${names[fam]} folder, not ${names[m.runtime]}.`, other: fam };
      else {
        const exe = fam === 'victory' ? 'victory.exe' : fam === 'darner' ? 'bin\\darner.exe' : /vodka/i.test(p) ? 'vodka.exe' : 'bin\\larp.exe';
        layer = { ok: true, text: `${names[fam]} found: ${p}\\${exe}`, family: fam, label: `${exe.replace(/^bin\\|\.exe$/g, '')} · ${p.split('\\').pop()}`, root: p, mods: `${p}\\mods` };
      }
      const first = { ok: false, text: 'Pick the game folder first.' };
      const game = !layer.ok ? first : m.game.trim() ? (/\.exe$/i.test(m.game) ? { ok: true, text: 'game_scarlett_master.exe picked.', path: m.game.trim(), auto: false } : { ok: false, text: `${m.game} is not a file.` })
        : /vodka/i.test(p) ? { ok: true, text: 'Found by itself: D:\\XboxGames\\GTA VI\\Content\\game_scarlett_master.exe', path: 'D:\\XboxGames\\GTA VI\\Content\\game_scarlett_master.exe', auto: true }
        : { ok: false, text: `${names[fam]} does not say where the game is: pick game_scarlett_master.exe.` };
      const client = layer.ok ? { ok: true, text: `ViceHook.dll, vimp.asi: VI:MP puts them in ${layer.mods} when you connect.` } : first;
      const n = m.name.replace(/[=[\];#"]/g, '').trim().slice(0, 24);
      const name = !n ? { ok: false, text: 'Type a name: up to 24 letters and numbers.' } : { ok: true, text: `The others see ${n} over your head and in the player list.`, value: n };
      later(() => window.vimp.setupCheck({ seq: m.seq, layer, game, client, name }));
    } else if (m.cmd === 'setup_done' || (m.cmd === 'settings' && m.setup)) {
      st.sampleSetup = false;
      if (m.setup) later(() => window.vimp.notice({ kind: 'ok', text: 'All set. Pick a server and press Connect.' }));
    } else return false;
    return true;
  }
  // Resources, on sample data: a pretend hub.
  function sampleHub(m) {
    if (!m.cmd.startsWith('hub')) return false;
    if (!st.sampleHub) {
      const r = (x) => ({ personal: false, official: false, downloads: 0, tags: [], dependencies: [], minVimp: '', installed: null, own: false, ensured: false, size: 120000, ...x });
      st.sampleHub = { base: 'https://resources.vimp.app', tried: true, error: null, busy: false, current: '0.2.9-beta.6', resdir: 'C:\\Users\\you\\AppData\\Roaming\\ViMP\\server\\resources', personal: 'C:\\Users\\you\\AppData\\Roaming\\ViMP\\personal', resources: [
        r({ name: 'vimp-speedometer', title: 'Speedometer', kind: 'server', summary: 'A sports car speedometer: speed, revs, gear and the car\'s health, bottom right.', official: true, downloads: 412, tags: ['hud'], version: '1.0.3', installed: '1.0.2', ensured: true }),
        r({ name: 'oxmysql', title: 'oxmysql', kind: 'server', summary: 'oxmysql\'s API over VI:MP\'s built-in database: ESX and QBCore resources save without a MySQL server.', official: true, downloads: 380, tags: ['database'], version: '2.0.0-vimp', installed: '2.0.0-vimp', ensured: true }),
        r({ name: 'vimp-trainer', title: 'Trainer', kind: 'server', summary: 'Spawn cars, change the weather and the time, teleport: for your own test server.', official: true, downloads: 290, version: '1.1.0' }),
        r({ name: 'car-dealer', title: 'Car Dealer', kind: 'server', summary: 'Buy and sell cars at Vice City\'s dealerships, saved in the database.', downloads: 57, tags: ['economy'], version: '0.4.1', dependencies: ['oxmysql'] }),
        r({ name: 'neon-hud', title: 'Neon HUD', kind: 'page', personal: true, summary: 'A neon pink overlay for your speed and health. Only you see it.', downloads: 33, tags: ['hud'], version: '0.1.0' }),
        r({ name: 'sunset-theme', title: 'Sunset', kind: 'theme', personal: true, summary: 'Warm orange colours for VI:MP\'s chat and lists.', downloads: 12, version: '1.0.0', minVimp: '0.3.0' }),
        r({ name: 'chat', title: 'Chat', kind: 'server', summary: 'The classic chat with commands.', downloads: 5, version: '1.0.0', own: true }),
      ] };
    }
    const h = st.sampleHub;
    const find = (n) => h.resources.find((x) => x.name === n);
    if (m.cmd === 'hub') setTimeout(() => window.vimp.hub(h), 300);
    else if (m.cmd === 'hub_install') {
      const x = find(m.name); if (!x) return true;
      h.busy = true; window.vimp.hubJob({ name: m.name, text: `Installing ${x.title} ${x.version}…`, busy: true });
      setTimeout(() => {
        (x.dependencies || []).forEach((n) => { const dep = find(n); if (dep && !dep.installed) { dep.installed = dep.version; dep.ensured = true; } });
        x.installed = x.version; if (!x.personal) x.ensured = true; h.busy = false;
        window.vimp.notice({ kind: 'ok', text: `Installed ${x.name} ${x.version}.${x.personal ? ' Only you see it.' : ' Added to your server\'s start list (Host server).'}` });
        window.vimp.hub(h);
      }, 1200);
    } else if (m.cmd === 'hub_remove') { const x = find(m.name); if (x) { x.installed = null; x.ensured = false; } window.vimp.notice({ kind: 'ok', text: `${m.name} taken away. It is kept in hub-backups.` }); window.vimp.hub(h); }
    else if (m.cmd === 'hub_open') window.open(`${h.base}${m.name ? `/#/r/${m.name}` : ''}`, '_blank', 'noopener');
    return true;
  }
  // What the host would do with a message, on the sample data.
  function sample(m) {
    console.log('to host:', m);
    if (m.cmd === 'open') { const l = LINKS.find((x) => x[0] === m.link); if (l) window.open(`https://${l[2]}`, '_blank', 'noopener'); return; }
    if (sampleSetup(m)) return;
    if (sampleHub(m)) return;
    const d = st.sample; if (!d) return;
    if (m.cmd === 'settings' && m.language != null) { st.sampleLang = m.language; sampleState(); }
    if (m.cmd === 'versions') { setTimeout(() => window.vimp.versions(sampleVersions()), 500); return; }
    if (m.cmd === 'version_use') return sampleSwitch(m.to);
    // Resume updates: the pin goes, and with auto the newest of the channel installs.
    if (m.cmd === 'update_resume') {
      window.vimp.notice({ kind: 'ok', text: `VI:MP ${d.current} is no longer pinned: updates are back on.` });
      window.vimp.update({ ...st.update, pin: null, mode: 'auto', status: 'available' });
      return sampleSwitch((st.update || {}).channel === 'beta' ? 'staging' : 'stable');
    }
    const by = (a) => d.servers.find((x) => x.addr === a || x.manual === a);
    if (m.cmd === 'manual' && m.on === false) { const x = by(m.addr); if (x) x.manual = null; }
    else if (m.cmd === 'manual') {
      const a = m.host.includes(':') ? m.host : `${m.host}:${m.port || 7788}`;
      const x = by(a);
      if (x) x.manual = a; else d.servers.push({ id: a, name: m.name || a, addr: a, sub: `${a} · internet`, mode: 'free', players: 0, slots: 0, ping: null, manual: a, from: 'manual' });
    } else if (m.cmd === 'manual_clear') d.servers.forEach((x) => { x.manual = null; });
    else if (m.cmd === 'recent_remove') d.servers.forEach((x) => { if (m.all || x.addr === m.addr) x.recent = false; });
    else if (m.cmd === 'fav') { const x = by(m.id); if (x) x.fav = m.on; }
    else if (m.cmd !== 'refresh') return;
    setTimeout(sampleState, 150);
  }
})();
