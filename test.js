'use strict';
const assert = require('assert');
const { makeCode, makePin, parseYouTubeId, detectPitch, freqToNote, frameScore, scoreColor, finalScore, peerIdFor, upsertIdentity, markOffline, purgeGhosts, parsePipedResults, parseInvidiousResults, invidiousHostsFromDiscovery } = require('./app.js');

// código e PIN
assert.strictEqual(makeCode(() => 0).length, 4);
assert.strictEqual(makePin(() => 0.5), '5000');
assert.strictEqual(peerIdFor('NEON'), 'karaoke-palco-sala-neon');

// links do YouTube
assert.strictEqual(parseYouTubeId('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
assert.strictEqual(parseYouTubeId('https://youtu.be/dQw4w9WgXcQ?t=3'), 'dQw4w9WgXcQ');
assert.strictEqual(parseYouTubeId('https://www.youtube.com/shorts/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
assert.strictEqual(parseYouTubeId('não é link'), null);

// detector de altura com tons sintéticos (com harmônicos, tipo voz)
function tone(freq, sr = 48000, n = 2048) {
  const buf = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    buf[i] = 0.5 * Math.sin(2 * Math.PI * freq * t) + 0.25 * Math.sin(4 * Math.PI * freq * t) + 0.1 * Math.sin(6 * Math.PI * freq * t);
  }
  return buf;
}
for (const f of [130.81, 196, 261.63, 329.63, 440, 523.25, 659.25]) {
  const det = detectPitch(tone(f), 48000);
  assert.ok(det, 'sem detecção em ' + f);
  const cents = Math.abs(1200 * Math.log2(det.freq / f));
  assert.ok(cents < 15, `erro de ${cents.toFixed(1)} cents em ${f}Hz`);
}
assert.strictEqual(detectPitch(new Float32Array(2048), 48000), null, 'silêncio tem que ser rejeitado');

// nota e pontuação
assert.strictEqual(freqToNote(440).name, 'Lá');
assert.strictEqual(freqToNote(261.63).name, 'Dó');
const good = frameScore(detectPitch(tone(440), 48000), 69);
const off = frameScore({ freq: 440 * Math.pow(2, 45 / 1200), clarity: 0.6, rms: 0.3 }, 69);
assert.ok(good.score > off.score, 'nota no tom pontua mais que fora do tom');
assert.strictEqual(scoreColor(90), 'cyan');
assert.strictEqual(scoreColor(70), 'green');
assert.strictEqual(scoreColor(30), 'red');
assert.strictEqual(finalScore([90, 92, 88, 91, 89, 90]), 90);
assert.strictEqual(finalScore([90, 92]), null, 'poucas amostras = sem nota');

// identidade / reconexão sem duplicar
const room = { people: [], queue: [{ by: 'Lukas', byId: 'u-1', title: 'Evidências', videoId: 'x' }] };
let r = upsertIdentity(room, { id: 'peer-a', clientId: 'u-1', name: 'Lukas', stage: false });
assert.strictEqual(r.isNew, true);
markOffline(room, 'peer-a', 1000);
assert.strictEqual(room.people[0].connected, false, 'saiu sem querer = reconectando, não apagado');
r = upsertIdentity(room, { id: 'peer-b', clientId: 'u-1', name: 'Lukas', stage: false });
assert.strictEqual(r.isNew, false);
assert.strictEqual(r.replacedConnId, 'peer-a', 'conexão antiga é substituída');
assert.strictEqual(room.people.length, 1, 'voltou sem duplicar');
assert.strictEqual(room.people[0].connected, true);
assert.strictEqual(room.queue[0].byId, 'u-1', 'pedido preservado pra mesma pessoa');
upsertIdentity(room, { id: 'peer-c', clientId: 'u-2', name: 'Ana', stage: false });
markOffline(room, 'peer-c', 1000);
assert.strictEqual(purgeGhosts(room, 1000 + 121000), 1, 'fantasma expira depois da graça');
assert.strictEqual(room.people.length, 1);
// palco retomado substitui o palco antigo, não duplica
upsertIdentity(room, { id: 'stage-1', clientId: 'stage:NEON', name: 'Palco', stage: true });
upsertIdentity(room, { id: 'stage-2', clientId: 'stage:NEON', name: 'Palco', stage: true });
assert.strictEqual(room.people.filter(p => p.stage).length, 1);

// busca: formatos Piped / Invidious / descoberta de instâncias
const piped = parsePipedResults({ items: [
  { url: '/watch?v=dQw4w9WgXcQ', title: 'Evidências karaokê', uploaderName: 'Canal', thumbnail: 't.jpg' },
  { url: '/watch?v=dQw4w9WgXcQ', title: 'duplicado' },
  { url: '/channel/UC123', title: 'canal, não vídeo' }
]});
assert.strictEqual(piped.length, 1);
assert.strictEqual(piped[0].videoId, 'dQw4w9WgXcQ');
assert.strictEqual(piped[0].channel, 'Canal');
const inv = parseInvidiousResults([{ type: 'video', videoId: 'dQw4w9WgXcQ', title: 'X', author: 'Y' }, { type: 'channel', authorId: 'UC1' }]);
assert.strictEqual(inv.length, 1);
assert.strictEqual(inv[0].thumb, 'https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg');
const hosts = invidiousHostsFromDiscovery([
  ['a', { api: true, cors: true, type: 'https', uri: 'https://a.example/', monitor: { down: false } }],
  ['b', { api: false, cors: false, type: 'https', uri: 'https://b.example' }],
  ['c', { api: true, cors: true, type: 'onion', uri: 'http://c.onion' }],
  ['d', { api: true, cors: true, type: 'https', uri: 'https://d.example', monitor: { down: true } }]
]);
assert.deepStrictEqual(hosts, ['https://a.example'], 'só instância https com API+CORS e no ar');

console.log('Todos os testes passaram ✔ (código/PIN, links, detector, pontuação, identidade/reconexão e busca)');
