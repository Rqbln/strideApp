# STRIDE relay (Google Apps Script)

A small web app between the treadmill console and Google Drive / Strava.

- It serves the running sessions that the coach drops in Google Drive.
- It stores each finished run (`.fit` + summary) in Google Drive.
- It uploads the run to the runner's own Strava account.

The console never holds a Google or Strava secret. It only knows the **deployment URL** and **one long random token**.

## Files

| File | Role |
|---|---|
| `Code.js` | Routing (`doGet` / `doPost`), Drive tree, sessions, finish, Strava upload and authorisation, `setup()` |
| `validate.js` | Pure validation and normalisation of `stride-session/2` (no Apps Script API, also runs under Node) |
| `test/validate.test.js` | Node tests for `validate.js` |
| `appsscript.json` | Manifest: V8, Europe/Paris, web app, scopes, `OAuth2` library |
| `.claspignore` | Pushes only `appsscript.json`, `Code.js` and `validate.js` |

Tests (Node 18 or later, no npm dependency), from the repository root:

```sh
node --test 'relay/test/*.test.js'
```

On Node 22 and later, a bare folder (`node --test relay/test/`) is not expanded any more: keep the glob.

## Drive layout

The relay creates missing folders and files.

```
My Drive/STRIDE/
  config/profiles.json
  <profile>/to-do/        *.json sessions written by the coach (+ <file>.error.txt if invalid)
  <profile>/done/         sessions moved here once run
  <profile>/activities/   <YYYY-MM-DD_HHMM>_<session id or "free">.fit + .json summary
  <profile>/status.json   what the relay and the console made of each session (read-only for the coach)
```

An `.error.txt` whose session file is gone is trashed at the next fetch.

`profiles.json` (default):

```json
{"profiles":[{"id":"runner1","name":"Runner 1","strava":"always"},{"id":"runner2","name":"Runner 2","strava":"never"}]}
```

`strava` is `always`, `ask` or `never`. An unknown value is read as `ask`.

## Session rules (`stride-session/2`)

See `ROADMAP.md` §6. Checked by `validate.js`:

