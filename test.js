'use strict';
const assert = require('assert');
const { makeCode, makePin, parseYouTubeId, detectPitch, createPitchTracker, freqToNote, frameScore, arrangementFit, calibratedQuality, createComboTracker, createSongScorer, presenceRatioFromIntervals, rockMeterAngle, rockMeterZone, createRockMeter, updateRanking, rankingList, championMult, scoreColor, scoreVerdict, finalVerdict, parseYouTubePlayerMessage, parseYouTubePlayerInfo, finalScore, peerIdFor, upsertIdentity, markOffline, purgeGhosts, parsePipedResults, parseInvidiousResults, invidiousHostsFromDiscovery, detectLiteMode, liteProfile, trimRoom, MAX_HISTORY, cleanText, isValidClientId, validateJoin, validateSongRequest, validateMicFrame, createRateLimiter, createAttemptLimiter, makeNonce, takeoverProof, verifyTakeoverProof, publicRoom, buildStateMessage, sanitizePublicRoom, sanitizeTransferredRoom, buildTakeoverOkMessage, qrMatrix, joinUrlFor, parseSalaParam } = require('./app.js');

// código e PIN
assert.strictEqual(makeCode(() => 0).length, 4);
assert.strictEqual(makePin(() => 0.5), '5000');
assert.strictEqual(peerIdFor('NEON'), 'karaoke-palco-sala-neon');

// QR da sala: URL só com o código (PIN nunca), leitura do parâmetro e matriz
assert.strictEqual(joinUrlFor('https://samukax7.github.io/karaoke-palco-e-sala/', 'ztkv'),
  'https://samukax7.github.io/karaoke-palco-e-sala/?sala=ZTKV');
assert.strictEqual(joinUrlFor('https://exemplo.com/app/?sala=VELHA#x', 'neon'),
  'https://exemplo.com/app/?sala=NEON', 'base limpa de query/hash antigos');
assert.ok(!joinUrlFor('https://exemplo.com/', 'NEON').includes('pin'), 'PIN fora da URL do QR');
assert.strictEqual(parseSalaParam('?sala=ZTKV'), 'ZTKV');
assert.strictEqual(parseSalaParam('?sala=ztkv&outro=1'), 'ZTKV');
assert.strictEqual(parseSalaParam('?outro=1'), null);
assert.strictEqual(parseSalaParam('?sala=AB'), null, 'código curto demais não preenche');
assert.strictEqual(parseSalaParam('?sala=ABC-DE'), null, 'código com símbolo não preenche');
assert.strictEqual(parseSalaParam(''), null);
{
  const qr = qrMatrix('https://samukax7.github.io/karaoke-palco-e-sala/?sala=ZTKV');
  assert.ok(qr && qr.version === 4 && qr.size === 33, 'URL publicada cabe na versão 4');
  assert.strictEqual(qr.modules.length, 33);
  assert.ok(qr.modules.every(row => row.length === 33));
  // localizadores nos 3 cantos
  assert.ok(qr.modules[0][0] && qr.modules[0][6] && qr.modules[6][0] && qr.modules[3][3]);
  assert.ok(qr.modules[0][32] && qr.modules[32][0] && !qr.modules[32][32]);
  const again = qrMatrix('https://samukax7.github.io/karaoke-palco-e-sala/?sala=ZTKV');
  assert.deepStrictEqual(again.modules, qr.modules, 'QR determinístico');
  assert.notDeepStrictEqual(qrMatrix('https://samukax7.github.io/karaoke-palco-e-sala/?sala=NEON').modules,
    qr.modules, 'código diferente gera QR diferente');
  assert.strictEqual(qrMatrix('x'.repeat(500)), null, 'texto longo demais não gera QR quebrado');
}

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


