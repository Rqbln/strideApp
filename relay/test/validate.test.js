// Tests for validate.js. Run from the private folder: node --test relay/test/
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { validateSession, paceToSpeedKmh } = require(path.join(__dirname, '..', 'validate.js'));

/** A valid session, close to the ROADMAP §6 example. */
function sample() {
  return {
    format: 'stride-session/2',
    id: '2026-12-28-runner1-threshold-3x8',
    profile: 'runner1',
    name: 'Threshold 3 x 8',
    date: '2026-12-28',
    source: 'claude',
    notes: 'Target HR Z4.',
    steps: [
      { label: 'Warm-up', duration_s: 900, pace: '5:30', incline_pct: 1.0 },
      {
        repeat: 3, steps: [
          { label: 'Threshold', duration_s: 480, pace: '3:47', incline_pct: 1.0 },
          { label: 'Recovery', duration_s: 120, speed_kmh: 9.0 }
        ]
      },
      { label: 'Cool-down', distance_m: 2000, pace: '5:45', incline_pct: 0.0 }
    ]
  };
}

test('valid session is accepted and normalised', () => {
  const r = validateSession(JSON.stringify(sample()), 'runner1');
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(r.warnings, []);
  const s = r.session;
  assert.equal(s.id, '2026-12-28-runner1-threshold-3x8');
  assert.equal(s.steps.length, 3);
  // Repeats are not unrolled.
  assert.equal(s.steps[1].repeat, 3);
  assert.equal(s.steps[1].steps.length, 2);
  // incline_pct defaults to 1.0.
  assert.equal(s.steps[1].steps[1].incline_pct, 1.0);
  // Distance step keeps distance_m and gets a speed.
  assert.equal(s.steps[2].distance_m, 2000);
  assert.equal(s.steps[2].duration_s, undefined);
  // 900 + 3 * 600 + 2000 m at 5:45/km (690 s) = 900 + 1800 + 690.
  assert.equal(s.estimated_duration_s, 3390);
});

test('an already parsed object is accepted too', () => {
  assert.equal(validateSession(sample(), 'runner1').ok, true);
});

test('pace is converted to speed and kept', () => {
  assert.equal(paceToSpeedKmh('5:00'), 12);
  assert.equal(paceToSpeedKmh('3:47'), 15.86);
  assert.equal(paceToSpeedKmh('5:7'), null);
  assert.equal(paceToSpeedKmh('0:00'), null);
  const r = validateSession(sample(), 'runner1');
  const warm = r.session.steps[0];
  assert.equal(warm.speed_kmh, 10.91);
  assert.equal(warm.pace, '5:30');
});

test('bad pace format is rejected', () => {
  const s = sample();
  s.steps[0].pace = '5.30';
  const r = validateSession(s, 'runner1');
  assert.equal(r.ok, false);
  assert.match(r.reason, /m:ss/);
});

test('two levels of repeat are allowed, three are not', () => {
  const s = sample();
  s.steps[1] = {
    repeat: 2, steps: [
      { repeat: 2, steps: [{ duration_s: 60, speed_kmh: 10 }] }
    ]
  };
  assert.equal(validateSession(s, 'runner1').ok, true);

  s.steps[1].steps[0].steps = [{ repeat: 2, steps: [{ duration_s: 60, speed_kmh: 10 }] }];
  const r = validateSession(s, 'runner1');
  assert.equal(r.ok, false);
  assert.match(r.reason, /Step 2\.1\.1/);
  assert.match(r.reason, /nested at most 2 levels/);
});

test('repeat count must be 1..50', () => {
  const s = sample();
  s.steps[1].repeat = 51;
  assert.equal(validateSession(s, 'runner1').ok, false);
  s.steps[1].repeat = 0;
  assert.equal(validateSession(s, 'runner1').ok, false);
  s.steps[1].repeat = 2.5;
  assert.equal(validateSession(s, 'runner1').ok, false);
});

test('a step with both duration and distance is rejected', () => {
  const s = sample();
  s.steps[0].distance_m = 1000;
  const r = validateSession(s, 'runner1');
  assert.equal(r.ok, false);
  assert.match(r.reason, /Step 1 has both "duration_s" and "distance_m"/);
});

test('a step with both pace and speed is rejected', () => {
  const s = sample();
  s.steps[0].speed_kmh = 10;
  assert.match(validateSession(s, 'runner1').reason, /both "pace" and "speed_kmh"/);
});

