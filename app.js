const $ = id => document.getElementById(id);
const COLORS = { green: '#15803d', orange: '#b45309', red: '#c81e1e' };
const COUNT_IN = 4;
const FFT = 2048;

// ---------- Saved data ----------
const load = (key, fallback) => {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
};
let home = load('home', 50);
const saveHome = value => {
  home = Math.min(HOME_MAX, Math.max(HOME_MIN, value));
  localStorage.setItem('home', JSON.stringify(home));
  showKey();
};

// ---------- Audio ----------
let ctx, mic, run;   // run = whatever is happening now: finding range, listening or humming

function audio() {
  ctx ??= new AudioContext({ sampleRate: 48000 });
  ctx.resume();
}

async function openMic() {
  if (!navigator.mediaDevices) throw new Error('The microphone only works from http://localhost.');
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  });
  const source = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = FFT;
  source.connect(analyser);   // never connected to the speakers
  const latency = stream.getAudioTracks()[0]?.getSettings().latency || 0;
  const buf = new Float32Array(FFT);
  return {
    // Pitch now, stamped with the moment it was hummed: the middle of the window, less the mic delay.
    read() {
      analyser.getFloatTimeDomainData(buf);
      const hz = detectPitch(buf, ctx.sampleRate);
      return { t: ctx.currentTime - FFT / 2 / ctx.sampleRate - latency, midi: hz === null ? null : hzToMidi(hz) };
    },
    close() {
      source.disconnect();
      stream.getTracks().forEach(track => track.stop());
    },
  };
}

function pianoTone(out, midi, at, duration, volume = 0.3) {
  const gain = ctx.createGain();
  gain.connect(out);
  gain.gain.setValueAtTime(0, at);
  gain.gain.linearRampToValueAtTime(volume, at + 0.012);
  gain.gain.setTargetAtTime(volume * 0.25, at + 0.012, 0.5);
  gain.gain.setTargetAtTime(0, at + duration - 0.05, 0.03);
  [1, 0.45, 0.22, 0.1, 0.05].forEach((level, i) => {
    const osc = ctx.createOscillator(), part = ctx.createGain();
    osc.frequency.value = midiToHz(midi) * (i + 1);
    part.gain.value = level;
    osc.connect(part).connect(gain);
    osc.start(at);
    osc.stop(at + duration + 0.2);
  });
}

// ---------- Starting and stopping ----------
function stopRun() {
  if (run) {
    cancelAnimationFrame(run.raf);
    run.out?.disconnect();
  }
  run = null;
  mic?.close();
  mic = null;
  setBusy(false);
}

function setBusy(busy) {
  for (const id of ['listen', 'hum', 'which', 'bpm', 'findRange', 'keyUp', 'keyDown']) $(id).disabled = busy;
  $('stop').disabled = !busy;
  $('hint').textContent = '';
}

// Starts a run, opening the mic if asked. Returns null if it failed or was cancelled meanwhile.
async function startRun(needsMic) {
  stopRun();
  say('');
  audio();
  setBusy(true);
  const mine = run = {};
  if (needsMic) {
    try {
      const opened = await openMic();
      if (run !== mine) { opened.close(); return null; }
      mic = opened;
    } catch (e) {
      if (run !== mine) return null;
      stopRun();
      say(e.name === 'NotAllowedError' ? 'Microphone access is blocked. Click the icon left of the address, allow the microphone, and try again.'
        : e.name === 'NotFoundError' ? 'No microphone found. Plug one in and try again.'
        : 'Could not open the microphone. ' + e.message);
      return null;
    }
  }
  mine.out = ctx.createGain();
  mine.out.connect(ctx.destination);
  return mine;
}

function say(text) {
  $('message').textContent = text;
  $('message').hidden = !text;
}

// ---------- 1. Range ----------
function showKey() {
  $('keyName').textContent = noteName(home);
  $('keyRange').textContent = `The tune goes from ${noteName(home + LOWEST)} up to ${noteName(home + HIGHEST)}.`;
  $('keyDown').disabled = home <= HOME_MIN;
  $('keyUp').disabled = home >= HOME_MAX;
}

async function findRange() {
  $('rangeStatus').textContent = '';
  const mine = await startRun(true);
  if (!mine) return;
  const frames = [], began = ctx.currentTime;
  const tick = () => {
    const frame = mic.read();
    if (frame.t >= began) frames.push(frame);
    const low = steadyNote(frames, frame.t);
    if (low !== null) {
      stopRun();
      const wanted = Math.round(low) + 2 - LOWEST;
      saveHome(wanted);
      $('rangeStatus').textContent = `Your lowest note is about ${noteName(Math.round(low))}. ` +
        (home === wanted ? 'The key is set. Go to Practise.' : 'That is outside what this app can follow, so I set the nearest key it can.');
    } else if (ctx.currentTime - began > 20) {
      stopRun();
      showKey();
      $('rangeStatus').textContent = 'I could not hear one steady note. Move closer to the mic and try again.';
    } else {
      $('rangeStatus').textContent = frame.midi === null ? 'Listening… hum now.' : `Hearing ${noteName(Math.round(frame.midi))}… keep holding it.`;
      mine.raf = requestAnimationFrame(tick);
    }
  };
  tick();
}

