// Run with: node test.js
// Tests the real code inside index.html, using generated audio only.
const test = require('node:test');
const assert = require('node:assert');
const html = require('node:fs').readFileSync(__dirname + '/index.html', 'utf8');
const core = html.match(/<script id="core">([\s\S]*?)<\/script>/)[1];
const { hzToMidi, midiToHz, buildNotes, pitchTracker, splitHums, steadyNote, scoreNotes, homeFor, keyProblem, HOP, WINDOW } =
  new Function(core + 'return { hzToMidi, midiToHz, buildNotes, pitchTracker, splitHums, steadyNote, scoreNotes, homeFor, keyProblem, HOP, WINDOW };')();

const VOICE = [1, .5, .3, .15];   // fundamental plus quieter harmonics
let seed = 1;
const random = () => (seed = seed * 16807 % 2147483647) / 2147483647 - .5;

// hzAt(t) gives the pitch, loudAt(t) the loudness from 0 to 1.
function synth(seconds, sr, hzAt, { harmonics = VOICE, loudAt = () => 1, noise = 0 } = {}) {
  const out = new Float32Array(Math.ceil(seconds * sr));
  let phase = 0;
  for (let i = 0; i < out.length; i++) {
    phase += 2 * Math.PI * hzAt(i / sr) / sr;
    harmonics.forEach((a, h) => { out[i] += 0.1 * loudAt(i / sr) * a * Math.sin(phase * (h + 1)); });
    out[i] += noise * random();
  }
  return out;
}

// The same path as the app: 10 ms blocks in, frames stamped at the middle of the 60 ms window out.
function listen(audio, sr) {
  const track = pitchTracker(sr), size = Math.round(HOP * sr), frames = [];
  for (let i = 0; i + size <= audio.length; i += size) {
    frames.push({ t: (i + size) / sr - WINDOW / 2, ...track(audio.subarray(i, i + size)) });
  }
  return frames;
}

// dip: how quiet the last 60 ms of each note gets (1 = no dip, 0 = silence). late: seconds behind the beat.
function perform(notes, { shift = 0, dip = 0.1, late = 0, sr = 48000, noise = 0 } = {}) {
  const at = t => notes.find(n => t - late < n.end) || notes.at(-1);
  return listen(synth(notes.at(-1).end + 0.3, sr, t => midiToHz(at(t).midi + shift),
    { noise, loudAt: t => t < late ? 0 : at(t).end - (t - late) < 0.06 ? dip : 1 }), sr);
}
const correct = results => results.filter(r => r.correct).length;
const tune = (home = 50, bpm = 80) => buildNotes('all', home, bpm);

for (const sr of [48000, 44100, 16000]) for (const hz of [110, 220, 440, 72, 590]) {
  test(`pitch: ${hz} Hz at ${sr} samples/s`, t => {
    for (const harmonics of [[1], VOICE]) {
      const heard = listen(synth(0.3, sr, () => hz, { harmonics }), sr).filter(f => f.t > 0.04);
      const worst = Math.max(...heard.map(f => f.midi === null ? Infinity : Math.abs(f.midi - hzToMidi(hz))));
      t.diagnostic(`worst error ${worst.toFixed(4)} semitones`);
      assert.ok(worst < 0.2);
    }
  });
}

test('pitch: silence, noise and out-of-range tones give no pitch', () => {
  const none = audio => assert.ok(listen(audio, 48000).filter(f => f.t > 0.04).every(f => f.midi === null));
  none(new Float32Array(9600));
  none(synth(0.2, 48000, () => 1, { harmonics: [], noise: 0.2 }));
  for (const hz of [50, 880]) none(synth(0.2, 48000, () => hz, { harmonics: [1] }));
});

test('tune: 25 notes over 25 beats', () => {
  assert.equal(tune(50, 60).length, 25);
  assert.equal(tune(50, 60).at(-1).end, 25);
  assert.deepEqual([0, 1, 2, 3].map(l => buildNotes(l, 50, 60).length), [6, 6, 7, 6]);
});

for (const [home, bpm, sr] of [[50, 80, 48000], [44, 80, 48000], [66, 80, 44100], [50, 60, 44100]]) {
  test(`perfect: 25 of 25, split into 25 hums (home ${home}, ${bpm} bpm, ${sr})`, () => {
    const frames = perform(tune(home, bpm), { sr });
    const results = scoreNotes(tune(home, bpm), frames);
    assert.equal(correct(results), 25);
    assert.equal(splitHums(frames).length, 25);
    assert.ok(results.every(r => !r.joined));
  });
}

