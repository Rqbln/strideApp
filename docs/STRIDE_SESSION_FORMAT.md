# STRIDE sessions: the format and its lifecycle

How a coach (a person, a script or an AI assistant) sends treadmill sessions to one runner's profile on a console running this fork, and how it reads back what happened.
It describes the `relay/` in this repository and the console app as they are on `main-rq`.

In the examples the runner's profile id is `alex`. Replace it with the id from `STRIDE/config/profiles.json`.

## 0. In one table

| Item | Value |
|---|---|
| Drop folder | Google Drive `STRIDE/<profile>/to-do/` |
| Format | `stride-session/2`, one JSON object per file |
| Feedback | `STRIDE/<profile>/status.json` and `<file>.error.txt` next to a refused file |
| Finished runs | `STRIDE/<profile>/activities/` (`.fit` + `.json`) |
| Strava | Per profile: `always` (uploaded by the relay), `ask` or `never` |
| Starting the belt | Always by the runner, on the console. Nothing starts it remotely |

## A. Where and how to drop a session

**A1. Folders.** The relay creates them at setup, in the Drive of the account that deploys it.

| Path | Who writes |
|---|---|
| `STRIDE/config/profiles.json` | the owner, once (profile ids, names, Strava mode) |
| `STRIDE/<profile>/to-do/` | **the coach** (only folder the coach writes to) |
| `STRIDE/<profile>/done/` | relay |
| `STRIDE/<profile>/activities/` | relay |
| `STRIDE/<profile>/status.json` | relay (read it, never write it) |

A coach on another Google account needs `STRIDE/<profile>/` shared with it as Editor. Drive may then refuse the relay a move to `done/` of a file the coach owns: the run is still stored, the record gets `session_move_error`, and the coach trashes the file itself.

**A2. File name.** Free, but it must end in `.json` (any case). Files with another extension are ignored.
Recommended: `<date>-<short-slug>.json`, the same text as the `id`, for example `2026-12-29-seuil-5-10-5.json`.

**A3. MIME type.** `application/json` (or `text/plain`). The file must be a plain file: a Google Doc or Sheet is skipped. UTF-8, accents allowed, a BOM is stripped.

**A4. Delay before it shows on the console.**

| Event | When the console fetches |
|---|---|
| App running (screen on or asleep) | every 10 min |
| App start | 5 s after |
| Console woken / app brought back | at once |

So count **up to 10 min** between the upload and the session appearing. The relay reads Drive live at each fetch; there is no other cache.

**A5. Dates.** `date` is optional, written `YYYY-MM-DD` (a real calendar date).
The console shows **every** session in `to-do/`, whatever its date, sorted by date then name (undated last). A past date stays listed. The date is for sorting and for the coach's own bookkeeping only: nothing is hidden or deleted by date.

## B. The format (`stride-session/2`)

**B6. Top-level fields.** Any other field is refused.

| Field | Required | Rule |
|---|---|---|
| `format` | yes | exactly `"stride-session/2"` |
| `id` | yes | `a-z`, `0-9`, `-`, at most 80 characters. **Unique forever**: see C10 |
| `profile` | yes | `"alex"`; must match the folder |
| `name` | yes | at most 60 characters; shown on the console and used as the Strava title |
| `date` | no | `YYYY-MM-DD` |
| `source` | no | at most 60 characters, e.g. `"coach"` |
| `notes` | no | at most 500 characters |
| `steps` | yes | list of steps (below), at least one |

**B7. A step** (a "leaf"). Any other field is refused.