// ---------- 2. Practise ----------
const chosen = () => {
  const which = $('which').value === 'all' ? 'all' : Number($('which').value);
  const bpm = Number($('bpm').value);
  return { which, bpm, notes: buildNotes(which, home, bpm) };
};

async function start(humming) {
  const mine = await startRun(humming);
  if (!mine) return;
  Object.assign(mine, chosen(), { humming, frames: [] });
  const beat = 60 / mine.bpm;
  const begin = ctx.currentTime + 0.15;
  mine.zero = begin + (humming ? COUNT_IN * beat : 0);   // audio-clock time of the first note
  if (humming) {
    for (let i = 0; i < COUNT_IN; i++) pianoTone(mine.out, mine.notes[0].midi, begin + i * beat, 0.2);
  } else {
    for (const n of mine.notes) pianoTone(mine.out, n.midi, mine.zero + n.start, n.end - n.start);
  }
  const tick = () => {
    // What you hear lags the audio clock by outputLatency, so everything is timed to what you hear.
    const zero = mine.zero + (ctx.outputLatency || 0);
    const now = ctx.currentTime - zero;
    if (humming) {
      const frame = mic.read();
      frame.t -= zero;
      if (frame.t >= 0) mine.frames.push(frame);
      showHint(mine, now, beat);
    }
    draw(mine.notes, now, mine.frames);
    if (now > mine.notes.at(-1).end + 0.4) return finish(mine);
    mine.raf = requestAnimationFrame(tick);
  };
  tick();
}

const grade = error => Math.abs(error) <= 0.5 ? 'green' : Math.abs(error) <= 1 ? 'orange' : 'red';
const noteAt = (notes, t) => notes.find(n => t >= n.start && t < n.end);

function showHint(mine, now, beat) {
  const hint = $('hint');
  hint.className = '';
  if (now < 0) {
    hint.textContent = Math.min(COUNT_IN, Math.max(1, COUNT_IN + 1 + Math.floor(now / beat)));
    return;
  }
  const recent = mine.frames.slice(-6);
  const note = recent.length && noteAt(mine.notes, recent.at(-1).t);
  if (!note) { hint.textContent = ''; return; }
  // Median of the last few readings on this note, so the hint doesn't flicker.
  const pitches = recent.filter(f => f.midi !== null && f.t >= note.start).map(f => f.midi);
  if (!pitches.length) { hint.textContent = '…'; return; }
  const error = median(pitches) - note.midi;
  hint.className = grade(error);
  hint.textContent = Math.abs(error) <= 0.5 ? '✓' : error < 0 ? '↑ Higher' : '↓ Lower';
}

function finish(mine) {
  stopRun();
  if (!mine.humming) return draw(mine.notes, 0, []);
  const results = scoreNotes(mine.notes, mine.frames);
  if (mine.which === 'all') {
    const attempts = load('attempts', []);
    attempts.push({ date: new Date().toISOString(), score: results.filter(r => r.correct).length, bpm: mine.bpm });
    localStorage.setItem('attempts', JSON.stringify(attempts));
  }
  showScore(results, mine.which);
}

function draw(notes, now, frames) {
  const canvas = $('stage'), g = canvas.getContext('2d');
  const w = canvas.clientWidth, h = canvas.clientHeight, dpr = devicePixelRatio;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const midis = notes.map(n => n.midi);
  const low = Math.min(...midis) - 3, high = Math.max(...midis) + 3;
  const lineX = w * 0.3, perSecond = 150, semitone = h / (high - low);
  const x = t => lineX + (t - now) * perSecond;
  const y = m => (high - m) * semitone;

  g.font = '600 14px system-ui';
  g.textBaseline = 'bottom';
  for (const n of notes) {   // each bar is 1 semitone tall: inside it = in tune
    const active = now >= n.start && now < n.end;
    g.fillStyle = active ? '#9dbbff' : '#d6e0f5';
    g.beginPath();
    g.roundRect(x(n.start) + 1, y(n.midi + 0.5), (n.end - n.start) * perSecond - 3, semitone, 4);
    g.fill();
    g.fillStyle = '#1d2433';
    g.fillText(n.word, x(n.start) + 3, y(n.midi + 0.5) - 2);
  }

  g.strokeStyle = '#1d2433';
  g.lineWidth = 2;
  g.beginPath(); g.moveTo(lineX, 0); g.lineTo(lineX, h); g.stroke();

  g.lineWidth = 4;
  g.lineCap = 'round';
  frames.forEach((f, i) => {
    const note = f.midi !== null && noteAt(notes, f.t);
    if (!note || x(f.t) < 0) return;
    const inView = m => Math.min(h - 3, Math.max(3, y(m)));   // far-off pitches stick to the edge
    const prev = frames[i - 1];
    const joined = prev && prev.midi !== null && Math.abs(prev.midi - f.midi) < 3;
    g.strokeStyle = COLORS[grade(f.midi - note.midi)];
    g.beginPath();
    g.moveTo(joined ? x(prev.t) : x(f.t) - 1, inView(joined ? prev.midi : f.midi));
    g.lineTo(x(f.t), inView(f.midi));
    g.stroke();
  });
}

