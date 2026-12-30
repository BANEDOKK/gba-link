// Sessão de cabo link pela internet (netplay por sincronia de botões).
//
// Cada aparelho roda os dois GBAs (o seu e uma cópia do amigo), ligados pelo cabo
// interno do mGBA. Pela rede passam: o estado inicial de cada jogo (uma vez) e,
// depois, só os botões de cada quadro, com um atraso fixo ("delay").
'use strict';

const LINK_PROTOCOL = 1;
const MSG_INPUT = 1, MSG_CHUNK = 2, MSG_PING = 9, MSG_PONG = 10;
const CHUNK = 16000;

function crc32(bytes) {
  let table = crc32.table;
  if (!table) {
    table = crc32.table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) crc = table[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

class LinkSession {
  // M: módulo do emulador. opts: { isHost, send(data), getKeys(), romCrc, gameCode, gameTitle,
  //   onStatus(text, state), onStarted(), onEnd(reason), requestPeerRom(info) -> Promise<Uint8Array|null> }
  constructor(M, opts) {
    this.M = M;
    this.o = opts;
    this.me = opts.isHost ? 0 : 1;
    this.preparing = false;   // seu jogo fica pausado enquanto os estados são trocados
    this.active = false;
    this.ended = false;
    this.rtt = 0;
    this.delay = 0;
    this.peer = null;         // hello do amigo
    this.peerState = null;
    this.peerStateSize = 0;
    this.peerChunks = [];
    this.peerChunkBytes = 0;
    this.mine = null;
    this.localHashes = new Map();
    this.peerHashes = new Map();
    this.stalled = false;
    this.stalledSince = 0;
    this.nextLocal = 0;
    this.pingTimer = 0;
    M.onSessionHash = (p, f, h) => this._localHash(p, f, h);
  }

  // Chamado quando o canal abre
  open() {
    this._json({ t: 'hello', v: LINK_PROTOCOL, crc: this.o.romCrc, code: this.o.gameCode, title: this.o.gameTitle });
    this._ping();
    this.pingTimer = setInterval(() => this._ping(), 1000);
  }

  _ping() {
    const b = new ArrayBuffer(5), v = new DataView(b);
    v.setUint8(0, MSG_PING);
    v.setUint32(1, Math.floor(performance.now()) >>> 0, true);
    this.o.send(b);
  }

  _json(obj) { this.o.send(JSON.stringify(obj)); }

  // Avisa o amigo quando você sai da tela do jogo (ex.: foi ao WhatsApp)
  setAway(away) { if (!this.ended) this._json({ t: 'away', away: !!away }); }

  _status(text, state) { if (this.o.onStatus) this.o.onStatus(text, state); }

  receive(data) {
    if (this.ended) return;
    if (typeof data === 'string') return this._onJson(JSON.parse(data));
    const bytes = new Uint8Array(data);
    const v = new DataView(data);
    switch (bytes[0]) {
      case MSG_INPUT: {
        const p = bytes[1], f = v.getInt32(2, true), k = v.getUint16(6, true);
        if (this.active && p === 1 - this.me) this.M._sess_input(p, f, k);
        else if (!this.active) (this.earlyInputs || (this.earlyInputs = [])).push([p, f, k]);
        break;
      }
      case MSG_CHUNK:
        this.peerChunks.push(bytes.slice(1));
        this.peerChunkBytes += bytes.length - 1;
        if (this.peerStateSize) this._status('Recebendo o jogo do amigo… ' + Math.round(100 * this.peerChunkBytes / this.peerStateSize) + '%', 'wait');
        break;
      case MSG_PING: { const b = data.slice(0); new DataView(b).setUint8(0, MSG_PONG); this.o.send(b); break; }
      case MSG_PONG: this.rtt = Math.max(1, Math.round((Math.floor(performance.now()) >>> 0) - v.getUint32(1, true))); break;
    }
  }

  async _onJson(m) {
    if (m.t === 'hello') {
      if (m.v !== LINK_PROTOCOL) return this.end('Vocês estão com versões diferentes do emulador. Recarreguem a página.');
      this.peer = m;
      // Dá um instante para medir o atraso antes de decidir o "delay"
      setTimeout(() => this._sendMyState(), 400);
    } else if (m.t === 'state') {
      this.peerStateSize = m.size;
      this.peerChunks = [];
      this.peerChunkBytes = 0;
      if (m.delay) this.delay = m.delay;
    } else if (m.t === 'stateEnd') {
      const all = new Uint8Array(this.peerChunkBytes);
      let o = 0;
      for (const c of this.peerChunks) { all.set(c, o); o += c.length; }
      this.peerChunks = [];
      if (all.length !== this.peerStateSize) return this.end('O jogo do amigo chegou incompleto. Tentem de novo.');
      this.peerState = all;
      this._maybeBegin();
    } else if (m.t === 'hash') {
      this.peerHashes.set(m.p + ':' + m.f, m.h);
      this._checkHash(m.p, m.f);
    } else if (m.t === 'away') {
      this.peerAway = !!m.away;
    } else if (m.t === 'bye') {
      this.end('O amigo desconectou.');
    }
  }

  _sendMyState() {
    if (this.mine || this.ended) return;
    this.preparing = true;
    const n = this.M._sess_snapshot(Date.now());
    if (n <= 0) return this.end('Não consegui preparar o seu jogo para o cabo link.');
    this.mine = new Uint8Array(this.M.HEAPU8.buffer, this.M._sess_snapshot_ptr(), n).slice();
    const header = { t: 'state', size: n };
    if (this.me === 0) {
      // Quem criou a sala decide o atraso: o suficiente para os botões chegarem a tempo
      const oneWay = (this.rtt || 120) / 2;
      this.delay = Math.min(15, Math.max(3, Math.ceil((oneWay + 20) / 16.74) + 1));
      header.delay = this.delay;
    }
    this._json(header);
    for (let i = 0; i < n; i += CHUNK) {
      const part = this.mine.subarray(i, Math.min(n, i + CHUNK));
      const b = new Uint8Array(part.length + 1);
      b[0] = MSG_CHUNK;
      b.set(part, 1);
      this.o.send(b.buffer);
    }
    this._json({ t: 'stateEnd' });
    this._status('Enviando seu jogo para o amigo…', 'wait');
    this._maybeBegin();
  }

  async _maybeBegin() {
    if (this.active || this.ended || !this.mine || !this.peerState || !this.peer || !this.delay) return;
    if (this.beginning) return;
    this.beginning = true;
    const M = this.M;
    let romPtr = 0, romLen = 0;
    if (this.peer.crc !== this.o.romCrc) {
      const rom = this.o.requestPeerRom ? await this.o.requestPeerRom(this.peer) : null;
      if (this.ended) return;
      if (!rom) return this.end('Vocês estão com jogos diferentes e a ROM do jogo do amigo não foi escolhida.');
      if (crc32(rom) !== this.peer.crc) return this.end('Essa ROM não é igual à do seu amigo (versão ou idioma diferente).');
      romPtr = M._emu_alloc(rom.length);
      M.HEAPU8.set(rom, romPtr);
      romLen = rom.length;
    }
    const a = M._emu_alloc(this.mine.length), b = M._emu_alloc(this.peerState.length);
    M.HEAPU8.set(this.mine, a);
    M.HEAPU8.set(this.peerState, b);
    const ok = M._sess_begin(this.me, a, this.mine.length, b, this.peerState.length, romPtr, romLen);
    M._emu_free(a);
    M._emu_free(b);
    if (!ok) return this.end('Não consegui ligar os dois jogos.');
    // Os primeiros quadros (antes do atraso) não têm botões: os dois aparelhos assumem "nada apertado"
    for (let f = 0; f < this.delay; f++) { M._sess_input(0, f, 0); M._sess_input(1, f, 0); }
    this.nextLocal = this.delay;
    if (this.earlyInputs) for (const [p, f, k] of this.earlyInputs) if (p === 1 - this.me) M._sess_input(p, f, k);
    this.earlyInputs = null;
    this.active = true;
    this.preparing = false;
    this._status('Cabo link ligado', 'ok');
    if (this.o.onStarted) this.o.onStarted();
  }

  _sendInputs() {
    const M = this.M;
    const upTo = M._sess_frames(this.me) + this.delay;
    while (this.nextLocal <= upTo) {
      const k = this.o.getKeys() & 0x3FF;
      M._sess_input(this.me, this.nextLocal, k);
      const b = new ArrayBuffer(8), v = new DataView(b);
      v.setUint8(0, MSG_INPUT); v.setUint8(1, this.me); v.setInt32(2, this.nextLocal, true); v.setUint16(6, k, true);
      this.o.send(b);
      this.nextLocal++;
    }
  }

  // Roda até n quadros do seu jogo. Devolve quantos rodou.
  step(n) {
    if (!this.active) return 0;
    let done = 0;
    for (let i = 0; i < n; i++) {
      this._sendInputs();
      const r = this.M._sess_step();
      if (r === 1) { done++; continue; }
      if (r === 0) break;
      this.end('O cabo link travou (erro interno).');
      break;
    }
    if (done) { this.stalled = false; this.stalledSince = 0; }
    else if (n > 0) { this.stalled = true; if (!this.stalledSince) this.stalledSince = performance.now(); }
    return done;
  }

  _localHash(p, f, h) {
    this.localHashes.set(p + ':' + f, h);
    if (p === this.me) this._json({ t: 'hash', p, f, h });
    this._checkHash(p, f);
  }

  _checkHash(p, f) {
    const key = p + ':' + f;
    const a = this.localHashes.get(key), b = this.peerHashes.get(key);
    if (a === undefined || b === undefined) return;
    this.localHashes.delete(key);
    this.peerHashes.delete(key);
    if (a !== b) this.end('Os dois aparelhos saíram de sincronia. O cabo foi desligado para não estragar o jogo; conectem de novo.');
    else this.hashOk = (this.hashOk || 0) + 1;
  }

  end(reason) {
    if (this.ended) return;
    this.ended = true;
    clearInterval(this.pingTimer);
    try { this._json({ t: 'bye' }); } catch (e) {}
    if (this.active) this.M._sess_end();
    this.active = false;
    this.preparing = false;
    this.M.onSessionHash = null;
    if (this.o.onEnd) this.o.onEnd(reason || '');
  }
}

if (typeof window !== 'undefined') { window.LinkSession = LinkSession; window.crc32 = crc32; }
