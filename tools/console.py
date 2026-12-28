#!/usr/bin/env python3
"""Drive the console from the Mac, so nothing has to be typed on its screen.

    tools/console.py connect            find the console over mDNS and adb-connect it
    tools/console.py install <apk>      check the signing certificate, quick backup, install
    tools/console.py provision [names]  push relay URL + token and people (config/people.json)
    tools/console.py log [-s 60]        recent STRIDE log lines (provision, hr, cloud, fp2)
    tools/console.py screen             let Android turn the panel off (native sleep)

Never starts the belt: it only installs, pushes a settings file and brings STRIDE
to the front (the welcome screen). adb needs the local network: a sandboxed
shell may block it.

Config lives outside the repository, in $STRIDE_HOME (default: the current
directory):
    config/console.json   package, certificate_sha256, relay_url,
                          relay_token_keychain {service, account}, backup_script
    config/people.json    {"people": [...]}, as in the app's provision.json
See tools/examples/ for both.
Secrets: the relay token is read from the macOS Keychain, written to a private
temp file only for the push, and deleted by the app once read.
"""

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(os.environ.get("STRIDE_HOME", os.getcwd())).resolve()
try:
    CFG = json.loads((ROOT / "config" / "console.json").read_text())
except FileNotFoundError:
    sys.exit(f"No {ROOT / 'config' / 'console.json'}: set STRIDE_HOME (see tools/examples/).")
PKG = CFG["package"]
REMOTE_DIR = f"/sdcard/Android/data/{PKG}/files"

# Same tools as scripts/env.sh, so the script runs without sourcing it first.
os.environ.setdefault("JAVA_HOME", "/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home")
os.environ["PATH"] = os.pathsep.join([
    os.environ["JAVA_HOME"] + "/bin",
    "/opt/homebrew/share/android-commandlinetools/build-tools/34.0.0",
    os.environ.get("PATH", ""),
])


def run(*args, check=True, capture=True):
    r = subprocess.run(list(args), capture_output=capture, text=True)
    if check and r.returncode != 0:
        sys.exit(f"{' '.join(args[:4])}…: {(r.stderr or r.stdout).strip()}")
    return (r.stdout or "").strip()


def serial() -> str:
    """The connected console: the one adb device that is a network endpoint."""
    out = run("adb", "devices")
    devs = [l.split()[0] for l in out.splitlines()[1:] if l.strip().endswith("device")]
    if not devs:
        sys.exit("No console connected. Run `connect` (wireless debugging must be on).")
    ip = [d for d in devs if re.fullmatch(r"\d+\.\d+\.\d+\.\d+:\d+", d)]
    return (ip or devs)[0]


def adb(*args, check=True):
    return run("adb", "-s", serial(), *args, check=check)


def cmd_connect(_):
    out = run("adb", "mdns", "services", check=False)
    hits = re.findall(r"_adb-tls-connect\._tcp\.?\s+(\d+\.\d+\.\d+\.\d+:\d+)", out)
    if not hits:
        sys.exit("Console not found over mDNS: is it awake, with wireless debugging on?")
    for target in dict.fromkeys(hits):
        print(run("adb", "connect", target, check=False))
    print(run("adb", "devices"))


def cmd_install(a):
    apk = Path(a.apk)
    cert = run("apksigner", "verify", "--print-certs", str(apk))
    m = re.search(r"certificate SHA-256 digest: ([0-9a-f]{64})", cert)
    if not m or m.group(1) != CFG["certificate_sha256"]:
        sys.exit(f"Refused: {apk.name} is not signed with our key.")
    s = serial()
    backup = CFG.get("backup_script")
    if backup:
        print("Quick backup first…")
        subprocess.run([str(ROOT / backup), s, "--quick"], check=True)
    elif not a.no_backup:
        sys.exit("No backup_script in config/console.json: back the console up first, "
                 "then run again with --no-backup.")
    print(adb("install", "-r", str(apk)))
    print(adb("shell", f"dumpsys package {PKG} | grep -m2 -E 'versionName|versionCode'"))


