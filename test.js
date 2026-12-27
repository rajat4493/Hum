// Run with: node test.js
const test = require('node:test');
const assert = require('node:assert');
const { hzToMidi, midiToHz, buildNotes, detectPitch, steadyNote, scoreNotes } = require('./core.js');

const SR = 48000, SIZE = 2048, HOP = 800;   // same as the app: 2048 samples, about 60 times a second

// A voice-like tone: fundamental plus quieter harmonics. hzAt(seconds) gives the pitch.
function synth(seconds, hzAt, harmonics = [1, .5, .3, .15]) {
  const out = new Float32Array(Math.ceil(seconds * SR));
  let phase = 0;
  for (let i = 0; i < out.length; i++) {
    phase += 2 * Math.PI * hzAt(i / SR) / SR;
    harmonics.forEach((a, h) => { out[i] += 0.1 * a * Math.sin(phase * (h + 1)); });
  }
  return out;
}

function perform(notes, shift) {
  const audio = synth(notes.at(-1).end + 0.1, t => midiToHz((notes.find(n => t < n.end) || notes.at(-1)).midi + shift));
  const frames = [];
  for (let i = 0; i + SIZE <= audio.length; i += HOP) {
    const hz = detectPitch(audio.subarray(i, i + SIZE), SR);
    frames.push({ t: (i + SIZE / 2) / SR, midi: hz && hzToMidi(hz) });
  }
  return scoreNotes(notes, frames);
}
const correct = results => results.filter(r => r.correct).length;

for (const hz of [110, 220, 440, 72, 590]) {
  for (const [name, harmonics] of [['sine', [1]], ['voice-like', undefined]]) {
    test(`pitch: ${hz} Hz ${name}`, t => {
      const error = hzToMidi(detectPitch(synth(SIZE / SR, () => hz, harmonics), SR)) - hzToMidi(hz);
      t.diagnostic(`error ${error.toFixed(4)} semitones`);
      assert.ok(Math.abs(error) < 0.2);
    });
  }
}

test('silence, noise and out-of-range tones give no pitch', () => {
  assert.equal(detectPitch(new Float32Array(SIZE), SR), null);
  let seed = 1;
  const noise = Float32Array.from({ length: SIZE }, () => ((seed = seed * 16807 % 2147483647) / 2147483647 - .5) * .2);
  assert.equal(detectPitch(noise, SR), null);
  for (const hz of [50, 880]) assert.equal(detectPitch(synth(SIZE / SR, () => hz, [1]), SR), null);
});

test('the tune is 25 notes over 25 beats', () => {
  const notes = buildNotes('all', 50, 60);
  assert.equal(notes.length, 25);
  assert.equal(notes.at(-1).end, 25);
  assert.deepEqual([0, 1, 2, 3].map(l => buildNotes(l, 50, 60).length), [6, 6, 7, 6]);
});

for (const bpm of [80, 60]) for (const home of [44, 50, 66]) {
  test(`perfect performance: 25 of 25 (${bpm} bpm, home ${home})`, () => {
    assert.equal(correct(perform(buildNotes('all', home, bpm), 0)), 25);
  });
}

test('2 semitones flat: 0 of 25, each reported about -2', () => {
  const results = perform(buildNotes('all', 50, 80), -2);
  assert.equal(correct(results), 0);
  for (const r of results) assert.ok(Math.abs(r.error + 2) < 0.2, `${r.word}: ${r.error}`);
});

test('0.4 off passes, 0.6 off fails, silence is "not heard"', () => {
  const notes = buildNotes('all', 50, 80);
  assert.equal(correct(perform(notes, 0.4)), 25);
  assert.equal(correct(perform(notes, -0.6)), 0);
  assert.ok(scoreNotes(notes, []).every(r => !r.correct && r.error === null));
});

test('range finder needs 2 steady seconds', () => {
  const frames = (secs, f) => Array.from({ length: secs * 60 + 1 }, (_, i) => ({ t: i / 60, midi: f(i / 60) }));
  assert.equal(steadyNote(frames(1, () => 45), 1), null);
  assert.equal(steadyNote(frames(3, () => 45), 3), 45);
  assert.equal(steadyNote(frames(3, t => 60 - 5 * t), 3), null);
  assert.equal(steadyNote(frames(3, t => t > 2 ? null : 45), 3), null);
});