test('flat: 2 semitones low is 0 of 25, each reported about -2', () => {
  const results = scoreNotes(tune(), perform(tune(), { shift: -2 }));
  assert.equal(correct(results), 0);
  for (const r of results) assert.ok(Math.abs(r.error + 2) < 0.2, `${r.word}: ${r.error}`);
});

test('split: with no dips only pitch splits, so the 4 repeated notes are joined but still in tune', () => {
  const frames = perform(tune(), { dip: 1 });
  const results = scoreNotes(tune(), frames);
  assert.equal(splitHums(frames).length, 21);
  assert.equal(results.filter(r => r.joined).length, 4);
  assert.equal(correct(results), 25);
});

test('split: a half-hearted dip that keeps its pitch still separates repeated notes; a slight one does not', () => {
  const two = [{ midi: 50, start: 0, end: .5 }, { midi: 50, start: .5, end: 1 }];
  assert.equal(splitHums(perform(two, { dip: 0.3 })).length, 2);
  assert.equal(splitHums(perform(two, { dip: 0.8 })).length, 1);
});

test('split: vibrato and a slow fade stay one hum', () => {
  const wobble = synth(2, 48000, t => midiToHz(50 + .4 * Math.sin(2 * Math.PI * 5.5 * t)), { loudAt: t => 1 - .4 * t });
  assert.equal(splitHums(listen(wobble, 48000)).length, 1);
});

test('realistic: 120 ms late with background noise is 25 of 25', () => {
  assert.equal(correct(scoreNotes(tune(), perform(tune(), { late: 0.12, noise: 0.01 }))), 25);
});

test('limits: 0.4 sharp passes', () => assert.equal(correct(scoreNotes(tune(), perform(tune(), { shift: 0.4 }))), 25));
test('limits: 0.6 flat fails', () => assert.equal(correct(scoreNotes(tune(), perform(tune(), { shift: -0.6 }))), 0));
test('limits: silence is not heard', () => assert.ok(scoreNotes(tune(), []).every(r => !r.correct && r.error === null)));

test('range: needs 2 steady seconds', () => {
  const frames = (secs, f) => Array.from({ length: secs * 100 + 1 }, (_, i) => ({ t: i / 100, midi: f(i / 100) }));
  assert.equal(steadyNote(frames(1, () => 45), 1), null);
  assert.equal(steadyNote(frames(3, () => 45), 3), 45);
  assert.equal(steadyNote(frames(3, t => 60 - 5 * t), 3), null);
  assert.equal(steadyNote(frames(3, t => t > 2 ? null : 45), 3), null);
});

test('key: a held easy note becomes the home note', () => {
  for (const [hz, home] of [[110, 45], [130.81, 48], [134, 48], [220, 57], [350, 65]]) {
    const frames = listen(synth(2.3, 48000, () => hz), 48000).filter(f => f.t > 0.04);
    assert.equal(homeFor(steadyNote(frames, frames.at(-1).t)), home);
  }
});

test('key: stays within the limits', () => {
  assert.equal(homeFor(40), 44);
  assert.equal(homeFor(72), 66);
});

for (const [name, home, shift, fixed] of [['too high', 60, -12, 48], ['too low', 48, 12, 60]]) {
  test(`key: singing an octave off means the key is ${name}, and the fix scores 25 of 25`, () => {
    const frames = perform(tune(home), { shift });
    const problem = keyProblem(scoreNotes(tune(home), frames), home);
    assert.deepEqual(problem, { tooHigh: shift < 0, by: 12, home: fixed });
    const again = scoreNotes(tune(problem.home), frames);   // the same voice, in the new key
    assert.equal(correct(again), 25);
    assert.equal(keyProblem(again, problem.home), null);
  });
}

test('key: only blamed when more than half the notes are over 7 off in one direction', () => {
  const errors = (...groups) => groups.flatMap(([n, error]) => Array(n).fill({ error }));
  assert.equal(keyProblem(errors([25, -2]), 50), null);
  assert.equal(keyProblem(errors([25, -7]), 50), null);
  assert.equal(keyProblem(errors([12, -8], [13, 0]), 50), null);
  assert.equal(keyProblem(errors([3, -8], [3, 0]), 50), null);
  assert.equal(keyProblem(errors([12, -8], [12, 8], [1, 0]), 50), null);
  assert.equal(keyProblem(errors([25, null]), 50), null);
  assert.equal(keyProblem(errors([13, -8], [12, null]), 60).home, 52);
  assert.equal(keyProblem(errors([13, 8], [12, 0]), 50).tooHigh, false);
});

test('key: the fix stays within the limits', () => assert.equal(keyProblem(Array(6).fill({ error: -12 }), 50).home, 44));