// ---------- pontuação justa: afinação 70 + presença 30 + combo ----------
function sing(scorer, score, seconds, startMs) {
  let t = startMs;
  for (let i = 0; i < seconds * 10; i++) { t += 100; scorer.push(score, t); }
  return t;
}
// curva calibrada: perfeito não é fácil, desafino leve perde pouco, grande perde muito
assert.ok(calibratedQuality(95) > 0.95);
assert.ok(calibratedQuality(85) > 0.78 && calibratedQuality(85) < 0.9);
assert.ok(calibratedQuality(65) > 0.45 && calibratedQuality(65) < 0.62);
assert.ok(calibratedQuality(40) < 0.25);
assert.strictEqual(calibratedQuality(25), 0);
// cantou bem a música toda (60s, sem graça de introdução): nota alta, decomposta
{
  const sc = createSongScorer({ introGraceSec: 0 }); sc.start(0);
  const end = sing(sc, 92, 60, 0);
  const r = sc.finish(end, 60);
  assert.ok(r && r.total >= 90, 'bem cantado a música toda tem que dar nota alta: ' + JSON.stringify(r));
  assert.ok(r.tuning <= 70 && r.presence === 30, 'decomposição 70/30: ' + JSON.stringify(r));
  assert.strictEqual(r.total, r.tuning + r.presence);
}
// presença pune silêncio: cantou metade, calou metade
{
  const sc = createSongScorer({ introGraceSec: 0 }); sc.start(0);
  let t = sing(sc, 92, 30, 0); t = sing(sc, null, 30, t);
  const r = sc.finish(t, 60);
  assert.ok(r.presence >= 13 && r.presence <= 17, 'metade em silêncio = metade da presença: ' + JSON.stringify(r));
  const full = (() => { const s2 = createSongScorer({ introGraceSec: 0 }); s2.start(0); return s2.finish(sing(s2, 92, 60, 0), 60); })();
  assert.ok(r.total < full.total - 10, 'calar metade tem que custar caro');
}
// desistir no meio de vídeo longo perde presença (duração conhecida)
{
  const sc = createSongScorer({ introGraceSec: 10 }); sc.start(0);
  const end = sing(sc, 95, 20, 0);
  const r = sc.finish(end, 210);
  assert.ok(r.presence <= 5, 'desistiu aos 20s de 3min30: presença baixa: ' + JSON.stringify(r));
}
// sem amostras = sem nota
{
  const sc = createSongScorer({ introGraceSec: 0 }); sc.start(0);
  assert.strictEqual(sc.finish(sing(sc, null, 30, 0), 30), null);
}
// combo sobe no verde/ciano, quebra no vermelho sustentado e no silêncio, tem teto
{
  const c = createComboTracker();
  for (let i = 0; i < 49; i++) c.push(80, 0.1);
  assert.strictEqual(c.multiplier, 1, 'antes de 5s ainda é x1');
  c.push(80, 0.1);
  assert.strictEqual(c.multiplier, 2, '5s no verde = x2');
  for (let i = 0; i < 200; i++) c.push(90, 0.1);
  assert.strictEqual(c.multiplier, 4, 'teto x4');
  assert.ok(c.bonus > 0 && c.bonus <= 7, 'bônus limitado a +7: ' + c.bonus);
  for (let i = 0; i < 10; i++) c.push(20, 0.1);
  assert.strictEqual(c.multiplier, 1, 'vermelho sustentado quebra o combo');
  for (let i = 0; i < 50; i++) c.push(85, 0.1);
  assert.strictEqual(c.multiplier, 2);
  for (let i = 0; i < 15; i++) c.push(null, 0.1);
  assert.strictEqual(c.multiplier, 1, 'silêncio quebra o combo');
}
// combo premia constância dentro do teto da afinação
{
  const steady = createSongScorer({ introGraceSec: 0 }); steady.start(0);
  const rSteady = steady.finish(sing(steady, 78, 60, 0), 60);
  const choppy = createSongScorer({ introGraceSec: 0 }); choppy.start(0);
  let t = 0;
  for (let k = 0; k < 6; k++) { t = sing(choppy, 78, 4, t); t = sing(choppy, 50, 6, t); }
  const rChoppy = choppy.finish(t, 60);
  assert.ok(rSteady.maxCombo >= 4 && rSteady.comboBonus > 0, 'constância gera combo/bônus');
  assert.ok(rSteady.tuning <= 70, 'afinação nunca passa de 70');
  assert.ok(rSteady.total > rChoppy.total, 'constante ganha de intermitente');
}
// ranking acumula por identidade, líder primeiro, sem nota não soma
{
  const r2 = { ranking: {} };
  updateRanking(r2, { by: 'Lukas', byId: 'u-1', score: 80 });
  updateRanking(r2, { by: 'Lukas', byId: 'u-1', score: 90 });
  updateRanking(r2, { by: 'Ana', byId: 'u-2', score: 95 });
  updateRanking(r2, { by: 'Ana', byId: 'u-2', score: null });
  const list = rankingList(r2);
  assert.strictEqual(list[0].byId, 'u-1', 'duas músicas boas lideram');
  assert.strictEqual(list[0].total, 170); assert.strictEqual(list[0].songs, 2); assert.strictEqual(list[0].best, 90);
  assert.strictEqual(list[1].total, 95); assert.strictEqual(list[1].songs, 1);
}

