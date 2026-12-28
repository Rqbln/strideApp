/**
 * STRIDE relay (Google Apps Script web app).
 *
 * Between the treadmill console and Google Drive / Strava:
 *  - serves the sessions that the coach drops in STRIDE/<profile>/to-do/ (validated by validate.js);
 *  - stores the finished runs (.fit + summary) in STRIDE/<profile>/activities/;
 *  - uploads them to each runner's own Strava account.
 *
 * The console only knows the deployment URL and RELAY_TOKEN. All other secrets
 * (Strava client secret, Strava tokens) stay in the Script Properties.
 *
 * Deployed "execute as me", access "anyone": every call is checked against RELAY_TOKEN.
 */

var ROOT_FOLDER_NAME = 'STRIDE';
var PROFILE_SUBFOLDERS = ['to-do', 'done', 'activities'];
var DEFAULT_PROFILES = {
  profiles: [
    // Written once, at the first setup(). Edit STRIDE/config/profiles.json
    // afterwards: one entry per runner, ids matching the console's profiles.
    { id: 'runner1', name: 'Runner 1', strava: 'always' },
    // A runner who records with their own watch, which posts to Strava itself.
    { id: 'runner2', name: 'Runner 2', strava: 'never' }
  ]
};
var STRAVA_MODES = ['always', 'ask', 'never'];
var UPLOAD_MODES = ['auto', 'yes', 'no'];
var PROFILE_ID_RE = /^[a-z0-9_-]{1,40}$/; // same alphabet as the console's person ids
var ISO_WITH_OFFSET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

var STRAVA_API = 'https://www.strava.com/api/v3';
var STRAVA_AUTHORIZE_URL = 'https://www.strava.com/oauth/authorize';
var STRAVA_TOKEN_URL = 'https://www.strava.com/oauth/token';
var STRAVA_SCOPE = 'activity:write,read';
var STRAVA_MAX_ATTEMPTS = 5;      // retryPendingUploads gives up after this
var STRAVA_POLL_WAIT_MS = 3000;   // one poll of GET /uploads/{id} after the upload

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

/** GET: ping, config, sessions, strava_auth, strava_status. */
function doGet(e) {
  var p = (e && e.parameter) || {};
  try {
    if (!isAuthorised(p.token)) return jsonOut({ ok: false, error: 'unauthorised' });
    ensureRetryTrigger();
    switch (p.action) {
      case 'ping':
        return jsonOut({ ok: true, time: new Date().toISOString() });
      case 'config':
        return jsonOut({ ok: true, profiles: readProfiles().profiles });
      case 'sessions':
        return jsonOut(listSessions(p.profile));
      case 'strava_auth':
        return stravaAuthPage(p.profile);
      case 'strava_status':
        return jsonOut(stravaStatus());
      default:
        return jsonOut({ ok: false, error: 'unknown_action' });
    }
  } catch (err) {
    return jsonOut(errorBody(err));
  }
}

/** POST: a JSON body with action "finish". */
function doPost(e) {
  try {
    var body = null;
    try {
      body = JSON.parse(e.postData.contents);
    } catch (x) {
      body = null;
    }
    // No readable body means no token: same answer as a wrong token.
    if (!body || !isAuthorised(body.token)) return jsonOut({ ok: false, error: 'unauthorised' });
    if (body.action === 'finish') return jsonOut(finishActivity(body));
    if (body.action === 'seen') return jsonOut(consoleSeen(body));
    return jsonOut({ ok: false, error: 'unknown_action' });
  } catch (err) {
    return jsonOut(errorBody(err));
  }
}

// ---------------------------------------------------------------------------
// Responses and errors
// ---------------------------------------------------------------------------

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/** Expected failure, turned into {ok:false, error:code, detail}. */
function RelayError(code, detail) {
  this.code = code;
  this.detail = detail;
}

function fail(code, detail) {
  throw new RelayError(code, detail);
}

function errorBody(err) {
  if (err instanceof RelayError) {
    var out = { ok: false, error: err.code };
    if (err.detail) out.detail = err.detail;
    return out;
  }
  return { ok: false, error: 'internal', detail: String((err && err.message) || err) };
}

