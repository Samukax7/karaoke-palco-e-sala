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
/* Identidade/reconexão: a pessoa é o clientId persistente, não a conexão.
   Voltar com o mesmo clientId substitui a conexão antiga sem duplicar. */
function upsertIdentity(room, person) {
  const key = person.clientId || person.id;
  const idx = room.people.findIndex(x => (x.clientId || x.id) === key || (person.stage && x.stage));
  const entry = { ...person, clientId: key, connected: person.connected !== false, lastSeen: person.lastSeen ?? Date.now() };
  if (idx >= 0) { const old = room.people[idx]; room.people[idx] = { ...old, ...entry }; return { person: room.people[idx], replacedConnId: old.id !== entry.id ? old.id : null, isNew: false }; }
  room.people.push(entry); return { person: entry, replacedConnId: null, isNew: true };
}
function markOffline(room, connId, now = Date.now()) {
  const person = room.people.find(x => x.id === connId && !x.stage);
  if (person) { person.connected = false; person.lastSeen = now; }
  return person || null;
}
function purgeGhosts(room, now = Date.now(), graceMs = 120000) {
  const before = room.people.length;
  room.people = room.people.filter(x => x.stage || x.connected !== false || now - (x.lastSeen || 0) < graceMs);
  return before - room.people.length;
}
/* Busca: normalização dos formatos Piped/Invidious/serverless. */
function normalizeSearchResults(items, source) {
  const out = [], seen = new Set();
  for (const v of items || []) {
    let videoId = v.videoId || null;
    if (!videoId && v.url) videoId = parseYouTubeId('https://www.youtube.com' + (String(v.url).startsWith('/') ? v.url : '/' + v.url));
    if (!videoId || seen.has(videoId)) continue;
    seen.add(videoId);
    out.push({ videoId, title: v.title || 'Vídeo', channel: v.channel || v.author || v.uploaderName || '',
      thumb: v.thumb || v.thumbnail || ('https://i.ytimg.com/vi/' + videoId + '/mqdefault.jpg'), source });
    if (out.length >= 12) break;
  }
  return out;
}
function parsePipedResults(json) { return normalizeSearchResults(json && json.items, 'piped'); }
function parseInvidiousResults(json) { return normalizeSearchResults(Array.isArray(json) ? json.filter(v => v.type === 'video' || v.videoId) : [], 'invidious'); }
function invidiousHostsFromDiscovery(json) {
  if (!Array.isArray(json)) return [];
  return json.filter(([, info]) => info && info.api && info.cors && info.type === 'https' && info.uri && !(info.monitor && info.monitor.down))
    .map(([, info]) => String(info.uri).replace(/\/$/, ''));
}
if (typeof module !== 'undefined') module.exports = { makeCode, makePin, parseYouTubeId, detectPitch, freqToNote, frameScore, scoreColor, finalScore, peerIdFor, upsertIdentity, markOffline, purgeGhosts, normalizeSearchResults, parsePipedResults, parseInvidiousResults, invidiousHostsFromDiscovery };

