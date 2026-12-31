'use strict';
/* KANT-AI — karaokê (ex-Karaokê Palco e Sala), versão independente.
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
/* Detecção de altura por NSDF (autocorrelação normalizada, método de McLeod):
   remove o nível DC, normaliza pela energia dos dois trechos comparados e
   escolhe o PRIMEIRO pico forte (pico-chave), o que evita cair na oitava
   abaixo quando os harmônicos são fortes. Interpolação parabólica refina
   o período. Devolve {freq, clarity, rms} ou null (silêncio/ruído). */
function detectPitch(buf, sampleRate) {
  const n = buf.length;
  let mean = 0; for (let i = 0; i < n; i++) mean += buf[i];
  mean /= n;
  const x = new Float32Array(n);
  let rms = 0;
  for (let i = 0; i < n; i++) { x[i] = buf[i] - mean; rms += x[i] * x[i]; }
  rms = Math.sqrt(rms / n);
  if (rms < 0.008) return null;
  const minP = Math.max(2, Math.floor(sampleRate / 1200));
  const maxP = Math.min(n - 2, Math.floor(sampleRate / 65));
  if (maxP <= minP) return null;
  // NSDF: 2*autocorrelação / (energia do trecho A + energia do trecho B)
  const nsdf = new Float32Array(maxP + 2);
  for (let lag = minP; lag <= maxP + 1; lag++) {
    let corr = 0, energy = 0;
    for (let i = 0; i + lag < n; i++) {
      corr += x[i] * x[i + lag];
      energy += x[i] * x[i] + x[i + lag] * x[i + lag];
    }
    nsdf[lag] = energy ? 2 * corr / energy : 0;
  }
  // picos locais positivos
  const peaks = [];
  for (let lag = minP + 1; lag <= maxP; lag++) {
    if (nsdf[lag] > 0 && nsdf[lag] >= nsdf[lag - 1] && nsdf[lag] >= nsdf[lag + 1]) peaks.push(lag);
  }
  if (!peaks.length) return null;
  const maxPeak = Math.max(...peaks.map(l => nsdf[l]));
  if (maxPeak < 0.6) return null;                 // sem periodicidade confiável
  // pico-chave: primeiro pico com pelo menos 90% do pico máximo (anti-oitava)
  const best = peaks.find(l => nsdf[l] >= 0.9 * maxPeak);
  const clarity = Math.min(1, nsdf[best]);
  // interpolação parabólica ao redor do pico
  let shift = 0;
  const a = nsdf[best - 1], b = nsdf[best], c = nsdf[best + 1];
  const d = a - 2 * b + c;
  if (d) shift = Math.max(-1, Math.min(1, 0.5 * (a - c) / d));
  return { freq: sampleRate / (best + shift), clarity, rms };
}
/* Suavização temporal: mediana das últimas detecções (em semitons).
   Mata saltos isolados de oitava/ruído sem atrasar a troca de nota
   (janela curta) e acompanha vibrato pela mediana, não pela média. */
function createPitchTracker(windowSize = 3) {
  const history = [];
  return {
    reset() { history.length = 0; },
    push(detection) {
      if (!detection) { history.length = 0; return null; }
      const midi = 69 + 12 * Math.log2(detection.freq / 440);
      // salto brusco isolado (>1 oitava do histórico) é descartado uma vez;
      // se persistir, entra na janela e a mediana acompanha.
      history.push(midi);
      if (history.length > windowSize) history.shift();
      const sorted = [...history].sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)];
      return { ...detection, freq: 440 * Math.pow(2, (median - 69) / 12) };
    }
  };
}
const NOTE_NAMES = ['Dó','Dó#','Ré','Ré#','Mi','Fá','Fá#','Sol','Sol#','Lá','Lá#','Si'];
function freqToNote(freq) {
  const midi = 69 + 12 * Math.log2(freq / 440);
  const rounded = Math.round(midi);
  return { name: NOTE_NAMES[((rounded % 12) + 12) % 12], cents: Math.round((midi - rounded) * 100), midi: rounded };
}
/* Encaixe voz x arranjo: o microfone ouve os dois juntos. Via FFT, achamos
   os picos espectrais dominantes FORA dos harmônicos da voz detectada — o que
   sobra é, em boa parte, o acompanhamento. Comparamos a classe de nota da voz
   (distância em cents, módulo oitava) com esses picos: voz na mesma nota do
   arranjo = encaixe alto; voz meio-tom fora = encaixe baixo. É estimativa com
   teto de influência (ver frameScore): se o espectro não tiver arranjo
   identificável, devolve null e a pontuação usa só clareza/afinação. */
function fftMagnitudes(buf) {
  let n = 1; while (n * 2 <= buf.length) n *= 2;
  const re = new Float64Array(n), im = new Float64Array(n);
  let mean = 0; for (let i = 0; i < n; i++) mean += buf[i]; mean /= n;
  for (let i = 0; i < n; i++) re[i] = (buf[i] - mean) * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1))); // Hann
  for (let i = 1, j = 0; i < n; i++) { // bit-reversal
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len *= 2) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cwr = 1, cwi = 0;
      for (let j = 0; j < len / 2; j++) {
        const ur = re[i + j], ui = im[i + j];
        const vr = re[i + j + len / 2] * cwr - im[i + j + len / 2] * cwi;
        const vi = re[i + j + len / 2] * cwi + im[i + j + len / 2] * cwr;
        re[i + j] = ur + vr; im[i + j] = ui + vi;
        re[i + j + len / 2] = ur - vr; im[i + j + len / 2] = ui - vi;
        const nwr = cwr * wr - cwi * wi; cwi = cwr * wi + cwi * wr; cwr = nwr;
      }
    }
  }
  const mags = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) mags[i] = Math.hypot(re[i], im[i]);
  return { mags, size: n };
}
function arrangementFit(buf, sampleRate, voiceFreq) {
  if (!buf || !voiceFreq) return null;
  const { mags, size } = fftMagnitudes(buf);
  const binHz = sampleRate / size;
  const isVoiceHarmonic = f => {
    for (let h = 1; h <= 6; h++) {
      const cents = Math.abs(1200 * Math.log2(f / (voiceFreq * h)));
      if (cents < 45) return true;
    }
    return false;
  };
  const peaks = [];
  let maxMag = 0;
  for (let i = 2; i < mags.length - 2; i++) {
    const f = i * binHz;
    if (f < 55 || f > 4000) continue;
    if (mags[i] > maxMag) maxMag = mags[i];
    if (mags[i] >= mags[i - 1] && mags[i] >= mags[i + 1] && mags[i] > 0) peaks.push({ freq: f, mag: mags[i] });
  }
  if (!maxMag) return null;
  const backing = peaks.filter(pk => pk.mag >= 0.18 * maxMag && !isVoiceHarmonic(pk.freq))
    .sort((a, b) => b.mag - a.mag).slice(0, 24);
  const backingEnergy = backing.reduce((a, pk) => a + pk.mag, 0);
  if (!backing.length || backingEnergy < 0.12 * maxMag) return null; // sem arranjo identificável
  // Croma do arranjo: energia por classe de nota (12 classes, oitava não
  // importa). O encaixe é quanto da classe da voz existe no arranjo, com
  // interpolação gaussiana — voz no acorde encaixa, meio-tom fora não, e
  // desafino de dezenas de cents cai no meio do caminho.
  const chroma = new Float64Array(12);
  for (const pk of backing) {
    const midi = 69 + 12 * Math.log2(pk.freq / 440);
    const cls = ((Math.round(midi) % 12) + 12) % 12;
    const offCents = Math.abs(midi - Math.round(midi)) * 100;
    chroma[cls] += pk.mag * Math.exp(-((offCents / 45) ** 2));
  }
  // Normaliza pela média das 3 classes mais fortes (o acorde típico), não
  // só pela maior: senão a fundamental, cujos harmônicos foram excluídos
  // junto com os da voz, pareceria "menos encaixada" que a terça.
  const top = [...chroma].sort((a, b) => b - a).slice(0, 3);
  const maxChroma = top.reduce((a, b) => a + b, 0) / top.length;
  if (!maxChroma) return null;
  const voiceClass = ((69 + 12 * Math.log2(voiceFreq / 440)) % 12 + 12) % 12;
  let fit = 0;
  for (let k = 0; k < 12; k++) {
    let d = Math.abs(voiceClass - k); if (d > 6) d = 12 - d;
    fit += (chroma[k] / maxChroma) * Math.exp(-((d / 0.45) ** 2));
  }
  return Math.max(0, Math.min(1, fit));
}
/* Pontuação instantânea 0-100: clareza harmônica + afinação na nota +
   estabilidade + (quando identificável) encaixe com o arranjo. O encaixe
   entra com peso limitado (30%) — ajuda a separar afinado de desafinado sem
   mandar sozinho na nota. */
function frameScore(detection, prevMidi) {
  if (!detection) return null;
  const { cents, midi } = freqToNote(detection.freq);
  const tune = Math.max(0, 1 - Math.abs(cents) / 50);
  const stable = prevMidi == null ? 0.7 : (Math.abs(midi - prevMidi) <= 1 ? 1 : 0.45);
  const fit = typeof detection.fit === 'number' ? detection.fit : null;
  const raw = fit == null
    ? 0.45 * detection.clarity + 0.35 * tune + 0.20 * stable
    : 0.30 * detection.clarity + 0.25 * tune + 0.15 * stable + 0.30 * fit;
  const score = Math.round(100 * raw);
  return { score: Math.max(0, Math.min(100, score)), note: freqToNote(detection.freq).name, cents, midi, fit };
}
/* Quatro cores da pontuação: vermelho péssimo, amarelo regular,
   verde bom, ciano excelente. */
function scoreColor(score) { return score >= 85 ? 'cyan' : score >= 65 ? 'green' : score >= 40 ? 'yellow' : 'red'; }
function scoreVerdict(score) {
  return score >= 85 ? 'excelente! 💎' : score >= 65 ? 'bom! 💚' : score >= 40 ? 'regular 🟡' : 'péssimo 🔴';
}
/* Veredito do círculo final: fim natural comemora; Encerrar antes da hora
   ganha a zoação de desistência junto da nota. */
function finalVerdict(score, gaveUp) {
  return (gaveUp ? 'aah, você desistiu 😅 · ' : '') + scoreVerdict(score);
}
/* Mensagens do player do YouTube (IFrame API via postMessage): devolve o
   estado numérico (0 = terminou, 1 = tocando, 2 = pausado...) ou null.
   Aceita string JSON ou objeto, nos formatos onStateChange/infoDelivery. */
function parseYouTubePlayerMessage(data) {
  const info = parseYouTubePlayerInfo(data);
  return info ? info.state : null;
}
/* Estado + tempos do player (duração alimenta a presença: desistir no meio
   de um vídeo longo perde presença, não só encerra cedo). */