// presença por janelas + perdão: solos/respiros não punem, sumir pune
{
  // música de 3min com solos: canta, 30s de solo, canta, 15s de ponte, canta até o fim
  const sc = createSongScorer({ introGraceSec: 10 }); sc.start(0);
  let t = sing(sc, 90, 60, 0); t = sing(sc, null, 30, t); t = sing(sc, 90, 45, t);
  t = sing(sc, null, 15, t); t = sing(sc, 90, 30, t);
  const r = sc.finish(t, 180);
  assert.ok(r.presence >= 27, 'cantou a música toda com solos = presença quase cheia: ' + JSON.stringify(r));
  // silêncios curtos espalhados não punem
  const sc2 = createSongScorer({ introGraceSec: 0 }); sc2.start(0);
  let t2 = 0;
  for (let k = 0; k < 6; k++) { t2 = sing(sc2, 90, 7, t2); t2 = sing(sc2, null, 3, t2); }
  assert.strictEqual(sc2.finish(t2, 60).presence, 30, 'respiros curtos: presença cheia');
  // buracão interno de 60s pune, mas menos que sumir de vez
  const sc3 = createSongScorer({ introGraceSec: 0 }); sc3.start(0);
  let t3 = sing(sc3, 90, 60, 0); t3 = sing(sc3, null, 60, t3); t3 = sing(sc3, 90, 60, t3);
  const r3 = sc3.finish(t3, 180);
  assert.ok(r3.presence >= 20 && r3.presence <= 25, 'buracão de 60s perde parte da presença: ' + JSON.stringify(r3));
  // função pura: janela sem voz no fim não é perdoada
  assert.ok(presenceRatioFromIntervals([[10, 40]], 170, { introGraceSec: 10 }) < 0.25, 'sumiu depois de cantar pouco: presença baixa');
  assert.strictEqual(presenceRatioFromIntervals([], 170), 0);
}
// rock meter GH3: zonas, agulha e ciano só após 30s contínuos no verde
{
  assert.strictEqual(rockMeterZone(20), 'red'); assert.strictEqual(rockMeterZone(50), 'yellow');
  assert.strictEqual(rockMeterZone(70), 'green'); assert.strictEqual(rockMeterZone(95), 'green', 'ciano mora no verde do mostrador');
  assert.strictEqual(rockMeterZone(null), 'red');
  assert.ok(rockMeterAngle(0) < rockMeterAngle(40) && rockMeterAngle(40) < rockMeterAngle(65) && rockMeterAngle(65) < rockMeterAngle(100));
  // calibração no arco externo: âncoras nota->ângulo (cor da régua na ponta)
  assert.strictEqual(rockMeterAngle(0), -90, 'nota 0 = início do vermelho (-100 da escala)');
  assert.strictEqual(rockMeterAngle(25), -82, 'nota 25 ainda no vermelho');
  assert.strictEqual(rockMeterAngle(40), -30, 'nota 40 = início do amarelo');
  assert.strictEqual(rockMeterAngle(50), -22, 'nota 50 no meio do amarelo');
  assert.strictEqual(rockMeterAngle(65), -15, 'nota 65 = início do verde');
  assert.strictEqual(rockMeterAngle(82), 10, 'nota 82 no verde');
  assert.strictEqual(rockMeterAngle(100), 90, 'nota 100 = fim do ciano (+100 da escala)');
  assert.strictEqual(rockMeterAngle(null), -90, 'silêncio repousa no início do vermelho');
  assert.strictEqual(rockMeterAngle(-5), -90); assert.strictEqual(rockMeterAngle(140), 90);
  const m = createRockMeter();
  let out;
  for (let i = 0; i < 299; i++) out = m.push(80, 0.1);
  assert.strictEqual(out.cyan, false, 'antes de 30s no verde ainda não acende');
  out = m.push(80, 0.1);
  assert.strictEqual(out.cyan, true, '30s contínuos no verde acende ciano');
  out = m.push(50, 0.1);
  assert.strictEqual(out.cyan, false, 'saiu do verde: ciano apaga e zera');
  for (let i = 0; i < 200; i++) out = m.push(80, 0.1);
  assert.strictEqual(out.cyan, false, 'contagem recomeçou do zero');
  for (let i = 0; i < 100; i++) out = m.push(80, 0.1);
  assert.strictEqual(out.cyan, true, 'novos 30s no verde reacendem');
  out = m.push(null, 0.1);
  assert.strictEqual(out.cyan, false, 'silêncio apaga o ciano');
}
// multiplicador do campeão: 2X, 4X, 6X... prestígio, sem mexer nos pontos
{
  const room = { ranking: {}, champion: null };
  updateRanking(room, { by: 'Lukas', byId: 'u-1', score: 80 });
  assert.strictEqual(championMult(room), 2, 'virou líder cantando bem: 2X');
  updateRanking(room, { by: 'Ana', byId: 'u-2', score: 70 });
  assert.strictEqual(championMult(room), 2, 'outra pessoa cantar não mexe no selo do líder');
  updateRanking(room, { by: 'Lukas', byId: 'u-1', score: 85 });
  assert.strictEqual(championMult(room), 4, 'líder cantou bem de novo e seguiu em 1º: 4X');
  updateRanking(room, { by: 'Lukas', byId: 'u-1', score: 90 });
  assert.strictEqual(championMult(room), 6, 'mais uma rodada boa: 6X');
  const totalBefore = rankingList(room)[0].total;
  updateRanking(room, { by: 'Lukas', byId: 'u-1', score: 50 });
  assert.strictEqual(championMult(room), 0, 'líder cantou mal: selo reseta');
  assert.strictEqual(rankingList(room)[0].total, totalBefore + 50, 'multiplicador não altera pontos');
  updateRanking(room, { by: 'Ana', byId: 'u-2', score: 100 });
  updateRanking(room, { by: 'Ana', byId: 'u-2', score: 100 });
  updateRanking(room, { by: 'Ana', byId: 'u-2', score: 100 });
  assert.strictEqual(rankingList(room)[0].byId, 'u-2', 'Ana assumiu a liderança');
  assert.strictEqual(championMult(room), 2, 'nova líder cantando bem nasce 2X (não herda o selo antigo)');
}
// encaixe voz x arranjo: mesma nota do acorde > meio-tom fora; sem arranjo = null
function mix(voiceFreq, chordFreqs, n = 4096, sr = 48000) {
  const buf = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    buf[i] = 0.45 * Math.sin(2 * Math.PI * voiceFreq * t) + 0.2 * Math.sin(4 * Math.PI * voiceFreq * t);
    for (const f of chordFreqs) buf[i] += 0.28 * Math.sin(2 * Math.PI * f * t) + 0.1 * Math.sin(4 * Math.PI * f * t);
  }
  return buf;
}
{
  const chordC = [261.63, 329.63, 392.00]; // Dó maior
  const inTune = arrangementFit(mix(523.25, chordC), 48000, 523.25);       // voz em Dó
  const offKey = arrangementFit(mix(554.37, chordC), 48000, 554.37);       // voz em Dó#
  const detuned = arrangementFit(mix(523.25 * Math.pow(2, 45 / 1200), chordC), 48000, 523.25 * Math.pow(2, 45 / 1200));
  assert.ok(inTune != null && offKey != null, 'arranjo identificável nos dois casos');
  assert.ok(inTune > offKey + 0.25, `afinado com o arranjo tem que encaixar mais: ${inTune} vs ${offKey}`);
  assert.ok(inTune > detuned, 'voz desafinada 45 cents encaixa menos que no tom');
  assert.strictEqual(arrangementFit(toneN(440, 4096), 48000, 440), null, 'voz sozinha, sem arranjo: null (fallback)');
  // e o encaixe entra na nota instantânea na direção certa
  const goodFit = frameScore({ freq: 523.25, clarity: 0.9, fit: inTune }, 72);
  const badFit = frameScore({ freq: 554.37, clarity: 0.9, fit: offKey }, 73);
  assert.ok(goodFit.score > badFit.score, 'encaixe bom pontua mais que encaixe ruim');
}
// duração do player alimenta a presença
assert.deepStrictEqual(parseYouTubePlayerInfo({ event: 'infoDelivery', info: { playerState: 1, currentTime: 12.5, duration: 213 } }),
  { state: 1, currentTime: 12.5, duration: 213 });


