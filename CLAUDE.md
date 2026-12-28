# CLAUDE.md — fork `Rqbln/strideApp`

Working guide for Claude Code in this repository. The repository is public: **no personal data** (names, serial numbers, console UUIDs, IP or MAC addresses, keys, tokens) may enter the code, the commits or the docs.

## What this repository is

An Android app (`dev.stride.hud`) that replaces iFit on a NordicTrack treadmill's tablet and talks to the motor board directly over USB (FitPro 1 and FitPro 2 protocols). Lineage:

```
keranm/strideApp (upstream) ──► gregaiello/strideApp (X22i, sessions, .fit) ──► robgmills/strideApp (+ upstream v0.9.0) ──► Rqbln/strideApp (this fork)
```

This fork targets a **NordicTrack Commercial 1750 with a Gen 7 console** (Android 13), shared by several runners:
- one profile per runner, plus a **guest**;
- workouts sent from outside (Claude → Google Drive → Apps Script relay → console);
- a Bluetooth heart-rate sensor per profile;
- automatic upload of the `.fit` to each runner's own Strava.

## Language

**Everything in English**: commit messages, code, comments, docs, UI strings.

## Branches and versions

| Branch | Role |
|---|---|
| `main` | Mirror of `robgmills/strideApp` (never commit to it; used to follow the parent fork) |
| `main-rq` | **Default and working branch.** Everything starts here |

- Version: `<upstream version taken>-rq.<n>` in `console/stride/app/build.gradle.kts`; `versionCode` only ever goes up (6 = `0.9.7-rq.1`).
- Expected local remotes: `origin` = Rqbln, `robgmills`, `gregaiello`, `keranm` (upstream). Take upstream changes **one commit at a time**, reading the diff. When the code has diverged too far (true of `MainActivity.kt`: upstream keeps coach v2, MQTT and Home Assistant, which this fork removed), port by hand and say so in the message.

## Commit rules (mandatory)

- **Author: the repository owner only.** No `Co-Authored-By` trailer, and no mention of Claude or any AI tool in commit messages, PRs or files.
- A commit taken from upstream is re-committed under the owner's name, and the message names the source (`Taken from keranm/strideApp, commit <sha>`).
- English, imperative mood, first line ≤ 72 characters.
- No force-push to `main-rq` without the owner asking for it.

## Build and test

```sh
export JAVA_HOME="$(/usr/libexec/java_home -v 17 2>/dev/null || echo /opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home)"
export ANDROID_HOME=/opt/homebrew/share/android-commandlinetools   # SDK: platforms;android-34, build-tools;34.0.0
cd console/stride
./gradlew test                    # JVM tests (JUnit), ~115 tests
./gradlew assembleRelease         # signed APK → app/build/outputs/apk/release/app-release.apk
```