function parseYouTubePlayerInfo(data) {
  let msg = data;
  if (typeof data === 'string') { try { msg = JSON.parse(data); } catch (e) { return null; } }
  if (!msg || typeof msg !== 'object') return null;
  if (msg.event === 'onStateChange' && typeof msg.info === 'number') return { state: msg.info };
  if (msg.event === 'infoDelivery' && msg.info && typeof msg.info === 'object') {
    const out = {};
    if (typeof msg.info.playerState === 'number') out.state = msg.info.playerState;
    if (typeof msg.info.currentTime === 'number') out.currentTime = msg.info.currentTime;
    if (typeof msg.info.duration === 'number' && msg.info.duration > 0) out.duration = msg.info.duration;
    return Object.keys(out).length ? out : null;
  }
  return null;
}
/* ---------- pontuação justa: afinação 70 + presença 30 + combo ----------
   Régua igual pra todo mundo, sem bônus escondido:
   - Afinação (até 70): qualidade média dos instantes cantados, com curva
     calibrada — instante 95 vale ~1, 85 vale ~0,83, 65 vale ~0,53, 40 vale
     ~0,18, 25 ou menos vale 0. Perfeito não é fácil; desafino leve perde
     pouco, grande perde muito.
   - Presença (até 30): janelas + perdão de silêncio, porque nem toda música
     tem voz o tempo todo. O tempo cantável (depois dos 10s de introdução) é
     dividido em janelas de 15s: cantou pelo menos ~2s numa janela, ela vale
     inteira. Silêncio entre trechos cantados tem os primeiros 20s perdoados
     (respiro, solo, ponte não punem); só o que passar de 20s seguidos de
     silêncio interno perde. Silêncio no fim (sumiu/desistiu) não é perdoado:
     janelas depois da última voz contam contra, e desistir no meio de um
     vídeo longo perde presença de verdade.
   - Combo: 5s seguidos no verde/ciano (>=65) sobem o multiplicador
     (x2, x3, x4 no teto); vermelho sustentado (1s) ou silêncio (1,5s)
     quebra. Combo vira bônus de até +7 pontos DENTRO da afinação (nunca
     passa de 70): premia constância sem distorcer a régua.
   Sem amostras de microfone = sem nota. */
function calibratedQuality(score) {
  const q = Math.max(0, Math.min(1, (score - 25) / 70));
  return Math.pow(q, 1.15);
}
function createComboTracker() {
  let streak = 0, bad = 0, silent = 0, multiplier = 1, bonus = 0;
  return {
    get multiplier() { return multiplier; },
    get bonus() { return bonus; },
    reset() { streak = bad = silent = bonus = 0; multiplier = 1; },
    push(score, dt) {
      if (!(dt > 0)) return multiplier;
      if (score == null) { silent += dt; streak = 0; if (silent >= 1.5 - 1e-6) { multiplier = 1; bad = 0; } return multiplier; }
      silent = 0;
      if (score >= 65) {
        streak += dt; bad = 0;
        multiplier = Math.min(4, 1 + Math.floor((streak + 1e-6) / 5));
        if (multiplier > 1) bonus = Math.min(7, bonus + (multiplier - 1) * 0.15 * dt);
      } else if (score < 40) {
        bad += dt; streak = 0;
        if (bad >= 1 - 1e-6) multiplier = 1;
      } else { streak = 0; bad = 0; }
      return multiplier;
    }
  };
}
/* Presença por janelas (15s) + perdão de silêncio interno (20s).
   intervals: trechos cantados [início, fim] em segundos desde o começo da
   música; singableSec: tempo cantável já sem a introdução. */
function presenceRatioFromIntervals(intervals, singableSec, opts = {}) {
  const intro = opts.introGraceSec ?? 10;
  const winSec = opts.windowSec ?? 15;
  const forgiveSec = opts.forgiveSec ?? 20;
  const singable = Math.max(1, singableSec);
  const end = intro + singable;
  const sung = (intervals || [])
    .map(([a, b]) => [Math.max(intro, a), Math.min(end, b)])
    .filter(([a, b]) => b > a)
    .sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const iv of sung) {
    const last = merged[merged.length - 1];
    if (last && iv[0] <= last[1] + 0.05) last[1] = Math.max(last[1], iv[1]);
    else merged.push([...iv]);
  }
  if (!merged.length) return 0;
  // Trechos perdoados: os primeiros 20s de cada silêncio ENTRE trechos
  // cantados. Silêncio antes da primeira voz (depois da intro) e depois da
  // última (sumiu/desistiu) não entra no perdão.
  const forgiven = [];
  for (let i = 0; i + 1 < merged.length; i++) {
    const gapStart = merged[i][1], gapEnd = merged[i + 1][0];
    if (gapEnd > gapStart) forgiven.push([gapStart, Math.min(gapEnd, gapStart + forgiveSec)]);
  }
  const overlap = (list, a, b) => list.reduce((sum, [x, y]) => sum + Math.max(0, Math.min(y, b) - Math.max(x, a)), 0);
  const windows = Math.max(1, Math.ceil(singable / winSec));
  let credit = 0;
  for (let w = 0; w < windows; w++) {
    const a = intro + w * winSec, b = Math.min(end, a + winSec), len = Math.max(0.001, b - a);
    const sungHere = overlap(merged, a, b);
    if (sungHere >= 2) { credit += 1; continue; }
    credit += Math.min(1, sungHere / 2 + overlap(forgiven, a, b) / len);
  }
  return Math.max(0, Math.min(1, credit / windows));
}
function createSongScorer(opts = {}) {
  const introGraceSec = opts.introGraceSec ?? 10;
  const combo = createComboTracker();
  let startedAt = null, lastAt = null, sungSec = 0, qualitySum = 0, frames = 0, maxCombo = 1, intervals = [];
  return {
    get combo() { return combo.multiplier; },
    get maxCombo() { return maxCombo; },
    start(nowMs) { startedAt = lastAt = nowMs; sungSec = qualitySum = frames = 0; maxCombo = 1; intervals = []; combo.reset(); },
    push(score, nowMs) {
      if (startedAt == null) this.start(nowMs);
      const dt = Math.max(0, Math.min(1, (nowMs - lastAt) / 1000));
      lastAt = nowMs;
      combo.push(score, dt);
      maxCombo = Math.max(maxCombo, combo.multiplier);
      if (typeof score === 'number') {
        sungSec += dt; qualitySum += calibratedQuality(score) * dt; frames++;
        const t = (nowMs - startedAt) / 1000;
        intervals.push([Math.max(0, t - dt), t]);
      }
      return combo.multiplier;
    },
    finish(nowMs, durationSec) {
      if (frames < 5 || sungSec <= 0) return null;
      const elapsed = startedAt == null ? sungSec : Math.max(0, (nowMs - startedAt) / 1000);
      const singable = Math.max(1, (durationSec > 0 ? durationSec : elapsed) - introGraceSec);
      const presenceRatio = presenceRatioFromIntervals(intervals, singable, { introGraceSec });
      const tuningRaw = 70 * (qualitySum / sungSec);
      const comboBonus = Math.min(combo.bonus, 70 - tuningRaw);
      const tuning = Math.round(Math.min(70, tuningRaw + Math.max(0, comboBonus)));
      const presence = Math.round(30 * presenceRatio);
      return { total: Math.max(0, Math.min(100, tuning + presence)), tuning, presence,
        comboBonus: Math.round(Math.max(0, comboBonus) * 10) / 10, maxCombo,
        sungSec: Math.round(sungSec), presenceRatio: Math.round(presenceRatio * 100) / 100 };
    }
  };
}
/* ---------- rock meter estilo Guitar Hero 3 ----------
   Mostrador com três zonas (vermelho <40, amarelo 40–64, verde >=65; nota
   ciano também mora no verde). A agulha aponta conforme a nota ao vivo.
   A peça inteira só acende CIANO depois de 30s CONTÍNUOS no verde; sair do
   verde (ou silêncio) apaga o ciano e zera a contagem. */
/* Calibração da agulha pelo ARCO EXTERNO colorido (arco-escala.png, guia
   do Lukas): centro medido (150,152) na peça 303x199, banda colorida
   r80..112; fronteiras de matiz no meio da banda (r95): vermelho até
   -75°, laranja -75..-30°, amarelo -30..-15°, verde -15..+37°,
   ciano +37..+90° (ângulo a partir da vertical, -90 = ponta -100 da
   escala, +90 = ponta +100). Âncoras nota->ângulo pra ponta cair na cor
   da régua: 0 no início do vermelho, 40 no início do amarelo, 65 no
   início do verde, 100 no fim do ciano; interpolação linear entre elas. */
const ROCK_METER_ANCHORS = [[0, -90], [25, -82], [40, -30], [50, -22], [65, -15], [82, 10], [100, 90]];
function rockMeterAngle(score) {
  if (typeof score !== 'number') return -90;
  const s = Math.max(0, Math.min(100, score));
  for (let i = 1; i < ROCK_METER_ANCHORS.length; i++) {
    const [s1, a1] = ROCK_METER_ANCHORS[i - 1], [s2, a2] = ROCK_METER_ANCHORS[i];
    if (s <= s2) return a1 + ((s - s1) / (s2 - s1)) * (a2 - a1);
  }
  return 90;
}
function rockMeterZone(score) {
  if (typeof score !== 'number' || score < 40) return 'red';
  return score < 65 ? 'yellow' : 'green';
}
function createRockMeter(opts = {}) {
  const cyanAfterSec = opts.cyanAfterSec ?? 30;
  let greenSec = 0, angle = -90;
  return {
    get greenSec() { return greenSec; },
    get cyan() { return greenSec >= cyanAfterSec - 1e-6; },
    reset() { greenSec = 0; angle = -90; },
    push(score, dt) {
      const zone = rockMeterZone(score);
      if (zone === 'green' && dt > 0) greenSec += dt; else if (zone !== 'green') greenSec = 0;
      const target = rockMeterAngle(score);
      // agulha com inércia: persegue o alvo sem teletransportar
      const k = dt > 0 ? Math.min(1, dt * 6) : 1;
      angle += (target - angle) * k;
      return { angle, zone, cyan: this.cyan, greenSec };
    }
  };
}
/* Compat: média aparada antiga, mantida só pros testes/histórico simples. */
function finalScore(samples) {
  const valid = samples.filter(s => typeof s === 'number');
  if (valid.length < 5) return null;
  const sorted = [...valid].sort((a, b) => a - b);
  const trim = Math.floor(sorted.length * 0.1);
  const core = sorted.slice(trim, sorted.length - trim || undefined);
  return Math.round(core.reduce((a, b) => a + b, 0) / core.length);
}
/* Ranking da noite: acumula por identidade persistente (byId), não por nome
   nem por conexão — voltar pra sala continua somando pra mesma pessoa. */
/* Multiplicador do campeão (prestígio, NÃO mexe nos pontos): o líder do
   ranking exibe 2X, 4X, 6X... Cada rodada (música pontuada) em que o líder
   canta bem (nota >= 65, verde pra cima) E continua em primeiro, sobe +2X.
   Virar líder cantando bem já nasce 2X. Se o líder canta mal (<65) ou perde
   a liderança, o multiplicador reseta (novo líder começa do 2X se cantou
   bem na rodada em que assumiu, senão fica sem selo até cantar bem). */