// ---------------------------------------------------------------------------
// Token
// ---------------------------------------------------------------------------

/** Compare the given token with RELAY_TOKEN in constant time. */
function isAuthorised(token) {
  var expected = PropertiesService.getScriptProperties().getProperty('RELAY_TOKEN');
  if (!expected || typeof token !== 'string') return false;
  var diff = expected.length ^ token.length;
  for (var i = 0; i < expected.length; i++) {
    // Reading past the end of a shorter token gives NaN | 0 = 0: the loop length stays fixed.
    diff |= expected.charCodeAt(i) ^ (token.charCodeAt(i) | 0);
  }
  return diff === 0;
}

/** 32 bytes, base64url. Apps Script has no CSPRNG API: random UUIDs hashed with SHA-256. */
function newToken() {
  var seed = Utilities.getUuid() + Utilities.getUuid() + Utilities.getUuid() + Date.now();
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, seed, Utilities.Charset.UTF_8);
  return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, '');
}

// ---------------------------------------------------------------------------
// Drive tree
// ---------------------------------------------------------------------------

/** STRIDE/ at the root of My Drive. Its id is cached in the Script Properties. */
function rootFolder() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('ROOT_FOLDER_ID');
  if (id) {
    try {
      var cached = DriveApp.getFolderById(id);
      if (!cached.isTrashed()) return cached;
    } catch (x) {
      // Deleted or no access: find it again below.
    }
  }
  var driveRoot = DriveApp.getRootFolder();
  var it = driveRoot.getFoldersByName(ROOT_FOLDER_NAME);
  var folder = null;
  while (it.hasNext() && !folder) {
    var f = it.next();
    if (!f.isTrashed()) folder = f;
  }
  if (!folder) folder = driveRoot.createFolder(ROOT_FOLDER_NAME);
  props.setProperty('ROOT_FOLDER_ID', folder.getId());
  return folder;
}

function childFolder(parent, name) {
  var it = parent.getFoldersByName(name);
  while (it.hasNext()) {
    var f = it.next();
    if (!f.isTrashed()) return f;
  }
  return parent.createFolder(name);
}

/** STRIDE/<profile>/<sub>/, created if missing. */
function profileFolder(profileId, sub) {
  return childFolder(childFolder(rootFolder(), profileId), sub);
}

function findFile(folder, name) {
  var it = folder.getFilesByName(name);
  while (it.hasNext()) {
    var f = it.next();
    if (!f.isTrashed()) return f;
  }
  return null;
}

/** All non-trashed *.json files of a folder. */
function jsonFiles(folder) {
  var out = [];
  var it = folder.getFiles();
  while (it.hasNext()) {
    var f = it.next();
    if (!f.isTrashed() && /\.json$/i.test(f.getName())) out.push(f);
  }
  return out;
}

/** Native Google files (Docs, Sheets...) cannot be read as plain text. */
function isPlainFile(file) {
  return file.getMimeType().indexOf('application/vnd.google-apps') !== 0;
}

function readText(file) {
  return file.getBlob().getDataAsString('UTF-8').replace(/^\uFEFF/, '');
}

/** Parse a JSON file, or return null. */
function readJsonFile(file) {
  try {
    return JSON.parse(readText(file));
  } catch (x) {
    return null;
  }
}

/** Create or overwrite a JSON file. Returns the file. */
function writeJsonFile(folder, name, obj, existing) {
  var text = JSON.stringify(obj, null, 2);
  var file = existing || findFile(folder, name);
  if (file) {
    file.setContent(text);
    return file;
  }
  return folder.createFile(name, text, 'application/json');
}

// ---------------------------------------------------------------------------
// Profiles
// ---------------------------------------------------------------------------