test('missing fields are reported', () => {
  for (const key of ['id', 'name', 'profile', 'steps']) {
    const s = sample();
    delete s[key];
    const r = validateSession(s, 'runner1');
    assert.equal(r.ok, false, key);
    assert.match(r.reason, new RegExp('"' + key + '"'), key);
  }
  const noFormat = sample();
  delete noFormat.format;
  assert.match(validateSession(noFormat, 'runner1').reason, /"format" must be "stride-session\/2"/);

  const noTarget = sample();
  delete noTarget.steps[0].pace;
  assert.match(validateSession(noTarget, 'runner1').reason, /needs either "pace"/);

  const noLength = sample();
  delete noLength.steps[0].duration_s;
  assert.match(validateSession(noLength, 'runner1').reason, /needs either "duration_s" or "distance_m"/);

  const empty = sample();
  empty.steps = [];
  assert.match(validateSession(empty, 'runner1').reason, /non-empty array/);
});

test('other structural errors are reported', () => {
  const badId = sample();
  badId.id = 'Threshold 3x8';
  assert.match(validateSession(badId, 'runner1').reason, /lowercase letters, digits and dashes/);

  const longName = sample();
  longName.name = 'x'.repeat(61);
  assert.match(validateSession(longName, 'runner1').reason, /limit is 60/);

  const badDate = sample();
  badDate.date = '2026-02-30';
  assert.match(validateSession(badDate, 'runner1').reason, /YYYY-MM-DD/);

  const unknown = sample();
  unknown.steps[0].duration = 60;
  assert.match(validateSession(unknown, 'runner1').reason, /unknown field "duration"/);

  const shortStep = sample();
  shortStep.steps[0].duration_s = 5;
  assert.match(validateSession(shortStep, 'runner1').reason, /at least 10 s/);

  const wrongFolder = sample();
  assert.match(validateSession(wrongFolder, 'runner2').reason, /"runner2" folder/);
});

test('out of range speed and incline are clamped with warnings', () => {
  const s = sample();
  s.steps = [
    { duration_s: 60, speed_kmh: 22 },
    { duration_s: 60, speed_kmh: 25, to_speed_kmh: 26 },
    { duration_s: 600, speed_kmh: 1.0, incline_pct: 15 },
    { duration_s: 600, speed_kmh: 5, incline_pct: -5 }
  ];
  const r = validateSession(s, 'runner1');
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.session.steps[0].speed_kmh, 20);
  assert.equal(r.session.steps[1].to_speed_kmh, 20);
  assert.equal(r.session.steps[2].speed_kmh, 1.6);
  assert.equal(r.session.steps[2].incline_pct, 12);
  assert.equal(r.session.steps[3].incline_pct, -3);
  assert.ok(r.warnings.includes('2 steps capped at 20 km/h'), r.warnings.join(' | '));
  assert.ok(r.warnings.includes('1 step raised to 1.6 km/h'));
  assert.ok(r.warnings.includes('1 step capped at 12 % incline'));
  assert.ok(r.warnings.includes('1 step raised to -3 % incline'));
});

test('a short fast step gets a ramp warning', () => {
  const s = sample();
  s.steps = [
    { duration_s: 600, speed_kmh: 10 },
    { label: 'Sprint', duration_s: 30, speed_kmh: 16 },
    { label: 'Long', duration_s: 60, speed_kmh: 16 }
  ];
  const r = validateSession(s, 'runner1');
  assert.equal(r.ok, true);
  assert.deepEqual(r.warnings, ['Step 2 ("Sprint"): the ramp eats part of this step.']);
});

test('a session longer than 3 h is rejected', () => {
  const s = sample();
  s.steps = [{ repeat: 50, steps: [{ duration_s: 220, speed_kmh: 10 }] }];
  const r = validateSession(s, 'runner1');
  assert.equal(r.ok, false);
  assert.match(r.reason, /more than the 3 h limit/);

  // A distance counts at its speed: 30 km at 10 km/h = 3 h, accepted.
  s.steps = [{ distance_m: 30000, speed_kmh: 10 }];
  assert.equal(validateSession(s, 'runner1').ok, true);
  s.steps = [{ distance_m: 30100, speed_kmh: 10 }];
  assert.equal(validateSession(s, 'runner1').ok, false);
});

test('bad JSON strings are rejected with a plain reason', () => {
  const r = validateSession('{"format": "stride-session/2", "id": ', 'runner1');
  assert.equal(r.ok, false);
  assert.match(r.reason, /not valid JSON/);
  assert.match(validateSession('[1, 2]', 'runner1').reason, /one JSON object/);
  assert.match(validateSession('', 'runner1').reason, /not valid JSON/);
});

test('a UTF-8 BOM is ignored', () => {
  assert.equal(validateSession('\uFEFF' + JSON.stringify(sample()), 'runner1').ok, true);
});