function updateRanking(room, entry) {
  if (!room.ranking) room.ranking = {};
  if (entry.score == null) return room.ranking;
  const key = entry.byId || entry.by;
  const leaderBefore = rankingList(room)[0] || null;
  const cur = room.ranking[key] || { byId: key, name: entry.by, total: 0, songs: 0, best: 0 };
  cur.name = entry.by; cur.total += entry.score; cur.songs++; cur.best = Math.max(cur.best, entry.score);
  room.ranking[key] = cur;
  const leaderAfter = rankingList(room)[0] || null;
  const sangWell = entry.score >= 65;
  if (leaderAfter && leaderAfter.byId === key) {
    if (leaderBefore && leaderBefore.byId === key) {
      const prevMult = (room.champion && room.champion.byId === key) ? room.champion.mult : 0;
      room.champion = { byId: key, name: entry.by, mult: sangWell ? Math.max(2, prevMult + 2) : 0 };
    } else {
      room.champion = { byId: key, name: entry.by, mult: sangWell ? 2 : 0 };
    }
  } else if (leaderAfter) {
    // quem cantou não é o líder: se o líder não mudou, o selo dele fica;
    // se mudou sem ser quem cantou (não acontece somando pontos), reseta.
    if (!leaderBefore || leaderBefore.byId !== leaderAfter.byId)
      room.champion = { byId: leaderAfter.byId, name: leaderAfter.name, mult: 0 };
    else if (!room.champion || room.champion.byId !== leaderAfter.byId)
      room.champion = { byId: leaderAfter.byId, name: leaderAfter.name, mult: 0 };
  }
  return room.ranking;
}
function championMult(room) {
  const leader = rankingList(room)[0];
  if (!leader || !room.champion) return 0;
  // No palco o campeão é identificado pelo byId; no cliente o estado público
  // não traz IDs, então o palco marca forLeader já calculado.
  if (room.champion.forLeader === true) return room.champion.mult || 0;
  if (!leader.byId || room.champion.byId !== leader.byId) return 0;
  return room.champion.mult || 0;
}
function rankingList(room) {
  return Object.values((room && room.ranking) || {})
    .sort((a, b) => b.total - a.total || b.best - a.best || a.name.localeCompare(b.name));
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
/* ---------- modo leve (TV Box / TV fraca) ----------
   Detecta aparelho fraco pra cortar o que pesa: blur/sombras/gradientes
   sobre o vídeo, canvas grande redesenhado a cada quadro, FFT a cada
   100ms e rajada de buscas em paralelo. O usuário pode forçar ligar ou
   desligar pelo botão (fica salvo); sem escolha salva, vale o automático.
   Pontuação e regras NÃO mudam — só a frequência/resolução da medição. */
function detectLiteMode(env = {}) {
  const ua = String(env.userAgent || '').toLowerCase();
  const tvUa = /(smart-?tv|tizen|webos|web0s|android tv|google tv|tv box|bravia|fire ?tv|aft[a-z0-9]|chromecast|nettv|viera|aquos|hisense|roku|appletv|crkey|mibox|shield android tv)/.test(ua);
  if (tvUa) return true;
  if (env.saveData) return true;
  if (typeof env.deviceMemory === 'number' && env.deviceMemory > 0 && env.deviceMemory <= 2) return true;
  if (typeof env.hardwareConcurrency === 'number' && env.hardwareConcurrency > 0 && env.hardwareConcurrency <= 2) return true;
  return false;
}
function liteProfile(lite) {
  return lite
    ? { lite: true, scopeWidth: 480, scopeHeight: 80, scopeFps: 5, wavePoints: 64,
        micIntervalMs: 160, fftSize: 2048, fitEveryFrames: 4, pingMs: 20000,
        sweepMs: 30000, searchParallel: 3, needleStepDeg: 3 }
    : { lite: false, scopeWidth: 880, scopeHeight: 130, scopeFps: 10, wavePoints: 128,
        micIntervalMs: 100, fftSize: 4096, fitEveryFrames: 2, pingMs: 10000,
        sweepMs: 15000, searchParallel: 9, needleStepDeg: 1.2 };
}
const MAX_HISTORY = 20; // histórico/ranking não crescem sem limite na memória nem no broadcast
function trimRoom(room) {
  if (!room) return room;
  if (Array.isArray(room.history) && room.history.length > MAX_HISTORY)
    room.history = room.history.slice(-MAX_HISTORY);
  if (Array.isArray(room.queue) && room.queue.length > 50) room.queue = room.queue.slice(0, 50);
  return room;
}
/* ---------- segurança: o que sai do palco e o que ele aceita ----------
   O hash do PIN NUNCA sai do palco: nem no broadcast pros clientes, nem na
   resposta de takeover. Quem quer assumir o palco prova que sabe o PIN por
   desafio-resposta: o palco manda um nonce de uso único e o candidato devolve
   sha256(nonce + hashDoPin) — a prova capturada não serve pra outro nonce, e
   o hash em si nunca trafega. Os clientes também não recebem a identidade
   (clientId) nem o ID de conexão de ninguém: o estado público é montado por
   destinatário, com só uma flag "mine" no que é da própria pessoa. Sem isso,
   um participante poderia se passar pelo cantor (mic) ou voltar como outra
   pessoa. E tudo que o cliente manda é validado/limitado no palco: pedido e
   mic só da conexão que entrou na sala (mic só da conexão do cantor atual),
   textos e números com teto, e limite de taxa por conexão. */
const MAX_NAME_LEN = 24, MAX_TITLE_LEN = 120, MAX_WAVE_POINTS = 128, MAX_QUEUE = 50;
function isPlainObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function cleanText(value, maxLen) {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
  return cleaned || null;
}
function clampNumber(value, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(min, Math.min(max, value));
}
function isValidVideoId(v) { return typeof v === 'string' && /^[A-Za-z0-9_-]{11}$/.test(v); }
/* clientId é a identidade persistente (UUID ou u-...). O prefixo "stage:" é
   reservado ao palco: convidado reivindicando esse ID substituiria o palco
   na lista de pessoas. */
function isValidClientId(v) {
  return typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9:_-]{7,79}$/.test(v) && !v.startsWith('stage:');
}
function isValidIdentityId(v) { // inclui a identidade interna do palco
  return isValidClientId(v) || (typeof v === 'string' && /^stage:[A-Za-z0-9]{4,8}$/.test(v));
}
function validateJoin(data, fallbackId) {
  if (!isPlainObject(data)) return null;
  const clientId = isValidClientId(data.clientId) ? data.clientId
    : (typeof fallbackId === 'string' && fallbackId ? fallbackId.slice(0, 80) : null);
  if (!clientId) return null;
  return { clientId, name: cleanText(data.name, MAX_NAME_LEN) || 'Convidado' };
}
/* Pedido de música: só de quem entrou na sala, e "by/byId" vêm da conexão
   registrada no palco — nunca do que o cliente declara (senão daria pra
   pedir música no nome de outra pessoa). */
function validateSongRequest(data, person, queueLength) {
  if (!isPlainObject(data) || !person) return null;
  if (typeof queueLength === 'number' && queueLength >= MAX_QUEUE) return null;
  const title = cleanText(data.title, MAX_TITLE_LEN);
  if (!title || !isValidVideoId(data.videoId)) return null;
  return { by: cleanText(person.name, MAX_NAME_LEN) || 'Convidado',
    byId: person.clientId || person.id, title, videoId: data.videoId };
}
/* Frame de microfone: só é aceito da CONEXÃO que entrou com a identidade do
   cantor atual — o byId declarado na mensagem é ignorado. Valores são
   clampados (nota 0–100, combo 1–4, onda com no máximo 128 pontos em
   -1..1); nota fora do formato (string, NaN) rejeita o frame. Silêncio é
   score null e continua valendo (presença/combo dependem dele). */
function validateMicFrame(data, person, current) {
  if (!isPlainObject(data) || !person || !current || !current.byId) return null;
  const personId = person.clientId || person.id;
  if (!personId || personId !== current.byId) return null;
  let score = null;
  if (data.score != null) {
    score = clampNumber(data.score, 0, 100);
    if (score == null) return null;
    score = Math.round(score);
  }
  const comboRaw = clampNumber(data.combo, 1, 4);
  const wave = Array.isArray(data.wave)
    ? data.wave.slice(0, MAX_WAVE_POINTS).map(v => { const n = clampNumber(v, -1, 1); return n == null ? 0 : n; })
    : [];
  return { score, note: NOTE_NAMES.includes(data.note) ? data.note : null,
    combo: comboRaw == null ? 1 : Math.round(comboRaw), wave,
    by: cleanText(person.name, MAX_NAME_LEN) || 'Convidado', byId: personId };
}
/* Limite de taxa por chave (conexão + tipo de mensagem): janela deslizante
   simples. Mic manda ~6–10 frames/s; o teto fica bem acima do uso normal e
   bem abaixo de inundar o palco (TV fraca agradece). */
function createRateLimiter() {
  const hits = new Map();
  return {
    allow(key, now, max, windowMs) {
      const recent = (hits.get(key) || []).filter(t => now - t < windowMs);
      if (recent.length >= max) { hits.set(key, recent); return false; }
      recent.push(now); hits.set(key, recent); return true;
    },
    forgetPrefix(prefix) { for (const key of [...hits.keys()]) if (key.startsWith(prefix)) hits.delete(key); }
  };
}
/* Tentativas de takeover erradas: PIN tem só 4 números, então adivinhar tem
   que ser online e devagar. Depois de muitas falhas seguidas, o palco para
   de emitir desafios por um tempo (o dono espera um pouco e tenta de novo). */
function createAttemptLimiter(maxFailures, windowMs) {
  let failures = [];
  const prune = now => { failures = failures.filter(t => now - t < windowMs); };
  return {
    blocked(now) { prune(now); return failures.length >= maxFailures; },
    recordFailure(now) { prune(now); failures.push(now); return failures.length >= maxFailures; },
    reset() { failures = []; }
  };
}
function makeNonce() {
  try {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
  } catch (e) {
    return Date.now().toString(16) + Math.random().toString(16).slice(2, 18);
  }
}
/* Prova de conhecimento do PIN sem expor o hash: sha256 sobre nonce + hash.
   sha() é definida mais abaixo (WebCrypto); declaração de função é içada. */
async function takeoverProof(pinHash, nonce) { return sha('takeover:' + nonce + ':' + pinHash); }
async function verifyTakeoverProof(pinHash, nonce, proof) {
  if (!pinHash || typeof nonce !== 'string' || typeof proof !== 'string' || !/^[0-9a-f]{64}$/.test(proof)) return false;
  const expected = await takeoverProof(pinHash, nonce);
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ proof.charCodeAt(i);
  return diff === 0;
}
function sanitizeBreakdown(b) {
  if (!isPlainObject(b)) return null;
  const tuning = clampNumber(b.tuning, 0, 70), presence = clampNumber(b.presence, 0, 30);
  if (tuning == null || presence == null) return null;
  const maxCombo = clampNumber(b.maxCombo, 1, 4);
  return { tuning: Math.round(tuning), presence: Math.round(presence),
    maxCombo: maxCombo == null ? 1 : Math.round(maxCombo) };
}
function sanitizeSongEntry(it, recipientId, preserveIds) {
  if (!isPlainObject(it) || !isValidVideoId(it.videoId)) return null;
  const entry = { by: cleanText(it.by, MAX_NAME_LEN) || 'Convidado',
    title: cleanText(it.title, MAX_TITLE_LEN) || 'Vídeo do YouTube', videoId: it.videoId };
  if (preserveIds) { if (isValidIdentityId(it.byId)) entry.byId = it.byId; }
  else entry.mine = recipientId ? it.byId === recipientId : it.mine === true;
  if ('score' in it) { const s = clampNumber(it.score, 0, 100); entry.score = s == null ? null : Math.round(s); }
  if ('breakdown' in it) entry.breakdown = sanitizeBreakdown(it.breakdown);
  return entry;
}
/* Estado público da sala, montado por destinatário: sem pinHash, sem PIN,
   sem clientId/ID de conexão de ninguém — só "mine" no que é da pessoa. */