/** STRIDE/config/profiles.json, created with the default profiles if missing. */
function readProfiles() {
  var config = childFolder(rootFolder(), 'config');
  var file = findFile(config, 'profiles.json');
  if (!file) {
    file = config.createFile('profiles.json', JSON.stringify(DEFAULT_PROFILES, null, 2), 'application/json');
  }
  var data = readJsonFile(file);
  if (!data || !Array.isArray(data.profiles)) {
    fail('internal', 'STRIDE/config/profiles.json is not valid: it needs a "profiles" array.');
  }
  data.profiles.forEach(function (p) {
    if (!p || typeof p.id !== 'string' || !PROFILE_ID_RE.test(p.id)) {
      fail('internal', 'STRIDE/config/profiles.json has a profile id that is not [a-z0-9_-].');
    }
    // An unknown Strava mode is read as the cautious one.
    if (STRAVA_MODES.indexOf(p.strava) < 0) p.strava = 'ask';
  });
  return data;
}

function getProfile(profileId) {
  if (typeof profileId !== 'string' || !PROFILE_ID_RE.test(profileId)) fail('unknown_profile');
  var found = readProfiles().profiles.filter(function (p) { return p.id === profileId; })[0];
  if (!found) fail('unknown_profile');
  return found;
}

// ---------------------------------------------------------------------------
// Sessions (GET ?action=sessions)
// ---------------------------------------------------------------------------