// ---------- 3. Score ----------
function showScore(results, which) {
  $('scoreTitle').textContent = which === 'all' ? 'Whole tune' : `Line ${which + 1}`;
  $('scoreTotal').textContent = `${results.filter(r => r.correct).length} of ${results.length}`;
  $('scoreNotes').replaceChildren();
  for (const l of new Set(results.map(r => r.line))) {
    const row = document.createElement('div');
    row.className = 'notes';
    for (const r of results.filter(r => r.line === l)) {
      const box = document.createElement('div'), word = document.createElement('b'), detail = document.createElement('span');
      box.className = 'note ' + (r.correct ? 'green' : r.error === null ? 'red' : grade(r.error));
      word.textContent = r.word;
      // Two decimals just over the limit, so a miss never reads as "0.5 too low".
      const size = r.error === null ? '' : Math.abs(r.error).toFixed(Math.abs(r.error) < 0.55 ? 2 : 1);
      detail.textContent = r.correct ? '✓ correct' : r.error === null ? 'not heard' : `${size} too ${r.error < 0 ? 'low' : 'high'}`;
      box.append(word, detail);
      row.append(box);
    }
    $('scoreNotes').append(row);
  }
  const note = document.createElement('p');
  note.className = 'quiet';
  note.textContent = 'Numbers are semitones. A note is correct within 0.5.';
  $('scoreNotes').append(note);
  show('score');
}

// ---------- 4. History ----------
function showHistory() {
  const attempts = load('attempts', []);
  $('summary').replaceChildren();
  $('attempts').replaceChildren();
  if (!attempts.length) {
    $('summary').textContent = 'Nothing yet. Hum the whole tune to save your first score.';
    return;
  }
  const scores = attempts.map(a => a.score);
  for (const [label, score] of [['First', scores[0]], ['Best', Math.max(...scores)], ['Latest', scores.at(-1)]]) {
    const box = document.createElement('div'), value = document.createElement('b');
    box.className = 'stat';
    value.textContent = `${score} / 25`;
    box.append(label, value);
    $('summary').append(box);
  }
  const addRow = (cells, tag) => {
    const row = $('attempts').insertRow();
    for (const text of cells) row.appendChild(document.createElement(tag)).textContent = text;
  };
  addRow(['Date', 'Score', 'Speed'], 'th');
  for (const a of attempts.toReversed()) {
    addRow([new Date(a.date).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }), `${a.score} of 25`, a.bpm === 80 ? 'Normal' : 'Slower'], 'td');
  }
}

// ---------- Screens ----------
function show(view) {
  stopRun();
  say('');
  showKey();
  for (const section of document.querySelectorAll('main > section')) section.hidden = section.id !== view;
  for (const b of document.querySelectorAll('nav button')) b.toggleAttribute('aria-current', b.dataset.view === view);
  if (view === 'practise') preview();
  if (view === 'history') showHistory();
}
const preview = () => draw(chosen().notes, 0, []);

for (const b of document.querySelectorAll('nav button')) b.onclick = () => show(b.dataset.view);
$('findRange').onclick = findRange;
$('keyDown').onclick = () => saveHome(home - 1);
$('keyUp').onclick = () => saveHome(home + 1);
$('which').onchange = $('bpm').onchange = preview;
$('listen').onclick = () => start(false);
$('hum').onclick = () => start(true);
$('stop').onclick = () => { stopRun(); preview(); };
$('again').onclick = () => show('practise');
window.onresize = () => { if (!run && !$('practise').hidden) preview(); };
document.onvisibilitychange = () => {   // a hidden tab stops drawing and measuring, so the take would be junk
  if (!document.hidden || !run) return;
  stopRun();
  showKey();
  $('rangeStatus').textContent = '';
  say('Stopped because you left this tab.');
};

show(localStorage.getItem('home') === null ? 'range' : 'practise');