function publicRoom(room, recipientId) {
  const src = isPlainObject(room) ? room : {};
  const ranking = {};
  rankingList(src).slice(0, MAX_PEOPLE * 5).forEach((r, i) => {
    ranking['r' + i] = { name: cleanText(r.name, MAX_NAME_LEN) || 'Convidado',
      total: Math.round(clampNumber(r.total, 0, 100000) ?? 0),
      songs: Math.round(clampNumber(r.songs, 0, 1000) ?? 0),
      best: Math.round(clampNumber(r.best, 0, 100) ?? 0),
      mine: recipientId ? r.byId === recipientId : r.mine === true };
  });
  const leader = rankingList(src)[0] || null;
  const champ = isPlainObject(src.champion) ? src.champion : null;
  return {
    code: cleanText(src.code, 8) || '',
    people: (Array.isArray(src.people) ? src.people : []).slice(0, MAX_PEOPLE).map(p => ({
      name: cleanText(p && p.name, MAX_NAME_LEN) || 'Convidado',
      stage: !!(p && p.stage), connected: !p || p.connected !== false })),
    queue: (Array.isArray(src.queue) ? src.queue : []).slice(0, MAX_QUEUE)
      .map(it => sanitizeSongEntry(it, recipientId, false)).filter(Boolean),
    current: sanitizeSongEntry(src.current, recipientId, false),
    history: (Array.isArray(src.history) ? src.history : []).slice(-MAX_HISTORY)
      .map(it => sanitizeSongEntry(it, recipientId, false)).filter(Boolean),
    ranking,
    champion: champ ? { name: cleanText(champ.name, MAX_NAME_LEN) || 'Convidado',
      mult: Math.round(clampNumber(champ.mult, 0, 98) ?? 0),
      forLeader: champ.forLeader === true || !!(leader && leader.byId && champ.byId === leader.byId) } : null,
    mic: null
  };
}
function buildStateMessage(room, recipientId) { return { type: 'state', room: publicRoom(room, recipientId) }; }
/* Estado que CHEGA no cliente (pode vir de um palco falso se o verdadeiro
   caiu): mesma forma pública, com tudo clampado e qualquer ID removido. */
function sanitizePublicRoom(input) { return publicRoom(input, null); }
/* Sala completa transferida no takeover — só pra quem provou o PIN, porque
   a fila/ranking precisam dos byId pra continuar. Mesmo assim vai sem
   pinHash/PIN e com tudo validado/limitado. */
function sanitizeTransferredRoom(input) {
  const src = isPlainObject(input) ? input : {};
  const ranking = {};
  for (const r of Object.values(isPlainObject(src.ranking) ? src.ranking : {}).slice(0, MAX_PEOPLE * 5)) {
    if (!isPlainObject(r) || !isValidIdentityId(r.byId)) continue;
    ranking[r.byId] = { byId: r.byId, name: cleanText(r.name, MAX_NAME_LEN) || 'Convidado',
      total: Math.round(clampNumber(r.total, 0, 100000) ?? 0),
      songs: Math.round(clampNumber(r.songs, 0, 1000) ?? 0),
      best: Math.round(clampNumber(r.best, 0, 100) ?? 0) };
  }
  const champ = isPlainObject(src.champion) && isValidIdentityId(src.champion.byId) ? src.champion : null;
  return {
    code: cleanText(src.code, 8) || '',
    people: (Array.isArray(src.people) ? src.people : []).slice(0, MAX_PEOPLE)
      .filter(p => isPlainObject(p) && (isValidIdentityId(p.clientId) || typeof p.id === 'string'))
      .map(p => ({ id: typeof p.id === 'string' ? p.id.slice(0, 80) : '',
        clientId: isValidIdentityId(p.clientId) ? p.clientId : undefined,
        name: cleanText(p.name, MAX_NAME_LEN) || 'Convidado', stage: !!p.stage,
        connected: p.connected !== false,
        lastSeen: clampNumber(p.lastSeen, 0, Number.MAX_SAFE_INTEGER) ?? 0 })),
    queue: (Array.isArray(src.queue) ? src.queue : []).slice(0, MAX_QUEUE)
      .map(it => sanitizeSongEntry(it, null, true)).filter(Boolean),
    current: sanitizeSongEntry(src.current, null, true),
    history: (Array.isArray(src.history) ? src.history : []).slice(-MAX_HISTORY)
      .map(it => sanitizeSongEntry(it, null, true)).filter(Boolean),
    ranking,
    champion: champ ? { byId: champ.byId, name: cleanText(champ.name, MAX_NAME_LEN) || 'Convidado',
      mult: Math.round(clampNumber(champ.mult, 0, 98) ?? 0) } : null,
    mic: null
  };
}
function buildTakeoverOkMessage(room) { return { type: 'takeover-ok', room: sanitizeTransferredRoom(room) }; }
/* ---------- QR code da sala (geração 100% local, sem CDN/serviço) ----------
   Codifica só a URL de entrada com o código da sala (?sala=XXXX).
   PIN nunca entra no QR nem na URL. Encoder QR modo byte, correção M,
   versões 1–10 (URL publicada cabe na v4/v5). */
