/* Rendu vidéo natif de Flutter web (PW.7). Le cœur garde la maîtrise du flux. */
(() => {
  'use strict';
  // Essais pour un même morceau du film avant d'afficher l'erreur (PB-99).
  const partAttempts = 3;
  const players = new WeakMap();
  const controls = new WeakMap();
  const mediaSource = () => window.ManagedMediaSource || window.MediaSource;

  function controlState(video) {
    let state = controls.get(video);
    if (!state) {
      state = {
        playUntil: 0,
        pauseUntil: 0,
        seekTarget: null,
        seekUntil: 0,
        userSeekingUntil: 0,
        seekTimer: null,
        pauseTimer: null,
        ignoreUntil: 0,
        onAction: null,
      };
      controls.set(video, state);
    }
    return state;
  }

  function isProgrammaticSeek(state, time) {
    return state.seekTarget !== null &&
      performance.now() < state.seekUntil &&
      Math.abs(time - state.seekTarget) < 0.35;
  }

  function seekTo(video, seconds) {
    const duration = video.duration;
    const target = Number.isFinite(duration) && duration > 0
      ? Math.max(0, Math.min(seconds, duration))
      : Math.max(0, seconds);
    if (Math.abs(video.currentTime - target) < 0.02) return;
    const state = controlState(video);
    state.seekTarget = target;
    clearTimeout(state.seekTimer);
    state.seekTimer = null;
    state.userSeekingUntil = 0;
    // Le segment converti peut arriver plusieurs secondes après la commande.
    state.seekUntil = performance.now() + 30_000;
    video.currentTime = target;
  }

  function watchControls(video, onAction) {
    const state = controlState(video);
    state.onAction = onAction;
    if (state.watching) return;
    state.watching = true;
    const ignored = () => !state.onAction ||
      document.visibilityState === 'hidden' ||
      performance.now() < state.ignoreUntil;

    const userSeeking = () => performance.now() < state.userSeekingUntil ||
      (video.seeking && !isProgrammaticSeek(state, video.currentTime));

    // Sur iOS/iPadOS, quitter le plein écran natif met la vidéo en pause tout
    // seul : ne jamais relayer cette pause automatique à la salle (PB-130).
    video.addEventListener('webkitendfullscreen', () => {
      state.pauseUntil = Math.max(state.pauseUntil, performance.now() + 1000);
    });
    video.addEventListener('play', () => {
      clearTimeout(state.pauseTimer);
      state.pauseTimer = null;
      if (ignored() || userSeeking()) return;
      if (performance.now() < state.playUntil) {
        state.playUntil = 0;
        return;
      }
      state.onAction('play', video.currentTime);
    });
    video.addEventListener('pause', () => {
      if (ignored() || video.ended || userSeeking()) return;
      if (performance.now() < state.pauseUntil) {
        state.pauseUntil = 0;
        return;
      }
      // Sur iPadOS, glisser le curseur natif met brièvement en pause avant
      // `seeking` : 80 ms suffisent pour annuler cette pause intermédiaire.
      clearTimeout(state.pauseTimer);
      state.pauseTimer = setTimeout(() => {
        state.pauseTimer = null;
        if (!ignored() && !userSeeking() && video.paused && !video.ended) {
          state.onAction('pause', video.currentTime);
        }
      }, 80);
    });
    video.addEventListener('seeking', () => {
      if (isProgrammaticSeek(state, video.currentTime)) return;
      state.seekTarget = null;
      if (ignored()) return;
      clearTimeout(state.pauseTimer);
      state.pauseTimer = null;
      state.userSeekingUntil = performance.now() + 2000;
    });
    video.addEventListener('seeked', () => {
      if (isProgrammaticSeek(state, video.currentTime)) {
        state.seekTarget = null;
        state.seekUntil = 0;
        return;
      }
      state.seekTarget = null;
      if (ignored()) return;
      clearTimeout(state.seekTimer);
      state.userSeekingUntil = performance.now() + 600;
      state.seekTimer = setTimeout(() => {
        state.seekTimer = null;
        state.userSeekingUntil = 0;
        if (!ignored()) state.onAction('seek', video.currentTime);
      }, 200);
    });
  }

  function tabId() {
    try {
      const saved = sessionStorage.getItem('kiwatch-web-tab');
      if (saved && /^[0-9a-f]{32}$/.test(saved)) return saved;
    } catch { /* Stockage indisponible : la séance reste accessible. */ }
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)),
      byte => byte.toString(16).padStart(2, '0')).join('');
    try { sessionStorage.setItem('kiwatch-web-tab', id); } catch { /* Facultatif. */ }
    return id;
  }

  function savedName() {
    try { return localStorage.getItem('kiwatch-web-name') || ''; } catch { return ''; }
  }

  function rememberName(name) {
    try { localStorage.setItem('kiwatch-web-name', name); } catch { /* Facultatif. */ }
  }

  function createVideo() {
    const video = document.createElement('video');
    video.style.cssText = 'display:block;width:100%;height:100%;background:#000;object-fit:contain';
    video.controls = true;
    video.playsInline = true;
    video.disableRemotePlayback = true; // ManagedMediaSource sur Safari.
    video.setAttribute('aria-label', 'Lecteur du film');
    function restoreVolume() {
      try {
        const saved = localStorage.getItem('kiwatch-web-volume');
        const volume = Number(saved);
        if (saved !== null && volume >= 0 && volume <= 1) video.volume = volume;
      } catch (_) { /* Stockage local indisponible. */ }
    }
    restoreVolume();
    video.addEventListener('volumechange', () => {
      try { localStorage.setItem('kiwatch-web-volume', String(video.volume)); }
      catch (_) { /* Stockage local indisponible. */ }
    });
    return video;
  }

  function stop(video) {
    const state = players.get(video);
    if (!state) return;
    players.delete(video);
    const control = controlState(video);
    control.ignoreUntil = performance.now() + 1000;
    clearTimeout(control.seekTimer);
    control.seekTimer = null;
    clearTimeout(control.pauseTimer);
    control.pauseTimer = null;
    control.userSeekingUntil = 0;
    control.seekTarget = null;
    state.abort.abort();
    clearInterval(state.timer);
    state.wake?.release().catch(() => {});
    video.pause();
    video.removeAttribute('src');
    video.replaceChildren();
    video.load();
    URL.revokeObjectURL(state.url);
    for (const track of state.tracks) URL.revokeObjectURL(track);
  }

  function until(target, success, signal, operation = () => {}) {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      const time = setTimeout(failed, 15000);
      function cleanup() {
        clearTimeout(time);
        target.removeEventListener(success, ok);
        target.removeEventListener('error', failed);
        signal.removeEventListener('abort', aborted);
      }
      function ok() { cleanup(); resolve(); }
      function failed() { cleanup(); reject(new Error('player_timeout')); }
      function aborted() { cleanup(); reject(signal.reason); }
      target.addEventListener(success, ok);
      target.addEventListener('error', failed);
      signal.addEventListener('abort', aborted);
      try { operation(); }
      catch (error) { cleanup(); reject(error); }
    });
  }

  async function open(video, base, mime, duration, starts, subtitles, onError, remoteRequest) {
    const remote = typeof remoteRequest === 'function';
    stop(video);
    const Source = mediaSource();
    if (!Source || !Source.isTypeSupported(mime)) {
      throw new Error('format_unsupported');
    }
    if ((!remote && !/^\/f\/[A-Za-z0-9_-]{22}\/\d+$/.test(base)) ||
        !Number.isFinite(duration) || duration <= 0 ||
        starts.length === 0 || !starts.every((s, i) =>
          Number.isFinite(s) && s >= 0 && s < duration && (!i || starts[i - 1] < s))) {
      throw new Error('bad_description');
    }

    const source = new Source();
    const abort = new AbortController();
    const signal = abort.signal;
    const url = URL.createObjectURL(source);
    const state = {abort, url, tracks: []};
    players.set(video, state);
    const opts = {signal};
    async function fetchPart(name, partSignal) {
      if (remote) return remoteRequest(name, partSignal);
      const response = await fetch(base + '/' + name, {signal: partSignal, cache: 'no-store'});
      if (!response.ok) throw new Error('part_unavailable');
      return response.arrayBuffer();
    }
    // Un morceau perdu ou bloqué est redemandé (les segments sont numérotés
    // et toujours identiques, D121) avant d'afficher l'erreur (D139, PB-99).
    async function request(name, partSignal = signal) {
      for (let attempt = 1; ; attempt++) {
        try {
          return await fetchPart(name, partSignal);
        } catch (error) {
          if (partSignal.aborted || attempt >= partAttempts) throw error;
        }
      }
    }
    try {
      await until(source, 'sourceopen', signal, () => { video.src = url; });
      const buffer = source.addSourceBuffer(mime);
      source.duration = duration;
      const append = bytes => until(buffer, 'updateend', signal, () => buffer.appendBuffer(bytes));
      await append(await request('init.mp4'));
      buffer.timestampOffset = -10; // PROTOCOL § 9.5.
      const loadTracks = [];
      for (const track of subtitles) {
        if (!Number.isSafeInteger(track.id) || track.id < 0) continue;
        const node = document.createElement('track');
        node.kind = 'subtitles';
        const name = 'sous-titres/' + track.id + '.vtt';
        if (!remote) node.src = base + '/' + name;
        else {
          let loading = false;
          loadTracks.push(async () => {
            if (loading || node.src || signal.aborted ||
                (!node.default && node.track.mode === 'disabled')) return;
            loading = true;
            try {
              const bytes = await request(name);
              if (signal.aborted) return;
              node.src = URL.createObjectURL(new Blob([bytes], {type: 'text/vtt'}));
              state.tracks.push(node.src);
            } catch (_) { /* La piste peut avoir disparu pendant la bascule. */ }
            finally { loading = false; }
          });
        }
        node.label = track.label;
        node.srclang = track.lang || '';
        node.default = track.default === true;
        video.append(node);
      }

      if (loadTracks.length) {
        const refreshTracks = () => loadTracks.forEach(load => load());
        video.textTracks.addEventListener('change', refreshTracks, opts);
        refreshTracks();
      }

      let pumping = false;
      let failed = false;
      let stalledAt = null;
      const loaded = new Set();
      const finalSegment = starts.length - 1;
      const last = i => starts[i + 1] ?? duration;
      // Morceaux en route : numéro → {controller, bytes}. Deux à la fois : de
      // loin, demander le suivant seulement une fois le premier reçu perdait un
      // aller-retour à chaque morceau (PB-144).
      const flights = new Map();
      // Tient à jour les demandes et rend le premier morceau à ajouter : celui
      // de la position affichée, puis la suite. Un recalage de la synchro reste
      // dans les morceaux en route : les jeter faisait tout recommencer.
      function fly() {
        const position = video.currentTime;
        const wanted = [];
        for (let i = 0; i < starts.length && wanted.length < 2; i++) {
          if (last(i) > position && starts[i] < position + 20 && !loaded.has(i)) wanted.push(i);
        }
        // Morceau voulu pas en route (grand saut) : il passe devant tout.
        const kept = flights.has(wanted[0]) ? wanted : [];
        for (const [i, flight] of flights) {
          if (kept.includes(i)) continue;
          flight.controller.abort();
          flights.delete(i);
        }
        for (const i of wanted) {
          if (flights.has(i)) continue;
          const controller = new AbortController();
          const bytes = request(i + '.m4s', controller.signal);
          bytes.catch(() => { /* Lue par `pump` quand vient son tour. */ });
          flights.set(i, {controller, bytes});
        }
        return wanted[0];
      }
      signal.addEventListener('abort', () => {
        for (const flight of flights.values()) flight.controller.abort(signal.reason);
      });
      async function pump(initial = false) {
        if (pumping || buffer.updating || failed || signal.aborted || source.readyState === 'closed') return;
        pumping = true;
        let again = false;
        try {
          const position = video.currentTime;
          // Safari reste figé devant un petit trou entre deux plages du
          // tampon (horodatages recollés, PB-89) : sauter jusqu'à la suite.
          if (!video.paused && !video.seeking && video.readyState < 3) {
            if (stalledAt === position) {
              const ranges = buffer.buffered;
              for (let i = 0; i < ranges.length; i++) {
                const next = ranges.start(i);
                if (next > position) {
                  if (next - position < 1) seekTo(video, next);
                  break;
                }
              }
            }
            stalledAt = position;
          } else {
            stalledAt = null;
          }
          const length = buffer.buffered.length;
          if (length && buffer.buffered.start(0) < position - 25) {
            // Couper à une frontière de segment pour pouvoir le recharger.
            const cutoff = starts.findLast(start => start <= position - 20);
            // remove(0, 0) lève une TypeError (MSE) : premier segment long (PB-87).
            if (cutoff > buffer.buffered.start(0)) {
              await until(buffer, 'updateend', signal, () => buffer.remove(0, cutoff));
              for (const i of loaded) {
                if (last(i) <= cutoff) loaded.delete(i);
              }
            }
          }
          if (buffer.buffered.length &&
              buffer.buffered.end(buffer.buffered.length - 1) > position + 45) {
            const cutoff = starts.find(start => start >= position + 30);
            if (cutoff !== undefined) {
              await until(buffer, 'updateend', signal, () => buffer.remove(cutoff, duration));
              for (const i of loaded) {
                if (starts[i] >= cutoff) loaded.delete(i);
              }
            }
          }
          // ManagedMediaSource peut évincer un morceau sans passer par remove().
          const ranges = buffer.buffered;
          for (const i of loaded) {
            const middle = (starts[i] + last(i)) / 2;
            let present = false;
            for (let r = 0; r < ranges.length; r++) {
              if (ranges.start(r) <= middle && middle < ranges.end(r)) {
                present = true;
                break;
              }
            }
            if (!present) loaded.delete(i);
          }
          const index = fly();
          if (index !== undefined) {
            const {controller, bytes} = flights.get(index);
            again = true;
            try {
              await append(await bytes);
            } catch (error) {
              if (controller.signal.aborted) return;
              throw error;
            }
            loaded.add(index);
            if (flights.get(index)?.controller === controller) flights.delete(index);
          }
          if (position >= starts[finalSegment] && loaded.has(finalSegment) &&
              source.readyState === 'open') {
            source.endOfStream();
          }
        } catch (error) {
          again = false;
          if (initial) throw error;
          if (!signal.aborted && !failed) {
            failed = true;
            video.pause();
            onError(errorCode(error));
          }
        } finally {
          pumping = false;
          if (again) pump();
        }
      }
      // Erreur du lecteur lui-même (décodage, format) : sans elle, l'image
      // restait noire sans aucun message (PB-136).
      video.addEventListener('error', () => {
        if (signal.aborted || failed || !video.error) return;
        failed = true;
        onError(`MediaError ${video.error.code}: ${video.error.message || ''}`.trim());
      }, opts);

      async function keepAwake() {
        if (!navigator.wakeLock || video.paused || document.hidden || state.waking) return;
        if (state.wake && !state.wake.released) return;
        state.waking = true;
        try {
          const wake = await navigator.wakeLock.request('screen');
          if (signal.aborted || video.paused) await wake.release();
          else state.wake = wake;
        } catch (_) { /* Le Wake Lock dépend du navigateur et du contexte. */ }
        finally { state.waking = false; }
      }
      video.addEventListener('play', keepAwake, opts);
      video.addEventListener('pause', () => { state.wake?.release().catch(() => {}); }, opts);
      document.addEventListener('visibilitychange', keepAwake, opts);
      video.addEventListener('seeking', () => {
        if (!failed) fly();
        pump();
      }, opts);
      buffer.addEventListener('bufferedchange', () => pump(), opts);
      await pump(true);
      if (!signal.aborted) state.timer = setInterval(pump, 250);
    } catch (error) {
      if (!signal.aborted) onError(errorCode(error));
      if (players.get(video) === state) stop(video);
      throw error;
    }
  }

  // Code d'erreur montré sous le message (PB-136) : nos codes tels quels, et
  // pour une erreur du navigateur son nom en plus (« QuotaExceededError: … »).
  function errorCode(error) {
    const message = String(error?.message ?? error ?? '');
    const name = error?.name;
    return name && name !== 'Error' ? `${name}: ${message}` : message;
  }

  // Formats d'origine que ce navigateur lit (D155) : le PC lui envoie alors
  // le film tel quel (HEVC, AV1), sans conversion. Même liste que
  // `ORIGINAL_CODECS` dans core/src/transcode/browser.rs.
  const originalCodecs = ['hvc1.1.6.L153.B0', 'hvc1.2.4.L153.B0', 'av01.0.13M.08', 'av01.0.13M.10'];
  function codecs() {
    const Source = mediaSource();
    if (!Source) return [];
    return originalCodecs.filter(codec => {
      try { return Source.isTypeSupported(`video/mp4; codecs="${codec}, mp4a.40.2"`); }
      catch (_) { return false; }
    });
  }

  window.KiWatchMedia = {
    tabId, savedName, rememberName, createVideo, open, stop, codecs, watchControls, seekTo,
    mode: () => window.ManagedMediaSource ? 'managed_media_source' :
      window.MediaSource ? 'media_source' : 'none',
    play: video => {
      const state = controlState(video);
      state.pauseUntil = 0;
      if (video.paused || video.ended) state.playUntil = performance.now() + 1000;
      return video.play();
    },
    pause: video => {
      const state = controlState(video);
      state.playUntil = 0;
      if (!video.paused) state.pauseUntil = performance.now() + 1000;
      video.pause();
    },
    fullscreen: async video => {
      if (video.requestFullscreen) await video.requestFullscreen();
      else video.webkitEnterFullscreen?.();
    },
    seekBy: (video, seconds) => seekTo(video, video.currentTime + seconds),
    userActing: video => {
      const state = controlState(video);
      return state.pauseTimer !== null ||
        state.seekTimer !== null ||
        performance.now() < state.userSeekingUntil;
    },
    // Secondes de film prêtes devant l'image affichée (plage qui la contient,
    // ou qui commence juste après : petit trou sauté, PB-89).
    bufferedAhead: video => {
      const now = video.currentTime;
      const ranges = video.buffered;
      for (let i = 0; i < ranges.length; i++) {
        if (ranges.start(i) <= now + 0.3 && ranges.end(i) > now) return ranges.end(i) - now;
      }
      return 0;
    },
  };
})();