- **JDK 17 is required** (not 21 or 25). JDK 25 makes Gradle fail with a cryptic `25.0.x` message.
- Signing: `console/stride/local.properties` (git-ignored) holds `stride.keystore`, `stride.keystore.password`, `stride.key.alias`, `stride.key.password`. The keystore lives **outside the repository**. Without them the release APK is unsigned and `adb` refuses it, on purpose.
- **Never put a debug build on a treadmill** (`debuggable=true` exposes the app's storage and the DevTools socket).
- `PhoneShareTest` opens a real socket on the machine's LAN address and fails in a sandbox that blocks local networking. That is not a regression.
- `tools/hud_drive.py` drives the UI from a computer (over DevTools, on a debug build, belt stopped) to take screenshots without arming the treadmill.

## Code map

`console/stride/app/src/main/java/dev/stride/hud/`

| File | Role | Change it? |
|---|---|---|
| `FitPro.kt`, `FitPro2.kt`, `FitPro2Board.kt`, `FitProConnection.kt` | Motor board protocols, strict FitPro 1 / 2 split by USB product ID, write allow-list | **No**, except for a reviewed upstream fix |
| `MainActivity.kt` | The core: poll loop, ramps, stopping, safety, sessions, JS bridge (`inner class Bridge`) | Carefully; never the `RAMP_*`, `DECEL_*`, `STOP_*`, `BELT_*` constants |
| `BoardLink.kt` | "Can we start?" (board missing, permission, starting, ready) | Yes |
| `Session.kt` | App-side workout states (independent of the board's) | Carefully |
| `Plan.kt` | `Plan.Step`: a step with start, end, grade, speed, ramps | Yes |
| `Sessions.kt` | Saved sessions (`interval`, `progression`) → `Plan.Step` via `resolve()`, which clamps to the board's limits | Yes (`steps` format coming) |
| `Settings.kt` | Settings (SharedPreferences) and the people registry (`Person`) | Yes |
| `History.kt` | Per-person workout summaries (guests are not kept) | Yes |
| `Recording.kt`, `FitWriter.kt`, `FitActivity.kt`, `FitExport.kt`, `LapTracker.kt`, `SyntheticTrack.kt`, `Odometer.kt`, `Power.kt` | Per-second recording, `.fit` export, laps, synthetic GPS track, monotonic distance, estimated power | Yes |
| `HeartRate.kt` | Standard BLE strap (`0x180D` / `0x2A37`); **one address for the whole console** today | Yes (per profile coming) |
| `Ftms.kt` | The console as an FTMS device (Zwift, Kinomap) | Carefully (shares the radio with the strap) |
| `NasCopy.kt`, `Routes.kt`, `GpxRoute.kt` | SFTP copy to a NAS (pinned host key, `pending/` queue), GPX routes | Yes (model for the cloud sync) |
| `PhoneShare.kt` | Small on-demand HTTP server, `.fit` to a phone by QR code | Yes |
| `Headphones.kt`, `SwitchBubble.kt`, `StepWarning.kt` | Bluetooth headphones, floating button to a video app, step countdown overlay | Yes |
| `BootReceiver.kt`, `KioskReceiver.kt` | Start at boot, kiosk mode | Carefully |

UI: `console/stride/app/src/main/assets/ui/`. Five interfaces (`original`, `ember`, `pacer`, `cluster`, `daylight`, as `.html`) share `stride-core.js` (state, `Stride.*` bridge, shared panels), `stride-settings.js` (settings, people, sensors, NAS) and `stride-session.js` (session editor). Console WebViews are old: **no `??` and no `?.`** in the JS; check with `node --check`.

Decoded protocols: `protocol/FITPRO_PROTOCOL.md`, `protocol/FITPRO2_PROTOCOL.md`. Known hardware: `treadmills/`.

## Safety: non-negotiable

1. **Nothing starts the belt remotely.** A workout received from outside only appears in a list; START is pressed on the console.
2. **Every target goes through the limits read from the board** (`minKph`, `maxKph`, `minGrade`, `maxGrade`); a malformed workout is **rejected**, never repaired.
3. **No start without a ready board** (`refuseStart()`, `BoardLink.canStart`). Every new entry point that starts a workout must call it.
4. Speed only ever **ramps up**; STOP, pause, the safety key and closing the app stop the belt as they do today.
5. No secret on the console apart from the relay token (revocable). No Strava or Google key in the APK.
6. A change that touches motor control is tested **with the belt empty**, nobody on it, safety key in hand, before any use.

## Still to do in this fork (summary)

1. **Profiles v2**: "Who's running?" at every start; heart-rate sensor and Strava preference per profile; reconnect by name (an iPhone relaying an Apple Watch); a **guest profile** that can pair its own Bluetooth devices for one session, forgotten afterwards.
2. **`stride-session/2` workouts**: free-form steps (time or distance, pace or speed, grade, repeats), one list per profile, a "My workouts" screen.
3. **Cloud sync**: HTTPS module to a Google Apps Script relay, with a persistent queue.
4. **End of workout**: Strava upload according to the profile, history on screen.

## Relay and tools

| Path | Role |
|---|---|
| `relay/` | The Google Apps Script relay (`Code.js`, `validate.js`, Node tests, `README.md`). `relay/.clasp.json` is git-ignored: it names one deployed script |
| `docs/STRIDE_SESSION_FORMAT.md` | The `stride-session/2` format and lifecycle, for whoever writes the workouts |
| `tools/console.py`, `tools/nextdns.py` | Drive a console from a computer (install, provision, logs, sleep), NextDNS allowlist. Their config lives outside the repository, in `$STRIDE_HOME/config/` (see `tools/examples/`) |

Relay tests: `node --test 'relay/test/*.test.js'`. The personal configuration (people, relay URL, token, Drive ids) stays outside this repository.