const QR_TOTAL_CW = [26, 44, 70, 100, 134, 172, 196, 242, 292, 346];
const QR_EC_PER_BLOCK = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26]; // nível M
const QR_NUM_BLOCKS = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5];             // nível M
const QR_REMAINDER_BITS = [0, 7, 7, 7, 7, 7, 0, 0, 0, 0];
const QR_ALIGN_CENTERS = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
  [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
function qrDataCapacityBits(version) {
  return (QR_TOTAL_CW[version - 1] - QR_EC_PER_BLOCK[version - 1] * QR_NUM_BLOCKS[version - 1]) * 8;
}
function gfMul(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) { z = (z << 1) ^ ((z >>> 7) * 0x11D); if (((y >>> i) & 1) !== 0) z ^= x; }
  return z;
}
function rsComputeDivisor(degree) {
  const result = new Array(degree).fill(0); result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < result.length; j++) {
      result[j] = gfMul(result[j], root);
      if (j + 1 < result.length) result[j] ^= result[j + 1];
    }
    root = gfMul(root, 0x02);
  }
  return result;
}
function rsComputeRemainder(data, divisor) {
  const result = new Array(divisor.length).fill(0);
  for (const b of data) {
    const factor = b ^ result.shift(); result.push(0);
    divisor.forEach((coef, i) => { result[i] ^= gfMul(coef, factor); });
  }
  return result;
}
function qrUtf8Bytes(text) {
  if (typeof TextEncoder !== 'undefined') return [...new TextEncoder().encode(text)];
  const s = unescape(encodeURIComponent(text));
  return [...s].map(c => c.charCodeAt(0));
}
function qrMatrix(text) {
  const bytes = qrUtf8Bytes(String(text));
  let version = 0;
  for (let v = 1; v <= 10; v++) {
    const countBits = v <= 9 ? 8 : 16;
    if (4 + countBits + bytes.length * 8 <= qrDataCapacityBits(v)) { version = v; break; }
  }
  if (!version) return null;
  // fluxo de bits: modo byte + tamanho + dados + terminador + padding
  const bits = [];
  const pushBits = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  pushBits(0x4, 4); pushBits(bytes.length, version <= 9 ? 8 : 16);
  bytes.forEach(b => pushBits(b, 8));
  const capBits = qrDataCapacityBits(version);
  pushBits(0, Math.min(4, capBits - bits.length));
  pushBits(0, (8 - bits.length % 8) % 8);
  for (let pad = 0xEC; bits.length < capBits; pad ^= 0xEC ^ 0x11) pushBits(pad, 8);
  const dataCw = [];
  for (let i = 0; i < bits.length; i += 8) dataCw.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  // blocos + correção Reed-Solomon + intercalação
  const numBlocks = QR_NUM_BLOCKS[version - 1], ecLen = QR_EC_PER_BLOCK[version - 1];
  const totalCw = QR_TOTAL_CW[version - 1];
  const shortBlockLen = Math.floor(totalCw / numBlocks);
  const numLong = totalCw % numBlocks;
  const divisor = rsComputeDivisor(ecLen);
  const blocks = []; let k = 0;
  for (let i = 0; i < numBlocks; i++) {
    const datLen = shortBlockLen - ecLen + (i >= numBlocks - numLong ? 1 : 0);
    const dat = dataCw.slice(k, k + datLen); k += datLen;
    blocks.push({ dat, ec: rsComputeRemainder(dat, divisor) });
  }
  const resultBits = [];
  const maxDat = Math.max(...blocks.map(b => b.dat.length));
  for (let i = 0; i < maxDat; i++)
    blocks.forEach(blk => { if (i < blk.dat.length) pushBitsInto(resultBits, blk.dat[i], 8); });
  for (let i = 0; i < ecLen; i++)
    blocks.forEach(blk => pushBitsInto(resultBits, blk.ec[i], 8));
  for (let i = 0; i < QR_REMAINDER_BITS[version - 1]; i++) resultBits.push(0);
  return qrDrawMatrix(version, resultBits);
}
function pushBitsInto(arr, val, len) { for (let i = len - 1; i >= 0; i--) arr.push((val >>> i) & 1); }
function qrDrawMatrix(version, dataBits) {
  const size = version * 4 + 17;
  let modules = Array.from({ length: size }, () => new Array(size).fill(false));
  let isFunc = Array.from({ length: size }, () => new Array(size).fill(false));
  const setFunc = (x, y, dark) => {
    if (x >= 0 && x < size && y >= 0 && y < size) { modules[y][x] = dark; isFunc[y][x] = true; }
  };
  // temporização
  for (let i = 0; i < size; i++) { setFunc(6, i, i % 2 === 0); setFunc(i, 6, i % 2 === 0); }
  // localizadores (3 cantos)
  const finder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const dist = Math.max(Math.abs(dx), Math.abs(dy));
      setFunc(cx + dx, cy + dy, dist !== 2 && dist !== 4);
    }
  };
  finder(3, 3); finder(size - 4, 3); finder(3, size - 4);
  // alinhamento
  const centers = QR_ALIGN_CENTERS[version - 1];
  for (const cy of centers) for (const cx of centers) {
    if ((cx === centers[0] && cy === centers[0]) ||
        (cx === centers[0] && cy === centers[centers.length - 1]) ||
        (cx === centers[centers.length - 1] && cy === centers[0])) continue;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++)
      setFunc(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }
  // reserva de formato (preenchida por máscara) + módulo escuro
  const drawFormat = (mask, mod) => {
    const data = mask; // nível M = 00 nos 2 bits altos
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const bitsVal = ((data << 10) | rem) ^ 0x5412;
    const getBit = i => ((bitsVal >>> i) & 1) !== 0;
    for (let i = 0; i <= 5; i++) mod[i][8] = getBit(i);
    mod[7][8] = getBit(6); mod[8][8] = getBit(7); mod[8][7] = getBit(8);
    for (let i = 9; i < 15; i++) mod[8][14 - i] = getBit(i);
    for (let i = 0; i < 8; i++) mod[8][size - 1 - i] = getBit(i);
    for (let i = 8; i < 15; i++) mod[size - 15 + i][8] = getBit(i);
    mod[size - 8][8] = true;
  };
  for (let i = 0; i < 9; i++) { isFunc[8][i] = true; isFunc[i][8] = true; }
  for (let i = 0; i < 8; i++) { isFunc[8][size - 1 - i] = true; isFunc[size - 1 - i][8] = true; }
  // informação de versão
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
    const bitsVal = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((bitsVal >>> i) & 1) !== 0;
      setFunc(size - 11 + i % 3, Math.floor(i / 3), dark);
      setFunc(Math.floor(i / 3), size - 11 + i % 3, dark);
    }
  }
  // dados em zigue-zague
  let bitIdx = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!isFunc[y][x] && bitIdx < dataBits.length) modules[y][x] = dataBits[bitIdx++] !== 0;
      }
    }
  }
  // máscaras: escolhe a de menor penalidade
  const maskBit = (mask, x, y) => {
    switch (mask) {
      case 0: return (x + y) % 2 === 0;
      case 1: return y % 2 === 0;
      case 2: return x % 3 === 0;
      case 3: return (x + y) % 3 === 0;
      case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
      case 5: return (x * y) % 2 + (x * y) % 3 === 0;
      case 6: return ((x * y) % 2 + (x * y) % 3) % 2 === 0;
      default: return ((x + y) % 2 + (x * y) % 3) % 2 === 0;
    }
  };
  let best = null, bestPenalty = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const trial = modules.map(row => row.slice());
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++)
      if (!isFunc[y][x] && maskBit(mask, x, y)) trial[y][x] = !trial[y][x];
    drawFormat(mask, trial);
    const p = qrPenalty(trial);
    if (p < bestPenalty) { bestPenalty = p; best = trial; }
  }
  return { version, size, modules: best };
}
function qrPenalty(modules) {
  const size = modules.length; let penalty = 0;
  const runHistory = new Array(7).fill(0);
  const finderPenalty = () => {
    const n = runHistory[1];
    const core = n > 0 && runHistory[2] === n && runHistory[3] === n * 3 &&
      runHistory[4] === n && runHistory[5] === n;
    return (core && runHistory[0] >= n * 4 && runHistory[6] >= n ? 40 : 0) +
           (core && runHistory[6] >= n * 4 && runHistory[0] >= n ? 40 : 0);
  };
  const linePenalty = get => {
    let p = 0, runColor = false, runLen = 0;
    runHistory.fill(0);
    for (let i = 0; i < size; i++) {
      if (get(i) === runColor) {
        runLen++;
        if (runLen === 5) p += 3; else if (runLen > 5) p++;
      } else {
        runHistory.pop(); runHistory.unshift(runLen);
        if (!runColor) p += finderPenalty();
        runColor = get(i); runLen = 1;
      }
    }
    if (runColor) { runHistory.pop(); runHistory.unshift(runLen); }
    else { runHistory.pop(); runHistory.unshift(runLen + size); }
    p += finderPenalty();
    return p;
  };
  for (let y = 0; y < size; y++) penalty += linePenalty(x => modules[y][x]);
  for (let x = 0; x < size; x++) penalty += linePenalty(y => modules[y][x]);
  for (let y = 0; y < size - 1; y++) for (let x = 0; x < size - 1; x++)
    if (modules[y][x] === modules[y][x + 1] && modules[y][x] === modules[y + 1][x] &&
        modules[y][x] === modules[y + 1][x + 1]) penalty += 3;
  let dark = 0;
  modules.forEach(row => row.forEach(c => { if (c) dark++; }));
  const total = size * size;
  const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
  penalty += k * 10;
  return penalty;
}
/* URL que o QR codifica: só o código da sala, nunca o PIN. */
function joinUrlFor(base, code) {
  const clean = String(base || '').split(/[?#]/)[0];
  return clean + '?sala=' + encodeURIComponent(String(code || '').trim().toUpperCase());
}
function parseSalaParam(search) {
  const m = String(search || '').match(/[?&]sala=([A-Za-z0-9]{4,6})(?:&|$)/);
  return m ? m[1].toUpperCase() : null;
}
if (typeof module !== 'undefined') module.exports = { makeCode, makePin, parseYouTubeId, detectPitch, createPitchTracker, freqToNote, frameScore, arrangementFit, calibratedQuality, createComboTracker, createSongScorer, presenceRatioFromIntervals, rockMeterAngle, rockMeterZone, createRockMeter, updateRanking, rankingList, championMult, scoreColor, scoreVerdict, finalVerdict, parseYouTubePlayerMessage, parseYouTubePlayerInfo, finalScore, peerIdFor, upsertIdentity, markOffline, purgeGhosts, normalizeSearchResults, parsePipedResults, parseInvidiousResults, invidiousHostsFromDiscovery, detectLiteMode, liteProfile, trimRoom, MAX_HISTORY, cleanText, clampNumber, isValidVideoId, isValidClientId, validateJoin, validateSongRequest, validateMicFrame, createRateLimiter, createAttemptLimiter, makeNonce, takeoverProof, verifyTakeoverProof, publicRoom, buildStateMessage, sanitizePublicRoom, sanitizeTransferredRoom, buildTakeoverOkMessage, qrMatrix, joinUrlFor, parseSalaParam, MAX_NAME_LEN, MAX_TITLE_LEN, MAX_WAVE_POINTS, MAX_QUEUE };

/* ---------- estado ---------- */
let mode = null;              // 'stage' | 'client'
let peer = null, stageConn = null;
let myName = 'Palco';
let myId = null;               // identidade persistente deste navegador
let sweepTimer = null, pingTimer = null;
let room = null;              // estado autoritativo no palco; espelho no cliente
let conns = new Map();        // palco: peerId -> conn
let pin = null, pinHash = null, pinShown = false; // pinHash nunca sai do palco
let connLimiter = createRateLimiter();            // limite de taxa por conexão
let takeoverChallenges = new Map();               // peerId -> {nonce, expiresAt} (uso único)
let takeoverAttempts = createAttemptLimiter(10, 10 * 60 * 1000);
let songScorer = createSongScorer(); // pontuação da música atual (palco)
let songDuration = 0;         // duração do vídeo (player), pra presença justa
let phoneCombo = createComboTracker(); let phoneLastAt = 0;
let rockMeter = createRockMeter(); let rockLastAt = 0; // medidor GH3 do palco
let micStream = null, micCtx = null, micTimer = null, prevMidi = null;
let lastMicAt = 0;
let liteMode = false, perf = liteProfile(false);
let lastScopeDrawAt = 0, lastNeedleAngle = null, lastMeterClass = '', lastMeterLabel = '';

function freshRoom(code) {
  return { code, people: [], queue: [], current: null, history: [], mic: null, ranking: {}, champion: null };
}
async function sha(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
const LS_IDENTITY = 'karaoke.identity.v1', LS_SESSION = 'karaoke.session.v1', LS_SEARCH_SRC = 'karaoke.searchSource.v1', LS_LITE = 'karaoke.liteMode.v1';
function resolveLiteMode() {
  try {
    const saved = localStorage.getItem(LS_LITE);
    if (saved === 'on') return true;
    if (saved === 'off') return false;
  } catch (e) {}
  return detectLiteMode({
    userAgent: navigator.userAgent,
    hardwareConcurrency: navigator.hardwareConcurrency,
    deviceMemory: navigator.deviceMemory,
    saveData: !!(navigator.connection && navigator.connection.saveData)
  });
}
function applyLiteMode() {
  liteMode = resolveLiteMode(); perf = liteProfile(liteMode);
  document.body.classList.toggle('lite', liteMode);
  const cv = $('scope');
  if (cv) { cv.width = perf.scopeWidth; cv.height = perf.scopeHeight; }
  for (const id of ['btn-lite-home', 'btn-lite-stage']) {
    const b = $(id); if (b) b.textContent = liteMode ? '🍃 Modo leve: ligado' : '🍃 Modo leve: desligado';
  }
  lastScopeDrawAt = 0; lastNeedleAngle = null;
  for (const id of ['mascot-video', 'home-mascot-video']) {
    const mv = $(id);
    if (mv) { if (liteMode) mv.pause(); else mv.play().catch(() => {}); }
  }
}
function toggleLiteMode() {
  try { localStorage.setItem(LS_LITE, liteMode ? 'off' : 'on'); } catch (e) {}
  applyLiteMode(); drawScope(null);
}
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
const msgTimers = {};
/* Avisos de evento (entrou na sala, pedido enviado, nota final...) somem
   sozinhos depois de 5s pra deixar a tela limpa. Mensagem que exige ação
   (erro, PIN errado, sala cheia, reconectando) fica até ser substituída:
   passe { persistent: true }. */
function msg(el, text, ok, opts = {}) {
  const box = $(el); if (!box) return;
  clearTimeout(msgTimers[el]);
  box.innerHTML = text ? `<div class="notice${ok ? ' ok' : ''}">${text}</div>` : '';
  if (text && !opts.persistent) {
    msgTimers[el] = setTimeout(() => {
      const notice = box.firstElementChild;
      if (!notice) return;
      notice.classList.add('fading');
      msgTimers[el] = setTimeout(() => { box.innerHTML = ''; }, 450);
    }, opts.ms || 5000);
  }
}
/* Toast do palco: aviso flutuante de evento (alguém entrou/voltou),
   some em 5s sem apagar mensagens importantes da faixa de avisos. */
let toastTimer = null;
function stageToast(text) {
  const el = $('stage-toast'); if (!el) return;
  clearTimeout(toastTimer);
  el.innerHTML = `<div class="toast">${text}</div>`;
  toastTimer = setTimeout(() => {
    const toast = el.firstElementChild;
    if (!toast) return;
    toast.classList.add('fading');
    toastTimer = setTimeout(() => { el.innerHTML = ''; }, 450);
  }, 5000);
}
/* QR da sala junto do código: celular lê e cai na entrada com a sala
   preenchida. Só o código vai na URL — PIN nunca. Geração local. */
let lastQrCode = null;
function qrBaseUrl() {
  const loc = window.location;
  if ((loc.protocol === 'http:' || loc.protocol === 'https:') &&
      loc.hostname !== 'localhost' && loc.hostname !== '127.0.0.1')
    return loc.origin + loc.pathname;
  return 'https://samukax7.github.io/karaoke-palco-e-sala/';
}
function drawQr(canvas, text) {
  const qr = qrMatrix(text);
  if (!canvas || !qr) return false;
  const quiet = 4, total = qr.size + quiet * 2;
  const scale = Math.max(1, Math.floor(canvas.width / total));
  const drawn = total * scale, off = Math.floor((canvas.width - drawn) / 2);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#000000';
  for (let y = 0; y < qr.size; y++) for (let x = 0; x < qr.size; x++)
    if (qr.modules[y][x]) ctx.fillRect(off + (x + quiet) * scale, off + (y + quiet) * scale, scale, scale);
  return true;
}
function renderStageQr(code) {
  if (!code || code === lastQrCode) return;
  lastQrCode = code;
  const url = joinUrlFor(qrBaseUrl(), code);
  drawQr($('stage-qr'), url);
  drawQr($('stage-qr-big'), url);
  const big = $('qr-overlay-code'); if (big) big.textContent = code;
  const box = $('btn-qr');
  if (box) box.title = 'Aponta a câmera do celular pra entrar na sala ' + code + ' — toca pra ampliar';
}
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
    renderStageQr(room.code);
    $('stage-pin').textContent = pinShown && pin ? pin : '••••';
    $('stage-count').textContent = count;
    $('queue-count').textContent = room.queue.length;
    // Listas do painel lateral só são montadas com o painel aberto: em TV
    // fraca, remontar fila/pessoas/histórico/ranking a cada broadcast
    // (escondidos atrás do vídeo) é trabalho jogado fora.
    const drawer = $('stage-drawer');
    if (drawer && drawer.classList.contains('open')) renderStageLists();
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
    const myIdx = room.queue.findIndex(it => it.mine);
    $('client-turn').textContent = room.current && room.current.mine ? '🎤 É a tua vez!'
      : myIdx >= 0 ? `Tua vez: faltam ${myIdx + (room.current ? 1 : 0)}` : 'Você ainda não pediu';
    const rank = rankingList(room);
    const myPos = rank.findIndex(r => r.mine);
    const champM = championMult(room);
    $('client-ranking').innerHTML = rank.length
      ? rank.map((r, i) => `<li>${i === 0 ? '👑' : (i + 1) + '.'} <span class="who">${esc(r.name)}</span>${i === 0 && champM >= 2 ? ` <b class="champ-mult">${champM}X</b>` : ''} — <b>${r.total}</b> <span class="small">(${r.songs} música${r.songs > 1 ? 's' : ''} · melhor ${r.best})</span>${r.mine ? ' <b>(você)</b>' : ''}</li>`).join('')
      : '<li class="small">Ninguém pontuou ainda. Canta uma pra abrir o placar!</li>';
    $('client-rank-pos').textContent = myPos >= 0 ? `🏆 Você está em ${myPos + 1}º no ranking da noite (${rank[myPos].total} pontos)` : '';
  }
}
function renderStageLists() {
  if (!room || mode !== 'stage') return;
  $('queue').innerHTML = queueHtml(room.queue);
  $('queue-empty').style.display = room.queue.length ? 'none' : '';
  $('people').innerHTML = room.people.map(p => `<li>${p.stage ? '🎬' : '🙋'} ${esc(p.name)}${p.connected === false ? ' <span class="small">(reconectando…)</span>' : ''}</li>`).join('');
  $('history').innerHTML = room.history.slice(-8).reverse().map(h =>
    `<li><span class="who">${esc(h.by)}</span> — ${esc(h.title)}<br><b>${h.score == null ? 'sem nota' : h.score + ' / 100'}</b>${h.breakdown ? ` <span class="small">(afinação ${h.breakdown.tuning}/70 · presença ${h.breakdown.presence}/30${h.breakdown.maxCombo > 1 ? ' · combo x' + h.breakdown.maxCombo : ''})</span>` : ''}</li>`).join('') || '<li class="small">Nenhuma nota ainda.</li>';
  renderRanking();
}
function rankingHtml() {
  const rank = rankingList(room);
  if (!rank.length) return '<p class="small">Ninguém pontuou ainda.</p>';
  const champM = championMult(room);
  return '<ol class="ranking-list">' + rank.map((r, i) =>
    `<li class="${i === 0 ? 'leader' : ''}"><span>${i === 0 ? '👑' : (i + 1) + 'º'}</span> <b>${esc(r.name)}</b>${i === 0 && champM >= 2 ? ` <b class="champ-mult">${champM}X</b>` : ''} <span class="rank-total">${r.total}</span> <span class="small">${r.songs} música${r.songs > 1 ? 's' : ''} · melhor ${r.best}</span></li>`).join('') + '</ol>';
}
function renderRanking() { const el = $('ranking'); if (el) el.innerHTML = rankingHtml(); }
let rankingTimer = null;
function showRankingOverlay() {
  const el = $('ranking-overlay'); if (!el || !rankingList(room).length) return;
  clearTimeout(rankingTimer);
  el.innerHTML = `<div class="ranking-card"><h2>🏆 Ranking da noite</h2>${rankingHtml()}<p class="small">Afinação até 70 · presença até 30 (janelas de 15s, silêncio curto perdoado) · combo premia constância · 👑 2X/4X/6X é o selo do campeão que segue em 1º cantando bem (prestígio, não mexe nos pontos)</p></div>`;
  el.className = 'ranking-overlay';
  rankingTimer = setTimeout(hideRankingOverlay, 6000);
}
function hideRankingOverlay() {
  clearTimeout(rankingTimer);
  const el = $('ranking-overlay'); if (el) { el.className = 'hidden'; el.innerHTML = ''; }
}
function setScore(score, note, combo) {
  // Medidor estilo GH3: sem número ao vivo, só a agulha nas zonas
  // vermelho/amarelo/verde. Ciano só acende a peça toda após 30s contínuos
  // no verde (ver createRockMeter). O número aparece no círculo final.
  const now = Date.now();
  const dt = rockLastAt ? Math.min(1, (now - rockLastAt) / 1000) : 0;
  rockLastAt = now;
  const m = rockMeter.push(typeof score === 'number' ? score : null, dt);
  const meter = $('rock-meter'), needle = $('rock-needle'), label = $('score-label');
  const cls = 'rock-meter zone-' + m.zone + (m.cyan ? ' cyan-lit' : '');
  if (meter && cls !== lastMeterClass) { meter.className = cls; lastMeterClass = cls; }
  // Agulha só mexe no DOM se andou de verdade (em TV fraca, cada repaint
  // do SVG sobre o vídeo custa); o estado interno continua exato.
  if (needle && (lastNeedleAngle == null || Math.abs(m.angle - lastNeedleAngle) >= perf.needleStepDeg)) {
    needle.style.transform = `translate(-29.2%,-83.3%) rotate(${(m.angle - 24.5).toFixed(1)}deg)`; // agulha recortada nasce a +24,5° da vertical; pivô = cubo (21,100) da peça 72x120
    lastNeedleAngle = m.angle;
  }
  const num = $('score-number');
  if (num) { const t = score == null ? '0' : String(Math.round(score)); if (num.textContent !== t) num.textContent = t; }
  if (!label) return;
  const text = score == null
    ? (combo > 1 ? `🔥 combo x${combo} — canta pra manter!` : 'medidor de afinação')
    : (note ? 'nota ' + note + ' · ' : '') + scoreVerdict(score)
      + (m.cyan ? ' · 💎 30s no verde!' : '')
      + (combo > 1 ? ` · 🔥 combo x${combo}` : '');
  if (text !== lastMeterLabel) { label.textContent = text; lastMeterLabel = text; }
}
function resetRockMeter() { rockMeter = createRockMeter(); rockLastAt = 0; setScore(null); }
function drawScope(wave, score) {
  const nowMs = Date.now();
  if (wave && nowMs - lastScopeDrawAt < 1000 / perf.scopeFps) return; // fps do osciloscópio
  if (typeof document !== 'undefined' && document.hidden && wave) return;
  lastScopeDrawAt = nowMs;
  const cv = $('scope'), ctx = cv.getContext('2d');
  const W = cv.width, H = cv.height, mid = H / 2;
  ctx.clearRect(0, 0, W, H);
  // Fundo, grade e moldura da cápsula são construídos em CSS;
  // o canvas desenha só o elemento vivo (onda + espectro).
  if (liteMode) { ctx.fillStyle = '#05020c'; ctx.fillRect(0, 0, W, H); }
  // Linha central ciano da referência.
  ctx.strokeStyle = liteMode ? '#155e75' : 'rgba(34,211,238,.55)'; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(6, mid); ctx.lineTo(W - 6, mid); ctx.stroke();
  if (!liteMode) { // notinha + brilhos, como na referência
    ctx.fillStyle = 'rgba(192,132,252,.9)'; ctx.font = `${Math.round(H * .22)}px sans-serif`;
    ctx.fillText('♪', W - H * .42, H * .30);
    ctx.fillStyle = 'rgba(240,171,252,.75)';
    [[.06,.30],[.30,.72],[.68,.24],[.90,.68]].forEach(([fx,fy]) => { ctx.beginPath(); ctx.arc(W*fx, H*fy, 1.8, 0, 7); ctx.fill(); });
  }
  if (!wave || !wave.length) return;
  const pts = wave.map((v, i) => [i / (wave.length - 1) * W, mid + v * H * 0.42]);
  const trace = () => {
    ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length - 1; i++) {
      const mx = (pts[i][0] + pts[i + 1][0]) / 2, my = (pts[i][1] + pts[i + 1][1]) / 2;
      ctx.quadraticCurveTo(pts[i][0], pts[i][1], mx, my);
    }
    ctx.lineTo(pts[pts.length - 1][0], pts[pts.length - 1][1]);
  };
  ctx.lineJoin = 'round'; ctx.lineCap = 'round';
  if (!liteMode) {
    // Espectro: barrinhas verticais espelhadas sob a onda (harmônicos da referência).
    ctx.strokeStyle = 'rgba(34,211,238,.38)'; ctx.lineWidth = 1.4;
    ctx.beginPath();
    for (let i = 0; i < pts.length; i += 2) {
      const amp = Math.abs(pts[i][1] - mid);
      ctx.moveTo(pts[i][0], mid - amp * .92); ctx.lineTo(pts[i][0], mid + amp * .92);
    }
    ctx.stroke();
    // Preenchimento translúcido entre a onda e o centro.
    trace(); ctx.lineTo(W, mid); ctx.lineTo(0, mid); ctx.closePath();
    const fill = ctx.createLinearGradient(0, 0, 0, H);
    fill.addColorStop(0, 'rgba(34,211,238,.20)'); fill.addColorStop(.5, 'rgba(34,211,238,.04)'); fill.addColorStop(1, 'rgba(168,85,247,.16)');
    ctx.fillStyle = fill; ctx.fill();
  }
  // Onda viva sempre ciano brilhante, núcleo quase branco (referência).
  // shadowBlur em canvas é dos efeitos mais caros em GPU fraca: fora no leve.
  ctx.strokeStyle = '#22d3ee'; ctx.lineWidth = liteMode ? 2 : 3.4;
  ctx.shadowColor = '#22d3ee'; ctx.shadowBlur = liteMode ? 0 : 14;
  trace(); ctx.stroke();
  if (!liteMode) { ctx.strokeStyle = 'rgba(224,254,255,.95)'; ctx.lineWidth = 1.3; ctx.shadowBlur = 6; trace(); ctx.stroke(); }
  ctx.shadowBlur = 0;
}