// modo leve: TV Box/TV fraca detectada; aparelho forte fica no normal
assert.strictEqual(detectLiteMode({ userAgent: 'Mozilla/5.0 (SMART-TV; Linux; Tizen 6.0)' }), true);
assert.strictEqual(detectLiteMode({ userAgent: 'Mozilla/5.0 (Linux; Android 11; AFTKA Build) AppleWebKit' }), true);
assert.strictEqual(detectLiteMode({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/120', hardwareConcurrency: 8, deviceMemory: 8 }), false);
assert.strictEqual(detectLiteMode({ userAgent: 'Chrome', hardwareConcurrency: 2 }), true);
assert.strictEqual(detectLiteMode({ userAgent: 'Chrome', deviceMemory: 1 }), true);
assert.strictEqual(detectLiteMode({ userAgent: 'Chrome', saveData: true }), true);
assert.strictEqual(detectLiteMode({}), false);
{
  const lite = liteProfile(true), normal = liteProfile(false);
  assert.ok(lite.scopeWidth < normal.scopeWidth && lite.scopeFps < normal.scopeFps, 'osciloscópio menor e mais lento no leve');
  assert.ok(lite.fftSize < normal.fftSize && lite.micIntervalMs > normal.micIntervalMs, 'áudio mais leve');
  assert.ok(lite.fitEveryFrames > normal.fitEveryFrames && lite.searchParallel < normal.searchParallel, 'FFT e busca com menos rajada');
  assert.ok(lite.pingMs > normal.pingMs && lite.sweepMs > normal.sweepMs, 'timers mais espaçados');
}
// histórico/fila com teto: memória e broadcast não crescem sem limite
{
  const room = { history: Array.from({length: 100}, (_, i) => ({ score: i })), queue: Array.from({length: 80}, (_, i) => i) };
  trimRoom(room);
  assert.strictEqual(room.history.length, MAX_HISTORY);
  assert.strictEqual(room.history[room.history.length - 1].score, 99, 'mantém as notas mais recentes');
  assert.strictEqual(room.queue.length, 50);
}


// ---------- segurança: PIN nunca sai do palco + validação de clientes ----------
{
  const secretHash = 'a'.repeat(64);
  const secRoom = {
    code: 'NEON', pinHash: secretHash, pin: '1234',
    people: [
      { id: 'peer-palco', clientId: 'stage:NEON', name: 'Palco', stage: true, connected: true },
      { id: 'peer-lukas', clientId: 'u-lukas-123', name: 'Lukas', stage: false, connected: true },
      { id: 'peer-ana', clientId: 'u-ana-4567', name: 'Ana', stage: false, connected: true }
    ],
    queue: [{ by: 'Ana', byId: 'u-ana-4567', title: 'Evidências', videoId: 'dQw4w9WgXcQ' }],
    current: { by: 'Lukas', byId: 'u-lukas-123', title: 'Bohemian Rhapsody', videoId: 'fJ9rUzIMcZQ' },
    history: [{ by: 'Lukas', byId: 'u-lukas-123', title: 'X', videoId: 'dQw4w9WgXcQ', score: 88, breakdown: { tuning: 60, presence: 28, maxCombo: 3 } }],
    ranking: {
      'u-lukas-123': { byId: 'u-lukas-123', name: 'Lukas', total: 170, songs: 2, best: 90 },
      'u-ana-4567': { byId: 'u-ana-4567', name: 'Ana', total: 95, songs: 1, best: 95 }
    },
    champion: { byId: 'u-lukas-123', name: 'Lukas', mult: 4 }
  };
  // broadcast: sem pinHash, sem PIN, sem identidade/conexão de ninguém
  const stateMsg = buildStateMessage(secRoom, 'u-ana-4567');
  const wire = JSON.stringify(stateMsg);
  assert.ok(!wire.includes(secretHash) && !wire.includes('pinHash') && !wire.includes('"pin"'), 'broadcast não pode levar pinHash/PIN');
  assert.ok(!wire.includes('u-lukas-123') && !wire.includes('u-ana-4567') && !wire.includes('peer-'), 'broadcast não pode levar clientId/ID de conexão de ninguém');
  assert.strictEqual(stateMsg.room.current.mine, false, 'cantor é outro: mine=false');
  assert.strictEqual(stateMsg.room.queue[0].mine, true, 'pedido da destinatária: mine=true');
  assert.strictEqual(rankingList(stateMsg.room).find(r => r.name === 'Ana').mine, true);
  assert.strictEqual(championMult(stateMsg.room), 4, 'multiplicador do campeão sobrevive sem expor IDs');
  // estado público é idempotente ao sanitizar no cliente
  assert.deepStrictEqual(sanitizePublicRoom(stateMsg.room), stateMsg.room, 'sanitizar estado público não muda nada');
  // takeover-ok: sala completa pra quem provou o PIN, mas sem pinHash/PIN
  const okMsg = buildTakeoverOkMessage(secRoom);
  const okWire = JSON.stringify(okMsg);
  assert.ok(!okWire.includes(secretHash) && !okWire.includes('pinHash') && !okWire.includes('"pin"'), 'takeover-ok não pode levar pinHash/PIN');
  assert.strictEqual(okMsg.room.current.byId, 'u-lukas-123', 'sala transferida preserva byId (fila/ranking continuam)');
  assert.strictEqual(okMsg.room.ranking['u-lukas-123'].total, 170);
  // cliente sanitiza estado de palco falso: IDs e números malucos não passam
  const fake = sanitizePublicRoom({ code: 'NEON', pinHash: secretHash,
    people: [{ name: '<script>', clientId: 'u-x-123456', id: 'peer-x', stage: false }],
    queue: [{ by: 'Eve', byId: 'u-eve-1234', title: 'T', videoId: 'dQw4w9WgXcQ', mine: true },
            { by: 'Eve', title: 'inválido', videoId: 'não-é-id' }],
    current: null, history: [],
    ranking: { x: { byId: 'u-eve-1234', name: 'Eve', total: '<b>999</b>', songs: -3, best: 500 } },
    champion: { byId: 'u-eve-1234', name: 'Eve', mult: 9999, forLeader: true } });
  const fakeWire = JSON.stringify(fake);
  assert.ok(!fakeWire.includes(secretHash) && !fakeWire.includes('u-eve-1234') && !fakeWire.includes('peer-x'), 'estado de palco falso é limpo de IDs/segredos');
  assert.strictEqual(fake.queue.length, 1, 'pedido com videoId inválido cai fora');
  assert.strictEqual(rankingList(fake)[0].total, 0, 'total não-numérico vira 0');
  assert.strictEqual(rankingList(fake)[0].best, 100, 'best é clampado');
  assert.ok(fake.champion.mult <= 98, 'multiplicador é clampado');

  // join: identidade reservada do palco não pode ser reivindicada
  assert.strictEqual(isValidClientId('stage:NEON'), false);
  assert.strictEqual(validateJoin({ clientId: 'stage:NEON', name: 'Eve' }, 'peer-eve').clientId, 'peer-eve',
    'convidado não vira o palco reivindicando stage:CODE');
  assert.strictEqual(validateJoin({ clientId: 'u-lukas-123', name: '  Lukas\n' }, 'peer-x').name, 'Lukas');
  assert.ok(validateJoin({ clientId: 'u-lukas-123', name: 'x'.repeat(80) }, 'peer-x').name.length <= 24, 'nome tem teto');
  assert.strictEqual(validateJoin('não é objeto', 'peer-x'), null);
  assert.strictEqual(cleanText(42, 10), null, 'texto não-string é rejeitado');

  // pedido: só de quem entrou, by/byId da conexão (não do declarado), validado
  const ana = { id: 'peer-ana', clientId: 'u-ana-4567', name: 'Ana' };
  const req = validateSongRequest({ by: 'Lukas', byId: 'u-lukas-123', title: '  Evidências  ', videoId: 'dQw4w9WgXcQ' }, ana, 0);
  assert.strictEqual(req.by, 'Ana'); assert.strictEqual(req.byId, 'u-ana-4567', 'pedido não pode ser no nome de outra pessoa');
  assert.strictEqual(req.title, 'Evidências');
  assert.strictEqual(validateSongRequest({ title: 'X', videoId: 'curto' }, ana, 0), null, 'videoId inválido rejeitado');
  assert.strictEqual(validateSongRequest({ title: '', videoId: 'dQw4w9WgXcQ' }, ana, 0), null, 'título vazio rejeitado');
  assert.strictEqual(validateSongRequest({ title: 123, videoId: 'dQw4w9WgXcQ' }, ana, 0), null, 'título não-string rejeitado');
  assert.strictEqual(validateSongRequest({ title: 'X', videoId: 'dQw4w9WgXcQ' }, null, 0), null, 'quem não entrou não pede');
  assert.strictEqual(validateSongRequest({ title: 'X', videoId: 'dQw4w9WgXcQ' }, ana, 50), null, 'fila cheia rejeita');
  assert.ok(validateSongRequest({ title: 'y'.repeat(300), videoId: 'dQw4w9WgXcQ' }, ana, 0).title.length <= 120, 'título tem teto');

  // mic: só a conexão do cantor atual; valores clampados; formato errado rejeita
  const lukas = { id: 'peer-lukas', clientId: 'u-lukas-123', name: 'Lukas' };
  const current = { by: 'Lukas', byId: 'u-lukas-123', title: 'Bohemian Rhapsody', videoId: 'fJ9rUzIMcZQ' };
  assert.strictEqual(validateMicFrame({ score: 95, byId: 'u-lukas-123' }, ana, current), null,
    'mic de não-cantor é rejeitado mesmo declarando o byId do cantor');
  assert.strictEqual(validateMicFrame({ score: 95 }, lukas, null), null, 'sem música rolando, sem mic');
  const frame = validateMicFrame({ score: 150, note: 'Dó', combo: 99, wave: Array(500).fill(7) }, lukas, current);
  assert.strictEqual(frame.score, 100, 'nota clampada em 100');
  assert.strictEqual(frame.combo, 4, 'combo clampado');
  assert.strictEqual(frame.wave.length, 128, 'onda truncada no teto');
  assert.ok(frame.wave.every(v => v >= -1 && v <= 1), 'onda clampada em -1..1');
  assert.strictEqual(validateMicFrame({ score: -5 }, lukas, current).score, 0, 'nota clampada em 0');
  assert.strictEqual(validateMicFrame({ score: null, wave: [] }, lukas, current).score, null, 'silêncio continua valendo');
  assert.strictEqual(validateMicFrame({ score: '95' }, lukas, current), null, 'nota string rejeita o frame');
  assert.strictEqual(validateMicFrame({ score: NaN }, lukas, current), null, 'nota NaN rejeita o frame');
  assert.strictEqual(validateMicFrame({ score: 80, note: '<b>X</b>' }, lukas, current).note, null, 'nota musical fora da lista vira null');

  // limite de taxa por conexão e de tentativas de takeover
  const limiter = createRateLimiter();
  for (let i = 0; i < 20; i++) assert.strictEqual(limiter.allow('peer-a:mic', 1000, 20, 1000), true);
  assert.strictEqual(limiter.allow('peer-a:mic', 1000, 20, 1000), false, '21º frame no mesmo segundo é barrado');
  assert.strictEqual(limiter.allow('peer-b:mic', 1000, 20, 1000), true, 'limite é por conexão');
  assert.strictEqual(limiter.allow('peer-a:mic', 2001, 20, 1000), true, 'janela deslizante libera depois');
  limiter.forgetPrefix('peer-a:');
  assert.strictEqual(limiter.allow('peer-a:mic', 2001, 1, 1000), true, 'forgetPrefix limpa a conexão');
  const attempts = createAttemptLimiter(3, 600000);
  attempts.recordFailure(0); attempts.recordFailure(1);
  assert.strictEqual(attempts.blocked(2), false);
  attempts.recordFailure(2);
  assert.strictEqual(attempts.blocked(3), true, 'falhas demais bloqueiam novos desafios');
  assert.strictEqual(attempts.blocked(600003), false, 'bloqueio expira com a janela');
  attempts.recordFailure(600004); attempts.reset();
  assert.strictEqual(attempts.blocked(600005), false, 'acerto reseta as falhas');
  assert.ok(makeNonce().length >= 32 && makeNonce() !== makeNonce(), 'nonce longo e único');
}
(async () => {
  // takeover por desafio-resposta: prova certa passa, errada e replay não
  const cryptoHash = async text => {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
  };
  const pinHash = await cryptoHash('NEON:1234');
  const wrongHash = await cryptoHash('NEON:9999');
  const nonce = makeNonce();
  const proof = await takeoverProof(pinHash, nonce);
  assert.notStrictEqual(proof, pinHash, 'a prova não é o hash (nada reutilizável trafega)');
  assert.strictEqual(await verifyTakeoverProof(pinHash, nonce, proof), true, 'PIN certo assume o palco');
  assert.strictEqual(await verifyTakeoverProof(pinHash, nonce, await takeoverProof(wrongHash, nonce)), false, 'PIN errado é recusado');
  assert.strictEqual(await verifyTakeoverProof(pinHash, makeNonce(), proof), false, 'prova capturada não serve pra outro nonce (replay)');
  assert.strictEqual(await verifyTakeoverProof(pinHash, nonce, pinHash), false, 'mandar o hash direto não funciona mais');
  assert.strictEqual(await verifyTakeoverProof(pinHash, nonce, 'lixo'), false);

console.log('Todos os testes passaram ✔ (código/PIN, links, detector preciso + tracker, quatro cores, fim do vídeo/desistência, identidade/reconexão, busca e pontuação justa 70/30 presença por janelas+perdão, rock meter GH3, multiplicador do campeão, combo+ranking+encaixe, modo leve TV fraca, QR da sala local sem PIN na URL, segurança: PIN fora do broadcast/takeover por desafio-resposta, mic só do cantor, validação e limites)');
})().catch(err => { console.error(err); process.exit(1); });
