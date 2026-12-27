// Pure logic: the tune, pitch detection, range finding, scoring. No browser APIs.
// Pitches are MIDI numbers (1 unit = 1 semitone, 69 = 440 Hz), fractions allowed.

const LINES = [
  { semis: [-5, -5, -3, -5, 0, -1], beats: [.75, .25, 1, 1, 1, 2], words: ['Hap', 'py', 'birth', 'day', 'to', 'you'] },
  { semis: [-5, -5, -3, -5, 2, 0], beats: [.75, .25, 1, 1, 1, 2], words: ['Hap', 'py', 'birth', 'day', 'to', 'you'] },
  { semis: [-5, -5, 7, 4, 0, -1, -3], beats: [.75, .25, 1, 1, 1, 1, 2], words: ['Hap', 'py', 'birth', 'day', 'dear', 'some', 'one'] },
  { semis: [5, 5, 4, 0, 2, 0], beats: [.75, .25, 1, 1, 1, 2], words: ['Hap', 'py', 'birth', 'day', 'to', 'you'] },
];
const LOWEST = -5, HIGHEST = 7;       // tune's extremes, relative to the home note
const MIN_HZ = 70, MAX_HZ = 600;
const HOME_MIN = 44, HOME_MAX = 66;   // keeps every note, and near misses, inside 70-600 Hz
const TOLERANCE = 0.5;

const hzToMidi = hz => 69 + 12 * Math.log2(hz / 440);
const midiToHz = m => 440 * 2 ** ((m - 69) / 12);
const noteName = m => ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'][m % 12] + (Math.floor(m / 12) - 1);

function median(values) {
  const s = [...values].sort((a, b) => a - b), mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

// which: 0-3 for one line, 'all' for the whole tune. Times are in seconds from the first note.
function buildNotes(which, home, bpm) {
  const notes = [];
  let beat = 0;
  LINES.forEach((line, l) => {
    if (which !== 'all' && which !== l) return;
    line.semis.forEach((semi, i) => {
      notes.push({ line: l, word: line.words[i], midi: home + semi, start: beat * 60 / bpm, end: (beat + line.beats[i]) * 60 / bpm });
      beat += line.beats[i];
    });
  });
  return notes;
}

// YIN. Returns Hz, or null for silence, noise, or anything outside 70-600 Hz.
function detectPitch(buf, sampleRate) {
  let energy = 0;
  for (const v of buf) energy += v * v;
  if (Math.sqrt(energy / buf.length) < 0.002) return null;

  const maxLag = Math.ceil(sampleRate / MIN_HZ) + 2;
  const win = buf.length - maxLag;
  const d = new Float32Array(maxLag + 1);
  d[0] = 1;
  let running = 0;
  for (let lag = 1; lag <= maxLag; lag++) {
    let sum = 0;
    for (let i = 0; i < win; i++) {
      const diff = buf[i] - buf[i + lag];
      sum += diff * diff;
    }
    running += sum;
    d[lag] = running ? sum * lag / running : 1;   // cumulative mean normalised difference
  }

  let lag = 2;
  while (lag < maxLag && d[lag] >= 0.15) lag++;
  while (lag < maxLag && d[lag + 1] < d[lag]) lag++;
  if (lag >= maxLag) return null;

  const a = d[lag - 1], b = d[lag], c = d[lag + 1];   // parabola through the dip
  const curve = a - 2 * b + c;
  const hz = sampleRate / (lag + (curve ? (a - c) / (2 * curve) : 0));
  return hz >= MIN_HZ && hz <= MAX_HZ ? hz : null;
}

// frames: [{t, midi|null}]. Returns the held note once the last 2 seconds are one steady hum, else null.
function steadyNote(frames, now) {
  if (!frames.length || frames[0].t > now - 2) return null;
  const recent = frames.filter(f => f.t >= now - 2);
  const pitches = recent.filter(f => f.midi !== null).map(f => f.midi).sort((a, b) => a - b);
  if (!pitches.length || pitches.length < recent.length * 0.85) return null;
  const at = q => pitches[Math.floor(q * (pitches.length - 1))];
  return at(0.9) - at(0.1) < 2 ? median(pitches) : null;
}

// error is in semitones: negative = too low, null = not heard (under a fifth of the note was hummed).
function scoreNotes(notes, frames) {
  return notes.map(note => {
    const during = frames.filter(f => f.t >= note.start && f.t < note.end);
    const pitches = during.filter(f => f.midi !== null).map(f => f.midi);
    const heard = pitches.length > 0 && pitches.length >= during.length * 0.2;
    const error = heard ? median(pitches) - note.midi : null;
    return { ...note, error, correct: heard && Math.abs(error) <= TOLERANCE };
  });
}

if (typeof module !== 'undefined') {
  module.exports = { LINES, hzToMidi, midiToHz, buildNotes, detectPitch, steadyNote, scoreNotes };
}