/* ---------- palco (host) ---------- */
function safeSend(conn, data) { try { if (conn && conn.open) conn.send(data); } catch (e) { /* conexão morreu no meio */ } }
function broadcast() {
  trimRoom(room);
  // Estado público montado por destinatário: sem pinHash, sem PIN e sem a
  // identidade/conexão de ninguém — só a flag "mine" do próprio destinatário.
  for (const c of conns.values()) {
    if (!c.open) continue;
    const person = room.people.find(p => p.id === c.peer);
    safeSend(c, buildStateMessage(room, person ? (person.clientId || person.id) : null));
  }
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
  room = freshRoom(code); songScorer = createSongScorer(); songDuration = 0;
  peer = new Peer(peerIdFor(code), { debug: 0 });
  peer.on('open', async () => {
    pinHash = await sha(code + ':' + pin);
    upsertPerson(peer.id, 'Palco', true);
    saveSession({ mode: 'stage', code, pin });
    if (sweepTimer) clearInterval(sweepTimer);
    sweepTimer = setInterval(() => { if (mode === 'stage' && room && purgeGhosts(room)) broadcast(); }, perf.sweepMs);
    show('stage'); render();
    msg('stage-msg', takeover ? 'Palco retomado nesta tela. 🎬' : `Sala criada! Código <b>${code}</b> e PIN <b>${pin}</b> — guarda o PIN pra retomar o palco em outro aparelho.`, true, takeover ? {} : { persistent: true });
  });
  peer.on('error', err => {
    if (err.type === 'unavailable-id') {
      // Já existe um palco com esse código: tenta assumir com o PIN.
      if (takeover) tryTakeover(code, roomPin);
      else { msg('home-msg', 'Esse código já está em uso — tenta criar de novo.', false, { persistent: true }); cleanup(); show('home'); }
    } else msg(mode === 'stage' ? 'stage-msg' : 'home-msg', 'Erro de conexão (' + err.type + '). Confere a internet e tenta de novo.', false, { persistent: true });
  });
  peer.on('connection', conn => {
    conn.on('open', () => conns.set(conn.peer, conn));
    conn.on('data', data => handleStageData(conn, data));
    conn.on('close', () => {
      if (conns.get(conn.peer) === conn) conns.delete(conn.peer);
      connLimiter.forgetPrefix(conn.peer + ':');
      takeoverChallenges.delete(conn.peer);
      // Não apaga a pessoa: ela fica "reconectando" por até 2 min e, ao voltar
      // com a mesma identidade, retoma o lugar e os pedidos sem duplicar.
      if (room) { markOffline(room, conn.peer); broadcast(); }
    });
  });
}
async function handleStageData(conn, data) {
  // Mensagem inválida é ignorada em silêncio: nunca derruba a sala.
  if (!room || !isPlainObject(data) || typeof data.type !== 'string') return;
  const now = Date.now();
  const person = room.people.find(p => p.id === conn.peer && !p.stage);
  try {
    if (data.type === 'mic') {
      // Mic manda ~6–10 frames/s; teto de 20/s por conexão.
      if (!connLimiter.allow(conn.peer + ':mic', now, 20, 1000)) return;
      const frame = validateMicFrame(data, person, room.current);
      if (!frame) return; // só a conexão do cantor atual pontua/mexe no medidor
      lastMicAt = now;
      const combo = songScorer.push(frame.score, now);
      setScore(frame.score, frame.note, combo);
      drawScope(frame.wave, frame.score);
      $('mic-status').textContent = `Microfone: celular de ${frame.by} 🎙`;
      return;
    }
    if (data.type === 'takeover-request' || data.type === 'takeover') {
      // Desafio-resposta: o palco emite um nonce de uso único; o candidato
      // prova que sabe o PIN sem mandar o hash (nem nada reutilizável).
      if (!connLimiter.allow(conn.peer + ':takeover', now, 6, 60000)) return;
      if (data.type === 'takeover-request') {
        if (takeoverAttempts.blocked(now)) { safeSend(conn, { type: 'takeover-denied' }); return; }
        const nonce = makeNonce();
        takeoverChallenges.set(conn.peer, { nonce, expiresAt: now + 30000 });
        safeSend(conn, { type: 'takeover-challenge', nonce });
        return;
      }
      const challenge = takeoverChallenges.get(conn.peer);
      takeoverChallenges.delete(conn.peer); // nonce é de uso único, acerte ou erre
      const ok = challenge && challenge.expiresAt >= now && data.nonce === challenge.nonce
        && await verifyTakeoverProof(pinHash, challenge.nonce, data.proof);
      if (ok) {
        takeoverAttempts.reset();
        safeSend(conn, buildTakeoverOkMessage(room)); // sala completa, sem pinHash
        msg('stage-msg', 'Outro aparelho assumiu o palco com o PIN. Esta tela saiu de cena.');
        setTimeout(() => { cleanup(); show('home'); }, 800);
      } else {
        takeoverAttempts.recordFailure(now);
        safeSend(conn, { type: 'takeover-denied' });
      }
      return;
    }
    // Demais mensagens: limite geral por conexão.
    if (!connLimiter.allow(conn.peer + ':msg', now, 60, 10000)) return;
    if (data.type === 'join') {
      const join = validateJoin(data, conn.peer);
      if (!join) return;
      const known = room.people.some(p => (p.clientId || p.id) === join.clientId);
      if (!known && room.people.filter(p => !p.stage).length >= MAX_PEOPLE - 1) {
        safeSend(conn, { type: 'full' }); return;
      }
      const { isNew } = upsertPerson(conn.peer, join.name, false, join.clientId);
      stageToast(isNew ? `🙋 <b>${esc(join.name)}</b> entrou na sala!` : `👋 <b>${esc(join.name)}</b> voltou pra sala!`);
      safeSend(conn, { type: 'joined', clientId: join.clientId, returning: !isNew });
      broadcast();
    } else if (data.type === 'ping') {
      if (person) { person.connected = true; person.lastSeen = now; }
    } else if (data.type === 'request') {
      if (!connLimiter.allow(conn.peer + ':request', now, 20, 60000)) return;
      const song = validateSongRequest(data, person, room.queue.length);
      if (!song) return;
      room.queue.push(song);
      broadcast();
    }
    // tipo desconhecido: ignora
  } catch (e) { /* mensagem malformada não derruba a sala */ }
}
function tryTakeover(code, roomPin) {
  // Palco antigo ainda online: pede a vez provando o PIN por desafio-resposta
  // (o hash do PIN nunca trafega). Se ninguém responder, o palco antigo caiu
  // — assume o ID da sala e a galera reconecta (ver limitações no README:
  // sem servidor, quem sabe o código pode reivindicar um palco caído).
  const tmp = new Peer({ debug: 0 });
  let settled = false;
  const assumeAfterFall = () => {
    if (settled) return; settled = true;
    try { tmp.destroy(); } catch (e) {}
    startStage(code, roomPin, false);
    msg('stage-msg', 'Palco retomado. Se a galera ainda estiver na sala, ela reconecta sozinha; a fila antiga só volta se alguém ainda estiver conectado.', true);
  };
  tmp.on('open', () => {
    const conn = tmp.connect(peerIdFor(code), { reliable: true });
    const timer = setTimeout(assumeAfterFall, 4000);
    conn.on('open', () => conn.send({ type: 'takeover-request' }));
    conn.on('data', async data => {
      if (settled || !isPlainObject(data)) return;
      if (data.type === 'takeover-challenge' && typeof data.nonce === 'string') {
        const myHash = await sha(code + ':' + roomPin);
        conn.send({ type: 'takeover', nonce: data.nonce, proof: await takeoverProof(myHash, data.nonce) });
      } else if (data.type === 'takeover-ok') {
        settled = true; clearTimeout(timer); tmp.destroy();
        const transferred = sanitizeTransferredRoom(data.room);
        setTimeout(() => { // espera o palco antigo liberar o ID
          startStage(code, roomPin, false);
          const iv = setInterval(() => { if (peer && peer.open) { room = trimRoom(transferred); room.people.forEach(p => { if (!p.stage) { p.connected = false; p.lastSeen = Date.now(); } }); upsertPerson(peer.id, 'Palco', true); broadcast(); clearInterval(iv); } }, 300);
        }, 1200);
      } else if (data.type === 'takeover-denied') {
        settled = true; clearTimeout(timer); tmp.destroy(); cleanup(); show('home');
        msg('home-msg', 'PIN errado pra esse palco (ou tentativas demais — espera um pouco). Confere o código e o PIN.', false, { persistent: true });
      }
    });
  });
  tmp.on('error', err => {
    if (settled) return;
    // O palco caiu entre a tentativa de assumir o ID e o pedido: assume.
    if (err && err.type === 'peer-unavailable') { assumeAfterFall(); return; }
    settled = true;
    msg('home-msg', 'Não consegui falar com o palco dessa sala. Confere o código.', false, { persistent: true });
  });
}

