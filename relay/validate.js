/**
 * Validation and normalisation of `stride-session/2` files.
 *
 * Pure JavaScript: no Apps Script API is used here, so the same file runs
 * in Apps Script (global functions) and under Node (module.exports, for tests).
 *
 * Entry point: validateSession(input, expectedProfile)
 *   input            JSON string or already parsed object
 *   expectedProfile  profile id of the folder the file was found in (optional)
 * Returns
 *   { ok: true,  session: <normalised>, warnings: [string] }
 *   { ok: false, reason: <one or two plain sentences> }
 */

var STRIDE_FORMAT = 'stride-session/2';

var SESSION_LIMITS = {
  speedMin: 1.6,        // km/h
  speedMax: 20,         // km/h
  inclineMin: -3,       // %
  inclineMax: 12,       // %
  inclineDefault: 1.0,  // %
  minStepS: 10,         // shortest leaf step, seconds
  maxTotalS: 3 * 3600,  // longest session, seconds
  maxRepeat: 50,
  maxRepeatDepth: 2,    // repeat inside repeat, no deeper
  fastSpeed: 12,        // km/h: from here the belt ramp matters
  fastMinS: 45,         // a fast step shorter than this gets a warning
  idMax: 80,
  nameMax: 60,
  labelMax: 60,
  sourceMax: 60,
  notesMax: 500
};

var SESSION_ID_RE = /^[a-z0-9-]+$/;
var DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
var PACE_RE = /^(\d{1,2}):([0-5]\d)$/;

var TOP_KEYS = ['format', 'id', 'profile', 'name', 'date', 'source', 'notes', 'steps'];
var LEAF_KEYS = ['label', 'duration_s', 'distance_m', 'pace', 'speed_kmh',
  'incline_pct', 'to_speed_kmh', 'to_incline_pct'];
var REPEAT_KEYS = ['label', 'repeat', 'steps'];

/** Error carrying a plain-language reason, caught by validateSession. */
function SessionInvalid(reason) {
  this.reason = reason;
}