| Rule | On failure |
|---|---|
| `format` = `stride-session/2`, `id` [a-z0-9-] ≤ 80, `profile` = folder, `name` ≤ 60, `date` YYYY-MM-DD, `notes` ≤ 500, no unknown field | Not served, `<file>.error.txt` written |
| Leaf: exactly one of `duration_s` / `distance_m`, exactly one of `pace` / `speed_kmh` | Not served |
| `repeat` 1 to 50, at most 2 nesting levels | Not served |
| Leaf ≥ 10 s, total ≤ 3 h (a distance counts at the step's speed) | Not served |
| Speed outside [1.6, 20] km/h, incline outside [-3, 12] % | Capped, warning "2 steps capped at 20 km/h" |
| Step at ≥ 12 km/h shorter than 45 s | Warning "the ramp eats part of this step" |

Normalisation: `pace` gives `speed_kmh` (the pace is kept), `incline_pct` defaults to 1.0, `estimated_duration_s` is added. Repeats are **not** unrolled: the console does that. A duplicate `id` within `to-do/` makes the second file (by name) invalid.

## API

Every call carries `token`. A wrong or missing token gives `{"ok":false,"error":"unauthorised"}`. Answers are JSON, except the Strava pages (HTML).

| Call | Answer |
|---|---|
| `GET ?action=ping&token=T` | `{ok:true, time:"<ISO now>"}` (also a clock check) |
| `GET ?action=config&token=T` | `{ok:true, profiles:[...]}` |
| `GET ?action=sessions&profile=P&token=T` | `{ok:true, profile, sessions:[<session + warnings + file_id>], errors:[{file, reason}]}`, `to-do/` only, sorted by date (undated last) then name |
| `POST` JSON body, `action:"finish"` | see below |
| `POST` JSON body, `action:"seen"` | the console's verdict on each session, written to `status.json` (see below) |
| `GET ?action=strava_auth&profile=P&token=T` | HTML page with a "Connect to Strava" link |
| `GET ?action=strava_status&token=T` | `{ok:true, strava:{runner1:true, runner2:false}}` |

Other errors: `{ok:false, error:"unknown_action" | "unknown_profile" | "bad_request" | "internal", detail?}`.

### POST finish

Request body:

```json
{
  "action": "finish",
  "token": "T",
  "profile": "runner1",
  "session_id": "2026-12-28-runner1-threshold-3x8",
  "started_at": "2026-12-28T09:15:00+01:00",
  "name": "Threshold 3 x 8",
  "description": "",
  "summary": {},
  "fit_base64": "<base64 of the .fit>",
  "upload": "auto"
}
```

- `session_id`: string, or `null` for a free run.
- `started_at`: ISO 8601 with an offset (or `Z`).
- `upload`: `auto` (follow the profile's `strava`), `yes` or `no`. With `auto`, only `always` uploads.

What the relay does:

1. Stores `<base>.fit` and `<base>.json` in `<profile>/activities/`. `<base>` uses the start time in Europe/Paris. A retry with the same `started_at` finds the files and stores nothing twice. Another run in the same minute gets `-2`, `-3`...
2. Moves the `to-do/` file whose JSON `id` is `session_id` to `done/`.
3. Uploads to Strava if asked: `POST /api/v3/uploads` with `file`, `data_type=fit`, `name`, `description`, `external_id=<profile>-<UTC yyyyMMddTHHmmssZ>`, `trainer=1`, `sport_type=Run`, then one `GET /uploads/{id}` poll for the activity id. A Strava "duplicate" counts as success. A retry after a finished upload returns the recorded outcome without uploading again.

Answer:

```json
{"ok":true,"stored":true,"moved":true,"strava":{"status":"uploaded","upload_id":"123","activity_id":"456"}}
```

- `moved`: the session file is in `done/` (now or on an earlier call).
- `strava.status`: `uploaded` | `duplicate` | `skipped` | `not_authorised` | `error` (with `error`).
- A Strava failure never fails the call: the `.fit` is safe on Drive.
- A session file the relay may not move (owned by another Google account) does not fail the call either: the summary gets `session_move_error`.

The `.json` summary holds `profile`, `session_id`, `name`, `description`, `started_at`, `stored_at`, `fit_file`, `summary` (as sent by the console), `session_moved` and `strava` (status, ids, error, attempts).

`retryPendingUploads()` retries the summaries whose Strava status is `error`, 5 attempts at most. Its hourly trigger is installed by the relay itself on the first authorised call.

### status.json

`<profile>/status.json`, format `stride-status/1`, has two parts:

| Part | Written | Content |
|---|---|---|
| `relay` | at each `sessions` call | `checked_at`, `sessions` (id, name, date, `estimated_duration_s`, warnings), `errors` (file, reason) |
| `console` | at each `seen` call | `checked_at`, `console_time`, `version`, `results` (id, ok, `run_here`, minutes, steps, error) |

The file is rewritten only when its content changes, or every 30 min, so its age says whether the console is still online.

**For the console:** Apps Script answers a POST with a 302 redirect to `script.googleusercontent.com`. The HTTP client must follow it with a GET.

## Script Properties

Project Settings → Script Properties.

| Property | Set by | Content |
|---|---|---|
| `RELAY_TOKEN` | `setup()` | 32 random bytes, base64url. Shown once in the execution log |
| `STRAVA_CLIENT_ID` | you | Strava API app client id |
| `STRAVA_CLIENT_SECRET` | you | Strava API app client secret |
| `STRAVA_CLIENT_ID_<profile>` / `STRAVA_CLIENT_SECRET_<profile>` | you, optional | A runner's own Strava app, used instead of the shared one for that profile |
| `ROOT_FOLDER_ID` | relay | Cache of the `STRIDE/` folder id |
| `oauth2.strava_<profile>` | OAuth2 library | Strava tokens of each profile |

To change the token: delete `RELAY_TOKEN`, run `setup()` again, enter the new token on the console.

## Strava app

1. On <https://www.strava.com/settings/api>, create an app.
2. **Authorization Callback Domain**: `script.google.com`.
3. Copy the client id and secret into the Script Properties.

A new Strava app may be limited to its owner's account until Strava reviews it. If the second runner cannot connect, they create their own Strava app (same callback domain) and you set `STRAVA_CLIENT_ID_<profile>` / `STRAVA_CLIENT_SECRET_<profile>`.

## Deploy with clasp

Not done yet. Steps, from `relay/`:

```sh
npm install -g @google/clasp
clasp login
clasp create --type webapp --title "STRIDE relay" --rootDir .
git diff -- appsscript.json      # clasp may overwrite the manifest: restore it with git checkout
clasp push
```

Then, in the script editor (`clasp open`):

1. Run `setup()` once. Accept the permissions. Copy `RELAY_TOKEN` from the log.
2. Set the Strava Script Properties.
3. Optional: run `installRetryTrigger()`.

Deploy:

```sh
clasp deploy --description "v1"
clasp deployments                 # gives the deployment id
```

The URL is `https://script.google.com/macros/s/<deployment id>/exec`. To update the code later **without changing the URL**: `clasp push` then `clasp deploy -i <deployment id> --description "v2"`.

With clasp 3, the commands are also named `create-script` and `create-deployment`.

## Connect each runner to Strava

Once per profile, from a phone browser:

```
<deployment URL>?action=strava_auth&profile=runner2&token=T
```

Tap "Connect to Strava", log in with **that runner's** Strava account, keep "Upload your activities" ticked. The page shows "Connected: runner2". Check with `?action=strava_status`.

The link holds the token: open it in a private tab, and do not share it.

## What the console needs

| Value | Where |
|---|---|
| Deployment URL (`.../exec`) | Entered once on the console |
| `RELAY_TOKEN` | Entered once on the console (`adb shell input text`) |
