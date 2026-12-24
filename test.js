'use strict';
const assert = require('assert');
const { makeCode, makePin, parseYouTubeId, detectPitch, createPitchTracker, freqToNote, frameScore, scoreColor, scoreVerdict, finalVerdict, parseYouTubePlayerMessage, finalScore, peerIdFor, upsertIdentity, markOffline, purgeGhosts, parsePipedResults, parseInvidiousResults, invidiousHostsFromDiscovery } = require('./app.js');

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


// detector v2: janela maior, harmônico forte (anti-oitava), ruído, vibrato, DC
function toneN(freq, n, sr = 48000, harmonics = [0.5, 0.25, 0.1], dc = 0) {
  const buf = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    buf[i] = dc + harmonics.reduce((acc, amp, h) => acc + amp * Math.sin(2 * Math.PI * freq * (h + 1) * t), 0);
  }
  return buf;
}
const centsOff = (det, f) => Math.abs(1200 * Math.log2(det.freq / f));
// grave com janela de 4096 (a que o microfone usa agora)
for (const f of [82.41, 110, 164.81]) {
  const det = detectPitch(toneN(f, 4096), 48000);
  assert.ok(det && centsOff(det, f) < 10, `grave ${f}Hz impreciso: ${det && det.freq}`);
}
// 2º harmônico mais forte que a fundamental: não pode dobrar a oitava
{
  const det = detectPitch(toneN(220, 4096, 48000, [0.18, 0.55, 0.3, 0.12]), 48000);
  assert.ok(det && centsOff(det, 220) < 20, 'harmônico forte dobrou a oitava: ' + (det && det.freq));
}
// nível DC (microfone barato) não pode quebrar a detecção
{
  const det = detectPitch(toneN(330, 4096, 48000, [0.4, 0.2], 0.35), 48000);
  assert.ok(det && centsOff(det, 330) < 15, 'DC quebrou a detecção: ' + (det && det.freq));
}
// ruído leve por cima da voz
{
  let seed = 42; const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648 - 0.5;
  const buf = toneN(262, 4096);
  for (let i = 0; i < buf.length; i++) buf[i] += rand() * 0.08;
  const det = detectPitch(buf, 48000);
  assert.ok(det && centsOff(det, 262) < 25, 'ruído leve quebrou a detecção: ' + (det && det.freq));
}
// vibrato ±40 cents a 5,5Hz: a mediana do tracker fica perto da nota central
{
  const sr = 48000, tracker = createPitchTracker(3);
  let phase = 0, last = null;
  for (let frame = 0; frame < 12; frame++) {
    const buf = new Float32Array(4096);
    for (let i = 0; i < buf.length; i++) {
      const t = (frame * buf.length + i) / sr;
      const f = 440 * Math.pow(2, (40 * Math.sin(2 * Math.PI * 5.5 * t)) / 1200);
      phase += 2 * Math.PI * f / sr;
      buf[i] = 0.5 * Math.sin(phase) + 0.2 * Math.sin(2 * phase);
    }
    const det = tracker.push(detectPitch(buf, sr));
    if (det) last = det;
  }
  assert.ok(last && centsOff(last, 440) < 45, 'vibrato fugiu da nota: ' + (last && last.freq));
}
// tracker mata salto isolado de oitava, mas acompanha troca de nota persistente
{
  const tracker = createPitchTracker(3);
  tracker.push({ freq: 440, clarity: 0.9 }); tracker.push({ freq: 440, clarity: 0.9 });
  const glitch = tracker.push({ freq: 880, clarity: 0.9 });
  assert.ok(centsOff(glitch, 440) < 10, 'salto isolado de oitava vazou: ' + glitch.freq);
  tracker.push({ freq: 523.25, clarity: 0.9 });
  const moved = tracker.push({ freq: 523.25, clarity: 0.9 });
  assert.ok(centsOff(moved, 523.25) < 10, 'troca de nota não acompanhou: ' + moved.freq);
  assert.strictEqual(tracker.push(null), null, 'silêncio limpa o tracker');
}
// só ruído, sem voz: rejeita
{
  let seed = 7; const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648 - 0.5;
  const buf = new Float32Array(4096);
  for (let i = 0; i < buf.length; i++) buf[i] = rand() * 0.3;
  assert.strictEqual(detectPitch(buf, 48000), null, 'ruído puro tem que ser rejeitado');
}

// nota e pontuação
assert.strictEqual(freqToNote(440).name, 'Lá');
assert.strictEqual(freqToNote(261.63).name, 'Dó');
const good = frameScore(detectPitch(tone(440), 48000), 69);
const off = frameScore({ freq: 440 * Math.pow(2, 45 / 1200), clarity: 0.6, rms: 0.3 }, 69);
assert.ok(good.score > off.score, 'nota no tom pontua mais que fora do tom');
// quatro cores: vermelho péssimo <40, amarelo regular 40-64,
// verde bom 65-84, ciano excelente >=85 (fronteiras incluídas)
assert.strictEqual(scoreColor(0), 'red');
assert.strictEqual(scoreColor(39), 'red');
assert.strictEqual(scoreColor(40), 'yellow');
assert.strictEqual(scoreColor(64), 'yellow');
assert.strictEqual(scoreColor(65), 'green');
assert.strictEqual(scoreColor(84), 'green');
assert.strictEqual(scoreColor(85), 'cyan');
assert.strictEqual(scoreColor(100), 'cyan');
assert.ok(scoreVerdict(30).includes('péssimo'));
assert.ok(scoreVerdict(50).includes('regular'));
assert.ok(scoreVerdict(70).includes('bom'));
assert.ok(scoreVerdict(90).includes('excelente'));
// fim natural comemora; Encerrar antes da hora zoa a desistência
assert.ok(!finalVerdict(90, false).includes('desistiu'), 'fim natural não é desistência');
assert.ok(finalVerdict(90, true).includes('aah, você desistiu'), 'encerrar manual mostra a desistência');
assert.ok(finalVerdict(50, true).includes('regular'), 'desistência mantém a cor/veredito da nota');
// eventos do player do YouTube: 0 = vídeo acabou (encerra e dá a nota)
assert.strictEqual(parseYouTubePlayerMessage(JSON.stringify({ event: 'onStateChange', info: 0 })), 0);
assert.strictEqual(parseYouTubePlayerMessage({ event: 'onStateChange', info: 1 }), 1);
assert.strictEqual(parseYouTubePlayerMessage({ event: 'infoDelivery', info: { playerState: 0 } }), 0);
assert.strictEqual(parseYouTubePlayerMessage({ event: 'infoDelivery', info: { playerState: 2 } }), 2);
assert.strictEqual(parseYouTubePlayerMessage('não é json'), null);
assert.strictEqual(parseYouTubePlayerMessage({ event: 'onReady' }), null);
assert.strictEqual(parseYouTubePlayerMessage(null), null);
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

console.log('Todos os testes passaram ✔ (código/PIN, links, detector preciso + tracker, quatro cores, fim do vídeo/desistência, identidade/reconexão e busca)');
