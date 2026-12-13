/* KinoStream TV · Catalog, QR Login, 1080p Player & D-Pad Navigation */
(function () {
  if (!Element.prototype.replaceChildren) {
    Element.prototype.replaceChildren = function () {
      while (this.firstChild) this.removeChild(this.firstChild);
      for (var i = 0; i < arguments.length; i++) {
        var n = arguments[i];
        this.appendChild(typeof n === 'string' ? document.createTextNode(n) : n);
      }
    };
  }
  (function checkFlexGap() {
    try {
      var f = document.createElement('div');
      f.style.position = 'absolute';
      f.style.visibility = 'hidden';
      f.style.display = 'flex';
      f.style.flexDirection = 'column';
      f.style.rowGap = '6px';
      var a = document.createElement('div'); a.style.height = '2px';
      var b = document.createElement('div'); b.style.height = '2px';
      f.appendChild(a);
      f.appendChild(b);
      (document.body || document.documentElement).appendChild(f);
      var ok = f.scrollHeight >= 9;
      f.parentNode.removeChild(f);
      if (!ok) document.documentElement.classList.add('no-flex-gap');
    } catch (_) {}
  })();

  const API_BASE = (window.KINO_API_BASE || '').replace(/\/$/, '');
  const $ = id => document.getElementById(id);

  let currentTab = 'home';
  let heroMovie = null;
  let tvHls = null;
  let tvMovies = [];
  let tvSeries = [];
  let activeMovie = null;
  let playbackSources = [];
  let activeSource = null;
  let currentSeason = 1;
  let currentEpisode = 1;
  let nativeReady = false;
  let lastSavedAt = 0;
  let osdTimer = null;
  let startupTimer = null;
  let playerTab = 'native';
  let qrPollTimer = null;
  let qrAttempt = 0;
  let lastFocusedCard = null;
  let prefetchTimer = null;
  const failedIds = new Set();
  const movieMetaCache = new Map();
  const streamsCache = new Map();
  const resolvedCache = new Map();

  function apiUrl(path) {
    return path.startsWith('http') ? path : `${API_BASE}${path}`;
  }

  async function tvFetch(path, options = {}) {
    if (!API_BASE && typeof apiFetch === 'function') {
      return apiFetch(path, options);
    }
    const headers = { ...(options.headers || {}) };
    const r = await fetch(apiUrl(path), { credentials: 'include', ...options, headers });
    if (!r.ok) {
      let msg = `HTTP ${r.status}`;
      try { const d = await r.json(); if (d?.detail) msg = d.detail; } catch (_) {}
      throw new Error(msg);
    }
    return r;
  }

  function safePoster(url) {
    if (typeof url === 'string' && url.startsWith('https://')) return url;
    return `${API_BASE}/static/poster.svg`;
  }

  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
  }

  function formatQ(level) {
    const w = level.width || 0, h = level.height || 0;
    if (w >= 3800 || h >= 2100) return '4K (2160p)';
    if (w >= 2500 || h >= 1400) return '1440p';
    if (w >= 1900 || h >= 1000) return '1080p';
    if (w >= 1260 || h >= 700) return '720p';
    if (w >= 840 || h >= 460) return '480p';
    if (h > 0) return `${h}p`;
    return level.bitrate ? `${Math.round(level.bitrate / 1000)} кбит/с` : 'Авто';
  }

  function renderCards(container, items, isHistory = false) {
    if (!container) return;
    if (!items || !items.length) {
      container.replaceChildren(Object.assign(document.createElement('div'), {
        className: 'tv-empty',
        textContent: isHistory ? 'История просмотров пока пуста' : 'Ничего не найдено',
      }));
      return;
    }
    const nodes = items.map(item => {
      const kpId = Number(item.kp_id || item.id);
      const title = item.title || item.name || `Фильм #${kpId}`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tv-card';
      btn.dataset.focus = '1';
      btn.dataset.kpId = String(kpId);

      const wrap = document.createElement('div');
      wrap.className = 'tv-card-poster';
      const img = document.createElement('img');
      img.decoding = 'async';
      img.loading = 'lazy';
      img.alt = title;
      img.src = safePoster(item.poster?.url || item.poster);
      img.onerror = () => { img.onerror = null; img.src = `${API_BASE}/static/poster.svg`; };
      wrap.append(img);

      const rating = Number(item.rating?.kp || item.rating || 0);
      if (rating > 0) {
        const badge = document.createElement('span');
        badge.className = 'tv-card-rate';
        badge.textContent = rating.toFixed(1);
        wrap.append(badge);
      }

      if (isHistory && item.duration_seconds > 0) {
        const pct = Math.min(100, Math.round((item.progress_seconds / item.duration_seconds) * 100));
        const bar = document.createElement('span');
        bar.className = 'tv-card-prog';
        const fill = document.createElement('i');
        fill.style.width = `${pct}%`;
        bar.append(fill);
        wrap.append(bar);
      }

      const body = document.createElement('div');
      body.className = 'tv-card-body';
      const t = document.createElement('div');
      t.className = 'tv-card-title';
      t.textContent = title;
      const sub = document.createElement('div');
      sub.className = 'tv-card-sub';
      sub.textContent = isHistory && item.is_series ? `Сезон ${item.season || 1} · Серия ${item.episode || 1}` : (item.year || (item.isSeries ? 'Сериал' : 'Фильм'));
      body.append(t, sub);
      btn.append(wrap, body);
      btn.onfocus = () => schedulePrefetch(kpId);
      btn.onmouseenter = () => schedulePrefetch(kpId);
      btn.onclick = () => {
        lastFocusedCard = btn;
        const stub = {
          id: kpId,
          name: title,
          poster: { url: item.poster?.url || item.poster || '' },
          isSeries: !!(item.isSeries || item.is_series),
          year: item.year,
          rating: item.rating,
          genres: item.genres,
        };
        if (isHistory) {
          openMoviePlayer(kpId, stub, Number(item.season || 1), Number(item.episode || 1), Number(item.progress_seconds || 0));
        } else {
          openDetailModal(kpId, stub);
        }
      };
      return btn;
    });
    container.replaceChildren(...nodes);
  }

  function setHero(movie) {
    if (!movie) return;
    heroMovie = movie;
    const el = $('tvHero');
    if (!el) return;
    el.hidden = false;
    $('tvHeroTitle').textContent = movie.name || 'Фильм';
    $('tvHeroMeta').textContent = [
      movie.rating?.kp ? `★ КП ${Number(movie.rating.kp).toFixed(1)}` : '',
      movie.year || '',
      movie.isSeries ? 'Сериал' : 'Фильм',
    ].filter(Boolean).join(' · ');
    $('tvHeroDesc').textContent = movie.description || movie.shortDescription || '';
    const bg = safePoster(movie.backdrop?.url || movie.poster?.url);
    $('tvHeroBg').style.backgroundImage = `url("${bg}")`;
    $('tvHeroPlay').onclick = () => openMoviePlayer(Number(movie.id), movie);
    $('tvHeroFav').onclick = () => toggleFavorite(movie, $('tvHeroFav'));
  }

  async function refreshAccount() {
    try {
      if (typeof ensureSession === 'function' && !API_BASE) await ensureSession();
      else await tvFetch('/api/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const acc = await (await tvFetch('/api/account')).json();
      $('tvAccountStatus').textContent = acc.telegram ? `Telegram: ${acc.name}` : 'Гостевой режим';
      $('tvAuthLabel').textContent = acc.telegram ? acc.name : 'Вход по QR';
      $('tvLogoutBtn').hidden = !acc.telegram;
      return acc;
    } catch (_) {
      return { telegram: false };
    }
  }

  function fetchMovieMeta(kpId) {
    if (movieMetaCache.has(kpId)) return Promise.resolve(movieMetaCache.get(kpId));
    return tvFetch(`/api/movie/${kpId}`).then(r => r.json()).then(d => {
      if (d) movieMetaCache.set(kpId, d);
      return d;
    });
  }

  function fetchStreamsCached(kpId, season = 1, episode = 1) {
    const key = `${kpId}:${season}`;
    if (streamsCache.has(key)) return Promise.resolve(streamsCache.get(key));
    return tvFetch(`/api/movie/${kpId}/streams?season=${season}&episode=${episode}`).then(r => r.json()).then(d => {
      if (d?.sources?.length) streamsCache.set(key, d);
      return d;
    });
  }

  function schedulePrefetch(kpId) {
    clearTimeout(prefetchTimer);
    if (!kpId) return;
    prefetchTimer = setTimeout(() => {
      fetchMovieMeta(kpId).catch(() => {});
      fetchStreamsCached(kpId, 1, 1).catch(() => {});
    }, 260);
  }

  async function loadHome() {
    refreshAccount().catch(() => {});
    try {
      const snap = JSON.parse(sessionStorage.getItem('kino_tv_home_v1') || 'null');
      if (snap?.movies?.length) {
        tvMovies = snap.movies;
        tvSeries = snap.series || [];
        renderCards($('tvMoviesGrid'), tvMovies);
        renderCards($('tvSeriesGrid'), tvSeries);
        window.__kinoEnsureFocus?.();
      }
    } catch (_) {}
    try {
      const [catMov, catSer, hist, discNew, discCom] = await Promise.allSettled([
        tvFetch('/api/catalog?kind=movie&page=1').then(r => r.json()),
        tvFetch('/api/catalog?kind=series&page=1').then(r => r.json()),
        tvFetch('/api/history').then(r => r.json()),
        tvFetch('/api/discover?kind=ALL&year_from=2025&year_to=2026&order=NUM_VOTE&page=1').then(r => r.json()),
        tvFetch('/api/discover?kind=FILM&genre_id=13&order=NUM_VOTE&page=1').then(r => r.json()),
      ]);
      tvMovies = catMov.status === 'fulfilled' ? (catMov.value.items || []) : tvMovies;
      tvSeries = catSer.status === 'fulfilled' ? (catSer.value.items || []) : tvSeries;
      const historyItems = hist.status === 'fulfilled' ? (hist.value || []) : [];
      if (historyItems.length) {
        $('tvResumeBlock').hidden = false;
        renderCards($('tvResumeRow'), historyItems.slice(0, 10), true);
      }
      renderCards($('tvMoviesGrid'), tvMovies);
      renderCards($('tvSeriesGrid'), tvSeries);
      if (discNew.status === 'fulfilled' && discNew.value?.items?.length) {
        $('tvNewBlock').hidden = false;
        renderCards($('tvNewRow'), discNew.value.items.slice(0, 14));
      }
      if (discCom.status === 'fulfilled' && discCom.value?.items?.length) {
        $('tvComedyBlock').hidden = false;
        renderCards($('tvComedyRow'), discCom.value.items.slice(0, 14));
      }
      window.__kinoEnsureFocus?.();
      try {
        sessionStorage.setItem('kino_tv_home_v1', JSON.stringify({ movies: tvMovies.slice(0, 18), series: tvSeries.slice(0, 18) }));
      } catch (_) {}
    } catch (_) {}
  }

  const feedState = { kind: 'ALL', order: 'NUM_VOTE', genre: '', yearFrom: '', yearTo: '', page: 1, items: [], loading: false };
  const feedCache = new Map();

  function buildFeedUrl(page = 1) {
    const p = new URLSearchParams({ kind: feedState.kind, order: feedState.order, page: String(page) });
    if (feedState.genre) p.set('genre_id', feedState.genre);
    if (feedState.yearFrom) p.set('year_from', feedState.yearFrom);
    if (feedState.yearTo) p.set('year_to', feedState.yearTo);
    return `/api/discover?${p.toString()}`;
  }

  async function loadFeed(append = false) {
    if (feedState.loading) return;
    feedState.loading = true;
    const targetPage = append ? feedState.page + 1 : 1;
    const url = buildFeedUrl(targetPage);
    if (!append && !feedCache.has(url)) {
      $('tvFeedGrid').replaceChildren(Object.assign(document.createElement('div'), { className: 'tv-empty', textContent: 'Загружаем подборку…' }));
    }
    try {
      const data = feedCache.get(url) || await (await tvFetch(url)).json();
      feedCache.set(url, data);
      feedState.page = targetPage;
      const incoming = data?.items || [];
      feedState.items = append ? [...feedState.items, ...incoming] : incoming;
      renderCards($('tvFeedGrid'), feedState.items);
      if ($('tvFeedMore')) $('tvFeedMore').hidden = !data?.has_more;
    } catch (_) {
      if (!append) renderCards($('tvFeedGrid'), []);
      if ($('tvFeedMore')) $('tvFeedMore').hidden = true;
    } finally {
      feedState.loading = false;
    }
  }

  const FEED_KINDS = [
    { label: 'Все', value: 'ALL' },
    { label: 'Фильмы', value: 'FILM' },
    { label: 'Сериалы', value: 'TV_SERIES' },
  ];
  const FEED_ORDERS = [
    { label: '🔥 Популярные', short: 'Популярные', value: 'NUM_VOTE' },
    { label: '★ По рейтингу', short: 'По рейтингу', value: 'RATING' },
    { label: '🆕 Новинки', short: 'Новинки', value: 'YEAR' },
  ];
  const FEED_GENRES = [
    { label: 'Все жанры', short: 'Все', value: '' },
    { label: 'Комедия', value: '13' },
    { label: 'Боевик', value: '11' },
    { label: 'Фантастика', value: '6' },
    { label: 'Триллер', value: '1' },
    { label: 'Драма', value: '2' },
    { label: 'Криминал', value: '3' },
    { label: 'Детектив', value: '5' },
    { label: 'Фэнтези', value: '12' },
    { label: 'Ужасы', value: '17' },
    { label: 'Мелодрама', value: '4' },
    { label: 'Приключения', value: '7' },
    { label: 'Мультфильм', value: '18' },
    { label: 'Аниме', value: '24' },
    { label: 'Семейный', value: '19' },
  ];
  const FEED_YEARS = [
    { label: 'Все годы', short: 'Все', yf: '', yt: '' },
    { label: '2025–2026', yf: '2025', yt: '2026' },
    { label: '2020–2024', yf: '2020', yt: '2024' },
    { label: '2010–2019', yf: '2010', yt: '2019' },
    { label: '2000–2009', yf: '2000', yt: '2009' },
    { label: '1990-е', yf: '1990', yt: '1999' },
    { label: '1980-е', yf: '1980', yt: '1989' },
    { label: 'До 1980', yf: '1950', yt: '1979' },
  ];

  function updateFeedToolbar() {
    const k = FEED_KINDS.find(x => x.value === feedState.kind) || FEED_KINDS[0];
    const o = FEED_ORDERS.find(x => x.value === feedState.order) || FEED_ORDERS[0];
    const g = FEED_GENRES.find(x => x.value === feedState.genre) || FEED_GENRES[0];
    const yPreset = FEED_YEARS.find(x => x.yf === feedState.yearFrom && x.yt === feedState.yearTo);
    let yLabel = 'Все';
    if (yPreset) yLabel = yPreset.short || yPreset.label;
    else if (feedState.yearFrom && feedState.yearTo) yLabel = `${feedState.yearFrom}–${feedState.yearTo}`;
    else if (feedState.yearFrom) yLabel = `от ${feedState.yearFrom}`;
    else if (feedState.yearTo) yLabel = `до ${feedState.yearTo}`;
    if ($('tvFeedKindBtn')) {
      $('tvFeedKindBtn').textContent = `Тип: ${k.label} ▾`;
      $('tvFeedKindBtn').classList.toggle('has-filter', feedState.kind !== 'ALL');
    }
    if ($('tvFeedOrderBtn')) {
      $('tvFeedOrderBtn').textContent = `Сортировка: ${o.short || o.label} ▾`;
      $('tvFeedOrderBtn').classList.toggle('has-filter', feedState.order !== 'NUM_VOTE');
    }
    if ($('tvFeedGenreBtn')) {
      $('tvFeedGenreBtn').textContent = `Жанр: ${g.short || g.label} ▾`;
      $('tvFeedGenreBtn').classList.toggle('has-filter', !!feedState.genre);
    }
    if ($('tvFeedYearBtn')) {
      $('tvFeedYearBtn').textContent = `Годы: ${yLabel} ▾`;
      $('tvFeedYearBtn').classList.toggle('has-filter', !!(feedState.yearFrom || feedState.yearTo));
    }
    const dirty = feedState.kind !== 'ALL' || feedState.order !== 'NUM_VOTE' || !!feedState.genre || !!feedState.yearFrom || !!feedState.yearTo;
    if ($('tvFeedResetBtn')) $('tvFeedResetBtn').hidden = !dirty;
  }

  async function switchTab(tab) {
    if (tab === 'auth') { openQrModal(); return; }
    currentTab = tab;
    document.querySelectorAll('.tv-nav-btn[data-tab]').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
    $('tvViewHome').hidden = tab !== 'home';
    $('tvViewFeed').hidden = tab !== 'feed';
    $('tvViewSearch').hidden = tab !== 'search';
    $('tvViewFavorites').hidden = tab !== 'favorites';
    $('tvViewHistory').hidden = tab !== 'history';
    try { window.scrollTo(0, 0); } catch (_) {}

    const titles = {
      home: ['КАТАЛОГ', 'Главная'],
      feed: ['КИНОПОИСК · ПОДБОРКИ', 'Лента'],
      search: ['ПОИСК', 'Найти фильм или сериал'],
      favorites: ['КОЛЛЕКЦИЯ', 'Избранное'],
      history: ['ПРОСМОТРЫ', 'История'],
    };
    const [ey, hd] = titles[tab] || titles.home;
    $('tvEyebrow').textContent = ey;
    $('tvHeading').textContent = hd;

    if (tab === 'feed') {
      updateFeedToolbar();
      if (!feedState.items.length) loadFeed(false);
    } else if (tab === 'favorites') {
      const items = await (await tvFetch('/api/favorites')).json().catch(() => []);
      renderCards($('tvFavoritesGrid'), items);
    } else if (tab === 'history') {
      const items = await (await tvFetch('/api/history')).json().catch(() => []);
      renderCards($('tvHistoryGrid'), items, true);
    } else if (tab === 'search') {
      $('tvSearchInput').focus();
    }
  }

  async function runSearch(query) {
    const q = (query || '').trim();
    if (!q) return;
    $('tvSearchInput').value = q;
    $('tvSearchGrid').replaceChildren(Object.assign(document.createElement('div'), { className: 'tv-empty', textContent: 'Ищем…' }));
    try {
      const items = await (await tvFetch(`/api/search?q=${encodeURIComponent(q)}&limit=18`)).json();
      renderCards($('tvSearchGrid'), items || []);
    } catch (_) {
      renderCards($('tvSearchGrid'), []);
    }
  }

  async function toggleFavorite(movie, btn) {
    if (!movie) return;
    const kpId = Number(movie.kp_id || movie.id);
    try {
      const check = await (await tvFetch(`/api/favorites/check?kp_id=${kpId}`)).json();
      if (check.is_favorite) {
        await tvFetch(`/api/favorites?kp_id=${kpId}`, { method: 'DELETE' });
        if (btn) btn.textContent = '♡ В избранное';
      } else {
        await tvFetch('/api/favorites', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            kp_id: kpId,
            is_series: !!(movie.isSeries || movie.is_series),
            title: movie.name || movie.title || `Фильм #${kpId}`,
            poster: movie.poster?.url || movie.poster || '',
            year: Number(movie.year) || null,
            rating: Number(movie.rating?.kp || movie.rating) || null,
          }),
        });
        if (btn) btn.textContent = '♥ В избранном';
      }
    } catch (_) {}
  }

  // QR Login flow
  async function startQrFlow() {
    clearTimeout(qrPollTimer);
    const attempt = ++qrAttempt;
    $('tvQrCode').textContent = '------';
    $('tvQrLink').hidden = true;
    $('tvQrImg').removeAttribute('src');
    $('tvQrStatus').textContent = 'Создаём QR-код для входа…';
    try {
      const acc = await refreshAccount();
      if (attempt !== qrAttempt) return;
      if (acc.telegram) {
        $('tvQrStatus').textContent = `Вы уже вошли как ${acc.name}`;
        return;
      }
      const data = await (await tvFetch('/api/login/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
      if (attempt !== qrAttempt) return;
      if (data.qr_svg) $('tvQrImg').src = data.qr_svg;
      $('tvQrCode').textContent = data.code || '';
      $('tvQrLink').href = data.url || '#';
      $('tvQrLink').hidden = !data.url;
      $('tvQrStatus').textContent = 'Отсканируйте QR-код камерой телефона и подтвердите вход в боте.';
      pollQr(attempt);
    } catch (e) {
      $('tvQrStatus').textContent = e.message || 'Не удалось начать вход';
    }
  }

  async function pollQr(attempt) {
    if (attempt !== qrAttempt || $('tvQrModal').hidden) return;
    try {
      const res = await (await tvFetch('/api/login/finish', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
      if (res.status === 'authenticated') {
        $('tvQrStatus').textContent = 'Вход подтверждён! Синхронизируем…';
        await loadHome();
        closeQrModal();
        return;
      }
    } catch (e) {
      $('tvQrStatus').textContent = e.message;
      return;
    }
    qrPollTimer = setTimeout(() => pollQr(attempt), 2500);
  }

  function openQrModal() {
    $('tvQrModal').hidden = false;
    $('tvQrClose').focus();
    startQrFlow();
  }

  function closeQrModal() {
    qrAttempt++;
    clearTimeout(qrPollTimer);
    $('tvQrModal').hidden = true;
    $('tvAuthBtn').focus();
  }

  // Video Player Overlay
  function pokeOsd() {
    const osd = $('tvOsd');
    if (!osd) return;
    osd.classList.remove('is-idle');
    clearTimeout(osdTimer);
    if (playerTab === 'native' && !$('tvVideo').paused) {
      osdTimer = setTimeout(() => osd.classList.add('is-idle'), 5000);
    }
  }

  function externalPlayersFor(kpId) {
    return [
      { id: 'iframe_cloud', label: 'Iframe.cloud (Все озвучки)', url: `https://iframe.cloud/iframe/${kpId}` },
      { id: 'collaps_main', label: 'Collaps Плеер', url: `https://api.namy.ws/embed/kp/${kpId}` },
      { id: 'collaps_mirror', label: 'Collaps Зеркало', url: `https://api.embr.ws/embed/kp/${kpId}` },
    ];
  }

  let activeExternalId = 'iframe_cloud';
  let currentQualityLabel = 'Авто';
  let activeSubIndex = -1;
  let nextBannerCancelled = false;
  let nextBannerAutoFocused = false;
  let pickerReturnEl = null;
  let detailMovie = null;

  function loadMoviePref(kpId) {
    try { return JSON.parse(localStorage.getItem(`kino_tv_pref_${kpId}`) || 'null'); } catch (_) { return null; }
  }
  function saveMoviePref(kpId, patch) {
    if (!kpId) return;
    try {
      const cur = loadMoviePref(kpId) || {};
      localStorage.setItem(`kino_tv_pref_${kpId}`, JSON.stringify({ ...cur, ...patch }));
    } catch (_) {}
  }
  function pickPreferredSource(list, kpId) {
    if (!list?.length) return null;
    const pref = loadMoviePref(kpId);
    if (pref?.label) {
      const exact = list.find(s => s.label === pref.label);
      if (exact) return exact;
      const bal = pref.label.split(' · ')[0];
      const byBal = list.find(s => s.label?.startsWith(bal));
      if (byBal) return byBal;
    }
    return list[0];
  }

  function closeDetailModal() {
    $('tvDetailModal').hidden = true;
    lastFocusedCard?.focus();
  }

  async function openDetailModal(kpId, stub) {
    detailMovie = { ...stub, id: kpId };
    $('tvDetailTitle').textContent = stub?.name || `Фильм #${kpId}`;
    $('tvDetailPoster').src = safePoster(stub?.poster?.url || stub?.poster);
    $('tvDetailMeta').textContent = [stub?.rating?.kp ? `★ КП ${Number(stub.rating.kp).toFixed(1)}` : '', stub?.year || '', stub?.isSeries ? 'Сериал' : 'Фильм'].filter(Boolean).join(' · ');
    $('tvDetailDesc').textContent = 'Загружаем описание…';
    $('tvDetailTrailer').hidden = true;
    $('tvSimilarBlock').hidden = true;
    $('tvDetailModal').hidden = false;
    $('tvDetailPlay').focus();
    schedulePrefetch(kpId);

    const [metaRes, simRes, trRes] = await Promise.allSettled([
      fetchMovieMeta(kpId),
      tvFetch(`/api/movie/${kpId}/similar?limit=10`).then(r => r.json()),
      tvFetch(`/api/movie/${kpId}/trailer`).then(r => r.json()),
    ]);
    if ($('tvDetailModal').hidden || Number(detailMovie?.id) !== Number(kpId)) return;
    if (metaRes.status === 'fulfilled' && metaRes.value) {
      const m = metaRes.value;
      detailMovie = m;
      $('tvDetailTitle').textContent = m.name || $('tvDetailTitle').textContent;
      $('tvDetailPoster').src = safePoster(m.poster?.url);
      $('tvDetailMeta').textContent = [
        m.rating?.kp ? `★ КП ${Number(m.rating.kp).toFixed(1)}` : '',
        m.rating?.imdb ? `IMDb ${Number(m.rating.imdb).toFixed(1)}` : '',
        m.year || '',
        (m.genres || []).slice(0, 3).map(g => g.name).filter(Boolean).join(', '),
      ].filter(Boolean).join(' · ');
      $('tvDetailDesc').textContent = m.description || m.shortDescription || 'Описание отсутствует.';
    } else {
      $('tvDetailDesc').textContent = '';
    }
    if (trRes.status === 'fulfilled' && trRes.value?.url) {
      $('tvDetailTrailer').href = trRes.value.url;
      $('tvDetailTrailer').hidden = false;
    }
    if (simRes.status === 'fulfilled' && Array.isArray(simRes.value) && simRes.value.length) {
      $('tvSimilarBlock').hidden = false;
      renderCards($('tvSimilarRow'), simRes.value);
    }
  }

  function openPickerModal(title, items, onPick, { wide = false, returnEl = null } = {}) {
    pickerReturnEl = returnEl || document.activeElement;
    $('tvPickerTitle').textContent = title;
    const grid = $('tvPickerGrid');
    grid.classList.toggle('is-wide', !!wide);
    const btns = items.map(it => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `tv-btn tv-btn-secondary tv-picker-item${it.selected ? ' is-selected' : ''}`;
      b.dataset.focus = '1';
      b.textContent = it.label;
      b.onclick = () => {
        closePickerModal();
        onPick(it.value, it);
      };
      return b;
    });
    grid.replaceChildren(...btns);
    $('tvPickerModal').hidden = false;
    (btns.find(b => b.classList.contains('is-selected')) || btns[0] || $('tvPickerClose')).focus();
    pokeOsd();
  }

  function closePickerModal() {
    $('tvPickerModal').hidden = true;
    (pickerReturnEl || $('tvPlayPause'))?.focus();
    pickerReturnEl = null;
    pokeOsd();
  }

  function setPlayerTab(tab) {
    playerTab = tab === 'external' ? 'external' : 'native';
    const isExt = playerTab === 'external';
    $('tvTabNative')?.classList.toggle('is-active', !isExt);
    $('tvTabExternal')?.classList.toggle('is-active', isExt);
    $('tvPlayerOverlay')?.classList.toggle('is-external', isExt);
    $('tvVideo').hidden = isExt;
    $('tvNativeControls').hidden = isExt;
    $('tvExternalWrap').hidden = !isExt;
    $('tvExternalBar').hidden = !isExt;
    if (isExt) {
      disposeTvPlayer();
      const list = externalPlayersFor(activeMovie?.id || 0);
      const chosen = list.find(p => p.id === activeExternalId) || list[0];
      if (chosen && activeMovie?.id) {
        activeExternalId = chosen.id;
        if ($('tvExternalBtn')) $('tvExternalBtn').textContent = `Плеер: ${chosen.label.split(' ')[0]} ▾`;
        $('tvExternalFrame').src = chosen.url;
        $('tvPlayerSub').textContent = chosen.label;
      }
    } else {
      $('tvExternalFrame').src = 'about:blank';
      if (activeSource) startSource(activeSource, 0);
    }
    pokeOsd();
  }

  function disposeTvPlayer() {
    clearTimeout(startupTimer);
    nativeReady = false;
    nextBannerCancelled = false;
    nextBannerAutoFocused = false;
    if ($('tvNextBanner')) $('tvNextBanner').hidden = true;
    if ($('tvNextFill')) $('tvNextFill').style.width = '0%';
    const v = $('tvVideo');
    v.pause();
    [...v.querySelectorAll('track')].forEach(t => t.remove());
    if (tvHls) { tvHls.destroy(); tvHls = null; }
    v.removeAttribute('src');
    v.load();
  }

  function safeExitFullscreen() {
    if (!document.fullscreenElement || !document.exitFullscreen) return;
    try { Promise.resolve(document.exitFullscreen()).catch(() => {}); } catch (_) {}
  }

  function closePlayer() {
    saveProgress(true);
    disposeTvPlayer();
    $('tvPickerModal').hidden = true;
    $('tvExternalFrame').src = 'about:blank';
    $('tvPlayerOverlay').hidden = true;
    safeExitFullscreen();
    (lastFocusedCard || document.querySelector('#tvViewHome .tv-card') || $('tvRail')?.querySelector('.tv-nav-btn.active'))?.focus();
  }

  function saveProgress(force = false) {
    const v = $('tvVideo');
    if (!activeMovie || !nativeReady || !Number.isFinite(v.duration) || v.duration <= 0) return;
    if (!force && Date.now() - lastSavedAt < 15000) return;
    lastSavedAt = Date.now();
    tvFetch('/api/history', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kp_id: Number(activeMovie.id),
        is_series: !!activeMovie.isSeries,
        title: activeMovie.name || `Фильм #${activeMovie.id}`,
        poster: activeMovie.poster?.url || '',
        progress_seconds: Math.max(0, Math.floor(v.currentTime)),
        duration_seconds: Math.max(0, Math.floor(v.duration)),
        season: currentSeason,
        episode: currentEpisode,
      }),
    }).catch(() => {});
  }

  function orderedEpisodes() {
    const map = new Map();
    for (const s of playbackSources) {
      if (s.stub) continue;
      const key = `${s.season}:${s.episode}`;
      if (!map.has(key)) map.set(key, { season: Number(s.season), episode: Number(s.episode) });
    }
    return [...map.values()].sort((a, b) => a.season - b.season || a.episode - b.episode);
  }

  function updateEpisodeSelectors() {
    const seasons = [...new Set(playbackSources.map(s => Number(s.season)))].sort((a, b) => a - b);
    const isSeries = !!(activeMovie?.isSeries || seasons.length > 1 || playbackSources.some(s => s.episode > 1));
    if ($('tvSeasonBtn')) {
      $('tvSeasonBtn').hidden = !isSeries;
      $('tvSeasonBtn').textContent = `Сезон ${currentSeason} ▾`;
    }
    if ($('tvEpisodeBtn')) {
      $('tvEpisodeBtn').hidden = !isSeries;
      $('tvEpisodeBtn').textContent = `Серия ${currentEpisode} ▾`;
    }
    if ($('tvSourceBtn')) {
      $('tvSourceBtn').textContent = activeSource ? `${activeSource.label} ▾` : 'Источник ▾';
    }
    const all = orderedEpisodes();
    const at = all.findIndex(e => e.season === currentSeason && e.episode === currentEpisode);
    if ($('tvNextEp')) $('tvNextEp').hidden = !isSeries || at < 0 || at >= all.length - 1;
  }

  function prefetchNextEpisode() {
    if (!activeMovie?.id) return;
    const all = orderedEpisodes();
    const at = all.findIndex(e => e.season === currentSeason && e.episode === currentEpisode);
    const nxt = at >= 0 ? all[at + 1] : null;
    if (!nxt) return;
    const nextSrc = playbackSources.find(s => s.season === nxt.season && s.episode === nxt.episode && !s.stub && s.lazy && !s.url);
    if (nextSrc) {
      const cacheKey = `${activeMovie.id}:${nextSrc.id}`;
      if (!resolvedCache.has(cacheKey)) {
        tvFetch(`/api/movie/${activeMovie.id}/streams/resolve?source_id=${encodeURIComponent(nextSrc.id)}`)
          .then(r => r.json())
          .then(res => { if (res?.url) resolvedCache.set(cacheKey, res); })
          .catch(() => {});
      }
    }
  }

  async function startSource(source, resumeSec = 0) {
    if (!source) {
      $('tvPlayerSub').textContent = 'Источники для этого тайтла недоступны';
      return;
    }
    disposeTvPlayer();
    activeSource = source;
    currentSeason = source.season;
    currentEpisode = source.episode;
    updateEpisodeSelectors();
    $('tvPlayerSub').textContent = `Подключаем ${source.label}…`;
    currentQualityLabel = 'Авто';
    activeSubIndex = -1;
    if ($('tvQualityBtn')) {
      $('tvQualityBtn').textContent = 'Качество: Авто';
      $('tvQualityBtn').disabled = true;
    }
    if ($('tvSubBtn')) {
      const hasSubs = Array.isArray(source.subtitles) && source.subtitles.length > 0;
      $('tvSubBtn').disabled = !hasSubs;
      $('tvSubBtn').textContent = hasSubs ? 'Субтитры: Выкл ▾' : 'Субтитры: Выкл';
    }

    let streamUrl = source.url;
    let streamType = source.type;
    if (source.lazy && !streamUrl) {
      const cacheKey = `${activeMovie.id}:${source.id}`;
      try {
        const res = resolvedCache.get(cacheKey)
          || await (await tvFetch(`/api/movie/${activeMovie.id}/streams/resolve?source_id=${encodeURIComponent(source.id)}`)).json();
        if (res?.url) {
          resolvedCache.set(cacheKey, res);
          streamUrl = source.url = res.url;
          streamType = source.type = res.type || source.type;
          source.lazy = false;
        }
      } catch (_) {}
    }
    if (!streamUrl) {
      return failoverSource(source, resumeSec);
    }
    streamUrl = apiUrl(streamUrl);
    const v = $('tvVideo');
    const onMeta = () => {
      clearTimeout(startupTimer);
      nativeReady = true;
      if (resumeSec > 5 && Number.isFinite(v.duration)) {
        v.currentTime = Math.min(resumeSec, Math.max(0, v.duration - 2));
      }
      $('tvPlayerSub').textContent = source.label;
      v.play().catch(() => {});
      pokeOsd();
      prefetchNextEpisode();
    };
    v.addEventListener('loadedmetadata', onMeta, { once: true });

    startupTimer = setTimeout(() => {
      if (!nativeReady && activeSource?.id === source.id) {
        failoverSource(source, resumeSec);
      }
    }, 8000);

    const hasMse = !!(window.MediaSource || window.ManagedMediaSource || window.WebKitMediaSource);
    if (streamType === 'hls' && (hasMse || !v.canPlayType('application/vnd.apple.mpegurl')) && window.Hls?.isSupported()) {
      tvHls = new Hls({
        maxBufferLength: 20,
        maxMaxBufferLength: 40,
        backBufferLength: 15,
        startFragPrefetch: true,
        lowLatencyMode: false,
        manifestLoadingTimeOut: 7000,
        fragLoadingTimeOut: 10000,
        abrEwmaDefaultEstimate: 10000000,
      });
      tvHls.attachMedia(v);
      tvHls.loadSource(streamUrl);
      tvHls.on(Hls.Events.MANIFEST_PARSED, () => {
        const pref = loadMoviePref(activeMovie?.id);
        let chosenIdx = tvHls.levels.length > 1 ? tvHls.levels.length - 1 : -1;
        if (pref?.qualityHeight && tvHls.levels.length > 1) {
          const matchIdx = tvHls.levels.findIndex(l => l.height === pref.qualityHeight);
          if (matchIdx >= 0) chosenIdx = matchIdx;
        }
        if ($('tvQualityBtn')) {
          $('tvQualityBtn').disabled = tvHls.levels.length <= 1;
          $('tvQualityBtn').textContent = chosenIdx >= 0 ? `Качество: ${formatQ(tvHls.levels[chosenIdx])} ▾` : 'Качество: Авто';
        }
        if (chosenIdx >= 0) tvHls.startLevel = tvHls.currentLevel = chosenIdx;
      });
      tvHls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, () => {
        const hasAny = (activeSource?.subtitles?.length || 0) > 0 || (tvHls?.subtitleTracks?.length || 0) > 0;
        if ($('tvSubBtn') && hasAny) {
          $('tvSubBtn').disabled = false;
          $('tvSubBtn').textContent = activeSubIndex >= 0 ? 'Субтитры: Вкл ▾' : 'Субтитры: Выкл ▾';
        }
      });
      tvHls.on(Hls.Events.ERROR, (_, data) => {
        if (data.fatal) failoverSource(source, resumeSec);
      });
    } else {
      v.src = streamUrl;
    }
  }

  function failoverSource(failed, resumeSec) {
    if (failed?.id) failedIds.add(failed.id);
    const next = playbackSources.find(s => s.season === currentSeason && s.episode === currentEpisode && !s.stub && !failedIds.has(s.id));
    if (next) return startSource(next, resumeSec);
    $('tvPlayerSub').textContent = 'Не удалось загрузить поток';
  }

  async function openMoviePlayer(kpId, stubMovie, season = 1, episode = 1, resumeSec = 0) {
    failedIds.clear();
    activeMovie = { id: kpId, name: stubMovie?.name || `Фильм #${kpId}`, poster: stubMovie?.poster || {}, isSeries: !!stubMovie?.isSeries };
    currentSeason = season;
    currentEpisode = episode;
    playerTab = 'native';
    $('tvTabNative')?.classList.add('is-active');
    $('tvTabExternal')?.classList.remove('is-active');
    $('tvPlayerOverlay')?.classList.remove('is-external');
    $('tvVideo').hidden = false;
    $('tvNativeControls').hidden = false;
    $('tvExternalWrap').hidden = true;
    $('tvExternalBar').hidden = true;
    $('tvPickerModal').hidden = true;
    $('tvExternalFrame').src = 'about:blank';
    $('tvPlayerTitle').textContent = activeMovie.name;
    $('tvPlayerSub').textContent = 'Ищем рабочий Full HD источник…';
    $('tvPlayerOverlay').hidden = false;
    $('tvPlayPause').focus();
    pokeOsd();

    try {
      const [metaRes, streamRes] = await Promise.allSettled([
        fetchMovieMeta(kpId),
        fetchStreamsCached(kpId, season, episode),
      ]);
      if (metaRes.status === 'fulfilled' && metaRes.value) {
        activeMovie = metaRes.value;
        $('tvPlayerTitle').textContent = activeMovie.name || `Фильм #${kpId}`;
      }
      playbackSources = streamRes.status === 'fulfilled' && streamRes.value?.sources ? streamRes.value.sources.map(s => ({ ...s })) : [];
      const exactList = playbackSources.filter(s => Number(s.season) === Number(currentSeason) && Number(s.episode) === Number(currentEpisode) && !s.stub);
      const first = pickPreferredSource(exactList, kpId) || playbackSources.find(s => !s.stub);
      if (first) {
        currentSeason = first.season;
        currentEpisode = first.episode;
        await startSource(first, resumeSec);
      } else {
        $('tvPlayerSub').textContent = 'Потоки не найдены — откройте «Другие плееры»';
      }
    } catch (e) {
      $('tvPlayerSub').textContent = e.message || 'Ошибка загрузки';
    }
  }

  // Bind UI events
  document.querySelectorAll('.tv-nav-btn[data-tab]').forEach(btn => {
    btn.onclick = () => switchTab(btn.dataset.tab);
  });
  $('tvSearchGo').onclick = () => runSearch($('tvSearchInput').value);
  $('tvSearchInput').addEventListener('keydown', e => { if (e.key === 'Enter') runSearch($('tvSearchInput').value); });
  document.querySelectorAll('#tvQuickChips .tv-chip-btn').forEach(btn => { btn.onclick = () => runSearch(btn.dataset.q); });

  if ($('tvFeedKindBtn')) {
    $('tvFeedKindBtn').onclick = () => {
      openPickerModal(
        'Что показывать',
        FEED_KINDS.map(k => ({ label: k.label, value: k.value, selected: feedState.kind === k.value })),
        val => { feedState.kind = val; updateFeedToolbar(); loadFeed(false); },
        { returnEl: $('tvFeedKindBtn') },
      );
    };
  }
  if ($('tvFeedOrderBtn')) {
    $('tvFeedOrderBtn').onclick = () => {
      openPickerModal(
        'Сортировка',
        FEED_ORDERS.map(o => ({ label: o.label, value: o.value, selected: feedState.order === o.value })),
        val => { feedState.order = val; updateFeedToolbar(); loadFeed(false); },
        { wide: true, returnEl: $('tvFeedOrderBtn') },
      );
    };
  }
  if ($('tvFeedGenreBtn')) {
    $('tvFeedGenreBtn').onclick = () => {
      openPickerModal(
        'Выбор жанра',
        FEED_GENRES.map(g => ({ label: g.label, value: g.value, selected: feedState.genre === g.value })),
        val => { feedState.genre = val; updateFeedToolbar(); loadFeed(false); },
        { returnEl: $('tvFeedGenreBtn') },
      );
    };
  }
  function openFeedYearBoundPicker(bound) {
    const isFrom = bound === 'from';
    const cur = isFrom ? String(feedState.yearFrom || '') : String(feedState.yearTo || '');
    const maxY = new Date().getFullYear() + 1;
    const items = [{ label: 'Любой', value: '', selected: !cur }];
    for (let yr = maxY; yr >= 1960; yr -= 1) {
      const s = String(yr);
      items.push({ label: s, value: s, selected: cur === s });
    }
    ['1955', '1950', '1940'].forEach(s => {
      items.push({ label: s, value: s, selected: cur === s });
    });
    openPickerModal(
      isFrom ? 'Год от' : 'Год до',
      items,
      val => {
        if (isFrom) feedState.yearFrom = val;
        else feedState.yearTo = val;
        if (feedState.yearFrom && feedState.yearTo && Number(feedState.yearFrom) > Number(feedState.yearTo)) {
          if (isFrom) feedState.yearTo = feedState.yearFrom;
          else feedState.yearFrom = feedState.yearTo;
        }
        updateFeedToolbar();
        loadFeed(false);
      },
      { returnEl: $('tvFeedYearBtn') },
    );
  }
  if ($('tvFeedYearBtn')) {
    $('tvFeedYearBtn').onclick = () => {
      const customActive = !FEED_YEARS.some(y => y.yf === feedState.yearFrom && y.yt === feedState.yearTo) && !!(feedState.yearFrom || feedState.yearTo);
      const opts = FEED_YEARS.map((y, idx) => ({
        label: y.label,
        value: String(idx),
        selected: feedState.yearFrom === y.yf && feedState.yearTo === y.yt,
      }));
      opts.push({
        label: `Год от: ${feedState.yearFrom || 'Любой'}…`,
        value: '__from',
        selected: customActive && !!feedState.yearFrom,
      });
      opts.push({
        label: `Год до: ${feedState.yearTo || 'Любой'}…`,
        value: '__to',
        selected: customActive && !!feedState.yearTo,
      });
      openPickerModal(
        'Выбор периода',
        opts,
        val => {
          if (val === '__from') { openFeedYearBoundPicker('from'); return; }
          if (val === '__to') { openFeedYearBoundPicker('to'); return; }
          const chosen = FEED_YEARS[Number(val)] || FEED_YEARS[0];
          feedState.yearFrom = chosen.yf;
          feedState.yearTo = chosen.yt;
          updateFeedToolbar();
          loadFeed(false);
        },
        { returnEl: $('tvFeedYearBtn') },
      );
    };
  }
  if ($('tvFeedResetBtn')) {
    $('tvFeedResetBtn').onclick = () => {
      feedState.kind = 'ALL';
      feedState.order = 'NUM_VOTE';
      feedState.genre = '';
      feedState.yearFrom = '';
      feedState.yearTo = '';
      updateFeedToolbar();
      loadFeed(false);
      $('tvFeedKindBtn')?.focus();
    };
  }
  if ($('tvFeedMore')) $('tvFeedMore').onclick = () => loadFeed(true);

  $('tvQrClose').onclick = closeQrModal;
  $('tvQrBackdrop').onclick = closeQrModal;
  $('tvQrRefresh').onclick = startQrFlow;
  $('tvLogoutBtn').onclick = async () => { await tvFetch('/api/account/logout', { method: 'POST' }); await loadHome(); closeQrModal(); };

  $('tvOsdClose').onclick = closePlayer;
  $('tvOsdFav').onclick = () => toggleFavorite(activeMovie, $('tvOsdFav'));
  $('tvOsdFullscreen').onclick = () => {
    const el = $('tvPlayerOverlay');
    if (document.fullscreenElement) safeExitFullscreen();
    else if (el.requestFullscreen) {
      try { Promise.resolve(el.requestFullscreen()).catch(() => {}); } catch (_) {}
    }
  };
  $('tvPlayPause').onclick = () => {
    const v = $('tvVideo');
    if (v.paused) v.play().catch(() => {}); else v.pause();
    pokeOsd();
  };
  $('tvDetailClose').onclick = closeDetailModal;
  $('tvDetailBackdrop').onclick = closeDetailModal;
  $('tvDetailPlay').onclick = () => {
    const m = detailMovie;
    $('tvDetailModal').hidden = true;
    if (m) openMoviePlayer(Number(m.id), m);
  };
  $('tvDetailFav').onclick = () => toggleFavorite(detailMovie, $('tvDetailFav'));

  $('tvSeekBack').onclick = () => { $('tvVideo').currentTime = Math.max(0, $('tvVideo').currentTime - 15); pokeOsd(); };
  $('tvSeekFwd').onclick = () => { const v = $('tvVideo'); if (Number.isFinite(v.duration)) v.currentTime = Math.min(v.duration, v.currentTime + 30); pokeOsd(); };
  $('tvSkipIntro').onclick = () => { const v = $('tvVideo'); if (Number.isFinite(v.duration)) v.currentTime = Math.min(v.duration - 1, v.currentTime + 85); pokeOsd(); };
  $('tvSourceBtn').onclick = () => {
    const srcs = playbackSources.filter(s => Number(s.season) === currentSeason && Number(s.episode) === currentEpisode && !s.stub);
    if (!srcs.length) return;
    openPickerModal(
      'Выбор источника / озвучки',
      srcs.map(s => ({ label: s.label, value: s.id, selected: activeSource?.id === s.id })),
      id => {
        const s = playbackSources.find(x => x.id === id);
        if (s) {
          saveMoviePref(activeMovie?.id, { label: s.label });
          startSource(s, $('tvVideo').currentTime || 0);
        }
      },
      { wide: true, returnEl: $('tvSourceBtn') },
    );
  };
  $('tvQualityBtn').onclick = () => {
    if (!tvHls || !tvHls.levels?.length) return;
    const opts = [
      { label: 'Авто', value: -1, selected: tvHls.currentLevel === -1 },
      ...tvHls.levels.map((lvl, idx) => ({ label: formatQ(lvl), value: idx, selected: tvHls.currentLevel === idx })),
    ];
    openPickerModal(
      'Качество видео',
      opts,
      val => {
        const num = Number(val);
        tvHls.currentLevel = num;
        currentQualityLabel = num < 0 ? 'Авто' : formatQ(tvHls.levels[num]);
        $('tvQualityBtn').textContent = `Качество: ${currentQualityLabel} ▾`;
        saveMoviePref(activeMovie?.id, { qualityHeight: num >= 0 ? tvHls.levels[num]?.height : 0 });
      },
      { returnEl: $('tvQualityBtn') },
    );
  };
  $('tvSubBtn').onclick = () => {
    const hlsTracks = tvHls?.subtitleTracks || [];
    const extSubs = activeSource?.subtitles || [];
    const opts = [{ label: 'Выкл', value: -1, selected: activeSubIndex === -1 }];
    if (hlsTracks.length) {
      hlsTracks.forEach((tr, idx) => opts.push({ label: tr.name || tr.lang || `Дорожка ${idx + 1}`, value: `hls:${idx}`, selected: activeSubIndex === `hls:${idx}` }));
    } else {
      extSubs.forEach((sub, idx) => opts.push({ label: sub.label || sub.language || `Субтитры ${idx + 1}`, value: `vtt:${idx}`, selected: activeSubIndex === `vtt:${idx}` }));
    }
    openPickerModal('Субтитры', opts, val => {
      activeSubIndex = val;
      const v = $('tvVideo');
      [...v.querySelectorAll('track')].forEach(t => t.remove());
      if (tvHls) tvHls.subtitleTrack = -1;
      if (typeof val === 'string' && val.startsWith('hls:') && tvHls) {
        tvHls.subtitleTrack = Number(val.split(':')[1]);
      } else if (typeof val === 'string' && val.startsWith('vtt:')) {
        const sub = extSubs[Number(val.split(':')[1])];
        if (sub?.url) {
          const tr = document.createElement('track');
          tr.kind = 'subtitles';
          tr.label = sub.label || 'Субтитры';
          tr.srclang = sub.language || 'ru';
          tr.src = apiUrl(sub.url);
          tr.default = true;
          v.append(tr);
          if (v.textTracks?.[0]) v.textTracks[0].mode = 'showing';
        }
      }
      $('tvSubBtn').textContent = val === -1 ? 'Субтитры: Выкл ▾' : 'Субтитры: Вкл ▾';
    }, { returnEl: $('tvSubBtn') });
  };
  $('tvTabNative').onclick = () => setPlayerTab('native');
  $('tvTabExternal').onclick = () => setPlayerTab('external');
  $('tvExternalBtn').onclick = () => {
    const list = externalPlayersFor(activeMovie?.id || 0);
    openPickerModal(
      'Выбор внешнего плеера',
      list.map(p => ({ label: p.label, value: p.id, selected: p.id === activeExternalId })),
      id => {
        activeExternalId = id;
        setPlayerTab('external');
      },
      { wide: true, returnEl: $('tvExternalBtn') },
    );
  };
  $('tvExternalReload').onclick = () => { if (playerTab === 'external') setPlayerTab('external'); };
  $('tvPickerClose').onclick = closePickerModal;

  async function selectSeason(targetSeason, targetEpisode = null) {
    failedIds.clear();
    currentSeason = targetSeason;
    const hasStubs = playbackSources.some(s => s.season === currentSeason && s.stub);
    let avail = playbackSources.filter(s => s.season === currentSeason && !s.stub);
    if (!avail.length || hasStubs) {
      $('tvPlayerSub').textContent = `Загружаем сезон ${currentSeason}…`;
      const live = await fetchStreamsCached(activeMovie.id, currentSeason, targetEpisode || 1).catch(() => null);
      if (live?.sources?.length) {
        playbackSources = playbackSources.filter(s => !(s.season === currentSeason && s.stub));
        live.sources.forEach(s => { if (!playbackSources.some(p => p.id === s.id)) playbackSources.push({ ...s }); });
        avail = playbackSources.filter(s => s.season === currentSeason && !s.stub);
      }
    }
    const eps = [...new Set(avail.map(s => Number(s.episode)))].sort((a, b) => a - b);
    currentEpisode = (targetEpisode && eps.includes(targetEpisode)) ? targetEpisode : (eps[0] || 1);
    const chosen = pickPreferredSource(avail.filter(s => Number(s.episode) === currentEpisode), activeMovie?.id);
    startSource(chosen, 0);
  }

  $('tvSeasonBtn').onclick = () => {
    const seasons = [...new Set(playbackSources.map(s => Number(s.season)))].sort((a, b) => a - b);
    if (!seasons.length) return;
    openPickerModal(
      'Выбор сезона',
      seasons.map(s => ({ label: `Сезон ${s}`, value: s, selected: s === currentSeason })),
      s => selectSeason(Number(s)),
      { returnEl: $('tvSeasonBtn') },
    );
  };
  $('tvEpisodeBtn').onclick = () => {
    const eps = [...new Set(playbackSources.filter(s => Number(s.season) === currentSeason && !s.stub).map(s => Number(s.episode)))].sort((a, b) => a - b);
    if (!eps.length) return;
    openPickerModal(
      `Сезон ${currentSeason} · Выбор серии`,
      eps.map(e => ({ label: `Серия ${e}`, value: e, selected: e === currentEpisode })),
      ep => {
        failedIds.clear();
        currentEpisode = Number(ep);
        const s = pickPreferredSource(playbackSources.filter(x => Number(x.season) === currentSeason && Number(x.episode) === currentEpisode && !x.stub), activeMovie?.id);
        startSource(s, 0);
      },
      { returnEl: $('tvEpisodeBtn') },
    );
  };
  $('tvNextEp').onclick = () => {
    const all = orderedEpisodes();
    const at = all.findIndex(e => e.season === currentSeason && e.episode === currentEpisode);
    const nxt = at >= 0 ? all[at + 1] : null;
    if (!nxt) return;
    if (nxt.season !== currentSeason) selectSeason(nxt.season, nxt.episode);
    else {
      failedIds.clear();
      currentEpisode = nxt.episode;
      const s = pickPreferredSource(playbackSources.filter(x => Number(x.season) === currentSeason && Number(x.episode) === currentEpisode && !x.stub), activeMovie?.id);
      startSource(s, 0);
    }
  };
  $('tvNextNow').onclick = () => $('tvNextEp').click();
  $('tvNextCancel').onclick = () => {
    nextBannerCancelled = true;
    $('tvNextBanner').hidden = true;
    $('tvPlayPause').focus();
  };
  $('tvVideo').addEventListener('ended', () => {
    if (playerTab === 'native' && !$('tvNextEp').hidden && !nextBannerCancelled) $('tvNextEp').click();
  });

  function getNextEpisodeInfo() {
    const all = orderedEpisodes();
    const at = all.findIndex(e => e.season === currentSeason && e.episode === currentEpisode);
    return at >= 0 ? all[at + 1] : null;
  }

  $('tvVideo').addEventListener('play', () => { $('tvPlayPause').textContent = '⏸ Пауза'; pokeOsd(); });
  $('tvVideo').addEventListener('pause', () => { $('tvPlayPause').textContent = '▶ Смотреть'; saveProgress(true); pokeOsd(); });
  $('tvVideo').addEventListener('timeupdate', () => {
    const v = $('tvVideo');
    $('tvTimeNow').textContent = fmtTime(v.currentTime);
    $('tvTimeTotal').textContent = fmtTime(v.duration);
    if (v.duration > 0) {
      $('tvProgressFill').style.width = `${Math.min(100, (v.currentTime / v.duration) * 100)}%`;
      const rem = Math.ceil(v.duration - v.currentTime);
      const showWindow = Math.min(45, Math.max(15, Math.floor(v.duration * 0.25)));
      const nextEp = getNextEpisodeInfo();
      if (playerTab === 'native' && nextEp && !$('tvNextEp').hidden && !nextBannerCancelled && rem > 0 && rem <= showWindow) {
        if ($('tvNextBannerLabel')) {
          $('tvNextBannerLabel').textContent = rem <= 12 ? `АВТОПЕРЕХОД ЧЕРЕЗ ${rem} СЕК` : 'СКОРО СЛЕДУЮЩАЯ СЕРИЯ';
        }
        $('tvNextBannerText').textContent = `Сезон ${nextEp.season} · Серия ${nextEp.episode}`;
        if ($('tvNextBtnText')) {
          $('tvNextBtnText').textContent = rem <= 12 ? `▶ Следующая серия (${rem}с)` : '▶ Следующая серия';
        }
        if ($('tvNextFill')) {
          const pct = rem <= 12 ? Math.round(((12 - rem) / 12) * 100) : 0;
          $('tvNextFill').style.width = `${Math.max(0, Math.min(100, pct))}%`;
        }
        if ($('tvNextBanner').hidden) {
          $('tvNextBanner').hidden = false;
        }
        if (!nextBannerAutoFocused && $('tvPickerModal').hidden) {
          nextBannerAutoFocused = true;
          $('tvNextNow')?.focus();
        }
      } else if (rem > showWindow && !$('tvNextBanner').hidden) {
        $('tvNextBanner').hidden = true;
        nextBannerAutoFocused = false;
      }
    }
    saveProgress(false);
  });
  $('tvVideo').addEventListener('error', () => { if (activeSource) failoverSource(activeSource, $('tvVideo').currentTime); });
  $('tvPlayerOverlay').addEventListener('mousemove', pokeOsd);

  function focusElementSafe(el, scope) {
    if (!el) return;
    try { el.focus({ preventScroll: true }); } catch (_) { el.focus(); }
    if (scope === document) {
      const row = el.closest('.tv-row');
      if (row) {
        const rr = row.getBoundingClientRect();
        const er = el.getBoundingClientRect();
        if (er.left < rr.left + 12) row.scrollLeft -= (rr.left + 16 - er.left);
        else if (er.right > rr.right - 12) row.scrollLeft += (er.right - rr.right + 16);
      }
      const r = el.getBoundingClientRect();
      const padTop = 34, padBot = 36;
      if (r.top < padTop) {
        window.scrollTo(0, Math.max(0, window.scrollY + r.top - padTop));
      } else if (r.bottom > window.innerHeight - padBot) {
        window.scrollTo(0, window.scrollY + r.bottom - (window.innerHeight - padBot));
      } else if (window.scrollX !== 0) {
        window.scrollTo(0, window.scrollY);
      }
    } else {
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }

  // D-Pad Spatial Navigation for Smart TV / Android TV remotes
  function spatialMove(dir) {
    const scope = !$('tvPickerModal').hidden
      ? $('tvPickerModal')
      : (!$('tvPlayerOverlay').hidden
        ? $('tvPlayerOverlay')
        : (!$('tvDetailModal').hidden ? $('tvDetailModal') : (!$('tvQrModal').hidden ? $('tvQrModal') : document)));
    const allNodes = [...scope.querySelectorAll('[data-focus="1"]')].filter(el => {
      if (el.disabled || el.hidden || el.closest('[hidden]')) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    if (!allNodes.length) return;
    const cur = document.activeElement;
    if (!cur || !allNodes.includes(cur)) {
      const preferred = (scope === $('tvPlayerOverlay') && !$(playerTab === 'external' ? 'tvTabExternal' : 'tvPlayPause').disabled)
        ? $(playerTab === 'external' ? 'tvTabExternal' : 'tvPlayPause')
        : (scope === document
          ? (allNodes.find(el => el.closest('#tvMain .tv-card, #tvMain .tv-feed-toolbar, #tvMain .tv-search-bar'))
            || allNodes.find(el => el.closest('#tvMain') && !el.classList.contains('tv-update-btn'))
            || allNodes[0])
          : allNodes[0]);
      focusElementSafe(preferred, scope);
      return;
    }

    if (scope === document) {
      const inRail = !!cur.closest('#tvRail');
      const railNodes = allNodes.filter(el => el.closest('#tvRail'));
      const mainNodes = allNodes.filter(el => el.closest('#tvMain'));
      if (inRail && dir === 'ArrowRight' && mainNodes.length) {
        const visibleMain = mainNodes.find(el => { const r = el.getBoundingClientRect(); return r.bottom > 0 && r.top < window.innerHeight; }) || mainNodes[0];
        focusElementSafe(visibleMain, scope);
        return;
      }
      if (!inRail && dir === 'ArrowLeft') {
        const cr0 = cur.getBoundingClientRect();
        const leftInMain = mainNodes.filter(el => el !== cur && (el.getBoundingClientRect().left + el.getBoundingClientRect().width / 2) < (cr0.left + cr0.width / 2 - 6) && Math.abs((el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2) - (cr0.top + cr0.height / 2)) < 90);
        if (!leftInMain.length && railNodes.length) {
          const activeNav = $('tvRail').querySelector('.tv-nav-btn.active') || railNodes[0];
          focusElementSafe(activeNav, scope);
          return;
        }
      }
      var searchNodes = inRail ? railNodes : mainNodes;
    } else {
      var searchNodes = allNodes;
    }

    const cr = cur.getBoundingClientRect();
    const cx = cr.left + cr.width / 2, cy = cr.top + cr.height / 2;
    const orthoWeight = (scope === $('tvPlayerOverlay') && (dir === 'ArrowUp' || dir === 'ArrowDown')) ? 0.45 : 2.2;
    let best = null, bestScore = Infinity;
    for (const el of searchNodes) {
      if (el === cur) continue;
      const r = el.getBoundingClientRect();
      const dx = (r.left + r.width / 2) - cx, dy = (r.top + r.height / 2) - cy;
      let primary = 0, ortho = 0;
      if (dir === 'ArrowRight') { if (dx <= 6) continue; primary = dx; ortho = Math.abs(dy); }
      else if (dir === 'ArrowLeft') { if (dx >= -6) continue; primary = -dx; ortho = Math.abs(dy); }
      else if (dir === 'ArrowDown') { if (dy <= 6) continue; primary = dy; ortho = Math.abs(dx); }
      else if (dir === 'ArrowUp') { if (dy >= -6) continue; primary = -dy; ortho = Math.abs(dx); }
      const score = primary + ortho * orthoWeight;
      if (score < bestScore) { bestScore = score; best = el; }
    }
    if (best) {
      focusElementSafe(best, scope);
    }
  }

  window.__kinoHandleBack = function () {
    if (!$('tvPickerModal').hidden) { closePickerModal(); return 'handled'; }
    if (!$('tvPlayerOverlay').hidden) { closePlayer(); return 'handled'; }
    if (!$('tvDetailModal').hidden) { closeDetailModal(); return 'handled'; }
    if (!$('tvQrModal').hidden) { closeQrModal(); return 'handled'; }
    if (currentTab !== 'home') {
      switchTab('home');
      $('tvRail')?.querySelector('.tv-nav-btn[data-tab="home"]')?.focus();
      return 'handled';
    }
    if (document.activeElement && document.activeElement.closest('#tvMain')) {
      ($('tvRail')?.querySelector('.tv-nav-btn.active') || $('tvRail')?.querySelector('.tv-nav-btn'))?.focus();
      return 'handled';
    }
    return 'pass';
  };

  if (window.KinoAndroid && $('tvOsdFullscreen')) {
    $('tvOsdFullscreen').hidden = true;
  }

  document.addEventListener('keydown', e => {
    const playerOpen = !$('tvPlayerOverlay').hidden;
    const wasIdle = playerOpen && $('tvOsd').classList.contains('is-idle');
    const nextBannerOpen = playerOpen && !$('tvNextBanner').hidden;
    const focusedInNextBanner = nextBannerOpen && $('tvNextBanner').contains(document.activeElement);
    if (playerOpen && !(wasIdle && nextBannerOpen && (e.key === 'Enter' || e.key === 'Select' || e.key === 'DPadCenter' || e.key === 'ArrowLeft' || e.key === 'ArrowRight'))) {
      pokeOsd();
    }

    if (e.key === 'Escape' || e.key === 'GoBack' || e.key === 'BrowserBack') {
      if (window.__kinoHandleBack() === 'handled') {
        e.preventDefault();
        return;
      }
    }

    if (playerOpen && $('tvPickerModal').hidden) {
      if (e.key === 'MediaPlayPause' || e.key === 'MediaPlay' || e.key === 'MediaPause' || e.key === ' ') {
        e.preventDefault();
        $('tvPlayPause').click();
        return;
      }
      if (e.key === 'MediaFastForward') { e.preventDefault(); $('tvSeekFwd').click(); return; }
      if (e.key === 'MediaRewind') { e.preventDefault(); $('tvSeekBack').click(); return; }
      if (wasIdle && (e.key === 'Enter' || e.key === 'Select' || e.key === 'DPadCenter')) {
        if (focusedInNextBanner) return;
        e.preventDefault();
        if (nextBannerOpen) { $('tvNextNow').focus(); return; }
        $('tvPlayPause').focus();
        return;
      }
    }

    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) return;
      if (tag === 'SELECT') return;
      e.preventDefault();
      if (wasIdle && $('tvPickerModal').hidden) {
        if (nextBannerOpen && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
          const target = document.activeElement === $('tvNextNow') ? $('tvNextCancel') : $('tvNextNow');
          target.focus();
          return;
        }
        pokeOsd();
        $(playerTab === 'external' ? 'tvTabExternal' : 'tvPlayPause').focus();
        return;
      }
      spatialMove(e.key);
    }
  });

  function compareVersions(a, b) {
    const pa = String(a || '').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
    const pb = String(b || '').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const diff = (pa[i] || 0) - (pb[i] || 0);
      if (diff !== 0) return diff;
    }
    return 0;
  }

  function isTrustedApkUrl(url) {
    try {
      const u = new URL(url);
      if (u.protocol !== 'https:') return false;
      const h = u.hostname.toLowerCase();
      return h === 'github.com' || h.endsWith('.github.com') || h.endsWith('.githubusercontent.com') || h === location.hostname.toLowerCase();
    } catch (_) {
      return false;
    }
  }

  let pendingUpdate = null;
  let updateBusy = false;

  function setUpdateButton(text, pct = 0, busy = false) {
    const btn = $('tvUpdateBtn');
    if (!btn) return;
    updateBusy = busy;
    btn.classList.toggle('is-busy', busy);
    $('tvUpdateText').textContent = text;
    $('tvUpdateFill').style.width = `${Math.max(0, Math.min(100, pct))}%`;
  }

  window.onKinoUpdateState = function (state, percent, detail) {
    if (!pendingUpdate) return;
    if (state === 'downloading') {
      setUpdateButton(`⬇ Скачивание ${Math.max(0, Math.min(100, Number(percent) || 0))}%`, percent, true);
    } else if (state === 'installing') {
      setUpdateButton(`⚙ Установка v${pendingUpdate.version}…`, 100, false);
    } else if (state === 'need_permission') {
      setUpdateButton(`⚙ Разрешите установку и повторите`, 100, false);
    } else if (state === 'error') {
      setUpdateButton(`⚠ Повторить обновление v${pendingUpdate.version}`, 0, false);
    }
  };

  async function fetchLatestRelease() {
    if (!API_BASE) {
      try {
        const local = await (await tvFetch('/api/tv/update')).json();
        if (local?.latest_version && local?.apk_url) return local;
      } catch (_) {}
    }
    const gh = await (await fetch('https://api.github.com/repos/kabachok-hub/kinostream-tv/releases/latest', { headers: { Accept: 'application/vnd.github+json' } })).json();
    const tag = String(gh?.tag_name || '').replace(/^v/i, '').trim();
    const asset = (gh?.assets || []).find(a => String(a?.name || '').toLowerCase().endsWith('.apk') && isTrustedApkUrl(a?.browser_download_url));
    return { latest_version: tag || null, apk_url: asset?.browser_download_url || null };
  }

  async function checkAppUpdate() {
    const currentVer = String(window.KinoAndroid?.getVersionName?.() || window.KINO_TV_VERSION || '1.0.1').replace(/^v/i, '');
    if ($('tvVersionBadge')) $('tvVersionBadge').textContent = `v${currentVer}`;
    try {
      const info = await fetchLatestRelease();
      if (!info?.latest_version || !info?.apk_url || !isTrustedApkUrl(info.apk_url)) return;
      if (compareVersions(info.latest_version, currentVer) > 0) {
        pendingUpdate = { version: info.latest_version, url: info.apk_url };
        setUpdateButton(`⬇ Обновить до v${info.latest_version}`, 0, false);
        $('tvUpdateBtn').hidden = false;
      }
    } catch (_) {}
  }

  function startInAppUpdate() {
    if (!pendingUpdate || updateBusy) return;
    if (typeof window.KinoAndroid?.downloadAndInstall === 'function') {
      setUpdateButton(`⬇ Подготовка v${pendingUpdate.version}…`, 3, true);
      try {
        window.KinoAndroid.downloadAndInstall(pendingUpdate.url, pendingUpdate.version);
      } catch (_) {
        window.onKinoUpdateState('error', 0);
      }
      return;
    }
    // Browser fallback: download APK directly without opening GitHub web page
    setUpdateButton(`⬇ Скачивание v${pendingUpdate.version}…`, 40, true);
    fetch(pendingUpdate.url).then(r => {
      if (!r.ok) throw new Error('download_failed');
      return r.blob();
    }).then(blob => {
      const a = document.createElement('a');
      const objUrl = URL.createObjectURL(blob);
      a.href = objUrl;
      a.download = `kinostream-tv-v${pendingUpdate.version}.apk`;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objUrl), 5000);
      setUpdateButton(`✓ Скачано v${pendingUpdate.version}`, 100, false);
    }).catch(() => {
      const a = document.createElement('a');
      a.href = pendingUpdate.url;
      a.download = `kinostream-tv-v${pendingUpdate.version}.apk`;
      document.body.append(a);
      a.click();
      a.remove();
      setUpdateButton(`⬇ Обновить до v${pendingUpdate.version}`, 0, false);
    });
  }

  if ($('tvUpdateBtn')) $('tvUpdateBtn').onclick = startInAppUpdate;

  window.__kinoEnsureFocus = function () {
    const cur = document.activeElement;
    if (cur && cur !== document.body && cur !== document.documentElement && !cur.hidden && !cur.closest('[hidden]')) {
      const r = cur.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return;
    }
    const target = document.querySelector('#tvViewHome .tv-card[data-focus="1"]')
      || [...document.querySelectorAll('#tvMain [data-focus="1"]')].find(el => !el.disabled && !el.hidden && !el.closest('[hidden]') && !el.classList.contains('tv-update-btn') && el.getBoundingClientRect().width > 0)
      || $('tvRail')?.querySelector('.tv-nav-btn.active');
    if (target) focusElementSafe(target, document);
  };

  loadHome();
  checkAppUpdate();
  window.__kinoEnsureFocus();
})();
