/* Transport distant de la salle et du film (PW.10, PROTOCOL § 9). */
(() => {
  'use strict';
  const moduleUrl = new URL('iroh/kiwatch_iroh_wasm.js', document.currentScript.src);
  const channelTimeout = 10_000;
  const retryInterval = 30_000;
  const partTimeout = 30_000;
  // Direct : une fois l'envoi d'un morceau commencé, 5 s sans rien de plus et
  // la demande est abandonnée pour être refaite (D139, PB-99), comme le PC qui
  // abandonne après 5 s sans progrès. Avant le premier bout, le PC peut encore
  // préparer le morceau (conversion après un saut) : seul `partTimeout` compte.
  const partStall = 5_000;
  const maxPart = 64 * 1024 * 1024;
  const chunkHeader = 12;
  // Serveurs STUN publics (D140) : le navigateur y apprend son adresse
  // publique, IPv6 comme IPv4, et la donne au PC. Sans eux, il ne donne que
  // des adresses masquées en « .local », inutilisables depuis Internet : le PC
  // ne peut pas le contacter de son côté et le pare-feu de sa box bloque les
  // essais du navigateur ; tout partait par le relais (PB-97).
  const iceServers = [{urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478']}];
  const maxChunk = 64 * 1024;
  let module;

  async function loadModule() {
    module ??= import(moduleUrl).then(async wasm => {
      await wasm.default();
      return wasm;
    }).catch(error => {
      module = undefined;
      throw error;
    });
    return module;
  }

  function partSpec(name) {
    if (name === 'init.mp4') return 'init';
    const segment = /^(\d+)\.m4s$/.exec(name);
    if (segment) return {segment: Number(segment[1])};
    const subtitle = /^sous-titres\/(\d+)\.vtt$/.exec(name);
    if (subtitle) return {subtitle: Number(subtitle[1])};
    throw new Error('part_unavailable');
  }

  class RemoteSocket {
    readyState = 0;
    sequence = 0;
    requestId = 0;
    requests = new Map();

    constructor(key) {
      this.connect(key).catch(() => this.lost());
    }

    async connect(key) {
      const wasm = await loadModule();
      if (this.readyState !== 0) return;
      const link = await wasm.connectInvitation(key);
      if (this.readyState !== 0) {
        link.close();
        return;
      }
      this.link = link;
      this.readyState = 1;
      this.onopen?.(null);
      while (this.readyState === 1) {
        const text = await link.receive();
        if (text == null) break;
        if (this.readyState === 1) this.receive(text);
      }
      this.lost();
    }

    lost() {
      if (this.readyState === 3) return;
      this.close();
      this.onclose?.(null);
    }

    receive(text) {
      let message;
      try { message = JSON.parse(text); }
      catch (_) {
        this.onmessage?.({data: text});
        return;
      }
      if (message.type === 'WebAnswer') {
        const rtc = this.rtc;
        if (rtc && !rtc.pc.remoteDescription) {
          rtc.pc.setRemoteDescription({type: 'answer', sdp: message.data.sdp})
            .catch(() => this.endRtc(rtc));
        }
        return;
      }
      this.onmessage?.({data: text});
      if (message.type === 'WebWelcome' && this.readyState === 1) this.tryRtc();
    }

    send(text) {
      if (this.readyState !== 1) return;
      const message = JSON.parse(text);
      message.msg_id = ++this.sequence;
      if (message.type === 'WebHello') message.data.room = this.link.room;
      const payload = JSON.stringify(message);
      if (this.rtc?.active) {
        try {
          this.rtc.room.send(payload);
          return;
        } catch (_) {
          this.endRtc(this.rtc);
        }
      }
      const sent = this.link.send(payload);
      if (message.type === 'Bye') this.goodbye = sent;
      sent.catch(() => this.lost());
    }

    signal(type, data) {
      return this.link.send(JSON.stringify({v: 1, msg_id: ++this.sequence, type, data}));
    }

    tryRtc() {
      if (this.rtc || this.readyState !== 1 || !window.RTCPeerConnection) return;
      this.negotiate().catch(() => {
        if (this.rtc) this.endRtc(this.rtc);
        else this.scheduleRetry();
      });
    }

    async negotiate() {
      const pc = new RTCPeerConnection({iceServers});
      const rtc = {pc, active: false, started: performance.now(), offerSent: false};
      this.rtc = rtc;
      rtc.room = pc.createDataChannel('salle');
      rtc.film = pc.createDataChannel('film');
      rtc.film.binaryType = 'arraybuffer';
      const open = () => {
        if (this.rtc !== rtc) return;
        rtc.active = rtc.room.readyState === 'open' && rtc.film.readyState === 'open';
        if (rtc.active) clearTimeout(rtc.deadline);
      };
      rtc.room.onopen = rtc.film.onopen = open;
      rtc.room.onclose = rtc.film.onclose = () => this.endRtc(rtc);
      rtc.room.onmessage = event => {
        if (this.rtc === rtc && typeof event.data === 'string') this.receive(event.data);
      };
      rtc.film.onmessage = event => {
        if (this.rtc === rtc) this.chunk(event.data);
      };
      pc.onconnectionstatechange = () => {
        if (['disconnected', 'failed', 'closed'].includes(pc.connectionState)) this.endRtc(rtc);
      };
      const candidates = [];
      const sendCandidate = candidate => this.signal('WebCandidate', candidate)
        .catch(() => this.endRtc(rtc));
      pc.onicecandidate = event => {
        if (this.rtc !== rtc || !event.candidate) return;
        const {candidate, sdpMid, sdpMLineIndex} = event.candidate;
        const entry = {candidate, sdp_mid: sdpMid, sdp_mline_index: sdpMLineIndex};
        if (rtc.offerSent) sendCandidate(entry);
        else candidates.push(entry);
      };
      rtc.deadline = setTimeout(() => this.endRtc(rtc), channelTimeout);
      try {
        await pc.setLocalDescription(await pc.createOffer());
        if (this.rtc !== rtc) return;
        await this.signal('WebOffer', {sdp: pc.localDescription.sdp});
        if (this.rtc !== rtc) return;
        rtc.offerSent = true;
        for (const candidate of candidates) sendCandidate(candidate);
      } catch (_) {
        this.endRtc(rtc);
      }
    }

    scheduleRetry(delay = retryInterval) {
      clearTimeout(this.retry);
      if (this.readyState === 1) this.retry = setTimeout(() => this.tryRtc(), delay);
    }

    endRtc(rtc) {
      if (this.rtc !== rtc) return;
      this.rtc = null;
      clearTimeout(rtc.deadline);
      rtc.pc.close();
      for (const request of this.requests.values()) request.fail('part_unavailable');
      const delay = rtc.active ? retryInterval : retryInterval - (performance.now() - rtc.started);
      this.scheduleRetry(Math.max(0, delay));
    }

    async part(stream, name, signal) {
      if (signal.aborted) throw signal.reason;
      if (this.readyState !== 1) throw new Error('part_unavailable');
      this.requestId = (this.requestId + 1) >>> 0;
      const req = this.requestId;
      const request = JSON.stringify({req, stream, part: partSpec(name)});
      // Le flux allégé reste sur iroh pendant qu'une nouvelle offre se négocie.
      if (stream !== 2 && this.rtc?.active) {
        return this.directPart(req, request, signal);
      }
      // Par iroh, un morceau à la fois : deux ensemble se partageraient le
      // débit du relais et le premier attendu arriverait deux fois plus tard.
      const before = this.turn;
      let done;
      this.turn = new Promise(resolve => { done = resolve; });
      try {
        await before;
        if (signal.aborted) throw signal.reason;
        if (this.readyState !== 1) throw new Error('part_unavailable');
        return await this.relayedPart(req, request, signal);
      } finally {
        done();
      }
    }

    async relayedPart(req, request, signal) {
      const transfer = this.link.startFilm(req, request);
      const cancel = () => transfer.cancel();
      const timeout = setTimeout(cancel, partTimeout);
      signal.addEventListener('abort', cancel, {once: true});
      try {
        const bytes = await transfer.result();
        return bytes.buffer;
      } catch (_) {
        if (signal.aborted) throw signal.reason;
        throw new Error('part_unavailable');
      } finally {
        clearTimeout(timeout);
        signal.removeEventListener('abort', cancel);
        transfer.free();
      }
    }

    directPart(req, text, signal) {
      const channel = this.rtc.film;
      return new Promise((resolve, reject) => {
        const complete = () => {
          clearTimeout(timeout);
          clearTimeout(stall);
          this.requests.delete(req);
          signal.removeEventListener('abort', cancel);
        };
        const fail = reason => {
          complete();
          reject(new Error(reason));
        };
        const abort = reason => {
          if (channel.readyState === 'open') {
            try { channel.send(JSON.stringify({cancel: req})); }
            catch (_) { /* Le canal vient de fermer. */ }
          }
          complete();
          reject(reason);
        };
        const cancel = () => abort(signal.reason);
        const timeout = setTimeout(() => abort(new Error('part_unavailable')), partTimeout);
        let stall;
        const progress = () => {
          clearTimeout(stall);
          stall = setTimeout(() => abort(new Error('part_unavailable')), partStall);
        };
        this.requests.set(req, {
          size: 0,
          chunks: [],
          fail,
          progress,
          finish: buffer => { complete(); resolve(buffer); },
        });
        signal.addEventListener('abort', cancel, {once: true});
        try { channel.send(text); }
        catch (_) { fail('part_unavailable'); }
      });
    }

    chunk(buffer) {
      if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < chunkHeader) return;
      const view = new DataView(buffer);
      const request = this.requests.get(view.getUint32(0));
      if (!request) return;
      const length = buffer.byteLength - chunkHeader;
      const flags = view.getUint8(8);
      if (view.getUint32(4) !== request.size || flags & ~1 ||
          view.getUint8(9) || view.getUint16(10) ||
          length > maxChunk || request.size + length > maxPart || (!length && !flags)) {
        request.fail('part_unavailable');
        return;
      }
      request.chunks.push(new Uint8Array(buffer, chunkHeader));
      request.size += length;
      request.progress();
      if (flags !== 1) return;
      const bytes = new Uint8Array(request.size);
      let offset = 0;
      for (const chunk of request.chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      request.finish(bytes.buffer);
    }

    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      clearTimeout(this.retry);
      if (this.rtc) this.endRtc(this.rtc);
      const link = this.link;
      if (link && this.goodbye) {
        Promise.race([this.goodbye, new Promise(resolve => setTimeout(resolve, 200))])
          .catch(() => {}).then(() => link.close());
      } else link?.close();
    }
  }

  window.KiWatchRemote = { connect: key => new RemoteSocket(key) };

  // Lien à distance : le module (4,6 Mo) se charge dès l'ouverture de la page,
  // pendant que la personne écrit son pseudo, et non au clic sur « Rejoindre ».
  // En 4G, ce chargement pouvait sinon manger le délai de la connexion.
  if (/(^#|&)k=/.test(location.hash) && /(^#|&)w=/.test(location.hash)) {
    loadModule().catch(() => { /* Nouvel essai au clic sur « Rejoindre ». */ });
  }
})();
