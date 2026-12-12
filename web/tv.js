/* KinoStream TV · Catalog, QR Login, 1080p Player & D-Pad Navigation */
(function () {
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
  let qrPollTimer = null;
  let qrAttempt = 0;
  let lastFocusedCard = null;
  const failedIds = new Set();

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
      btn.onclick = () => {
        lastFocusedCard = btn;
        openMoviePlayer(kpId, {
          name: title,
          poster: { url: item.poster?.url || item.poster || '' },
          isSeries: !!(item.isSeries || item.is_series),
          year: item.year,
        }, Number(item.season || 1), Number(item.episode || 1), Number(item.progress_seconds || 0));
      };
      return btn;
    });
    container.replaceChildren(...nodes);
  }

  function setHero(movie) {
    if (!movie) return;
    heroMovie = movie;
    $('tvHero').hidden = false;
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

  async function loadHome() {
    await refreshAccount();
    try {
      const [catMov, catSer, hist] = await Promise.allSettled([
        tvFetch('/api/catalog?kind=movie&page=1').then(r => r.json()),
        tvFetch('/api/catalog?kind=series&page=1').then(r => r.json()),
        tvFetch('/api/history').then(r => r.json()),
      ]);
      tvMovies = catMov.status === 'fulfilled' ? (catMov.value.items || []) : [];
      tvSeries = catSer.status === 'fulfilled' ? (catSer.value.items || []) : [];
      const historyItems = hist.status === 'fulfilled' ? (hist.value || []) : [];
      if (historyItems.length) {
        $('tvResumeBlock').hidden = false;
        renderCards($('tvResumeRow'), historyItems.slice(0, 10), true);
      }
      renderCards($('tvMoviesGrid'), tvMovies);
      renderCards($('tvSeriesGrid'), tvSeries);
      if (tvMovies[0]) setHero(tvMovies[0]);
    } catch (_) {}
  }

  async function switchTab(tab) {
    if (tab === 'auth') { openQrModal(); return; }
    currentTab = tab;
    document.querySelectorAll('.tv-nav-btn[data-tab]').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
    $('tvViewHome').hidden = tab !== 'home';
    $('tvViewSearch').hidden = tab !== 'search';
    $('tvViewFavorites').hidden = tab !== 'favorites';
    $('tvViewHistory').hidden = tab !== 'history';

    const titles = {
      home: ['БОЛЬШОЙ ЭКРАН', 'Что посмотрим?'],
      search: ['ПОИСК', 'Найти фильм или сериал'],
      favorites: ['КОЛЛЕКЦИЯ', 'Избранное'],
      history: ['ПРОСМОТРЫ', 'История'],
    };
    const [ey, hd] = titles[tab] || titles.home;
    $('tvEyebrow').textContent = ey;
    $('tvHeading').textContent = hd;

    if (tab === 'favorites') {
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
    if (!$('tvVideo').paused) {
      osdTimer = setTimeout(() => osd.classList.add('is-idle'), 5000);
    }
  }

  function disposeTvPlayer() {
    nativeReady = false;
    const v = $('tvVideo');
    v.pause();
    if (tvHls) { tvHls.destroy(); tvHls = null; }
    v.removeAttribute('src');
    v.load();
  }

  function closePlayer() {
    saveProgress(true);
    disposeTvPlayer();
    $('tvPlayerOverlay').hidden = true;
    if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
    (lastFocusedCard || $('tvHeroPlay'))?.focus();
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

  function updateEpisodeSelectors() {
    const seasons = [...new Set(playbackSources.map(s => s.season))].sort((a, b) => a - b);
    const isSeries = !!(activeMovie?.isSeries || seasons.length > 1 || playbackSources.some(s => s.episode > 1));
    $('tvSeasonWrap').hidden = !isSeries;
    $('tvEpisodeWrap').hidden = !isSeries;
    $('tvSeasonSelect').replaceChildren(...seasons.map(s => new Option(`Сезон ${s}`, s)));
    $('tvSeasonSelect').value = currentSeason;
    const eps = [...new Set(playbackSources.filter(s => s.season === currentSeason && !s.stub).map(s => s.episode))].sort((a, b) => a - b);
    $('tvEpisodeSelect').replaceChildren(...eps.map(e => new Option(`Серия ${e}`, e)));
    $('tvEpisodeSelect').value = currentEpisode;
    const srcs = playbackSources.filter(s => s.season === currentSeason && s.episode === currentEpisode && !s.stub);
    $('tvSourceSelect').replaceChildren(...srcs.map(s => new Option(s.label, s.id)));
    if (activeSource) $('tvSourceSelect').value = activeSource.id;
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
    $('tvQualitySelect').replaceChildren(new Option('Авто', '-1'));
    $('tvQualitySelect').disabled = true;

    let streamUrl = source.url;
    let streamType = source.type;
    if (source.lazy && !streamUrl) {
      try {
        const res = await (await tvFetch(`/api/movie/${activeMovie.id}/streams/resolve?source_id=${encodeURIComponent(source.id)}`)).json();
        if (res?.url) {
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
      nativeReady = true;
      if (resumeSec > 5 && Number.isFinite(v.duration)) {
        v.currentTime = Math.min(resumeSec, Math.max(0, v.duration - 2));
      }
      $('tvPlayerSub').textContent = source.label;
      v.play().catch(() => {});
      pokeOsd();
    };
    v.addEventListener('loadedmetadata', onMeta, { once: true });

    const hasMse = !!(window.MediaSource || window.ManagedMediaSource || window.WebKitMediaSource);
    if (streamType === 'hls' && (hasMse || !v.canPlayType('application/vnd.apple.mpegurl')) && window.Hls?.isSupported()) {
      tvHls = new Hls({ maxBufferLength: 30, backBufferLength: 30, abrEwmaDefaultEstimate: 10000000 });
      tvHls.attachMedia(v);
      tvHls.loadSource(streamUrl);
      tvHls.on(Hls.Events.MANIFEST_PARSED, () => {
        $('tvQualitySelect').replaceChildren(
          new Option('Авто', '-1'),
          ...tvHls.levels.map((lvl, idx) => new Option(formatQ(lvl), idx)),
        );
        if (tvHls.levels.length > 1) tvHls.startLevel = tvHls.levels.length - 1;
        $('tvQualitySelect').disabled = false;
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
    $('tvPlayerTitle').textContent = activeMovie.name;
    $('tvPlayerSub').textContent = 'Ищем рабочий Full HD источник…';
    $('tvPlayerOverlay').hidden = false;
    $('tvPlayPause').focus();
    pokeOsd();

    try {
      const [metaRes, streamRes] = await Promise.allSettled([
        tvFetch(`/api/movie/${kpId}`).then(r => r.json()),
        tvFetch(`/api/movie/${kpId}/streams?season=${season}&episode=${episode}`).then(r => r.json()),
      ]);
      if (metaRes.status === 'fulfilled' && metaRes.value) {
        activeMovie = metaRes.value;
        $('tvPlayerTitle').textContent = activeMovie.name || `Фильм #${kpId}`;
      }
      playbackSources = streamRes.status === 'fulfilled' ? (streamRes.value.sources || []) : [];
      const first = playbackSources.find(s => s.season === currentSeason && s.episode === currentEpisode && !s.stub)
        || playbackSources.find(s => !s.stub);
      if (first) {
        currentSeason = first.season;
        currentEpisode = first.episode;
        await startSource(first, resumeSec);
      } else {
        $('tvPlayerSub').textContent = 'Потоки для этого фильма пока недоступны';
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
  document.querySelectorAll('.tv-chip-btn').forEach(btn => { btn.onclick = () => runSearch(btn.dataset.q); });

  $('tvQrClose').onclick = closeQrModal;
  $('tvQrBackdrop').onclick = closeQrModal;
  $('tvQrRefresh').onclick = startQrFlow;
  $('tvLogoutBtn').onclick = async () => { await tvFetch('/api/account/logout', { method: 'POST' }); await loadHome(); closeQrModal(); };

  $('tvOsdClose').onclick = closePlayer;
  $('tvOsdFav').onclick = () => toggleFavorite(activeMovie, $('tvOsdFav'));
  $('tvOsdFullscreen').onclick = () => {
    const el = $('tvPlayerOverlay');
    if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
    else el.requestFullscreen?.().catch(() => {});
  };
  $('tvPlayPause').onclick = () => {
    const v = $('tvVideo');
    if (v.paused) v.play().catch(() => {}); else v.pause();
    pokeOsd();
  };
  $('tvSeekBack').onclick = () => { $('tvVideo').currentTime = Math.max(0, $('tvVideo').currentTime - 15); pokeOsd(); };
  $('tvSeekFwd').onclick = () => { const v = $('tvVideo'); if (Number.isFinite(v.duration)) v.currentTime = Math.min(v.duration, v.currentTime + 15); pokeOsd(); };
  $('tvSourceSelect').onchange = () => {
    const s = playbackSources.find(x => x.id === $('tvSourceSelect').value);
    if (s) startSource(s, $('tvVideo').currentTime || 0);
  };
  $('tvQualitySelect').onchange = () => { if (tvHls) tvHls.currentLevel = Number($('tvQualitySelect').value); pokeOsd(); };
  $('tvSeasonSelect').onchange = async () => {
    currentSeason = Number($('tvSeasonSelect').value);
    let avail = playbackSources.filter(s => s.season === currentSeason && !s.stub);
    if (!avail.length) {
      const live = await (await tvFetch(`/api/movie/${activeMovie.id}/streams?season=${currentSeason}&episode=1`)).json().catch(() => null);
      if (live?.sources?.length) {
        playbackSources = playbackSources.filter(s => !(s.season === currentSeason && s.stub));
        live.sources.forEach(s => { if (!playbackSources.some(p => p.id === s.id)) playbackSources.push(s); });
        avail = playbackSources.filter(s => s.season === currentSeason && !s.stub);
      }
    }
    currentEpisode = avail[0]?.episode || 1;
    startSource(avail[0], 0);
  };
  $('tvEpisodeSelect').onchange = () => {
    currentEpisode = Number($('tvEpisodeSelect').value);
    const s = playbackSources.find(x => x.season === currentSeason && x.episode === currentEpisode && !x.stub);
    startSource(s, 0);
  };

  $('tvVideo').addEventListener('play', () => { $('tvPlayPause').textContent = '⏸ Пауза'; pokeOsd(); });
  $('tvVideo').addEventListener('pause', () => { $('tvPlayPause').textContent = '▶ Смотреть'; saveProgress(true); pokeOsd(); });
  $('tvVideo').addEventListener('timeupdate', () => {
    const v = $('tvVideo');
    $('tvTimeNow').textContent = fmtTime(v.currentTime);
    $('tvTimeTotal').textContent = fmtTime(v.duration);
    if (v.duration > 0) $('tvProgressFill').style.width = `${Math.min(100, (v.currentTime / v.duration) * 100)}%`;
    saveProgress(false);
  });
  $('tvVideo').addEventListener('error', () => { if (activeSource) failoverSource(activeSource, $('tvVideo').currentTime); });
  $('tvPlayerOverlay').addEventListener('mousemove', pokeOsd);

  // D-Pad Spatial Navigation for Smart TV / Android TV remotes
  function spatialMove(dir) {
    const scope = !$('tvPlayerOverlay').hidden ? $('tvPlayerOverlay') : (!$('tvQrModal').hidden ? $('tvQrModal') : document);
    const nodes = [...scope.querySelectorAll('[data-focus="1"]')].filter(el => {
      if (el.disabled || el.hidden || el.closest('[hidden]')) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    if (!nodes.length) return;
    const cur = document.activeElement;
    if (!cur || !nodes.includes(cur)) { nodes[0].focus(); return; }
    const cr = cur.getBoundingClientRect();
    const cx = cr.left + cr.width / 2, cy = cr.top + cr.height / 2;
    let best = null, bestScore = Infinity;
    for (const el of nodes) {
      if (el === cur) continue;
      const r = el.getBoundingClientRect();
      const dx = (r.left + r.width / 2) - cx, dy = (r.top + r.height / 2) - cy;
      let primary = 0, ortho = 0;
      if (dir === 'ArrowRight') { if (dx <= 6) continue; primary = dx; ortho = Math.abs(dy); }
      else if (dir === 'ArrowLeft') { if (dx >= -6) continue; primary = -dx; ortho = Math.abs(dy); }
      else if (dir === 'ArrowDown') { if (dy <= 6) continue; primary = dy; ortho = Math.abs(dx); }
      else if (dir === 'ArrowUp') { if (dy >= -6) continue; primary = -dy; ortho = Math.abs(dx); }
      const score = primary + ortho * 2.2;
      if (score < bestScore) { bestScore = score; best = el; }
    }
    if (best) {
      best.focus({ preventScroll: false });
      best.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
    }
  }

  document.addEventListener('keydown', e => {
    if (!$('tvPlayerOverlay').hidden) pokeOsd();
    if (e.key === 'Escape' || e.key === 'GoBack' || e.key === 'BrowserBack') {
      if (!$('tvPlayerOverlay').hidden) { e.preventDefault(); closePlayer(); return; }
      if (!$('tvQrModal').hidden) { e.preventDefault(); closeQrModal(); return; }
    }
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT') return;
      e.preventDefault();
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

  loadHome();
  checkAppUpdate();
})();