| Field | Rule |
|---|---|
| `label` | optional, at most 60 characters (the console shows the first 40) |
| `duration_s` | seconds. **Exactly one of** `duration_s` or `distance_m` |
| `distance_m` | metres. See B12 |
| `pace` | `"m:ss"` per km, e.g. `"4:30"`. **Exactly one of** `pace` or `speed_kmh` |
| `speed_kmh` | number, km/h |
| `incline_pct` | number, %. **Default 1.0** when missing (not the previous step's value) |
| `to_speed_kmh` | optional: the speed moves smoothly from `speed`/`pace` to this value over the step (progression) |
| `to_incline_pct` | optional: same for the incline |

Each step lasts at least 10 s. The whole session lasts at most 3 h.

**B8. Repeats.**

```json
{ "label": "Vitesse", "repeat": 4, "steps": [ { ... }, { ... } ] }
```

| Field | Rule |
|---|---|
| `repeat` | integer 1 to 50 |
| `steps` | the steps to repeat |
| `label` | optional |

A repeat may hold another repeat: **two levels at most**.
The console unrolls them and labels each step `<label> · <n>/<total>`, for example `Vite · 1/4`.

**B9. Limits and clamping.** The console never refuses a session for a value out of range: it clamps it and the relay writes a warning in `status.json`.

| | Minimum | Maximum |
|---|---|---|
| Speed | 1.6 km/h (relay), 1.5 km/h (board) | 20 km/h |
| Incline | −3 % | +12 % |

20 km/h = 3:00 /km. A faster pace runs at 3:00 /km.

**B10. Text lengths.** See B6 and B7. Too long = the file is refused (not cut).

**B11. The ramp.** The belt does not jump to a new speed:

| Change | Rate |
|---|---|
| Speed up | 1 km/h per second |
| Slow down | 2 km/h per second |

The ramp happens **inside** the step's time. Going from 10 to 17.6 km/h (3:24 /km) takes about 8 s of a 20 s step.
The relay warns when a step at 12 km/h or more lasts under 45 s ("the ramp eats part of this step"). It is a warning, not a refusal: accept it for strides, lengthen the step for real intervals.

**B12. Distance steps.** The belt does not measure the distance of one step. A `distance_m` step becomes a **fixed duration** at the step's (clamped) speed: 400 m at 3:24 /km = 81.6 s. With `to_speed_kmh`, the mean speed is used.

**B13. Not supported.**

| Wanted | What to do |
|---|---|
| Open step ended by hand ("until ready") | Give a duration (a generous one for a warm-up) |
| Heart-rate target ("Z2", "< 150 bpm") | Give a pace. Put the HR intent in `notes` or `label` |
| Free run with no structure | One single step |

## C. Lifecycle

**C14. Replace a session.** Two ways, both fine:
- edit the same file in place (`update_file`) and keep the same `id`;
- or trash the old file and create a new one.

Do **not** leave two files with the same `id` in `to-do/`: the later one is refused (`.error.txt`).

**C15. Move to another day.** Edit `date` in the file. The console shows every session anyway; the date only changes the order.

**C16. Cancel.** Trash the file. It disappears from the console at the next fetch. An `.error.txt` left without its session file is trashed by the relay too.

**C17. After a run.**

| What happened | Result |
|---|---|
| Run saved (at least 300 m **and** 3 min), even if stopped early | `.fit` and `.json` stored in `activities/`; the session file moves from `to-do/` to `done/`; the `id` is marked done on the console |
| Run under 300 m or under 3 min | Thrown away: nothing stored, the session stays in `to-do/` |
| Run started from the console without a session | Stored as `<date>_<time>_free.fit` |

A session cut short is **not** offered again (its `id` is done). To redo it, send a new file with a **new `id`**.

**C10 (rule). Ids are single use.** Once a run with that `id` is saved, the console hides any session with the same `id`, even a new file. Put the date in the id: `2026-12-29-seuil-5-10-5`.

## D. Results and Strava

**D18. The activity record** `activities/<YYYY-MM-DD_HHMM>_<id or free>.json` (time in the script time zone, set in `relay/appsscript.json`):

```json
{
  "format": "stride-activity/1",
  "profile": "alex",
  "session_id": "2026-12-29-seuil-5-10-5",
  "name": "Seuil 5'-10'-5' + 4 x 400 m",
  "description": "Treadmill · NordicTrack via STRIDE · planned workout\n12.40 km in 65 min · HR 152 avg / 186 max",
  "started_at": "2026-12-29T18:02:11+01:00",
  "stored_at": "2026-12-29T17:08:40.000Z",
  "fit_file": "2026-12-29_1802_2026-12-29-seuil-5-10-5.fit",
  "summary": { "distance_m": 12400, "elapsed_s": 3926, "calories": 850, "climb_m": 124,
               "max_kph": 17.6, "max_incline": 1, "avg_hr": 152, "max_hr": 186,
               "workout_id": "2026-12-29-seuil-5-10-5" },
  "session_moved": true,
  "strava": { "status": "uploaded", "upload_id": 123, "activity_id": 456, "at": "...", "attempts": 1 }
}
```

(Figures above are an illustration of the shape, not a real run.) `session_move_error` appears only if the move to `done/` failed.

**D19. Strava status.**

| `strava.status` | Meaning |
|---|---|
| `pending` | Being sent |
| `uploaded` | On Strava; `activity_id` is set |
| `duplicate` | Strava already had this activity |
| `skipped` | Not sent (profile or choice) |
| `not_authorised` | Strava access lost: the runner must authorise again |
| `error` | Failed; the relay retries every hour, 5 tries at most |

**D20. When is it uploaded?** When the profile is `always`, right after the run is stored. A failed upload is retried every hour, 5 times at most.

**D21. What Strava receives.**

| Field | Value |
|---|---|
| Title | the session `name` (free run: "Treadmill run") |
| Description | "Treadmill · NordicTrack via STRIDE · planned workout", then distance, time, average and max HR |
| Sport | Run, marked as treadmill (`trainer`) |
| File | the `.fit` |

**D22. Heart rate.** When a heart-rate sensor is paired to the profile and connected, the `.fit` holds HR in every per-second record, per lap and in the session totals, and the description gives average and max.

**D23. One session = one Strava activity.** If the relay uploads the run, the runner must not also record it on a watch, or Strava gets a duplicate. A runner who prefers the watch gets `strava: never`: the belt's `.fit` is still stored on Drive, with the true distance, speed and incline.

## E. Knowing what happened

**E24. Was the session accepted?** Read `STRIDE/<profile>/status.json` (format `stride-status/1`):

```json
{
  "format": "stride-status/1",
  "profile": "alex",
  "relay": {
    "checked_at": "2026-12-28T13:30:02Z",
    "sessions": [
      { "id": "2026-12-29-seuil-5-10-5", "name": "Seuil 5'-10'-5' + 4 x 400 m", "date": "2026-12-29",
        "estimated_duration_s": 3926,
        "warnings": ["Step 2 (\"Vite\") ... the ramp eats part of this step ..."] }
    ],
    "errors": [ { "file": "bad.json", "reason": "Step 1 has an unknown field \"duration\" ..." } ]
  },
  "console": {
    "checked_at": "2026-12-28T13:30:05Z",
    "console_time": "2026-12-28T14:30:05+01:00",
    "version": "0.9.7-rq.7",
    "results": [
      { "id": "2026-12-29-seuil-5-10-5", "ok": true, "run_here": false, "minutes": 65, "steps": 24, "error": null }
    ]
  }
}
```

| Part | Written by | Means |
|---|---|---|
| `relay.sessions` | relay, at each fetch | The file passed the format check |
| `relay.errors` | relay | The file was refused; the same reason is in `<file>.error.txt` |
| `console.results` | console, after each fetch | What the console itself made of it: `ok`, minutes, number of steps after unrolling |

A session is ready when it is in `relay.sessions` **and** in `console.results` with `ok: true`.
`status.json` is rewritten when its content changes, and at least every 30 min while the console is on. An old `console.checked_at` (over 30 min) means the console is off or offline.

**E25. Common failures.**

| Symptom | Likely cause | What to do |
|---|---|---|
| File in `relay.errors`, `.error.txt` present | Format mistake | Fix the file (same name); the `.error.txt` goes away at the next fetch |
| Session in `relay.sessions` but not in `console.results` | Console has not fetched yet | Wait 10 min |
| `console.checked_at` old | Console off, asleep for too long, or offline | Nothing to do from the coach; tell the runner |
| `status.json` not updated at all | Relay down or Drive quota | Tell the owner |
| Run done but nothing in `activities/` | Run under 3 min / 300 m, or console offline | A saved run waits on the console and is sent when the network is back |
| Strava `not_authorised` | Strava access revoked | The runner authorises again |

After a power cut the console restarts STRIDE by itself and reconnects to Wi-Fi. Its clock may be wrong for a moment: the console does not send runs while its clock is more than 2 min off, and sends them later.

## F. Examples

Both examples are unit tests of the app (`StepSessionTest`) and pass the relay checks.

**F27. Minimal.**

```json
{
  "format": "stride-session/2",
  "id": "2026-12-30-easy-30",
  "profile": "alex",
  "name": "Easy 30 min",
  "steps": [ { "duration_s": 1800, "pace": "5:40" } ]
}
```

Result: 1 step, 30 min at 10.6 km/h, incline 1 % (the default).

**F28. Full** (warm-up, strides, threshold 5'-10'-5', 4 × 400 m, cool-down).

```json
{
  "format": "stride-session/2",
  "id": "2026-12-29-seuil-5-10-5",
  "profile": "alex",
  "name": "Seuil 5'-10'-5' + 4 x 400 m",
  "date": "2026-12-29",
  "source": "coach",
  "notes": "Séance repère au seuil.",
  "steps": [
    { "label": "Échauffement", "duration_s": 900, "pace": "5:25", "incline_pct": 1.0 },
    { "label": "Lignes droites", "repeat": 4, "steps": [
      { "label": "Vite", "duration_s": 20, "pace": "3:20", "incline_pct": 1.0 },
      { "label": "Trot", "duration_s": 40, "pace": "6:00", "incline_pct": 1.0 } ] },
    { "label": "Seuil 1", "duration_s": 300, "pace": "3:46", "incline_pct": 1.0 },
    { "label": "Trot", "duration_s": 120, "pace": "6:00", "incline_pct": 1.0 },
    { "label": "Seuil 2", "duration_s": 600, "pace": "3:46", "incline_pct": 1.0 },
    { "label": "Trot", "duration_s": 180, "pace": "6:00", "incline_pct": 1.0 },
    { "label": "Seuil 3", "duration_s": 300, "pace": "3:42", "incline_pct": 1.0 },
    { "label": "Trot", "duration_s": 120, "pace": "6:00", "incline_pct": 1.0 },
    { "label": "Vitesse", "repeat": 4, "steps": [
      { "label": "400 m", "distance_m": 400, "pace": "3:24", "incline_pct": 1.0 },
      { "label": "Trot", "duration_s": 60, "pace": "6:00", "incline_pct": 1.0 } ] },
    { "label": "Retour au calme", "duration_s": 600, "pace": "5:40", "incline_pct": 0.0 }
  ]
}
```

Result: 24 steps, 65 min 26 s. Each 400 m lasts 81.6 s. One warning: the 20 s "Vite" strides at 18 km/h lose about 8 s to the ramp.

**From Intervals.icu.** `15m` = 900 s, `30s` = 30 s, `400mtr` = `distance_m: 400`, `4x` = `repeat: 4`. A pace given as a range: take its middle. A pace given as % of threshold: compute it from the runner's threshold pace.

## G. Do not

- Write anywhere but `STRIDE/<profile>/to-do/`. Never edit `status.json`, `profiles.json`, `done/` or `activities/`.
- Reuse an `id`.
- Add fields to the format, or change the folders, without a new format version and an update of this file.
- Ask for the belt to start remotely. The runner presses START on the console.