def grant_bluetooth():
    for perm in ("BLUETOOTH_SCAN", "BLUETOOTH_CONNECT"):
        adb("shell", "pm", "grant", PKG, f"android.permission.{perm}", check=False)


def relay_token() -> str:
    k = CFG["relay_token_keychain"]
    return run("security", "find-generic-password", "-s", k["service"], "-a", k["account"], "-w")


def cmd_provision(a):
    people = json.loads((ROOT / "config" / "people.json").read_text())["people"]
    if a.names:
        wanted = {n.lower() for n in a.names}
        people = [p for p in people if p["name"].lower() in wanted]
    body = {"people": people}
    if not a.no_relay:
        body["relay_url"] = CFG["relay_url"]
        body["relay_token"] = relay_token()

    grant_bluetooth()
    adb("shell", "mkdir", "-p", REMOTE_DIR)
    fd, tmp = tempfile.mkstemp(suffix=".json")
    try:
        with os.fdopen(fd, "w") as f:
            json.dump(body, f)
        adb("push", tmp, f"{REMOTE_DIR}/provision.json")
    finally:
        os.unlink(tmp)

    adb("logcat", "-c", check=False)
    # Bring STRIDE to the front: onResume reads the file. The welcome screen only.
    adb("shell", "am", "start", "-n", f"{PKG}/.MainActivity")
    wait = 12 if any(p.get("pair_sensors") for p in people) else 4
    print(f"Pushed for {[p['name'] for p in people]}; waiting {wait} s for STRIDE…")
    time.sleep(wait)
    left = adb("shell", "ls", f"{REMOTE_DIR}/provision.json", check=False)
    print("File consumed by STRIDE." if "No such file" in left or not left else "File still there: STRIDE did not read it.")
    cmd_log(argparse.Namespace(s=0, grep="provision:"))


def cmd_log(a):
    out = adb("logcat", "-d", "-v", "time", "-s", "Stride:*", check=False)
    lines = out.splitlines()
    if getattr(a, "grep", None):
        lines = [l for l in lines if a.grep in l]
    for l in lines[-(a.s or 200):]:
        print(l)


SCREEN = [  # (namespace, key, value). Factory iFit values: stay_on 7, timeout 2147483646 (never).
    ("global", "stay_on_while_plugged_in", "0"),   # the console is always "plugged in"
    ("system", "screen_off_timeout", "120000"),    # 2 min after the last touch, once STRIDE lets go
]


def cmd_screen(_):
    for ns, key, val in SCREEN:
        before = adb("shell", "settings", "get", ns, key)
        adb("shell", "settings", "put", ns, key, val)
        print(f"{ns} {key}: {before} -> {adb('shell', 'settings', 'get', ns, key)}")
    # Device admin with only force-lock: STRIDE turns the panel off at once,
    # skipping Android's 5 % dim phase (the panel buzzes there).
    # Undo: adb shell dpm remove-active-admin dev.stride.hud/.ScreenAdmin
    print(adb("shell", "dpm", "set-active-admin", "--user", "0", f"{PKG}/.ScreenAdmin", check=False))


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("connect").set_defaults(f=cmd_connect)
    sub.add_parser("screen").set_defaults(f=cmd_screen)
    s = sub.add_parser("install"); s.add_argument("apk")
    s.add_argument("--no-backup", action="store_true"); s.set_defaults(f=cmd_install)
    s = sub.add_parser("provision"); s.add_argument("names", nargs="*")
    s.add_argument("--no-relay", action="store_true"); s.set_defaults(f=cmd_provision)
    s = sub.add_parser("log"); s.add_argument("-s", type=int, default=60)
    s.add_argument("--grep"); s.set_defaults(f=cmd_log)
    a = ap.parse_args()
    a.f(a)


if __name__ == "__main__":
    main()
