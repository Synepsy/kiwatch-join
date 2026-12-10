/* Rendu vidéo natif de Flutter web (PW.7). Le cœur garde la maîtrise du flux. */
(() => {
  'use strict';
  // Essais pour un même morceau du film avant d'afficher l'erreur (PB-99).
  const partAttempts = 3;
  const players = new WeakMap();
  const mediaSource = () => window.ManagedMediaSource || window.MediaSource;

  function tabId() {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)),
      byte => byte.toString(16).padStart(2, '0')).join('');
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

      let segmentRequest;
      let pumping = false;
      let failed = false;
      let stalledAt = null;
      const loaded = new Set();
      const finalSegment = starts.length - 1;
      const last = i => starts[i + 1] ?? duration;
      async function pump(initial = false) {
        if (pumping || failed || signal.aborted || source.readyState === 'closed') return;
        pumping = true;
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
                  if (next - position < 1) video.currentTime = next;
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
          // Sur un saut, commencer par le segment de la position demandée.
          const index = starts.findIndex((start, i) =>
            last(i) > position && start < position + 20 && !loaded.has(i));
          if (index >= 0) {
            if (remote) {
              const controller = new AbortController();
              segmentRequest = controller;
              const cancel = () => controller.abort(signal.reason);
              signal.addEventListener('abort', cancel, {once: true});
              try {
                const bytes = await request(index + '.m4s', controller.signal);
                if (controller.signal.aborted) return;
                await append(bytes);
              } catch (error) {
                if (controller.signal.aborted) return;
                throw error;
              } finally {
                signal.removeEventListener('abort', cancel);
                segmentRequest = null;
              }
            } else {
              await append(await request(index + '.m4s'));
            }
            loaded.add(index);
          }
          if (position >= starts[finalSegment] && loaded.has(finalSegment) &&
              source.readyState === 'open') {
            source.endOfStream();
          }
        } catch (error) {
          if (initial) throw error;
          if (!signal.aborted && !failed) {
            failed = true;
            video.pause();
            onError(error.message);
          }
        } finally {
          pumping = false;
        }
      }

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
        segmentRequest?.abort();
        pump();
      }, opts);
      await pump(true);
      if (!signal.aborted) state.timer = setInterval(pump, 250);
    } catch (error) {
      if (players.get(video) === state) stop(video);
      throw error;
    }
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
    tabId, createVideo, open, stop, codecs,
    mode: () => window.ManagedMediaSource ? 'managed_media_source' :
      window.MediaSource ? 'media_source' : 'none',
    play: video => video.play(),
    pause: video => video.pause(),
    fullscreen: async video => {
      if (video.requestFullscreen) await video.requestFullscreen();
      else video.webkitEnterFullscreen?.();
    },
    seekBy: (video, seconds) => {
      video.currentTime = Math.max(0, Math.min(video.currentTime + seconds, video.duration || 0));
    },
  };
})();
