#!/usr/bin/env python3
"""NextDNS profile for the treadmill console: block every domain except a short allowlist.

The console uses Android "Private DNS" = <profile>.dns.nextdns.io. NextDNS has no
"block everything" switch, so every top-level domain from the IANA list goes into the
denylist (bare names such as "com"), and the allowlist, which wins over the denylist,
lets through only what STRIDE needs.

This is a DNS filter, not a firewall: an app that connects to a raw IP address is not
stopped. It sits on top of the Android hardening (iFit services disabled), not instead of it.

The API key is read from the macOS Keychain, never from a file:
    security add-generic-password -a api -s nextdns-api -w
(the key is in the "API" section of https://my.nextdns.io/account)

Usage:
    tools/nextdns.py profiles                 list the account's profiles
    tools/nextdns.py create                   create the "STRIDE console" profile, save its id
    tools/nextdns.py status                   show the profile (lists, logs, block page)
    tools/nextdns.py apply [--yes]            show what changes; --yes writes it
    tools/nextdns.py allow <domain> | unallow <domain>
    tools/nextdns.py logs [-n 50] [--blocked] recent queries (to see what the console tries)

API docs: https://docs.nextdns.io/api-reference/quickstart.md (beta, may change).
"""

import argparse
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

API = "https://api.nextdns.io"
IANA_TLDS = "https://data.iana.org/TLD/tlds-alpha-by-domain.txt"
# The profile id, saved by "create". Kept outside the repository, in $STRIDE_HOME.
PROFILE_FILE = Path(os.environ.get("STRIDE_HOME", os.getcwd())) / "config" / "nextdns-profile.txt"
PROFILE_NAME = "STRIDE console"

# What the console may resolve. Each entry covers its subdomains too.
ALLOW = [
    "script.google.com",                # the Apps Script relay
    "script.googleusercontent.com",     # where the relay's answers are served (302 target)
    "time.android.com",                 # network time (the clock is lost at power cuts)
    "connectivitycheck.gstatic.com",    # Android's "is there internet" check
    "connectivitycheck.android.com",
    "clients3.google.com",              # older form of the same check
]

# Profile settings: short logs in the EU (to see what the console asks for), no block page.
SETTINGS = {
    "logs": {"enabled": True, "retention": 7 * 24 * 3600, "location": "eu"},
    "blockPage": {"enabled": False},
}


def api_key() -> str:
    try:
        return subprocess.run(
            ["security", "find-generic-password", "-a", "api", "-s", "nextdns-api", "-w"],
            check=True, capture_output=True, text=True,
        ).stdout.strip()
    except subprocess.CalledProcessError:
        sys.exit("No NextDNS API key in the Keychain. In Terminal, run:\n"
                 "  security add-generic-password -a api -s nextdns-api -w")