function invalid(reason) {
  throw new SessionInvalid(reason);
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isNumber(v) {
  return typeof v === 'number' && isFinite(v);
}

function has(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined && obj[key] !== null;
}

function round2(x) {
  return Math.round(x * 100) / 100;
}

function checkKeys(obj, allowed, where) {
  Object.keys(obj).forEach(function (k) {
    if (allowed.indexOf(k) < 0) {
      invalid(where + ' has an unknown field "' + k + '". Allowed fields: ' + allowed.join(', ') + '.');
    }
  });
}

function checkString(obj, key, max, where, required) {
  if (!has(obj, key)) {
    if (required) invalid(where + ' is missing the "' + key + '" field.');
    return;
  }
  var v = obj[key];
  if (typeof v !== 'string' || (required && v.trim() === '')) {
    invalid(where + ': "' + key + '" must be a non-empty string.');
  }
  if (v.length > max) {
    invalid(where + ': "' + key + '" is ' + v.length + ' characters long, the limit is ' + max + '.');
  }
}

/** "3:47" per km -> seconds per km, or null if the format is wrong. */
function paceToSeconds(pace) {
  if (typeof pace !== 'string') return null;
  var m = PACE_RE.exec(pace.trim());
  if (!m) return null;
  var s = parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
  return s > 0 ? s : null;
}

/** Pace "m:ss" per km -> speed in km/h, rounded to 0.01. */
function paceToSpeedKmh(pace) {
  var s = paceToSeconds(pace);
  return s === null ? null : round2(3600 / s);
}

function isValidDate(text) {
  var m = DATE_RE.exec(text);
  if (!m) return false;
  var y = +m[1], mo = +m[2], d = +m[3];
  var dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function formatDuration(s) {
  var h = Math.floor(s / 3600);
  var m = Math.round((s - h * 3600) / 60);
  if (m === 60) { h += 1; m = 0; }
  return h + ' h ' + (m < 10 ? '0' : '') + m + ' min';
}

/** Clamp a value and count it in ctx.counters when it was out of range. */
function clamp(value, min, max, ctx, lowKey, highKey, flags) {
  if (value > max) { flags[highKey] = true; return max; }
  if (value < min) { flags[lowKey] = true; return min; }
  return value;
}

/** Validate and normalise one leaf step. Returns { step, seconds }. */
function normaliseLeaf(step, where, ctx) {
  var L = SESSION_LIMITS;
  checkKeys(step, LEAF_KEYS, where);
  if (has(step, 'label')) checkString(step, 'label', L.labelMax, where, false);

  var hasDur = has(step, 'duration_s');
  var hasDist = has(step, 'distance_m');
  if (hasDur && hasDist) invalid(where + ' has both "duration_s" and "distance_m". Keep only one of them.');
  if (!hasDur && !hasDist) invalid(where + ' needs either "duration_s" or "distance_m".');

  var hasPace = has(step, 'pace');
  var hasSpeed = has(step, 'speed_kmh');
  if (hasPace && hasSpeed) invalid(where + ' has both "pace" and "speed_kmh". Keep only one of them.');
  if (!hasPace && !hasSpeed) invalid(where + ' needs either "pace" (m:ss per km) or "speed_kmh".');

  if (hasDur && (!isNumber(step.duration_s) || step.duration_s <= 0)) {
    invalid(where + ': "duration_s" must be a positive number of seconds.');
  }
  if (hasDist && (!isNumber(step.distance_m) || step.distance_m <= 0)) {
    invalid(where + ': "distance_m" must be a positive number of metres.');
  }

  var speed;
  if (hasPace) {
    speed = paceToSpeedKmh(step.pace);
    if (speed === null) invalid(where + ': pace "' + step.pace + '" is not in the "m:ss" format (per km), for example "5:30".');
  } else {
    if (!isNumber(step.speed_kmh) || step.speed_kmh <= 0) invalid(where + ': "speed_kmh" must be a positive number.');
    speed = step.speed_kmh;
  }

  ['incline_pct', 'to_speed_kmh', 'to_incline_pct'].forEach(function (k) {
    if (has(step, k) && !isNumber(step[k])) invalid(where + ': "' + k + '" must be a number.');
  });
  if (has(step, 'to_speed_kmh') && step.to_speed_kmh <= 0) invalid(where + ': "to_speed_kmh" must be a positive number.');

  // Guardrails: clamp, and remember which kind of capping happened for this step.
  var flags = {};
  speed = clamp(speed, L.speedMin, L.speedMax, ctx, 'speedLow', 'speedHigh', flags);
  var incline = has(step, 'incline_pct') ? step.incline_pct : L.inclineDefault;
  incline = clamp(incline, L.inclineMin, L.inclineMax, ctx, 'inclineLow', 'inclineHigh', flags);
  var toSpeed = has(step, 'to_speed_kmh')
    ? clamp(step.to_speed_kmh, L.speedMin, L.speedMax, ctx, 'speedLow', 'speedHigh', flags) : null;
  var toIncline = has(step, 'to_incline_pct')
    ? clamp(step.to_incline_pct, L.inclineMin, L.inclineMax, ctx, 'inclineLow', 'inclineHigh', flags) : null;
  Object.keys(flags).forEach(function (k) { ctx.counters[k] += 1; });

  // Duration: a distance is converted at the step's target speed
  // (the mean of start and end speed when the step is a progression).
  var meanSpeed = toSpeed === null ? speed : (speed + toSpeed) / 2;
  var seconds = hasDur ? step.duration_s : step.distance_m / (meanSpeed / 3.6);
  if (seconds < L.minStepS) {
    invalid(where + ' lasts about ' + Math.round(seconds * 10) / 10 + ' s. Each step must last at least ' + L.minStepS + ' s.');
  }

  var fastest = Math.max(speed, toSpeed === null ? 0 : toSpeed);
  if (fastest >= L.fastSpeed && seconds < L.fastMinS) {
    ctx.warnings.push(where + (has(step, 'label') ? ' ("' + step.label + '")' : '') +
      ': the ramp eats part of this step.');
  }

  // Normalised step, in a stable key order. The original pace is kept.
  var out = {};
  if (has(step, 'label')) out.label = step.label;
  if (hasDur) out.duration_s = step.duration_s; else out.distance_m = step.distance_m;
  out.speed_kmh = round2(speed);
  if (hasPace) out.pace = step.pace.trim();
  out.incline_pct = incline;
  if (toSpeed !== null) out.to_speed_kmh = round2(toSpeed);
  if (toIncline !== null) out.to_incline_pct = toIncline;
  return { step: out, seconds: seconds };
}

/** Validate a list of steps. depth = number of repeats around it. Returns { steps, seconds }. */
function normaliseSteps(steps, prefix, depth, ctx) {
  var where = prefix ? 'Step ' + prefix : 'The session';
  if (!Array.isArray(steps) || steps.length === 0) {
    invalid(where + ': "steps" must be a non-empty array.');
  }
  var out = [];
  var total = 0;
  steps.forEach(function (step, i) {
    var path = (prefix ? prefix + '.' : '') + (i + 1);
    var stepWhere = 'Step ' + path;
    if (!isPlainObject(step)) invalid(stepWhere + ' must be a JSON object.');

    if (has(step, 'repeat') || has(step, 'steps')) {
      checkKeys(step, REPEAT_KEYS, stepWhere);
      if (has(step, 'label')) checkString(step, 'label', SESSION_LIMITS.labelMax, stepWhere, false);
      var n = step.repeat;
      if (!isNumber(n) || Math.floor(n) !== n || n < 1 || n > SESSION_LIMITS.maxRepeat) {
        invalid(stepWhere + ': "repeat" must be a whole number from 1 to ' + SESSION_LIMITS.maxRepeat + '.');
      }
      if (depth + 1 > SESSION_LIMITS.maxRepeatDepth) {
        invalid(stepWhere + ': repeats can be nested at most ' + SESSION_LIMITS.maxRepeatDepth + ' levels deep.');
      }
      var inner = normaliseSteps(step.steps, path, depth + 1, ctx);
      var rep = {};
      if (has(step, 'label')) rep.label = step.label;
      rep.repeat = n;
      rep.steps = inner.steps;
      out.push(rep);
      total += n * inner.seconds;
    } else {
      var leaf = normaliseLeaf(step, stepWhere, ctx);
      out.push(leaf.step);
      total += leaf.seconds;
    }
  });
  return { steps: out, seconds: total };
}

function plural(n, word) {
  return n + ' ' + word + (n > 1 ? 's' : '');
}

/**
 * Validate and normalise a session.
 * Repeats are kept as they are: the console unrolls them.
 */
function validateSession(input, expectedProfile) {
  try {
    var data = input;
    if (typeof input === 'string') {
      try {
        data = JSON.parse(input.replace(/^\uFEFF/, ''));
      } catch (e) {
        invalid('The file is not valid JSON (' + e.message + '). Check the commas, quotes and brackets.');
      }
    }
    if (!isPlainObject(data)) invalid('The file must contain one JSON object.');

    var L = SESSION_LIMITS;
    var top = 'The session';
    checkKeys(data, TOP_KEYS, top);

    if (data.format !== STRIDE_FORMAT) {
      invalid('"format" must be "' + STRIDE_FORMAT + '"' + (has(data, 'format') ? ', not "' + data.format + '"' : '') + '.');
    }

    checkString(data, 'id', L.idMax, top, true);
    if (!SESSION_ID_RE.test(data.id)) {
      invalid('The id "' + data.id + '" may only use lowercase letters, digits and dashes.');
    }

    checkString(data, 'profile', 40, top, true);
    if (expectedProfile && data.profile !== expectedProfile) {
      invalid('The profile is "' + data.profile + '" but the file is in the "' + expectedProfile + '" folder.');
    }

    checkString(data, 'name', L.nameMax, top, true);
    if (has(data, 'date')) {
      if (typeof data.date !== 'string' || !isValidDate(data.date)) {
        invalid('"date" must be a real date written YYYY-MM-DD.');
      }
    }
    if (has(data, 'source')) checkString(data, 'source', L.sourceMax, top, false);
    if (has(data, 'notes')) checkString(data, 'notes', L.notesMax, top, false);

    if (!has(data, 'steps')) invalid('The session is missing the "steps" field.');

    var ctx = {
      warnings: [],
      counters: { speedLow: 0, speedHigh: 0, inclineLow: 0, inclineHigh: 0 }
    };
    var result = normaliseSteps(data.steps, '', 0, ctx);

    if (result.seconds > L.maxTotalS) {
      invalid('The session lasts about ' + formatDuration(result.seconds) + ', more than the 3 h limit.');
    }

    // Capping warnings first, then the per-step ramp warnings.
    var c = ctx.counters;
    var capping = [];
    if (c.speedHigh) capping.push(plural(c.speedHigh, 'step') + ' capped at ' + L.speedMax + ' km/h');
    if (c.speedLow) capping.push(plural(c.speedLow, 'step') + ' raised to ' + L.speedMin + ' km/h');
    if (c.inclineHigh) capping.push(plural(c.inclineHigh, 'step') + ' capped at ' + L.inclineMax + ' % incline');
    if (c.inclineLow) capping.push(plural(c.inclineLow, 'step') + ' raised to ' + L.inclineMin + ' % incline');

    var session = {
      format: STRIDE_FORMAT,
      id: data.id,
      profile: data.profile,
      name: data.name
    };
    if (has(data, 'date')) session.date = data.date;
    if (has(data, 'source')) session.source = data.source;
    if (has(data, 'notes')) session.notes = data.notes;
    session.estimated_duration_s = Math.round(result.seconds);
    session.steps = result.steps;

    return { ok: true, session: session, warnings: capping.concat(ctx.warnings) };
  } catch (err) {
    if (err instanceof SessionInvalid) return { ok: false, reason: err.reason };
    throw err;
  }
}

if (typeof module !== 'undefined') {
  module.exports = {
    validateSession: validateSession,
    paceToSpeedKmh: paceToSpeedKmh,
    SESSION_LIMITS: SESSION_LIMITS,
    STRIDE_FORMAT: STRIDE_FORMAT
  };
}