function listSessions(profileId) {
  var profile = getProfile(profileId);
  var todo = profileFolder(profile.id, 'to-do');
  var files = jsonFiles(todo).sort(function (a, b) { return a.getName() < b.getName() ? -1 : 1; });

  var sessions = [];
  var errors = [];
  var seen = {}; // session id -> file name, to catch duplicate ids

  files.forEach(function (file) {
    var name = file.getName();
    var result;
    if (!isPlainFile(file)) {
      result = { ok: false, reason: 'This is a Google ' + file.getMimeType().split('.').pop() +
        ' file, not a plain text file. Create it as a plain .json file.' };
    } else {
      result = validateSession(readText(file), profile.id);
    }
    if (result.ok && seen[result.session.id]) {
      result = { ok: false, reason: 'The id "' + result.session.id + '" is already used by ' +
        seen[result.session.id] + '. Each session needs a unique id.' };
    }
    if (result.ok) {
      seen[result.session.id] = name;
      clearErrorFile(todo, name);
      var s = result.session;
      s.warnings = result.warnings;
      s.file_id = file.getId();
      sessions.push(s);
    } else {
      writeErrorFile(todo, name, result.reason);
      errors.push({ file: name, reason: result.reason });
    }
  });

  // An .error.txt whose session file is gone (trashed or renamed) goes too.
  var names = {};
  files.forEach(function (f) { names[f.getName()] = true; });
  var it = todo.getFiles();
  while (it.hasNext()) {
    var e = it.next();
    var en = e.getName();
    if (!e.isTrashed() && /\.error\.txt$/.test(en) && !names[en.replace(/\.error\.txt$/, '')]) e.setTrashed(true);
  }

  // By date (undated last), then by name.
  sessions.sort(function (a, b) {
    var da = a.date || '9999-99-99';
    var db = b.date || '9999-99-99';
    if (da !== db) return da < db ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  writeStatus(profile.id, 'relay', {
    checked_at: new Date().toISOString(),
    sessions: sessions.map(function (x) {
      var o = { id: x.id, name: x.name, estimated_duration_s: x.estimated_duration_s, warnings: x.warnings };
      if (x.date) o.date = x.date;
      return o;
    }),
    errors: errors
  });
  return { ok: true, profile: profile.id, sessions: sessions, errors: errors };
}

// ---------------------------------------------------------------------------
// STRIDE/<profile>/status.json: what the relay and the console made of to-do/
// ---------------------------------------------------------------------------

var STATUS_STALE_MS = 30 * 60 * 1000;

function withoutTimes(x) {
  if (!x) return x;
  var c = JSON.parse(JSON.stringify(x));
  delete c.checked_at;
  delete c.console_time;
  return c;
}

/**
 * Merge one part ("relay" or "console") into status.json. Rewritten only when
 * the content changed, or every 30 min so checked_at shows the console is alive.
 */
function writeStatus(profileId, part, data) {
  var folder = childFolder(rootFolder(), profileId);
  var file = findFile(folder, 'status.json');
  var st = (file && readJsonFile(file)) || {};
  var last = st[part] && st[part].checked_at ? new Date(st[part].checked_at).getTime() : 0;
  if (JSON.stringify(withoutTimes(st[part])) === JSON.stringify(withoutTimes(data)) &&
      Date.now() - last < STATUS_STALE_MS) return;
  st.format = 'stride-status/1';
  st.profile = profileId;
  st.about = 'Written by the STRIDE relay. "relay": the files it read in to-do/ (sessions accepted, ' +
    'errors refused). "console": what the treadmill made of each accepted session. ' +
    'checked_at is refreshed at least every 30 min while the console is online.';
  st[part] = data;
  writeJsonFile(folder, 'status.json', st, file);
}

/** POST action "seen": the console's own verdict on the sessions it fetched. */
function consoleSeen(body) {
  var profile = getProfile(body.profile);
  var results = Array.isArray(body.results) ? body.results.slice(0, 100) : [];
  writeStatus(profile.id, 'console', {
    checked_at: new Date().toISOString(),
    console_time: typeof body.console_time === 'string' ? body.console_time.slice(0, 40) : '',
    version: typeof body.version === 'string' ? body.version.slice(0, 40) : '',
    results: results.map(function (r) {
      r = r || {};
      var o = { id: String(r.id || '').slice(0, 80), ok: r.ok === true, run_here: r.run_here === true };
      if (typeof r.minutes === 'number') o.minutes = r.minutes;
      if (typeof r.steps === 'number') o.steps = r.steps;
      if (typeof r.error === 'string') o.error = r.error.slice(0, 200);
      return o;
    })
  });
  return { ok: true };
}

/** <file>.error.txt next to an invalid session, for the coach to read. Rewritten only if it changed. */
function writeErrorFile(folder, fileName, reason) {
  var text = 'This session was not loaded on the treadmill.\n' + reason + '\n';
  var existing = findFile(folder, fileName + '.error.txt');
  if (existing) {
    if (readText(existing) !== text) existing.setContent(text);
  } else {
    folder.createFile(fileName + '.error.txt', text, 'text/plain');
  }
}

/** Remove a stale error file once the session is valid. */
function clearErrorFile(folder, fileName) {
  var existing = findFile(folder, fileName + '.error.txt');
  if (existing) existing.setTrashed(true);
}

/** Move the to-do file whose JSON id is sessionId to done/. Returns true if a file was moved. */
function moveSessionToDone(profileId, sessionId) {
  if (!sessionId) return false;
  var todo = profileFolder(profileId, 'to-do');
  var files = jsonFiles(todo);
  for (var i = 0; i < files.length; i++) {
    if (!isPlainFile(files[i])) continue;
    var data = readJsonFile(files[i]);
    if (data && data.id === sessionId) {
      files[i].moveTo(profileFolder(profileId, 'done'));
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Finished run (POST action "finish")
// ---------------------------------------------------------------------------

function parseIsoWithOffset(text) {
  if (typeof text !== 'string' || !ISO_WITH_OFFSET_RE.test(text)) return null;
  // "+0100" -> "+01:00": V8 only parses the form with a colon reliably.
  var d = new Date(text.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return isNaN(d.getTime()) ? null : d;
}

/** Decode base64 (standard or URL-safe) and check the FIT header (".FIT" at bytes 8-11). */
function decodeFit(b64) {
  if (typeof b64 !== 'string' || b64 === '') fail('bad_request', 'fit_base64 is missing.');
  var bytes;
  try {
    bytes = /[-_]/.test(b64) ? Utilities.base64DecodeWebSafe(b64) : Utilities.base64Decode(b64);
  } catch (x) {
    fail('bad_request', 'fit_base64 is not valid base64.');
  }
  var sig = bytes.length >= 12 ? String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]) : '';
  if (sig !== '.FIT') fail('bad_request', 'fit_base64 is not a FIT file.');
  return bytes;
}

function finishActivity(body) {
  var profile = getProfile(body.profile);

  var sessionId = body.session_id;
  if (sessionId === undefined || sessionId === null || sessionId === '') {
    sessionId = null;
  } else if (typeof sessionId !== 'string' || !/^[a-z0-9-]{1,80}$/.test(sessionId)) {
    fail('bad_request', 'session_id must be null or match [a-z0-9-], 80 characters at most.');
  }

  var started = parseIsoWithOffset(body.started_at);
  if (!started) fail('bad_request', 'started_at must be ISO 8601 with an offset, e.g. 2026-12-28T09:15:00+01:00.');

  var upload = body.upload || 'auto';
  if (UPLOAD_MODES.indexOf(upload) < 0) fail('bad_request', 'upload must be "auto", "yes" or "no".');

  var name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : 'Treadmill run';
  var description = typeof body.description === 'string' ? body.description : '';
  var summary = body.summary && typeof body.summary === 'object' ? body.summary : {};
  var fitBytes = decodeFit(body.fit_base64);

  // One finish at a time: makes the "already stored?" check safe against parallel retries.
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var folder = profileFolder(profile.id, 'activities');
    var slot = findActivitySlot(folder, started, sessionId);
    var base = slot.base;
    var record = slot.record;
    var fitFile = slot.fitFile;

    // Store the .fit once. A retry finds it and does not store it twice.
    if (!fitFile) {
      fitFile = folder.createFile(Utilities.newBlob(fitBytes, 'application/octet-stream', base + '.fit'));
    }
    if (!record) {
      record = {
        format: 'stride-activity/1',
        profile: profile.id,
        session_id: sessionId,
        name: name,
        description: description,
        started_at: body.started_at,
        stored_at: new Date().toISOString(),
        fit_file: base + '.fit',
        summary: summary,
        session_moved: false,
        strava: { status: 'pending' }
      };
    }
    var recordFile = writeJsonFile(folder, base + '.json', record, slot.recordFile);

    // A file owned by another account (a coach on its own Google account)
    // may refuse the move: keep the run stored and say so in the record.
    try {
      if (moveSessionToDone(profile.id, sessionId)) record.session_moved = true;
      delete record.session_move_error;
    } catch (e) {
      record.session_move_error = String(e && e.message || e).slice(0, 200);
    }

    // Strava. A retry after a finished upload returns the recorded outcome.
    var prev = record.strava && record.strava.status;
    var wants = upload === 'yes' || (upload === 'auto' && profile.strava === 'always');
    if (prev === 'uploaded' || prev === 'duplicate') {
      // Keep it.
    } else if (!wants) {
      record.strava = { status: 'skipped', at: new Date().toISOString() };
    } else {
      record.strava = withAttempts(record, uploadToStrava(profile.id, fitFile.getBlob(), record));
    }
    writeJsonFile(folder, base + '.json', record, recordFile);

    return {
      ok: true,
      stored: true,
      moved: !!record.session_moved,
      strava: publicStrava(record.strava)
    };
  } finally {
    lock.releaseLock();
  }
}

/**
 * Pick the base name <YYYY-MM-DD_HHMM>_<session id or "free"> in the script time zone.
 * Same start time already stored -> reuse it (idempotent retry).
 * Another run in the same minute -> add -2, -3...
 */
function findActivitySlot(folder, started, sessionId) {
  var base = Utilities.formatDate(started, Session.getScriptTimeZone(), 'yyyy-MM-dd_HHmm') +
    '_' + (sessionId || 'free');
  for (var n = 1; n <= 9; n++) {
    var candidate = n === 1 ? base : base + '-' + n;
    var fitFile = findFile(folder, candidate + '.fit');
    var recordFile = findFile(folder, candidate + '.json');
    if (!fitFile && !recordFile) return { base: candidate, fitFile: null, recordFile: null, record: null };
    var record = recordFile ? readJsonFile(recordFile) : null;
    var sameRun = !record || (parseIsoWithOffset(record.started_at) || new Date(0)).getTime() === started.getTime();
    if (sameRun) return { base: candidate, fitFile: fitFile, recordFile: recordFile, record: record };
  }
  fail('internal', 'Too many activities with the same start minute.');
}

// ---------------------------------------------------------------------------
// Strava upload
// ---------------------------------------------------------------------------

function withAttempts(record, result) {
  result.attempts = ((record.strava && record.strava.attempts) || 0) + 1;
  return result;
}

/** The part of the Strava outcome sent back to the console. */
function publicStrava(s) {
  var out = { status: s.status };
  if (s.upload_id) out.upload_id = s.upload_id;
  if (s.activity_id) out.activity_id = s.activity_id;
  if (s.error) out.error = s.error;
  return out;
}

/** external_id = <profile>-<start as UTC yyyyMMddTHHmmssZ>. */
function stravaExternalId(profileId, startedAt) {
  var d = parseIsoWithOffset(startedAt);
  return profileId + '-' + Utilities.formatDate(d, 'UTC', "yyyyMMdd'T'HHmmss'Z'");
}

/** "... duplicate of activity 123" -> { status: 'duplicate', activity_id }. */
function duplicateResult(message, uploadId) {
  var m = /activit(?:y|ies)[\/\s]+(\d+)/i.exec(message || '');
  var out = { status: 'duplicate', at: new Date().toISOString() };
  if (uploadId) out.upload_id = uploadId;
  if (m) out.activity_id = m[1];
  return out;
}

function stravaErrorText(code, text) {
  var data = null;
  try { data = JSON.parse(text); } catch (x) { data = null; }
  if (data) {
    var parts = [];
    if (data.message) parts.push(data.message);
    if (data.error) parts.push(data.error);
    if (Array.isArray(data.errors)) {
      data.errors.forEach(function (e) {
        parts.push([e.resource, e.field, e.code].filter(Boolean).join(' '));
      });
    }
    if (parts.length) return 'HTTP ' + code + ': ' + parts.join('; ');
  }
  return 'HTTP ' + code + ': ' + String(text).slice(0, 200);
}

/**
 * POST /uploads, then one GET /uploads/{id} poll for the activity id.
 * Never throws: a Strava problem is recorded, the .fit stays safe on Drive.
 */
function uploadToStrava(profileId, fitBlob, record) {
  var now = new Date().toISOString();
  try {
    var service = stravaService(profileId);
    if (!service.hasAccess()) return { status: 'not_authorised', at: now };
    var headers = { Authorization: 'Bearer ' + service.getAccessToken() };

    var fileName = /\.fit$/i.test(record.fit_file) ? record.fit_file : record.fit_file + '.fit';
    var resp = UrlFetchApp.fetch(STRAVA_API + '/uploads', {
      method: 'post',
      headers: headers,
      // A blob in the payload makes UrlFetchApp send multipart/form-data.
      payload: {
        file: fitBlob.setName(fileName),
        data_type: 'fit',
        name: record.name,
        description: record.description || '',
        external_id: stravaExternalId(profileId, record.started_at),
        trainer: '1',
        sport_type: 'Run'
      },
      muteHttpExceptions: true
    });
    var code = resp.getResponseCode();
    var text = resp.getContentText();
    if (code === 401) return { status: 'not_authorised', error: stravaErrorText(code, text), at: now };
    if (code >= 400) {
      var msg = stravaErrorText(code, text);
      if (/duplicate/i.test(msg)) return duplicateResult(msg);
      return { status: 'error', error: msg, at: now };
    }

    var up = JSON.parse(text);
    var uploadId = up.id_str || String(up.id);
    if (up.error) {
      if (/duplicate/i.test(up.error)) return duplicateResult(up.error, uploadId);
      return { status: 'error', upload_id: uploadId, error: up.error, at: now };
    }
    var activityId = up.activity_id ? String(up.activity_id) : null;

    // Strava processes the file in the background: one short poll.
    if (!activityId) {
      Utilities.sleep(STRAVA_POLL_WAIT_MS);
      var poll = UrlFetchApp.fetch(STRAVA_API + '/uploads/' + uploadId, { headers: headers, muteHttpExceptions: true });
      if (poll.getResponseCode() === 200) {
        var st = JSON.parse(poll.getContentText());
        if (st.error) {
          if (/duplicate/i.test(st.error)) return duplicateResult(st.error, uploadId);
          return { status: 'error', upload_id: uploadId, error: st.error, at: now };
        }
        if (st.activity_id) activityId = String(st.activity_id);
      }
    }
    var out = { status: 'uploaded', upload_id: uploadId, at: now };
    if (activityId) out.activity_id = activityId;
    return out;
  } catch (err) {
    return { status: 'error', error: String((err && err.message) || err), at: now };
  }
}

/**
 * Retry the uploads whose Strava status is "error" (at most STRAVA_MAX_ATTEMPTS tries).
 * Meant for an optional time trigger: see installRetryTrigger().
 */
function retryPendingUploads() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return;
  try {
    readProfiles().profiles.forEach(function (profile) {
      var folder = profileFolder(profile.id, 'activities');
      jsonFiles(folder).forEach(function (file) {
        var record = readJsonFile(file);
        if (!record || record.format !== 'stride-activity/1' || !record.strava) return;
        if (record.strava.status !== 'error') return;
        if ((record.strava.attempts || 0) >= STRAVA_MAX_ATTEMPTS) return;
        var fit = findFile(folder, record.fit_file);
        if (!fit) return;
        record.strava = withAttempts(record, uploadToStrava(profile.id, fit.getBlob(), record));
        file.setContent(JSON.stringify(record, null, 2));
        Logger.log(profile.id + ' ' + record.fit_file + ': ' + record.strava.status);
      });
    });
  } finally {
    lock.releaseLock();
  }
}

/** Install the hourly retry once, from the first authorised call (no editor run needed). */
function ensureRetryTrigger() {
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty('RETRY_TRIGGER') === '1') return;
  try {
    installRetryTrigger();
    props.setProperty('RETRY_TRIGGER', '1');
  } catch (x) {
    // Not fatal: the console's call goes on; tried again next time.
  }
}

/** Run once from the editor to retry failed uploads every hour. */
function installRetryTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'retryPendingUploads') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('retryPendingUploads').timeBased().everyHours(1).create();
}

