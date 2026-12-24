'use strict';
/* Karaokê Palco e Sala — versão independente.
   Arquitetura: site estático. O PALCO é o host da sala via WebRTC (PeerJS):
   o ID do palco deriva do código da sala, clientes conectam direto nele.
   Sem backend próprio. Busca no YouTube: função serverless /api/search
   (na Vercel) com reserva client-side; colar link sempre funciona. */

const $ = id => document.getElementById(id);
const MAX_PEOPLE = 10;
const peerIdFor = code => 'karaoke-palco-sala-' + code.toLowerCase();

/* ---------- lógica pura (testável) ---------- */
function makeCode(rand = Math.random) {
  const letters = 'ABCDEFGHJKMNPQRSTUVWXYZ';
  let c = ''; for (let i = 0; i < 4; i++) c += letters[Math.floor(rand() * letters.length)];
  return c;
}
function makePin(rand = Math.random) { return String(Math.floor(rand() * 10000)).padStart(4, '0'); }
function parseYouTubeId(url) {
  if (!url) return null;
  const m = String(url).match(/(?:youtube\.com\/(?:watch\?[^#]*v=|shorts\/|embed\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/);
  if (m) return m[1];
  return /^[A-Za-z0-9_-]{11}$/.test(String(url).trim()) ? String(url).trim() : null;
}
/* Autocorrelação: devolve {freq, clarity} ou null (silêncio/ruído). */
function detectPitch(buf, sampleRate) {
  let rms = 0; for (let i = 0; i < buf.length; i++) rms += buf[i] * buf[i];
  rms = Math.sqrt(rms / buf.length);
  if (rms < 0.01) return null;
  const minP = Math.floor(sampleRate / 1000), maxP = Math.min(buf.length - 1, Math.floor(sampleRate / 70));
  let best = -1, bestCorr = 0, energy = 0;
  for (let i = 0; i < buf.length; i++) energy += buf[i] * buf[i];
  if (!energy) return null;
  for (let lag = minP; lag <= maxP; lag++) {
    let corr = 0; for (let i = 0; i + lag < buf.length; i++) corr += buf[i] * buf[i + lag];
    corr /= energy;
    if (corr > bestCorr) { bestCorr = corr; best = lag; }
  }
  if (best < 0 || bestCorr < 0.55) return null;
  // interpolação parabólica
  const corrAt = lag => { let c = 0; for (let i = 0; i + lag < buf.length; i++) c += buf[i] * buf[i + lag]; return c / energy; };
  let shift = 0;
  if (best > minP && best < maxP) {
    const a = corrAt(best - 1), b = bestCorr, c = corrAt(best + 1);
    const d = a - 2 * b + c; if (d) shift = 0.5 * (a - c) / d;
  }
  return { freq: sampleRate / (best + shift), clarity: Math.min(1, bestCorr), rms };
}
const NOTE_NAMES = ['Dó','Dó#','Ré','Ré#','Mi','Fá','Fá#','Sol','Sol#','Lá','Lá#','Si'];
function freqToNote(freq) {
  const midi = 69 + 12 * Math.log2(freq / 440);
  const rounded = Math.round(midi);
  return { name: NOTE_NAMES[((rounded % 12) + 12) % 12], cents: Math.round((midi - rounded) * 100), midi: rounded };
}
/* Pontuação 0-100 a partir da clareza harmônica + estabilidade da nota.
   É estimativa de festa: voz afinada com o acompanhamento soa "limpa" e estável. */
function frameScore(detection, prevMidi) {
  if (!detection) return null;
  const { cents, midi } = freqToNote(detection.freq);
  const tune = Math.max(0, 1 - Math.abs(cents) / 50);           // perto da nota = bom
  const stable = prevMidi == null ? 0.7 : (Math.abs(midi - prevMidi) <= 1 ? 1 : 0.45);
  const score = Math.round(100 * (0.45 * detection.clarity + 0.35 * tune + 0.20 * stable));
  return { score: Math.max(0, Math.min(100, score)), note: freqToNote(detection.freq).name, cents, midi };
}
function scoreColor(score) { return score >= 85 ? 'cyan' : score >= 55 ? 'green' : 'red'; }
function finalScore(samples) {
  const valid = samples.filter(s => typeof s === 'number');
  if (valid.length < 5) return null;
  const sorted = [...valid].sort((a, b) => a - b);
  const trim = Math.floor(sorted.length * 0.1);
  const core = sorted.slice(trim, sorted.length - trim || undefined);
  return Math.round(core.reduce((a, b) => a + b, 0) / core.length);
}
if (typeof module !== 'undefined') module.exports = { makeCode, makePin, parseYouTubeId, detectPitch, freqToNote, frameScore, scoreColor, finalScore, peerIdFor };

/* ---------- estado ---------- */
let mode = null;              // 'stage' | 'client'
let peer = null, stageConn = null;
let myName = 'Palco';
let room = null;              // estado autoritativo no palco; espelho no cliente
let conns = new Map();        // palco: peerId -> conn
let pin = null, pinHash = null, pinShown = false;
let samples = [];             // amostras da música atual (palco)
let micStream = null, micCtx = null, micTimer = null, prevMidi = null;
let lastMicAt = 0;

function freshRoom(code) {
  return { code, people: [], queue: [], current: null, history: [], mic: null };
}
async function sha(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function msg(el, text, ok) { $(el).innerHTML = text ? `<div class="notice${ok ? ' ok' : ''}">${text}</div>` : ''; }
function show(id) { for (const s of ['home','stage','client']) $(s).classList.toggle('hidden', s !== id); }
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

/* ---------- render ---------- */
function queueHtml(q) {
  return q.map((it, i) => `<li><span class="who">${i + 1}. ${esc(it.by)}</span> — ${esc(it.title)}</li>`).join('');
}
function render() {
  if (!room) return;
  const count = `${room.people.length}/${MAX_PEOPLE} na sala`;
  if (mode === 'stage') {
    $('stage-code').textContent = room.code;
    $('stage-pin').textContent = pinShown && pin ? pin : '••••';
    $('stage-count').textContent = count;
    $('queue').innerHTML = queueHtml(room.queue);
    $('queue-count').textContent = room.queue.length;
    $('queue-empty').style.display = room.queue.length ? 'none' : '';
    $('people').innerHTML = room.people.map(p => `<li>${p.stage ? '🎬' : '🙋'} ${esc(p.name)}</li>`).join('');
    $('history').innerHTML = room.history.slice(-8).reverse().map(h =>
      `<li><span class="who">${esc(h.by)}</span> — ${esc(h.title)}<br><b>${h.score == null ? 'sem nota' : h.score + ' / 100'}</b></li>`).join('') || '<li class="small">Nenhuma nota ainda.</li>';
    $('now-singing').textContent = room.current ? `🎤 ${room.current.by} — ${room.current.title}` : 'Palco livre';
    $('next-up').textContent = room.queue[0] ? `Próximo: ${room.queue[0].by} — ${room.queue[0].title}` : '';
    $('btn-call').disabled = !!room.current || !room.queue.length;
    $('btn-finish').disabled = !room.current;
    $('btn-skip').disabled = !room.current && !room.queue.length;
  } else if (mode === 'client') {
    $('client-code').textContent = room.code;
    $('client-count').textContent = count;
    $('client-now').textContent = room.current ? `🎤 Cantando agora: ${room.current.by} — ${room.current.title}` : 'Palco livre — pede uma música!';
    $('client-next').textContent = room.queue[0] ? `Próximo: ${room.queue[0].by} — ${room.queue[0].title}` : '';
    $('client-queue').innerHTML = queueHtml(room.queue) || '<li class="small">Fila vazia.</li>';
    const myIdx = room.queue.findIndex(it => it.by === myName);
    $('client-turn').textContent = room.current && room.current.by === myName ? '🎤 É a tua vez!'
      : myIdx >= 0 ? `Tua vez: faltam ${myIdx + (room.current ? 1 : 0)}` : 'Você ainda não pediu';
  }
}
function setScore(score, note) {
  const el = $('score'), label = $('score-label');
  if (score == null) { el.textContent = '--'; el.className = 'score cyan-t'; label.textContent = 'contador de afinação'; return; }
  el.textContent = score;
  el.className = 'score ' + ({ cyan: 'cyan-t', green: 'green', red: 'red' })[scoreColor(score)];
  label.textContent = (note ? 'nota ' + note + ' · ' : '') +
    (score >= 85 ? 'excepcional! 💎' : score >= 55 ? 'mandando bem! 💚' : 'desafinou… volta pro tom 🔴');
}
function drawScope(wave, score) {
  const cv = $('scope'), ctx = cv.getContext('2d');
  ctx.clearRect(0, 0, cv.width, cv.height);
  ctx.strokeStyle = '#3b1d6e'; ctx.beginPath(); ctx.moveTo(0, cv.height / 2); ctx.lineTo(cv.width, cv.height / 2); ctx.stroke();
  if (!wave || !wave.length) return;
  ctx.strokeStyle = score == null ? '#a855f7' : ({ cyan: '#22d3ee', green: '#22c55e', red: '#ef4444' })[scoreColor(score)];
  ctx.lineWidth = 3; ctx.shadowColor = ctx.strokeStyle; ctx.shadowBlur = 12;
  ctx.beginPath();
  wave.forEach((v, i) => {
    const x = i / (wave.length - 1) * cv.width, y = cv.height / 2 + v * cv.height * 0.48;
    i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
  });
  ctx.stroke(); ctx.shadowBlur = 0;
}

/* ---------- palco (host) ---------- */
function broadcast() {
  const state = { type: 'state', room, pinHash };
  for (const c of conns.values()) if (c.open) c.send(state);
  render();
}
function upsertPerson(id, name, stage) {
  const p = room.people.find(p => p.id === id);
  if (p) { p.name = name; p.stage = !!stage; }
  else room.people.push({ id, name, stage: !!stage });
}
function startStage(code, roomPin, takeover) {
  mode = 'stage'; pin = roomPin;
  room = freshRoom(code); samples = [];
  peer = new Peer(peerIdFor(code), { debug: 0 });
  peer.on('open', async () => {
    pinHash = await sha(code + ':' + pin);
    upsertPerson(peer.id, 'Palco', true);
    show('stage'); render();
    msg('stage-msg', takeover ? 'Palco retomado nesta tela. 🎬' : `Sala criada! Código <b>${code}</b> e PIN <b>${pin}</b> — guarda o PIN pra retomar o palco em outro aparelho.`, true);
  });
  peer.on('error', err => {
    if (err.type === 'unavailable-id') {
      // Já existe um palco com esse código: tenta assumir com o PIN.
      if (takeover) tryTakeover(code, roomPin);
      else { msg('home-msg', 'Esse código já está em uso — tenta criar de novo.'); cleanup(); show('home'); }
    } else msg(mode === 'stage' ? 'stage-msg' : 'home-msg', 'Erro de conexão (' + err.type + '). Confere a internet e tenta de novo.');
  });
  peer.on('connection', conn => {
    conn.on('open', () => conns.set(conn.peer, conn));
    conn.on('data', data => handleStageData(conn, data));
    conn.on('close', () => {
      conns.delete(conn.peer);
      room.people = room.people.filter(p => p.id !== conn.peer);
      broadcast();
    });
  });
}
async function handleStageData(conn, data) {
  if (!data || !data.type) return;
  if (data.type === 'join') {
    if (room.people.filter(p => !p.stage).length >= MAX_PEOPLE - 1 && !room.people.find(p => p.id === conn.peer)) {
      conn.send({ type: 'full' }); return;
    }
    upsertPerson(conn.peer, String(data.name || 'Convidado').slice(0, 24), false);
    broadcast();
  } else if (data.type === 'request') {
    room.queue.push({ by: data.by, title: data.title, videoId: data.videoId });
    broadcast();
  } else if (data.type === 'mic') {
    lastMicAt = Date.now();
    if (room.current) samples.push(data.score);
    setScore(data.score, data.note); drawScope(data.wave, data.score);
    $('mic-status').textContent = `Microfone: celular de ${data.by} 🎙`;
  } else if (data.type === 'takeover') {
    // Outro aparelho quer virar palco: só com o PIN certo.
    if (data.pinHash && data.pinHash === pinHash) {
      conn.send({ type: 'takeover-ok', room, pinHash });
      msg('stage-msg', 'Outro aparelho assumiu o palco com o PIN. Esta tela saiu de cena.');
      setTimeout(() => { cleanup(); show('home'); }, 800);
    } else conn.send({ type: 'takeover-denied' });
  }
}
function tryTakeover(code, roomPin) {
  // Palco antigo ainda online: pede a vez com o PIN. Se ninguém responder,
  // o palco antigo caiu — assume o ID (a fila volta pelos clientes que reconectarem).
  const tmp = new Peer({ debug: 0 });
  let settled = false;
  tmp.on('open', async () => {
    const conn = tmp.connect(peerIdFor(code), { reliable: true });
    const timer = setTimeout(() => {
      if (settled) return; settled = true;
      tmp.destroy(); startStage(code, roomPin, false);
      msg('stage-msg', 'Palco retomado. Se a galera ainda estiver na sala, ela reconecta sozinha; a fila antiga só volta se alguém ainda estiver conectado.', true);
    }, 4000);
    conn.on('open', async () => conn.send({ type: 'takeover', pinHash: await sha(code + ':' + roomPin) }));
    conn.on('data', data => {
      if (settled) return;
      if (data.type === 'takeover-ok') {
        settled = true; clearTimeout(timer); tmp.destroy();
        setTimeout(() => { // espera o palco antigo liberar o ID
          startStage(code, roomPin, false);
          const iv = setInterval(() => { if (peer && peer.open) { room = data.room; upsertPerson(peer.id, 'Palco', true); broadcast(); clearInterval(iv); } }, 300);
        }, 1200);
      } else if (data.type === 'takeover-denied') {
        settled = true; clearTimeout(timer); tmp.destroy(); cleanup(); show('home');
        msg('home-msg', 'PIN errado pra esse palco. Confere o código e o PIN.');
      }
    });
  });
  tmp.on('error', () => { if (!settled) { settled = true; msg('home-msg', 'Não consegui falar com o palco dessa sala. Confere o código.'); } });
}

/* ---------- cliente ---------- */
function startClient(code, name) {
  mode = 'client'; myName = name;
  room = freshRoom(code);
  peer = new Peer({ debug: 0 });
  peer.on('open', () => connectToStage(code, name));
  peer.on('error', err => msg('client-msg', 'Erro de conexão (' + err.type + ').'));
}
function connectToStage(code, name) {
  stageConn = peer.connect(peerIdFor(code), { reliable: true });
  let opened = false;
  const timer = setTimeout(() => { if (!opened) msg('client-msg', 'O palco não respondeu. Confere o código e se o palco está aberto na TV/PC.'); }, 6000);
  stageConn.on('open', () => {
    opened = true; clearTimeout(timer);
    show('client');
    stageConn.send({ type: 'join', name });
    msg('client-msg', `Você entrou na festa <b>${code}</b>! 🎉`, true);
  });
  stageConn.on('data', data => {
    if (data.type === 'state') { room = data.room; render(); }
    else if (data.type === 'full') msg('client-msg', 'A sala já está cheia (10 pessoas). Espera alguém sair.');
  });
  stageConn.on('close', () => {
    // Palco trocou de aparelho ou caiu: tenta reconectar no mesmo código.
    msg('client-msg', 'O palco caiu ou trocou de aparelho — reconectando…');
    setTimeout(() => { if (mode === 'client') connectToStage(code, name); }, 2500);
  });
}
function sendToStage(data) { if (stageConn && stageConn.open) stageConn.send(data); }

/* ---------- fila / player (palco) ---------- */
function requestSong(song) {
  if (mode === 'stage') { room.queue.push({ by: 'Palco', ...song }); broadcast(); }
  else { sendToStage({ type: 'request', by: myName, ...song }); msg('client-msg', `Pedido enviado: <b>${esc(song.title)}</b> 🎵`, true); }
}
function playCurrent() {
  const box = $('video-box');
  box.querySelectorAll('iframe').forEach(f => f.remove());
  $('video-empty').style.display = room.current ? 'none' : '';
  if (!room.current) return;
  const iframe = document.createElement('iframe');
  iframe.src = `https://www.youtube.com/embed/${room.current.videoId}?autoplay=1&rel=0&enablejsapi=1`;
  iframe.allow = 'autoplay; encrypted-media; fullscreen; picture-in-picture';
  iframe.allowFullscreen = true;
  box.appendChild(iframe);
}
function callNext() {
  if (!room.queue.length || room.current) return;
  room.current = room.queue.shift(); samples = []; prevMidi = null;
  setScore(null); drawScope(null);
  playCurrent(); broadcast();
}
function finishCurrent(withScore) {
  if (!room.current) return;
  const score = withScore ? finalScore(samples) : null;
  room.history.push({ ...room.current, score });
  msg('stage-msg', score == null
    ? `🎤 ${esc(room.current.by)} terminou — sem amostras de microfone, sem nota.`
    : `🏆 ${esc(room.current.by)} tirou <b>${score} / 100</b>!`, true);
  room.current = null; samples = [];
  setScore(score); playCurrent(); broadcast();
}

/* ---------- busca no YouTube ---------- */
async function searchYouTube(query) {
  const q = query + ' karaokê';
  // 1) função serverless (Vercel): /api/search
  try {
    const r = await fetch('/api/search?q=' + encodeURIComponent(q));
    if (r.ok) { const j = await r.json(); if (j.results && j.results.length) return j.results; }
  } catch (e) { /* hospedagem estática sem função: cai pra reserva */ }
  // 2) reserva client-side: instâncias públicas do Invidious (podem falhar)
  for (const host of ['https://inv.nadeko.net', 'https://invidious.nerdvpn.de', 'https://iv.melmac.space']) {
    try {
      const r = await fetch(`${host}/api/v1/search?q=${encodeURIComponent(q)}&type=video`);
      if (!r.ok) continue;
      const j = await r.json();
      const results = j.filter(v => v.videoId).slice(0, 12).map(v => ({
        videoId: v.videoId, title: v.title, channel: v.author || '',
        thumb: `https://i.ytimg.com/vi/${v.videoId}/mqdefault.jpg`
      }));
      if (results.length) return results;
    } catch (e) { /* tenta a próxima */ }
  }
  return null;
}
async function doSearch(which) {
  const input = $(which + '-q'), box = $(which + '-results');
  const query = input.value.trim(); if (!query) return;
  box.innerHTML = '<p class="small">Buscando no YouTube…</p>';
  const results = await searchYouTube(query);
  if (!results) {
    box.innerHTML = `<div class="notice">A busca não respondeu agora. <a target="_blank" rel="noopener" href="https://www.youtube.com/results?search_query=${encodeURIComponent(query + ' karaokê')}">Abrir a busca no YouTube</a>, copiar o link do vídeo e colar aqui embaixo resolve.</div>`;
    return;
  }
  box.innerHTML = '';
  for (const r of results) {
    const b = document.createElement('button');
    b.className = 'result';
    b.innerHTML = `<img src="${esc(r.thumb)}" alt=""><span>${esc(r.title)}<small>${esc(r.channel || '')}</small></span>`;
    b.onclick = () => { requestSong({ title: r.title, videoId: r.videoId }); box.innerHTML = ''; input.value = ''; };
    box.appendChild(b);
  }
}
async function doLink(which) {
  const input = $(which + '-link');
  const videoId = parseYouTubeId(input.value);
  if (!videoId) { alert('Esse link não parece ser de um vídeo do YouTube.'); return; }
  let title = 'Vídeo do YouTube';
  try {
    const r = await fetch('https://www.youtube.com/oembed?url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + videoId) + '&format=json');
    if (r.ok) title = (await r.json()).title || title;
  } catch (e) { /* título genérico */ }
  requestSong({ title, videoId }); input.value = '';
}

/* ---------- microfone (palco ou celular) ---------- */
async function toggleMic(statusEl, onFrame) {
  if (micStream) { stopMic(); $(statusEl).textContent = 'Microfone desligado.'; return false; }
  try {
    micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false } });
  } catch (e) {
    $(statusEl).textContent = 'O navegador barrou o microfone. Libera no cadeado/ícone ao lado do endereço e tenta de novo — a página precisa estar em HTTPS (ou localhost).';
    return false;
  }
  micCtx = new (window.AudioContext || window.webkitAudioContext)();
  await micCtx.resume();
  const src = micCtx.createMediaStreamSource(micStream);
  const analyser = micCtx.createAnalyser(); analyser.fftSize = 2048;
  src.connect(analyser);
  const buf = new Float32Array(analyser.fftSize);
  $(statusEl).textContent = 'Microfone ligado 🎙 — canta!';
  micTimer = setInterval(() => {
    analyser.getFloatTimeDomainData(buf);
    const det = detectPitch(buf, micCtx.sampleRate);
    const wave = [];
    for (let i = 0; i < 64; i++) wave.push(Math.max(-1, Math.min(1, buf[Math.floor(i * buf.length / 64)] * 3)));
    if (!det) { onFrame(null, wave); return; }
    const f = frameScore(det, prevMidi); prevMidi = f.midi;
    onFrame(f, wave);
  }, 120);
  return true;
}
function stopMic() {
  if (micTimer) clearInterval(micTimer);
  if (micStream) micStream.getTracks().forEach(t => t.stop());
  if (micCtx) micCtx.close();
  micStream = micCtx = micTimer = null; prevMidi = null;
}

/* ---------- limpeza / navegação ---------- */
function cleanup() {
  stopMic();
  for (const c of conns.values()) try { c.close(); } catch (e) {}
  conns.clear();
  if (stageConn) try { stageConn.close(); } catch (e) {}
  if (peer) peer.destroy();
  peer = stageConn = room = pin = pinHash = null; mode = null; samples = [];
}

if (typeof document !== 'undefined') {
  $('btn-create').onclick = () => { cleanup(); startStage(makeCode(), makePin(), false); };
  $('btn-stage').onclick = () => {
    const code = $('in-stage-code').value.trim().toUpperCase(), p = $('in-stage-pin').value.trim();
    if (code.length < 4 || p.length < 4) { msg('home-msg', 'Põe o código da sala e o PIN de 4 números.'); return; }
    cleanup(); startStage(code, p, true);
  };
  $('btn-join').onclick = () => {
    const code = $('in-code').value.trim().toUpperCase();
    const name = $('in-name').value.trim() || 'Convidado';
    if (code.length < 4) { msg('home-msg', 'Põe o código da sala que tá na tela do palco.'); return; }
    cleanup(); startClient(code, name);
  };
  $('btn-pin').onclick = () => { pinShown = !pinShown; render(); };
  $('btn-full').onclick = () => document.documentElement.requestFullscreen && document.documentElement.requestFullscreen();
  $('btn-leave-stage').onclick = () => { cleanup(); show('home'); };
  $('btn-leave-client').onclick = () => { cleanup(); show('home'); };
  $('btn-call').onclick = callNext;
  $('btn-finish').onclick = () => finishCurrent(true);
  $('btn-skip').onclick = () => { if (room.current) finishCurrent(false); else if (room.queue.length) { room.queue.shift(); broadcast(); } };
  document.querySelectorAll('[data-search]').forEach(b => b.onclick = () => doSearch(b.dataset.search));
  document.querySelectorAll('[data-link]').forEach(b => b.onclick = () => doLink(b.dataset.link));
  for (const which of ['stage', 'client']) $(which + '-q').addEventListener('keydown', e => { if (e.key === 'Enter') doSearch(which); });

  $('btn-stage-mic').onclick = async e => {
    const on = await toggleMic('mic-status', (f, wave) => {
      if (!f) return;
      lastMicAt = Date.now();
      if (room && room.current) samples.push(f.score);
      setScore(f.score, f.note); drawScope(wave, f.score);
    });
    e.target.textContent = on ? '🎙 Desligar microfone do palco' : '🎙 Ligar microfone do palco';
  };
  $('btn-phone-mic').onclick = async e => {
    const on = await toggleMic('phone-mic-status', (f, wave) => {
      if (!f) return;
      const el = $('client-score');
      el.textContent = f.score;
      el.className = 'score ' + ({ cyan: 'cyan-t', green: 'green', red: 'red' })[scoreColor(f.score)];
      sendToStage({ type: 'mic', by: myName, score: f.score, note: f.note, wave });
    });
    e.target.textContent = on ? '🎙 Desligar microfone do celular' : '🎙 Usar meu celular como microfone';
  };
  drawScope(null);
}