/* ---------- cliente ---------- */
function startClient(code, name) {
  mode = 'client'; myName = name;
  myId = saveIdentityName(name).id;
  saveSession({ mode: 'client', code, name });
  room = freshRoom(code);
  peer = new Peer({ debug: 0 });
  peer.on('open', () => connectToStage(code, name));
  peer.on('error', err => msg('client-msg', 'Erro de conexão (' + err.type + ').', false, { persistent: true }));
}
function connectToStage(code, name) {
  stageConn = peer.connect(peerIdFor(code), { reliable: true });
  let opened = false;
  const timer = setTimeout(() => { if (!opened) msg('client-msg', 'O palco não respondeu. Confere o código e se o palco está aberto na TV/PC.', false, { persistent: true }); }, 6000);
  stageConn.on('open', () => {
    opened = true; clearTimeout(timer);
    show('client');
    stageConn.send({ type: 'join', name, clientId: myId });
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = setInterval(() => sendToStage({ type: 'ping', clientId: myId }), perf.pingMs);
    msg('client-msg', `Você entrou na festa <b>${code}</b>! 🎉`, true);
  });
  stageConn.on('data', data => {
    if (!isPlainObject(data)) return;
    if (data.type === 'state') { room = trimRoom(sanitizePublicRoom(data.room)); render(); }
    else if (data.type === 'joined') msg('client-msg', data.returning ? 'Você voltou pra festa — mesmo lugar, sem duplicar. 🎉' : `Você entrou na festa <b>${code}</b>! 🎉`, true);
    else if (data.type === 'full') msg('client-msg', 'A sala já está cheia (10 pessoas). Espera alguém sair.', false, { persistent: true });
  });
  stageConn.on('close', () => {
    // Palco trocou de aparelho ou caiu: tenta reconectar no mesmo código.
    msg('client-msg', 'O palco caiu ou trocou de aparelho — reconectando…', false, { persistent: true });
    setTimeout(() => { if (mode === 'client') connectToStage(code, name); }, 2500);
  });
}
function sendToStage(data) { if (stageConn && stageConn.open) stageConn.send(data); }

/* ---------- fila / player (palco) ---------- */
function requestSong(song) {
  const title = cleanText(song && song.title, MAX_TITLE_LEN);
  if (!title || !isValidVideoId(song && song.videoId)) return;
  if (mode === 'stage') {
    if (room.queue.length >= MAX_QUEUE) return;
    room.queue.push({ by: 'Palco', byId: 'stage:' + room.code, title, videoId: song.videoId }); broadcast();
  } else {
    sendToStage({ type: 'request', title, videoId: song.videoId });
    msg('client-msg', `Pedido enviado: <b>${esc(title)}</b> 🎵`, true);
  }
}
let playerToken = 0; // invalida eventos de um vídeo que já saiu de cena
function playCurrent() {
  const box = $('video-box');
  const token = ++playerToken;
  box.querySelectorAll('iframe').forEach(f => f.remove());
  $('video-empty').style.display = room.current ? 'none' : '';
  if (!room.current) return;
  const iframe = document.createElement('iframe');
  iframe.id = 'yt-player';
  iframe.dataset.token = String(token);
  iframe.src = `https://www.youtube.com/embed/${room.current.videoId}?autoplay=1&rel=0&playsinline=1&iv_load_policy=3&enablejsapi=1&origin=${encodeURIComponent(location.origin)}`;
  iframe.allow = 'autoplay; encrypted-media; fullscreen; picture-in-picture';
  iframe.allowFullscreen = true;
  // Handshake da IFrame API: sem o "listening", o embed não manda os
  // eventos de estado (inclusive o de fim do vídeo) pra página.
  iframe.onload = () => {
    const hello = () => { try { iframe.contentWindow.postMessage(JSON.stringify({ event: 'listening', id: 'yt-player' }), 'https://www.youtube.com'); } catch (e) {} };
    hello();
    // Repete por alguns segundos: se o player ainda estava acordando no
    // primeiro "listening", um dos próximos pega — sem isso o fim do
    // vídeo pode passar batido.
    let tries = 0;
    const iv = setInterval(() => {
      if (++tries > (liteMode ? 5 : 10) || token !== playerToken || !room || !room.current) { clearInterval(iv); return; }
      hello();
    }, liteMode ? 2000 : 1000);
  };
  box.appendChild(iframe);
}
/* Fim natural do vídeo: o player avisa (estado 0 = ENDED) e a música
   encerra sozinha, exibindo a nota no círculo — sem precisar apertar nada.
   Só aceita evento do iframe atual, da origem do YouTube, com música rolando. */