// ---------------------------------------------------------------------------
// Strava authorisation (one OAuth2 service per profile)
// ---------------------------------------------------------------------------

/**
 * Client id and secret: STRAVA_CLIENT_ID_<profile> / STRAVA_CLIENT_SECRET_<profile> if set
 * (a runner with their own Strava API app), else STRAVA_CLIENT_ID / STRAVA_CLIENT_SECRET.
 */
function stravaCredentials(profileId) {
  var props = PropertiesService.getScriptProperties();
  return {
    id: props.getProperty('STRAVA_CLIENT_ID_' + profileId) || props.getProperty('STRAVA_CLIENT_ID'),
    secret: props.getProperty('STRAVA_CLIENT_SECRET_' + profileId) || props.getProperty('STRAVA_CLIENT_SECRET')
  };
}

function stravaService(profileId) {
  var props = PropertiesService.getScriptProperties();
  var creds = stravaCredentials(profileId);
  return OAuth2.createService('strava_' + profileId)
    .setAuthorizationBaseUrl(STRAVA_AUTHORIZE_URL)
    .setTokenUrl(STRAVA_TOKEN_URL)
    .setClientId(creds.id)
    .setClientSecret(creds.secret)
    .setCallbackFunction('stravaCallback')
    // Script Properties: the tokens work whoever calls the web app.
    .setPropertyStore(props)
    .setCache(CacheService.getScriptCache())
    .setScope(STRAVA_SCOPE)
    .setParam('approval_prompt', 'force');
}