/* ---------- estado ---------- */
let mode = null;              // 'stage' | 'client'
let peer = null, stageConn = null;
let myName = 'Palco';
let myId = null;               // identidade persistente deste navegador
let sweepTimer = null, pingTimer = null;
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
const LS_IDENTITY = 'karaoke.identity.v1', LS_SESSION = 'karaoke.session.v1', LS_SEARCH_SRC = 'karaoke.searchSource.v1';
function loadIdentity() {
  try {
    const saved = JSON.parse(localStorage.getItem(LS_IDENTITY) || 'null');
    if (saved && saved.id) return saved;
  } catch (e) {}
  const id = (crypto.randomUUID ? crypto.randomUUID() : 'u-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10));
  const identity = { id, name: '' };
  try { localStorage.setItem(LS_IDENTITY, JSON.stringify(identity)); } catch (e) {}
  return identity;
}
function saveIdentityName(name) {
  const identity = loadIdentity(); identity.name = name;
  try { localStorage.setItem(LS_IDENTITY, JSON.stringify(identity)); } catch (e) {}
  return identity;
}
function saveSession(session) { try { localStorage.setItem(LS_SESSION, JSON.stringify({ ...session, savedAt: Date.now() })); } catch (e) {} }
function loadSession() { try { return JSON.parse(localStorage.getItem(LS_SESSION) || 'null'); } catch (e) { return null; } }
function clearSession() { try { localStorage.removeItem(LS_SESSION); } catch (e) {} }
function msg(el, text, ok) { $(el).innerHTML = text ? `<div class="notice${ok ? ' ok' : ''}">${text}</div>` : ''; }
function show(id) { for (const s of ['home','stage','client']) $(s).classList.toggle('hidden', s !== id); document.body.classList.toggle('stage-mode', id === 'stage'); if (id === 'home') renderResume(); }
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
    $('people').innerHTML = room.people.map(p => `<li>${p.stage ? '🎬' : '🙋'} ${esc(p.name)}${p.connected === false ? ' <span class="small">(reconectando…)</span>' : ''}</li>`).join('');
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
    const myIdx = room.queue.findIndex(it => it.byId ? it.byId === myId : it.by === myName);
    $('client-turn').textContent = room.current && (room.current.byId ? room.current.byId === myId : room.current.by === myName) ? '🎤 É a tua vez!'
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
function upsertPerson(id, name, stage, clientId) {
  const result = upsertIdentity(room, { id, name, stage: !!stage, clientId: clientId || (stage ? 'stage:' + room.code : id) });
  if (result.replacedConnId && conns.has(result.replacedConnId)) {
    const old = conns.get(result.replacedConnId); conns.delete(result.replacedConnId);
    try { old.close(); } catch (e) {}
  }
  return result;
}
function startStage(code, roomPin, takeover) {
  mode = 'stage'; pin = roomPin;
  room = freshRoom(code); samples = [];
  peer = new Peer(peerIdFor(code), { debug: 0 });
  peer.on('open', async () => {
    pinHash = await sha(code + ':' + pin);
    upsertPerson(peer.id, 'Palco', true);
    saveSession({ mode: 'stage', code, pin });
    if (sweepTimer) clearInterval(sweepTimer);
    sweepTimer = setInterval(() => { if (mode === 'stage' && room && purgeGhosts(room)) broadcast(); }, 15000);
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
      if (conns.get(conn.peer) === conn) conns.delete(conn.peer);
      // Não apaga a pessoa: ela fica "reconectando" por até 2 min e, ao voltar
      // com a mesma identidade, retoma o lugar e os pedidos sem duplicar.
      if (room) { markOffline(room, conn.peer); broadcast(); }
    });
  });
}
async function handleStageData(conn, data) {
  if (!data || !data.type) return;
  if (data.type === 'join') {
    const clientId = String(data.clientId || conn.peer).slice(0, 80);
    const known = room.people.some(p => (p.clientId || p.id) === clientId);
    if (!known && room.people.filter(p => !p.stage).length >= MAX_PEOPLE - 1) {
      conn.send({ type: 'full' }); return;
    }
    const { isNew } = upsertPerson(conn.peer, String(data.name || 'Convidado').slice(0, 24), false, clientId);
    conn.send({ type: 'joined', clientId, returning: !isNew });
    broadcast();
  } else if (data.type === 'ping') {
    const person = room.people.find(p => p.id === conn.peer);
    if (person) { person.connected = true; person.lastSeen = Date.now(); }
  } else if (data.type === 'request') {
    const person = room.people.find(p => p.id === conn.peer);
    room.queue.push({ by: person ? person.name : String(data.by || 'Convidado').slice(0, 24),
      byId: person ? (person.clientId || person.id) : data.byId, title: data.title, videoId: data.videoId });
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
  myId = saveIdentityName(name).id;
  saveSession({ mode: 'client', code, name });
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
    stageConn.send({ type: 'join', name, clientId: myId });
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = setInterval(() => sendToStage({ type: 'ping', clientId: myId }), 10000);
    msg('client-msg', `Você entrou na festa <b>${code}</b>! 🎉`, true);
  });
  stageConn.on('data', data => {
    if (data.type === 'state') { room = data.room; render(); }
    else if (data.type === 'joined') msg('client-msg', data.returning ? 'Você voltou pra festa — mesmo lugar, sem duplicar. 🎉' : `Você entrou na festa <b>${code}</b>! 🎉`, true);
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
  if (mode === 'stage') { room.queue.push({ by: 'Palco', byId: 'stage:' + room.code, ...song }); broadcast(); }
  else { sendToStage({ type: 'request', by: myName, byId: myId, ...song }); msg('client-msg', `Pedido enviado: <b>${esc(song.title)}</b> 🎵`, true); }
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

/* ---------- busca no YouTube (sem precisar caçar link) ----------
   Caminho principal é buscar aqui dentro. Sem chave de API e sem backend
   (GitHub Pages), a busca corre em paralelo por instâncias públicas do
   Piped e do Invidious (descobertas ao vivo, só as com API+CORS), com
   timeout curto em cada tentativa; a primeira que responder vence e fica
   lembrada pra próxima busca. Na Vercel, a função /api/search entra na
   corrida também. Colar link é só a alternativa discreta. */
const PIPED_HOSTS = [
  'https://pipedapi.kavin.rocks', 'https://pipedapi.leptons.xyz',
  'https://pipedapi-libre.kavin.rocks', 'https://piped-api.privacy.com.de',
  'https://api.piped.yt', 'https://pipedapi.adminforge.de',
  'https://pipedapi.drgns.space', 'https://api.piped.private.coffee',
  'https://pipedapi.darkness.services', 'https://pipedapi.orangenet.cc'
];
const INVIDIOUS_STATIC = ['https://yt.chocolatemoo53.com'];
function fetchTimeout(url, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { signal: ctrl.signal }).finally(() => clearTimeout(timer));
}
async function searchViaPiped(host, q) {
  const r = await fetchTimeout(`${host}/search?q=${encodeURIComponent(q)}&filter=videos`, 6000);
  if (!r.ok) throw new Error(host + ' ' + r.status);
  const results = parsePipedResults(await r.json());
  if (!results.length) throw new Error(host + ' vazio');
  return { results, source: host };
}
async function searchViaInvidious(host, q) {
  const r = await fetchTimeout(`${host}/api/v1/search?q=${encodeURIComponent(q)}&type=video`, 6000);
  if (!r.ok) throw new Error(host + ' ' + r.status);
  const results = parseInvidiousResults(await r.json());
  if (!results.length) throw new Error(host + ' vazio');
  return { results, source: host };
}
async function searchViaServerless(q) {
  // Só onde a função existe: no GitHub Pages ela não roda, nem tenta.
  if (/\.github\.io$/.test(location.hostname)) throw new Error('sem função no Pages');
  const r = await fetchTimeout('/api/search?q=' + encodeURIComponent(q), 6000);
  if (!r.ok) throw new Error('api/search ' + r.status);
  const results = normalizeSearchResults((await r.json()).results, 'serverless');
  if (!results.length) throw new Error('api/search vazio');
  return { results, source: '/api/search' };
}
let invidiousHostsCache = null;
async function discoverInvidiousHosts() {
  if (invidiousHostsCache) return invidiousHostsCache;
  try {
    const r = await fetchTimeout('https://api.invidious.io/instances.json?sort_by=health', 5000);
    if (r.ok) invidiousHostsCache = invidiousHostsFromDiscovery(await r.json());
  } catch (e) { /* usa a lista fixa */ }
  if (!invidiousHostsCache || !invidiousHostsCache.length) invidiousHostsCache = INVIDIOUS_STATIC;
  return invidiousHostsCache;
}
async function raceSearch(attempts) {
  // Primeira resposta boa vence; as outras são abandonadas.
  return Promise.any(attempts);
}
async function searchYouTube(query) {
  const q = query + ' karaokê';
  const remembered = (() => { try { return localStorage.getItem(LS_SEARCH_SRC); } catch (e) { return null; } })();
  const invidious = await discoverInvidiousHosts();
  const attemptsFor = hosts => hosts.map(h => PIPED_HOSTS.includes(h) ? searchViaPiped(h, q) : searchViaInvidious(h, q));
  const rounds = [];
  if (remembered && remembered !== '/api/search') rounds.push(attemptsFor([remembered]));
  rounds.push([searchViaServerless(q),
    ...attemptsFor(PIPED_HOSTS.slice(0, 5)),
    ...attemptsFor(invidious.slice(0, 3))]);
  rounds.push(attemptsFor([...PIPED_HOSTS.slice(5), ...invidious.slice(3)]));
  for (const round of rounds) {
    if (!round.length) continue;
    try {
      const { results, source } = await raceSearch(round);
      try { localStorage.setItem(LS_SEARCH_SRC, source); } catch (e) {}
      return results;
    } catch (e) { /* próxima rodada */ }
  }
  return null;
}
async function doSearch(which) {
  const input = $(which + '-q'), box = $(which + '-results');
  const query = input.value.trim(); if (!query) return;
  box.innerHTML = '<p class="small">Buscando no YouTube…</p>';
  const results = await searchYouTube(query);
  if (!results) {
    box.innerHTML = `<div class="notice">A busca não respondeu agora — toca em Buscar de novo daqui a pouquinho. Se continuar, <a target="_blank" rel="noopener" href="https://www.youtube.com/results?search_query=${encodeURIComponent(query + ' karaokê')}">abre a busca no YouTube</a> e cola o link na opção aqui embaixo.</div>`;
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
  if (sweepTimer) clearInterval(sweepTimer);
  if (pingTimer) clearInterval(pingTimer);
  sweepTimer = pingTimer = null;
  for (const c of conns.values()) try { c.close(); } catch (e) {}
  conns.clear();
  if (stageConn) try { stageConn.close(); } catch (e) {}
  if (peer) peer.destroy();
  peer = stageConn = room = pin = pinHash = null; mode = null; samples = [];
}

function renderResume() {
  const box = $('resume-box'); if (!box) return;
  const session = loadSession();
  const identity = loadIdentity();
  if (identity.name && !$('in-name').value) $('in-name').value = identity.name;
  if (!session || !session.code) { box.innerHTML = ''; return; }
  const label = session.mode === 'stage'
    ? `🎬 Voltar pro palco da sala <b>${esc(session.code)}</b>`
    : `🙋 Voltar pra festa <b>${esc(session.code)}</b> como <b>${esc(session.name || identity.name || 'Convidado')}</b>`;
  box.innerHTML = `<div class="notice ok">${label} — mesmo lugar, sem duplicar.
    <p class="row"><button id="btn-resume">Voltar pra sala</button>
    <button class="secondary" id="btn-forget">Esquecer esta sala</button></p></div>`;
  $('btn-resume').onclick = () => {
    cleanup();
    if (session.mode === 'stage') startStage(session.code, session.pin, true);
    else startClient(session.code, session.name || identity.name || 'Convidado');
  };
  $('btn-forget').onclick = () => { clearSession(); renderResume(); };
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
  $('btn-leave-stage').onclick = () => { clearSession(); cleanup(); show('home'); };
  $('btn-leave-client').onclick = () => { clearSession(); cleanup(); show('home'); };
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
      sendToStage({ type: 'mic', by: myName, byId: myId, score: f.score, note: f.note, wave });
    });
    e.target.textContent = on ? '🎙 Desligar microfone do celular' : '🎙 Usar meu celular como microfone';
  };
  const drawer = $('stage-drawer');
  const setDrawer = open => {
    drawer.classList.toggle('open', open);
    drawer.setAttribute('aria-hidden', String(!open));
    drawer.inert = !open;
    $('btn-drawer-search').setAttribute('aria-expanded', String(open && drawer.dataset.target === 'drawer-search'));
    $('btn-drawer-queue').setAttribute('aria-expanded', String(open && drawer.dataset.target === 'drawer-queue'));
  };
  const toggleDrawer = targetId => {
    const opening = !drawer.classList.contains('open') || drawer.dataset.target !== targetId;
    drawer.dataset.target = targetId;
    setDrawer(opening);
    if (opening) $(targetId).scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  $('btn-drawer-search').onclick = () => toggleDrawer('drawer-search');
  $('btn-drawer-queue').onclick = () => toggleDrawer('drawer-queue');
  $('btn-drawer-close').onclick = () => setDrawer(false);
  renderResume();
  drawScope(null);
}
