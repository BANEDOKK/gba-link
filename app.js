// GBA Link — interface do emulador (tela, controles, som, saves e cabo link via WebRTC)
'use strict';
{
  const $ = id => document.getElementById(id);
  const canvas = $('screen');
  const ctx2d = canvas.getContext('2d');
  const image = ctx2d.createImageData(240, 160);
  const image32 = new Uint32Array(image.data.buffer);

  let M = null;            // módulo WebAssembly
  let romLoaded = false;
  let gameKey = '';        // chave do save no navegador
  let gameCode = '', gameTitle = '', romCrc = 0;

  // ---------------- Armazenamento (IndexedDB) ----------------
  const DB_NAME = 'gba-link';
  function dbOpen() {
    return new Promise((res, rej) => {
      const r = indexedDB.open(DB_NAME, 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }
  async function dbGet(key) {
    try {
      const db = await dbOpen();
      return await new Promise((res, rej) => {
        const r = db.transaction('kv').objectStore('kv').get(key);
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
    } catch (e) { return undefined; }
  }
  async function dbSet(key, value) {
    try {
      const db = await dbOpen();
      await new Promise((res, rej) => {
        const t = db.transaction('kv', 'readwrite');
        t.objectStore('kv').put(value, key);
        t.oncomplete = res;
        t.onerror = () => rej(t.error);
      });
    } catch (e) { console.warn('Não consegui salvar', e); }
  }

  // ---------------- Status ----------------
  let statusLock = 0;
  function setStatus(text, state) {
    $('statusText').textContent = text;
    $('dot').className = 'dot' + (state ? ' ' + state : '');
  }

  // ---------------- Teclas ----------------
  const KEY = { A: 1, B: 2, SELECT: 4, START: 8, RIGHT: 16, LEFT: 32, UP: 64, DOWN: 128, R: 256, L: 512 };
  const keyboardMap = {
    ArrowUp: 'UP', ArrowDown: 'DOWN', ArrowLeft: 'LEFT', ArrowRight: 'RIGHT',
    KeyX: 'A', KeyZ: 'B', Enter: 'START', Backspace: 'SELECT', ShiftRight: 'SELECT',
    KeyA: 'L', KeyS: 'R'
  };
  let kbKeys = 0, touchKeys = 0, padKeys = 0;
  const allKeys = () => kbKeys | touchKeys | padKeys;

  addEventListener('keydown', e => {
    if (e.target.tagName === 'TEXTAREA' || e.target.tagName === 'INPUT') return;
    if (e.code === 'Space') { e.preventDefault(); if (!e.repeat) toggleFF(); return; }
    const k = keyboardMap[e.code];
    if (k) { e.preventDefault(); kbKeys |= KEY[k]; paintPad(); }
  });
  addEventListener('keyup', e => {
    const k = keyboardMap[e.code];
    if (k) { kbKeys &= ~KEY[k]; paintPad(); }
  });
  addEventListener('blur', () => { kbKeys = 0; touchKeys = 0; pointers.clear(); paintPad(); });

  // Controles na tela (multi-toque, permite deslizar o dedo entre botões)
  const pad = $('pad');
  const pointers = new Map(); // pointerId -> máscara de teclas
  let rects = null;
  function measure() {
    const r = {};
    for (const el of pad.querySelectorAll('.b')) r[el.dataset.k] = el.getBoundingClientRect();
    r.dpad = $('dpad').getBoundingClientRect();
    rects = r;
  }
  addEventListener('resize', () => { rects = null; });
  function keysAt(x, y) {
    if (!rects) measure();
    let m = 0;
    const d = rects.dpad, slack = 30;
    if (x > d.left - slack && x < d.right + slack && y > d.top - slack && y < d.bottom + slack) {
      const dx = x - (d.left + d.width / 2), dy = y - (d.top + d.height / 2);
      if (Math.hypot(dx, dy) > 14) {
        const a = Math.atan2(dy, dx) * 180 / Math.PI; // 0 = direita, 90 = baixo
        if (a > -67.5 && a < 67.5) m |= KEY.RIGHT;
        if (a > 112.5 || a < -112.5) m |= KEY.LEFT;
        if (a > 22.5 && a < 157.5) m |= KEY.DOWN;
        if (a < -22.5 && a > -157.5) m |= KEY.UP;
      }
      return m;
    }
    for (const k of ['A', 'B', 'L', 'R', 'SELECT', 'START']) {
      const b = rects[k], p = 10;
      if (x > b.left - p && x < b.right + p && y > b.top - p && y < b.bottom + p) m |= KEY[k];
    }
    return m;
  }
  function updateTouch() {
    let m = 0;
    for (const v of pointers.values()) m |= v;
    if (m !== touchKeys) {
      if ((m & ~touchKeys) && navigator.vibrate) navigator.vibrate(8);
      touchKeys = m;
      paintPad();
    }
  }
  function paintPad() {
    const m = allKeys();
    for (const el of pad.querySelectorAll('.b')) el.classList.toggle('down', !!(m & KEY[el.dataset.k]));
    for (const el of pad.querySelectorAll('.arr')) el.classList.toggle('lit', !!(m & KEY[el.dataset.d.toUpperCase()]));
  }
  pad.addEventListener('pointerdown', e => {
    e.preventDefault();
    unlockAudio();
    pointers.set(e.pointerId, keysAt(e.clientX, e.clientY));
    updateTouch();
  });
  pad.addEventListener('pointermove', e => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, keysAt(e.clientX, e.clientY));
    updateTouch();
  });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) {
    pad.addEventListener(ev, e => { pointers.delete(e.pointerId); updateTouch(); });
  }
  document.addEventListener('contextmenu', e => e.preventDefault());

  // Controle (Xbox / PlayStation / Bluetooth)
  function pollGamepad() {
    const pads = navigator.getGamepads ? navigator.getGamepads() : [];
    let m = 0;
    for (const g of pads) {
      if (!g) continue;
      const b = i => g.buttons[i] && g.buttons[i].pressed;
      if (b(1)) m |= KEY.A;
      if (b(0)) m |= KEY.B;
      if (b(4) || b(6)) m |= KEY.L;
      if (b(5) || b(7)) m |= KEY.R;
      if (b(8)) m |= KEY.SELECT;
      if (b(9)) m |= KEY.START;
      if (b(12) || g.axes[1] < -0.5) m |= KEY.UP;
      if (b(13) || g.axes[1] > 0.5) m |= KEY.DOWN;
      if (b(14) || g.axes[0] < -0.5) m |= KEY.LEFT;
      if (b(15) || g.axes[0] > 0.5) m |= KEY.RIGHT;
    }
    if (m !== padKeys) { padKeys = m; paintPad(); }
  }

  // ---------------- Som ----------------
  let audioCtx = null, audioOn = true;
  const RING = 32768;
  const ringL = new Float32Array(RING), ringR = new Float32Array(RING);
  let rHead = 0, rTail = 0, resamplePos = 0;
  function unlockAudio() {
    if (audioCtx) { if (audioCtx.state === 'suspended') audioCtx.resume(); return; }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    audioCtx = new AC();
    const node = audioCtx.createScriptProcessor(2048, 0, 2);
    node.onaudioprocess = e => {
      const L = e.outputBuffer.getChannelData(0), R = e.outputBuffer.getChannelData(1);
      for (let i = 0; i < L.length; i++) {
        if (rTail !== rHead && audioOn) {
          L[i] = ringL[rTail]; R[i] = ringR[rTail];
          rTail = (rTail + 1) % RING;
        } else { L[i] = 0; R[i] = 0; }
      }
    };
    node.connect(audioCtx.destination);
  }
  function pushAudio() {
    const n = M._emu_audio_read();
    if (!audioCtx || n <= 0 || speed > 1 || !audioOn) return;
    const src = new Int16Array(M.HEAP16.buffer, M._emu_audio_ptr(), n * 2);
    const step = M._emu_audio_rate() / audioCtx.sampleRate;
    const buffered = (rHead - rTail + RING) % RING;
    if (buffered > audioCtx.sampleRate * 0.25) return; // evita atraso acumulado
    while (resamplePos < n - 1) {
      const i = resamplePos | 0, f = resamplePos - i;
      ringL[rHead] = (src[i * 2] * (1 - f) + src[i * 2 + 2] * f) / 32768;
      ringR[rHead] = (src[i * 2 + 1] * (1 - f) + src[i * 2 + 3] * f) / 32768;
      rHead = (rHead + 1) % RING;
      resamplePos += step;
    }
    resamplePos -= n - 1;
    if (resamplePos < 0) resamplePos = 0;
  }

  // ---------------- Acelerar ----------------
  const speeds = [1, 2, 3, 4, 8];
  let speed = 1, lastFast = 3;
  function setSpeed(s) {
    if (link.session && s > 1) {
      setStatus('Com o cabo link ligado não dá para acelerar (o jogo do amigo precisa andar junto).', 'wait');
      statusLock = performance.now() + 2500;
      s = 1;
    }
    speed = s;
    if (s > 1) lastFast = s;
    $('ffBtn').textContent = '⏩ ' + s + 'x';
    $('ffBtn').classList.toggle('on', s > 1);
    $('ffBtn').setAttribute('aria-pressed', s > 1);
  }
  function toggleFF() { setSpeed(speed > 1 ? 1 : lastFast); }
  $('ffBtn').addEventListener('click', () => {
    unlockAudio();
    setSpeed(speeds[(speeds.indexOf(speed) + 1) % speeds.length]);
  });

  // ---------------- Loop principal ----------------
  const FRAME_MS = 1000 / 59.7275;
  let owed = 0, last = performance.now();

  function render() {
    const src = new Uint32Array(M.HEAPU32.buffer, M._emu_video_buffer(), 240 * 160);
    for (let i = 0; i < src.length; i++) image32[i] = src[i] | 0xFF000000;
    ctx2d.putImageData(image, 0, 0);
  }

  function pump() {
    if (!romLoaded) return;
    const s = link.session;
    if (s && s.preparing) { owed = 0; return; }
    let drew = false;
    if (s && s.active) {
      const want = Math.floor(owed);
      if (want > 0) {
        const done = s.step(want);
        owed -= done;
        for (let i = 0; i < done; i++) pushAudio();
        if (done) drew = true;
        if (owed > 3) owed = 3; // não acumula atraso enquanto espera o amigo
      }
    } else {
      while (owed >= 1) {
        M._emu_set_keys(allKeys());
        M._emu_run_frame();
        owed -= 1;
        pushAudio();
        drew = true;
      }
    }
    if (drew) render();
  }

  function tick(now) {
    requestAnimationFrame(tick);
    const dt = Math.min(now - last, 100);
    last = now;
    if (!romLoaded) return;
    pollGamepad();
    owed += (dt / FRAME_MS) * speed;
    if (owed > 4 * speed) owed = 4 * speed;
    pump();
    const s = link.session;
    if (s && s.active && now > statusLock) {
      if (s.peerAway) setStatus('Seu amigo saiu da tela do jogo. Esperando ele voltar…', 'wait');
      else if (s.stalledSince && now - s.stalledSince > 300) setStatus('Esperando o aparelho do amigo…', 'wait');
      else setStatus('Cabo link ligado · atraso ' + (s.rtt || '?') + ' ms · você é o jogador ' + (s.me + 1), 'ok');
    }
  }

  // ---------------- ROM e saves ----------------
  async function loadRom(file) {
    if (link.session) { setStatus('Desligue o cabo link antes de trocar de jogo.'); return; }
    const buf = new Uint8Array(await file.arrayBuffer());
    const ptr = M._emu_alloc(buf.length);
    M.HEAPU8.set(buf, ptr);
    if (!M._emu_load_rom(ptr, buf.length)) {
      setStatus('Não consegui abrir esse arquivo. Use uma ROM de GBA (.gba).');
      return;
    }
    romCrc = crc32(buf);
    gameCode = M.UTF8ToString(M._emu_game_code());
    gameTitle = M.UTF8ToString(M._emu_game_title()) || file.name;
    gameKey = 'save:' + (gameCode || gameTitle);
    const saved = await dbGet(gameKey);
    if (saved && saved.byteLength) {
      const sp = M._emu_alloc(saved.byteLength);
      M.HEAPU8.set(new Uint8Array(saved), sp);
      M._emu_save_restore(sp, saved.byteLength);
      M._emu_free(sp);
    }
    lastSaveHash = 0;
    romLoaded = true;
    $('romPick').hidden = true;
    owed = 0;
    setStatus('Jogando ' + gameTitle + ' · sem cabo link');
  }

  let lastSaveHash = 0;
  function hash(bytes) {
    let h = 2166136261;
    for (let i = 0; i < bytes.length; i += 7) { h ^= bytes[i]; h = Math.imul(h, 16777619); }
    return h >>> 0 || 1;
  }
  async function persistSave() {
    if (!romLoaded) return;
    const n = M._emu_save_size();
    if (n <= 0) return;
    const bytes = new Uint8Array(M.HEAPU8.buffer, M._emu_save_ptr(), n).slice();
    const h = hash(bytes);
    if (h === lastSaveHash) return;
    lastSaveHash = h;
    await dbSet(gameKey, bytes.buffer);
  }
  setInterval(persistSave, 3000);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) persistSave();
    if (link.session) link.session.setAway(document.hidden);
  });
  addEventListener('pagehide', persistSave);

  $('romFile').addEventListener('change', () => { const f = $('romFile').files[0]; if (f) loadRom(f); $('romFile').value = ''; });

  // ---------------- Menu ----------------
  const menu = $('menuDlg');
  $('menuBtn').addEventListener('click', () => { unlockAudio(); menu.showModal(); });
  $('menuClose').addEventListener('click', () => menu.close());
  $('mLoad').addEventListener('click', () => { menu.close(); $('romFile').click(); });
  $('mReset').addEventListener('click', () => {
    if (link.session) { flash($('mReset'), 'Desligue o cabo antes'); return; }
    if (romLoaded) M._emu_reset();
    menu.close();
  });
  $('mSound').addEventListener('click', () => { audioOn = !audioOn; $('mSound').textContent = 'Som: ' + (audioOn ? 'ligado' : 'desligado'); });
  function flash(btn, text) {
    const old = btn.dataset.label || btn.textContent;
    btn.dataset.label = old;
    btn.textContent = text;
    setTimeout(() => { btn.textContent = old; }, 1600);
  }
  $('mSaveState').addEventListener('click', async () => {
    if (!romLoaded) return;
    if (link.session) { flash($('mSaveState'), 'Desligue o cabo antes'); return; }
    const n = M._emu_state_save();
    if (n > 0) {
      await dbSet('state:' + gameKey, new Uint8Array(M.HEAPU8.buffer, M._emu_state_ptr(), n).slice().buffer);
      flash($('mSaveState'), 'Estado salvo ✓');
    }
  });
  $('mLoadState').addEventListener('click', async () => {
    if (!romLoaded) return;
    if (link.session) { flash($('mLoadState'), 'Desligue o cabo antes'); return; }
    const st = await dbGet('state:' + gameKey);
    if (!st) { flash($('mLoadState'), 'Nenhum estado salvo'); return; }
    const p = M._emu_alloc(st.byteLength);
    M.HEAPU8.set(new Uint8Array(st), p);
    M._emu_state_load(p, st.byteLength);
    M._emu_free(p);
    menu.close();
  });

  // ---------------- Baixar / importar o arquivo de save (.sav) ----------------
  $('mExport').addEventListener('click', () => {
    if (!romLoaded) { flash($('mExport'), 'Abra o jogo antes'); return; }
    const n = M._emu_save_size();
    if (n <= 0) { flash($('mExport'), 'Ainda não há save'); return; }
    const bytes = new Uint8Array(M.HEAPU8.buffer, M._emu_save_ptr(), n).slice();
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = ((gameTitle || 'jogo').replace(/[^\w\- ]+/g, '').trim() || 'jogo') + '.sav';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  });
  $('mImport').addEventListener('click', () => {
    if (!romLoaded) { flash($('mImport'), 'Abra o jogo antes'); return; }
    if (link.session) { flash($('mImport'), 'Desligue o cabo antes'); return; }
    $('saveFile').click();
  });
  $('saveFile').addEventListener('change', async () => {
    const f = $('saveFile').files[0];
    $('saveFile').value = '';
    if (!f || !romLoaded || link.session) return;
    const bytes = new Uint8Array(await f.arrayBuffer());
    const current = M._emu_save_size();
    if (!bytes.length || bytes.length > 0x40000 || (current > 0 && (bytes.length < current || bytes.length > current + 4096))) {
      setStatus('Esse arquivo não parece ser um save deste jogo' + (current > 0 ? ' (esperava ' + current + ' bytes, veio ' + bytes.length + ')' : '') + '. Nada foi mudado.');
      statusLock = performance.now() + 6000;
      menu.close();
      return;
    }
    if (!confirm('Trocar o save atual de ' + gameTitle + ' pelo arquivo "' + f.name + '"? O jogo vai reiniciar.')) return;
    if (current > 0) {
      // guarda o save antigo, por garantia
      await dbSet('save-backup:' + gameKey, new Uint8Array(M.HEAPU8.buffer, M._emu_save_ptr(), current).slice().buffer);
    }
    const p = M._emu_alloc(bytes.length);
    M.HEAPU8.set(bytes, p);
    M._emu_save_restore(p, bytes.length);
    M._emu_free(p);
    M._emu_reset();
    lastSaveHash = 0;
    await persistSave();
    menu.close();
    setStatus('Save importado. O jogo foi reiniciado.');
    statusLock = performance.now() + 4000;
  });

  // ---------------- Cabo link (WebRTC direto entre os aparelhos) ----------------
  const ICE = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  const link = { pc: null, dc: null, session: null, isHost: false };

  function showLinkPane(name) {
    for (const p of ['linkStart', 'linkHost', 'linkJoin', 'linkConnected', 'linkRom']) $(p).hidden = p !== name;
  }
  async function pack(obj) {
    const json = JSON.stringify(obj);
    if (window.CompressionStream) {
      const s = new Blob([json]).stream().pipeThrough(new CompressionStream('deflate-raw'));
      const bytes = new Uint8Array(await new Response(s).arrayBuffer());
      let bin = ''; for (const b of bytes) bin += String.fromCharCode(b);
      return 'GBZ' + btoa(bin);
    }
    return 'GBJ' + btoa(unescape(encodeURIComponent(json)));
  }
  async function unpack(code) {
    code = code.trim().replace(/\s+/g, '');
    if (code.startsWith('GBZ')) {
      if (!window.DecompressionStream) throw new Error('este navegador é antigo demais para ler esse código. Atualize o navegador.');
      const bin = atob(code.slice(3));
      const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
      const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      return JSON.parse(await new Response(s).text());
    }
    if (code.startsWith('GBJ')) return JSON.parse(decodeURIComponent(escape(atob(code.slice(3)))));
    throw new Error('código inválido.');
  }
  function waitIce(pc) {
    return new Promise(res => {
      if (pc.iceGatheringState === 'complete') return res();
      pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') res(); });
      setTimeout(res, 5000);
    });
  }
  function newPeer() {
    closeLink('');
    const pc = new RTCPeerConnection({ iceServers: ICE });
    link.pc = pc;
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'failed') {
        closeLink('A conexão falhou. Algumas redes (principalmente 4G/5G de operadora ou Wi-Fi de empresa) bloqueiam a conexão direta entre aparelhos. Tentem os dois no Wi-Fi de casa.');
      } else if (pc.connectionState === 'disconnected') {
        setStatus('Conexão instável…', 'wait');
      }
    });
    return pc;
  }

  // Quando o amigo usa um jogo diferente: pede para escolher a ROM dele também
  function requestPeerRom(info) {
    return new Promise(resolve => {
      $('peerGame').textContent = info.title + (info.code ? ' (' + info.code + ')' : '');
      showLinkPane('linkRom');
      if (!$('linkDlg').open) $('linkDlg').showModal();
      const input = $('peerRomFile');
      input.onchange = async () => {
        const f = input.files[0];
        input.value = '';
        resolve(f ? new Uint8Array(await f.arrayBuffer()) : null);
      };
      $('peerRomCancel').onclick = () => resolve(null);
    });
  }

  function setupChannel(dc) {
    link.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.onopen = () => {
      if (!romLoaded) { closeLink('Abra o jogo antes de conectar.'); return; }
      setSpeed(1);
      showLinkPane('linkConnected');
      $('linkMsg').textContent = 'Conectado! Preparando os jogos…';
      const s = new LinkSession(M, {
        isHost: link.isHost,
        send: d => { if (dc.readyState === 'open') dc.send(d); },
        getKeys: allKeys,
        romCrc, gameCode, gameTitle,
        onStatus: (t, st) => { setStatus(t, st); $('linkMsg').textContent = t; },
        onStarted: () => {
          $('linkMsg').textContent = 'Cabo link ligado! Agora vão ao Centro Pokémon e falem com a atendente do andar de cima (Cable Club / Colosseum) ao mesmo tempo.';
          owed = 0;
        },
        onEnd: reason => { link.session = null; closeLink(reason); },
        requestPeerRom
      });
      link.session = s;
      s.open();
    };
    dc.onclose = () => closeLink(link.session ? 'O amigo desconectou.' : '');
    dc.onmessage = e => { if (link.session) link.session.receive(e.data); };
  }

  function closeLink(reason) {
    const s = link.session;
    link.session = null;
    if (s) s.end(reason);
    try { link.dc && link.dc.close(); } catch (e) {}
    try { link.pc && link.pc.close(); } catch (e) {}
    const had = !!(link.dc || link.pc);
    link.dc = null; link.pc = null;
    if (reason) {
      $('linkMsg').textContent = reason;
      setStatus(reason);
      statusLock = performance.now() + 6000;
    } else if (had && romLoaded) {
      setStatus('Jogando ' + gameTitle + ' · sem cabo link');
    }
    showLinkPane('linkStart');
  }

  $('linkBtn').addEventListener('click', () => {
    unlockAudio();
    if (!link.pc) showLinkPane('linkStart');
    $('linkDlg').showModal();
  });
  $('linkClose').addEventListener('click', () => $('linkDlg').close());
  $('disconnectBtn').addEventListener('click', () => closeLink('Cabo link desligado.'));

  $('hostBtn').addEventListener('click', async () => {
    if (!romLoaded) { $('linkMsg').textContent = 'Abra o jogo primeiro.'; return; }
    const pc = newPeer();
    link.isHost = true;
    setupChannel(pc.createDataChannel('link', { ordered: true }));
    showLinkPane('linkHost');
    $('linkMsg').textContent = '';
    $('offerOut').value = 'Gerando código…';
    await pc.setLocalDescription(await pc.createOffer());
    await waitIce(pc);
    $('offerOut').value = await pack({ s: pc.localDescription.sdp });
  });
  $('acceptAnswer').addEventListener('click', async () => {
    try {
      const a = await unpack($('answerIn').value);
      await link.pc.setRemoteDescription({ type: 'answer', sdp: a.s });
      $('linkMsg').textContent = 'Conectando…';
    } catch (e) { $('linkMsg').textContent = 'Não consegui usar essa resposta: ' + e.message; }
  });

  $('joinBtn').addEventListener('click', () => {
    if (!romLoaded) { $('linkMsg').textContent = 'Abra o jogo primeiro.'; return; }
    showLinkPane('linkJoin');
    $('linkMsg').textContent = '';
    $('answerBox').hidden = true;
  });
  $('makeAnswer').addEventListener('click', async () => {
    try {
      const o = await unpack($('offerIn').value);
      const pc = newPeer();
      link.isHost = false;
      pc.ondatachannel = e => setupChannel(e.channel);
      await pc.setRemoteDescription({ type: 'offer', sdp: o.s });
      await pc.setLocalDescription(await pc.createAnswer());
      showLinkPane('linkJoin');
      $('answerBox').hidden = false;
      $('answerOut').value = 'Gerando resposta…';
      await waitIce(pc);
      $('answerOut').value = await pack({ s: pc.localDescription.sdp });
      $('linkMsg').textContent = 'Mande a resposta e espere seu amigo conectar.';
    } catch (e) { $('linkMsg').textContent = 'Não consegui usar esse código: ' + e.message; }
  });
  async function copy(id, btn) {
    const ta = $(id);
    try { await navigator.clipboard.writeText(ta.value); }
    catch (e) { ta.select(); document.execCommand('copy'); }
    flash(btn, 'Copiado ✓');
  }
  $('copyOffer').addEventListener('click', e => copy('offerOut', e.target));
  $('copyAnswer').addEventListener('click', e => copy('answerOut', e.target));

  // ---------------- Início ----------------
  createGBA({}).then(mod => {
    M = mod;
    $('romPick').innerHTML = '<button class="primary" id="pickBtn" type="button">Escolher ROM (.gba)</button><div>Use a ROM de um jogo que você possui. Ela não sai do seu aparelho.</div>';
    $('pickBtn').addEventListener('click', () => { unlockAudio(); $('romFile').click(); });
    requestAnimationFrame(tick);
  }).catch(e => {
    $('romPick').textContent = 'Não consegui iniciar o emulador: ' + e;
  });
}