def call(method: str, path: str, body=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(API + path, data=data, method=method, headers={
        "X-Api-Key": api_key(),
        "Content-Type": "application/json",
        "User-Agent": "stride-console-setup",
    })
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            raw = r.read()
    except urllib.error.HTTPError as e:
        sys.exit(f"{method} {path}: HTTP {e.code} {e.read()[:300].decode(errors='replace')}")
    out = json.loads(raw) if raw else {}
    if isinstance(out, dict) and out.get("errors"):
        sys.exit(f"{method} {path}: {out['errors']}")
    return out


def profile_id() -> str:
    if not PROFILE_FILE.exists():
        sys.exit(f"No profile id yet: run `create`, or write the id in {PROFILE_FILE.name}.")
    return PROFILE_FILE.read_text().strip()


def iana_tlds() -> list:
    with urllib.request.urlopen(IANA_TLDS, timeout=30) as r:
        lines = r.read().decode().splitlines()
    tlds = [l.strip().lower() for l in lines if l.strip() and not l.startswith("#")]
    if len(tlds) < 1000:  # the list has ~1,400 entries; a short answer is a bad download
        sys.exit(f"IANA list looks wrong ({len(tlds)} entries); nothing written.")
    return sorted(tlds)


def ids(entries) -> set:
    return {e["id"] for e in entries if e.get("active", True)}


def cmd_profiles(_):
    for p in call("GET", "/profiles")["data"]:
        print(f"{p['id']}  {p.get('name', '')}  ({p.get('role', '')})")


def cmd_create(_):
    if PROFILE_FILE.exists():
        sys.exit(f"Already set: {profile_id()} ({PROFILE_FILE.name}). Delete the file to create another.")
    out = call("POST", "/profiles", {"name": PROFILE_NAME})
    pid = out["data"]["id"]
    PROFILE_FILE.write_text(pid + "\n")
    print(f"Created profile {pid}. Next: `apply`, then `apply --yes`.")


def cmd_status(_):
    pid = profile_id()
    p = call("GET", f"/profiles/{pid}")["data"]
    print(f"Profile {pid}  {p.get('name', '')}")
    print(f"Private DNS hostname for Android: {pid}.dns.nextdns.io")
    print(f"Allowlist ({len(ids(p['allowlist']))}): {', '.join(sorted(ids(p['allowlist'])))}")
    deny = ids(p["denylist"])
    print(f"Denylist: {len(deny)} active entries" + (" (com, net, org present)" if {"com", "net", "org"} <= deny else ""))
    print(f"Logs: {p['settings']['logs']}")
    print(f"Block page: {p['settings']['blockPage']}")


def cmd_apply(a):
    pid = profile_id()
    p = call("GET", f"/profiles/{pid}")["data"]
    want_allow, have_allow = set(ALLOW), ids(p["allowlist"])
    want_deny, have_deny = set(iana_tlds()), ids(p["denylist"])
    print(f"Allowlist: +{sorted(want_allow - have_allow)} -{sorted(have_allow - want_allow)}")
    print(f"Denylist: {len(have_deny)} → {len(want_deny)} TLDs "
          f"(+{len(want_deny - have_deny)}, -{len(have_deny - want_deny)})")
    print(f"Settings: {SETTINGS}")
    if not a.yes:
        print("Dry run. Add --yes to write.")
        return
    # Allowlist first: the denylist never applies before its exceptions exist.
    call("PUT", f"/profiles/{pid}/allowlist", [{"id": d, "active": True} for d in sorted(want_allow)])
    call("PUT", f"/profiles/{pid}/denylist", [{"id": t, "active": True} for t in sorted(want_deny)])
    call("PATCH", f"/profiles/{pid}", {"name": PROFILE_NAME, "settings": SETTINGS})
    print("Written.")
    cmd_status(a)


def cmd_allow(a):
    call("POST", f"/profiles/{profile_id()}/allowlist", {"id": a.domain.lower()})
    print(f"Allowed {a.domain} (add it to ALLOW in this file too, or `apply` removes it).")


def cmd_unallow(a):
    call("DELETE", f"/profiles/{profile_id()}/allowlist/{a.domain.lower()}")
    print(f"Removed {a.domain}.")


def cmd_logs(a):
    q = f"?limit={a.n}" + ("&status=blocked" if a.blocked else "")
    for e in call("GET", f"/profiles/{profile_id()}/logs{q}").get("data", []):
        print(f"{e.get('timestamp', '')[:19]}  {e.get('status', ''):8}  {e.get('domain', '')}")


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("profiles").set_defaults(f=cmd_profiles)
    sub.add_parser("create").set_defaults(f=cmd_create)
    sub.add_parser("status").set_defaults(f=cmd_status)
    s = sub.add_parser("apply"); s.add_argument("--yes", action="store_true"); s.set_defaults(f=cmd_apply)
    s = sub.add_parser("allow"); s.add_argument("domain"); s.set_defaults(f=cmd_allow)
    s = sub.add_parser("unallow"); s.add_argument("domain"); s.set_defaults(f=cmd_unallow)
    s = sub.add_parser("logs"); s.add_argument("-n", type=int, default=50)
    s.add_argument("--blocked", action="store_true"); s.set_defaults(f=cmd_logs)
    a = ap.parse_args()
    a.f(a)


if __name__ == "__main__":
    main()
