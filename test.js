'use strict';
const assert = require('assert');
const { makeCode, makePin, parseYouTubeId, detectPitch, freqToNote, frameScore, scoreColor, finalScore, peerIdFor } = require('./app.js');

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

console.log('Todos os testes passaram ✔ (código/PIN, links, detector de altura, pontuação e cores)');