function htmlEscape(s) {
  return String(s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

function htmlPage(title, bodyHtml) {
  var html = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>' + htmlEscape(title) + '</title></head>' +
    '<body style="font-family:sans-serif;font-size:18px;margin:2em">' + bodyHtml + '</body></html>';
  return HtmlService.createHtmlOutput(html)
    .setTitle(title)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/** GET ?action=strava_auth&profile=<id>: page with the "Connect to Strava" link. */
function stravaAuthPage(profileId) {
  var profile = getProfile(profileId);
  var creds = stravaCredentials(profile.id);
  if (!creds.id || !creds.secret) {
    return htmlPage('STRIDE', '<p>The Strava client id or secret is not set in the Script Properties.</p>');
  }
  var service = stravaService(profile.id);
  // The profile travels in the OAuth state token.
  var url = service.getAuthorizationUrl({ profile: profile.id });
  var status = service.hasAccess() ? '<p>This profile is already connected. Connecting again replaces the old authorisation.</p>' : '';
  return htmlPage('STRIDE - Strava',
    '<h2>STRIDE: ' + htmlEscape(profile.name || profile.id) + '</h2>' + status +
    '<p>Log in with the Strava account of <b>' + htmlEscape(profile.name || profile.id) + '</b>, ' +
    'and keep "Upload your activities" ticked.</p>' +
    '<p><a href="' + htmlEscape(url) + '" target="_blank" style="font-size:22px">Connect to Strava</a></p>');
}

/** OAuth callback (called by the OAuth2 library through /usercallback). */
function stravaCallback(request) {
  var profileId = request.parameter.profile;
  if (typeof profileId !== 'string' || !PROFILE_ID_RE.test(profileId)) {
    return htmlPage('STRIDE', '<p>Error: unknown profile.</p>');
  }
  var ok;
  try {
    ok = stravaService(profileId).handleCallback(request);
  } catch (err) {
    return htmlPage('STRIDE', '<p>Error for ' + htmlEscape(profileId) + ': ' + htmlEscape(err.message) + '</p>');
  }
  if (!ok) {
    return htmlPage('STRIDE', '<p>Not connected: ' + htmlEscape(profileId) + '. ' +
      htmlEscape(request.parameter.error || 'Access was denied.') + '</p>');
  }
  // Strava lets the runner untick scopes: warn if upload rights are missing.
  var scope = request.parameter.scope || '';
  var warning = scope && scope.indexOf('activity:write') < 0
    ? '<p><b>Warning:</b> "Upload your activities" was not allowed. Uploads will fail. Connect again and keep it ticked.</p>'
    : '';
  return htmlPage('STRIDE', '<h2>Connected: ' + htmlEscape(profileId) + '</h2>' + warning +
    '<p>You can close this page.</p>');
}

/** GET ?action=strava_status: which profiles are connected. */
function stravaStatus() {
  var out = {};
  readProfiles().profiles.forEach(function (p) {
    try {
      out[p.id] = stravaService(p.id).hasAccess();
    } catch (x) {
      out[p.id] = false;
    }
  });
  return { ok: true, strava: out };
}

/** Run from the editor to forget a profile's Strava tokens. */
function stravaDisconnect(profileId) {
  stravaService(profileId).reset();
}

// ---------------------------------------------------------------------------
// Setup (run once from the editor)
// ---------------------------------------------------------------------------

function setup() {
  var profiles = readProfiles(); // creates STRIDE/, config/ and the default profiles.json
  profiles.profiles.forEach(function (p) {
    PROFILE_SUBFOLDERS.forEach(function (sub) { profileFolder(p.id, sub); });
  });

  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty('RELAY_TOKEN')) {
    var token = newToken();
    props.setProperty('RELAY_TOKEN', token);
    Logger.log('RELAY_TOKEN created. Copy it now, it is not shown again: ' + token);
  } else {
    Logger.log('RELAY_TOKEN already set (not shown).');
  }

  if (!props.getProperty('STRAVA_CLIENT_ID') || !props.getProperty('STRAVA_CLIENT_SECRET')) {
    Logger.log('STRAVA_CLIENT_ID / STRAVA_CLIENT_SECRET are not set yet.');
  }
  Logger.log('Strava redirect URI (domain to allow: script.google.com): ' +
    stravaService(profiles.profiles[0].id).getRedirectUri());
  Logger.log('Drive tree ready: My Drive/' + ROOT_FOLDER_NAME + '/');
}