function onYouTubeMessage(event) {
  if (mode !== 'stage' || !room || !room.current) return;
  if (!/^https:\/\/(www\.)?youtube(-nocookie)?\.com$/.test(event.origin || '')) return;
  const iframe = $('yt-player');
  if (!iframe || event.source !== iframe.contentWindow) return;
  if (Number(iframe.dataset.token) !== playerToken) return;
  const info = parseYouTubePlayerInfo(event.data);
  if (!info) return;
  if (info.duration) songDuration = info.duration;
  if (info.state === 0) finishCurrent(true, 'ended');
}
let finalScoreTimer = null;
function showFinalScore(score, by, gaveUp, breakdown) {
  const el = $('final-score'); if (!el) return;
  clearTimeout(finalScoreTimer);
  if (score == null) { el.className = 'hidden'; el.innerHTML = ''; return; }
  const color = scoreColor(score);
  el.className = 'final-score ' + color;
  el.innerHTML = `<div class="final-circle"><div class="final-by">🏆 ${esc(by)}</div>` +
    `<div class="final-number">${score}</div><div class="final-of">de 100</div>` +
    `<div class="final-verdict">${esc(finalVerdict(score, gaveUp))}</div>` +
    (breakdown ? `<div class="final-breakdown">Afinação ${breakdown.tuning}/70 · Presença ${breakdown.presence}/30${breakdown.maxCombo > 1 ? ` · 🔥 combo x${breakdown.maxCombo}` : ''}</div>` : '') +
    `</div>`;
  finalScoreTimer = setTimeout(hideFinalScore, 6000);
}
function hideFinalScore() {
  clearTimeout(finalScoreTimer);
  const el = $('final-score'); if (el) { el.className = 'hidden'; el.innerHTML = ''; }
}
function callNext() {
  if (!room.queue.length || room.current) return;
  hideFinalScore(); hideRankingOverlay();
  room.current = room.queue.shift(); songScorer = createSongScorer(); songScorer.start(Date.now()); songDuration = 0; prevMidi = null;
  resetRockMeter(); drawScope(null);
  playCurrent(); broadcast();
}
/* reason: 'ended' = vídeo acabou sozinho; 'gave-up' = botão Encerrar antes
   da hora (nota + "aah, você desistiu"); 'skip' = pular sem nota. */
function finishCurrent(withScore, reason = 'gave-up') {
  if (!room.current) return;
  const gaveUp = reason === 'gave-up';
  const breakdown = withScore ? songScorer.finish(Date.now(), songDuration) : null;
  const score = breakdown ? breakdown.total : null;
  const entry = { ...room.current, score, breakdown };
  room.history.push(entry); trimRoom(room);
  if (score != null) updateRanking(room, entry);
  msg('stage-msg', score == null
    ? (gaveUp
      ? `😅 Aah, ${esc(room.current.by)}, você desistiu — e sem amostras de microfone, ficou sem nota.`
      : `🎤 ${esc(room.current.by)} terminou — sem amostras de microfone, sem nota.`)
    : (gaveUp
      ? `😅 Aah, ${esc(room.current.by)}, você desistiu… mas tirou <b>${score} / 100</b>!`
      : `🏆 ${esc(room.current.by)} tirou <b>${score} / 100</b>!`), true);
  const singer = room.current.by;
  room.current = null; songScorer = createSongScorer(); songDuration = 0;
  setScore(score); playCurrent(); broadcast();
  if (withScore && score != null) {
    showFinalScore(score, singer, gaveUp, breakdown);
    setTimeout(() => { if (room && !room.current) showRankingOverlay(); }, 6200);
  } else if (reason !== 'skip') showRankingOverlay();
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
  // No modo leve, nada de rajada de 9 buscas simultâneas numa TV fraca:
  // poucas tentativas por rodada, as outras só se as primeiras falharem.
  const par = perf.searchParallel;
  rounds.push([searchViaServerless(q),
    ...attemptsFor(PIPED_HOSTS.slice(0, Math.max(1, par - 2))),
    ...attemptsFor(invidious.slice(0, 1))]);
  rounds.push(attemptsFor([...PIPED_HOSTS.slice(Math.max(1, par - 2)), ...invidious.slice(1)]));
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
    b.innerHTML = `<img loading="lazy" decoding="async" src="${esc(r.thumb)}" alt=""><span>${esc(r.title)}<small>${esc(r.channel || '')}</small></span>`;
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
  const analyser = micCtx.createAnalyser(); analyser.fftSize = perf.fftSize; // 4096 normal (grave preciso); 2048 no leve
  src.connect(analyser);
  const buf = new Float32Array(analyser.fftSize);
  const tracker = createPitchTracker(3);
  $(statusEl).textContent = 'Microfone ligado 🎙 — canta!';
  let frameNo = 0, cachedFit = null;
  micTimer = setInterval(() => {
    if (document.hidden) return; // aba/TV em segundo plano não processa áudio à toa
    frameNo++;
    analyser.getFloatTimeDomainData(buf);
    const raw = detectPitch(buf, micCtx.sampleRate);
    // FFT do encaixe com o arranjo é a parte pesada: recalcula só a cada
    // N quadros e reusa o último valor (a regra de pontuação é a mesma).
    if (raw) {
      if (frameNo % perf.fitEveryFrames === 1) cachedFit = arrangementFit(buf, micCtx.sampleRate, raw.freq);
      raw.fit = cachedFit;
    } else cachedFit = null;
    const det = tracker.push(raw);
    // onda fiel: 128 pontos com o pico de cada fatia, normalizada pelo pico
    // da janela (sem achatar nem estourar), preservando o desenho da voz.
    let peak = 0; for (let i = 0; i < buf.length; i++) peak = Math.max(peak, Math.abs(buf[i]));
    const gain = peak > 0.02 ? Math.min(6, 0.9 / peak) : 3;
    const wave = [], slice = Math.floor(buf.length / perf.wavePoints);
    for (let i = 0; i < perf.wavePoints; i++) {
      let v = 0;
      for (let j = 0; j < slice; j++) { const s = buf[i * slice + j]; if (Math.abs(s) > Math.abs(v)) v = s; }
      wave.push(Math.max(-1, Math.min(1, v * gain)));
    }
    if (!det) { onFrame(null, wave); return; }
    const f = frameScore(det, prevMidi); prevMidi = f.midi;
    onFrame(f, wave);
  }, perf.micIntervalMs);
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
  peer = stageConn = room = pin = pinHash = null; mode = null; songScorer = createSongScorer(); songDuration = 0;
  connLimiter = createRateLimiter(); takeoverChallenges = new Map(); takeoverAttempts = createAttemptLimiter(10, 10 * 60 * 1000);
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
    if (code.length < 4 || p.length < 4) { msg('home-msg', 'Põe o código da sala e o PIN de 4 números.', false, { persistent: true }); return; }
    cleanup(); startStage(code, p, true);
  };
  $('btn-join').onclick = () => {
    const code = $('in-code').value.trim().toUpperCase();
    const name = $('in-name').value.trim() || 'Convidado';
    if (code.length < 4) { msg('home-msg', 'Põe o código da sala que tá na tela do palco.', false, { persistent: true }); return; }
    cleanup(); startClient(code, name);
  };
  $('btn-pin').onclick = () => { pinShown = !pinShown; render(); };
  $('btn-full').onclick = () => document.documentElement.requestFullscreen && document.documentElement.requestFullscreen();
  $('btn-leave-stage').onclick = () => { clearSession(); cleanup(); show('home'); };
  $('btn-leave-client').onclick = () => { clearSession(); cleanup(); show('home'); };
  window.addEventListener('message', onYouTubeMessage);
  $('btn-call').onclick = callNext;
  $('btn-finish').onclick = () => finishCurrent(true, 'gave-up');
  $('btn-skip').onclick = () => { if (room.current) finishCurrent(false, 'skip'); else if (room.queue.length) { room.queue.shift(); broadcast(); } };
  document.querySelectorAll('[data-search]').forEach(b => b.onclick = () => doSearch(b.dataset.search));
  document.querySelectorAll('[data-link]').forEach(b => b.onclick = () => doLink(b.dataset.link));
  for (const which of ['stage', 'client']) $(which + '-q').addEventListener('keydown', e => { if (e.key === 'Enter') doSearch(which); });

  $('btn-stage-mic').onclick = async e => {
    const on = await toggleMic('mic-status', (f, wave) => {
      lastMicAt = Date.now();
      const combo = room && room.current ? songScorer.push(f ? f.score : null, Date.now()) : 1;
      setScore(f ? f.score : null, f && f.note, combo); drawScope(wave, f ? f.score : null);
    });
    e.target.textContent = on ? '🎙 Desligar microfone do palco' : '🎙 Ligar microfone do palco';
  };
  $('btn-phone-mic').onclick = async e => {
    phoneCombo = createComboTracker(); phoneLastAt = Date.now();
    const on = await toggleMic('phone-mic-status', (f, wave) => {
      const now = Date.now();
      const combo = phoneCombo.push(f ? f.score : null, Math.min(1, (now - phoneLastAt) / 1000));
      phoneLastAt = now;
      const el = $('client-score');
      el.textContent = f ? f.score : '--';
      el.className = 'score ' + (f ? ({ cyan: 'cyan-t', green: 'green', yellow: 'yellow', red: 'red' })[scoreColor(f.score)] : 'cyan-t');
      $('client-combo').textContent = combo > 1 ? `🔥 combo x${combo} — mantém no verde/ciano!` : 'combo: canta 5s no verde/ciano pra multiplicar';
      sendToStage({ type: 'mic', score: f ? f.score : null, note: f && f.note, combo, wave });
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
    if (opening) { renderStageLists(); $(targetId).scrollIntoView({ behavior: liteMode ? 'auto' : 'smooth', block: 'start' }); }
  };
  $('btn-drawer-search').onclick = () => toggleDrawer('drawer-search');
  $('btn-drawer-queue').onclick = () => toggleDrawer('drawer-queue');
  $('btn-drawer-close').onclick = () => setDrawer(false);
  applyLiteMode();
  for (const id of ['btn-lite-home', 'btn-lite-stage']) { const b = $(id); if (b) b.onclick = toggleLiteMode; }
  const qrOverlay = $('qr-overlay');
  if ($('btn-qr') && qrOverlay) {
    $('btn-qr').onclick = () => qrOverlay.classList.remove('hidden');
    qrOverlay.onclick = () => qrOverlay.classList.add('hidden');
  }
  renderResume();
  const salaParam = parseSalaParam(window.location.search);
  if (salaParam) {
    $('in-code').value = salaParam;
    msg('home-msg', '📷 Sala <b>' + esc(salaParam) + '</b> pelo QR — põe teu nome e toca em Entrar!', true, { persistent: true });
    const nameInput = $('in-name');
    const joinCard = nameInput && nameInput.closest('.card');
    if (joinCard) joinCard.scrollIntoView({ block: 'center' });
    if (nameInput && !nameInput.value) nameInput.focus({ preventScroll: true });
    else if ($('btn-join')) $('btn-join').focus({ preventScroll: true });
  }
  drawScope(null);
}
