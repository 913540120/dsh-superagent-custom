"""Offline Chromium integration test against two real DSH processes (Linux, root for namespaces).

python3 run.py --release <built checkout> --chrome <chrome-headless-shell> --puppeteer <node_modules>
The host needs the deployed DSH CLI, iproute2, setpriv, Puppeteer, and Chromium. The --user account
defaults to superagent. Its normal home, sockets, sessions, credentials and network are hidden.
An optional --browser-libs directory supplies unpacked Chromium runtime libraries.
"""
import argparse
import contextlib
from http.server import BaseHTTPRequestHandler
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import socket
import socketserver
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from urllib.request import Request, urlopen

HERE = Path(__file__).resolve().parent
SPECS = [("primary", "11", 3082), ("satellite", "22", 39100)]


def run(args, **kwargs):
    return subprocess.run([str(arg) for arg in args], check=True, **kwargs)


def write(path, value):
    path.write_text(value if isinstance(value, str) else json.dumps(value), encoding="utf-8")


def wait_for(fn, message, timeout=55):
    until = time.monotonic() + timeout
    while time.monotonic() < until:
        try:
            if result := fn():
                return result
        except (OSError, ValueError):
            pass
        time.sleep(.25)
    raise RuntimeError(message)


def bootstrap(args):
    if os.geteuid() != 0:
        raise ValueError("unshare and bind mounts require root")
    with tempfile.TemporaryDirectory(prefix="dsh-native-e2e-") as scratch:
        root = Path(scratch)
        for name in ("source", "browser", "node_modules", "home", "control"):
            (root / name).mkdir()
        shutil.copytree(HERE, root / "suite")
        (root / "suite").chmod(0o755)
        for file in (root / "suite").glob("*.*"):
            file.chmod(0o644)
        # Bootstrap uses this path under /tmp, so production home can be hidden completely.
        params = [sys.executable, root / "suite/run.py", "--isolated", root,
                  "--release", Path(args.release).resolve(), "--chrome", Path(args.chrome).resolve(),
                  "--puppeteer", Path(args.puppeteer).resolve(), "--user", args.user]
        if args.bootstrap_only:
            params.append("--bootstrap-only")
        if args.browser_libs:
            params.extend(["--browser-libs", Path(args.browser_libs).resolve()])
        run(["unshare", "--mount", "--net", "--pid", "--fork", "--mount-proc",
             "--propagation", "private", *params])


def isolate(args):
    root = Path(args.isolated).resolve()
    if not root.name.startswith("dsh-native-e2e-") or root.parent != Path("/tmp"):
        raise ValueError("expected private test directory under /tmp")
    if os.readlink("/proc/self/ns/net") == args.host_net or os.getpid() != 1:
        raise ValueError("refusing to proceed outside test namespace")
    account = pwd.getpwnam(args.user)
    if account.pw_uid == 0:
        raise ValueError("the DSH and Chromium processes require an unprivileged test user")
    home = Path(account.pw_dir)
    chrome = Path(args.chrome)
    for src, dst in [(args.release, root/"source"), (chrome.parent, root/"browser"), (args.puppeteer, root/"node_modules")]:
        run(["mount", "--bind", src, dst])
        run(["mount", "-o", "remount,bind,ro", dst])
    os.chown(root, account.pw_uid, account.pw_gid)
    os.chown(root/"home", account.pw_uid, account.pw_gid)
    os.chown(root/"control", account.pw_uid, account.pw_gid)
    run(["mount", "--bind", root/"home", home])
    run(["mount", "--bind", root/"control", "/run"])
    run(["ip", "link", "set", "lo", "up"])
    env = {"HOME": str(home), "PATH": "/usr/local/bin:/usr/bin:/bin", "LANG": "C.UTF-8",
           "DSH_HOME": str(home/".dsh"), "DSH_SUPERAGENT_MANAGED_PROJECTS": "1"}
    cmd = [sys.executable, HERE/"run.py", "--fixtures", root, "--chrome", root/"browser"/chrome.name]
    if args.bootstrap_only:
        cmd.append("--bootstrap-only")
    if args.browser_libs:
        cmd.extend(["--browser-libs", args.browser_libs])
    run(["setpriv", "--reuid", str(account.pw_uid), "--regid", str(account.pw_gid), "--init-groups",
         "--no-new-privs", *cmd], env=env, cwd=home)


class Controller(BaseHTTPRequestHandler):
    def do_GET(self):
        projects = [{"repository": "data/"+name, "repositoryId": num, "chatId": None, "chatName": None,
                     "runtime": {"status":"online", "primary": name == "primary", "port": port, "paused": True}}
                    for name, num, port in SPECS]
        routes = {"/projects": {"mode":"parallel", "current":"data/primary", "projects":projects,
                                "operation":None, "globalWorkers":{"limit":2, "running":0, "queued":0}},
                  **{"/projects/"+p["repositoryId"]: p for p in projects}}
        body = json.dumps(routes.get(self.path, {})).encode()
        self.send_response(200 if self.path in routes else 404)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def api(port, path, method="GET", body=None):
    req = Request(f"http://127.0.0.1:{port}/orchestrator/api/{path}", method=method,
                  headers={"x-orchestrator-request":"1", "Content-Type":"application/json"},
                  data=None if body is None else json.dumps(body).encode())
    with urlopen(req, timeout=2) as response:
        return json.load(response)


def fixture_ticket(home, name, seed):
    ticket_id = seed["sessionId"].removeprefix("worker-")
    at = "2026-01-01T00:00:00.000Z"
    ticket = {"id": ticket_id, "title": seed["title"], "decisionId":"fixture", "channels":[],
              "mandate":{"strength":"explicit", "basis":{"via":"listed"}, "policyVersion":"fixture",
                         "actor":{"source":"github","id":"fixture-owner"}, "scope":"Read the fixture"},
              "execution":{"name":name, "directory":str(home/(name+"-workspace")), "assignment":seed["title"]},
              "ended":{"at":at, "by":"executor", "outcome":"completed"},
              "assignments":[{"id":"one", "state":"ended", "startedAt":at, "endedAt":at, "createdAt":at}],
              "inputs":[], "undelivered":[], "createdAt":at,"updatedAt":at,
              "origin":{"triggerId":"fixture", "triggerIds":["fixture"]}}
    with sqlite3.connect(home/f"state-{name}/orchestrator.sqlite") as conn:
        conn.execute("insert into ticket(id,value) values(?,?)", (ticket_id, json.dumps(ticket)))


def fixtures(args):
    root = Path(args.fixtures)
    home = Path.home()
    mounts = {line.split()[4] for line in Path("/proc/self/mountinfo").read_text().splitlines()}
    if str(home) not in mounts or {name for _, name in socket.if_nameindex()} != {"lo"} or "/run" not in mounts:
        raise ValueError("isolation mounts and loopback-only network required")
    # This controller runs in the private /run and network. It has no mutating endpoints.
    with contextlib.ExitStack() as stack:
        manager = stack.enter_context(socketserver.UnixStreamServer("/run/superagent-projects.sock", Controller))
        threading.Thread(target=manager.serve_forever, daemon=True).start()
        stack.callback(manager.shutdown)
        llm = Path("/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules")
        (home/"node_modules").symlink_to(llm)
        shutil.copy2(HERE/"seed.mjs", home/"seed.mjs")
        profile = home/".dsh/profiles/native-fixture"
        run(["dsh", "native-fixture", "--from-default-profile", "web", "--dump-config"], stdout=subprocess.DEVNULL)
        package = json.loads((profile/"package.json").read_text())
        package["dependencies"]["dsh-superagent"] = "link:"+str(root/"source")
        package["dsh"]["profile"]["bundles"].append("dsh-superagent")
        write(profile/"package.json", package)
        (profile/"node_modules").mkdir(exist_ok=True)
        (profile/"node_modules/dsh-superagent").symlink_to(root/"source")
        fake_gh = home/"fixture-gh"
        write(fake_gh, '#!/bin/sh\ncase "$2" in user) echo \'{"id":1,"login":"fixture-bot"}\';; '
              'repos/*) printf \'{"name":"%s","push":true}\\n\' "${2#repos/}";; *) echo \'[]\';; esac\n')
        fake_gh.chmod(0o700)
        processes = []
        def cleanup_processes():
            for proc in processes:
                proc.terminate()
            for proc in processes:
                try: proc.wait(timeout=12)
                except subprocess.TimeoutExpired: proc.kill(); proc.wait()
        stack.callback(cleanup_processes)
        for name, num, port in SPECS:
            state = home/("state-"+name)
            state.mkdir()
            patch = home/(name+".yml")
            write(patch, f"- id: webserver\n  config:\n    host: 127.0.0.1\n    port: {port}\n"
                  f"- id: dsh-superagent\n  config:\n    stateDir: {state}\n"
                  f"- id: storage-json\n  config:\n    root: {home}/{name}-store\n"
                  f"- id: session-persistence-jsonl\n  config:\n    root: {home}/{name}-sessions\n"
                  f"- insert:\n    - id: native-seed\n      name: {home}/seed.mjs\n")
            log = home/(name+".log")
            output = stack.enter_context(log.open("w"))
            def start(managed):
                proc = subprocess.Popen(["dsh","native-fixture","--patch", str(patch),"--no-open"],
                                        env={**os.environ, "FIXTURE_PROJECT":name, "DSH_SUPERAGENT_MANAGED_PROJECTS":str(managed)},
                                        stdout=output, stderr=subprocess.STDOUT)
                processes.append(proc)
                return proc
            proc = start(0)
            try:
                settings = wait_for(lambda: api(port,"settings"), "test DSH failed to boot")
                source = next(s for s in settings["sources"] if s["id"]=="github")
                value = dict(source["value"], enabled=False, config={**source["value"]["config"], "repository":"data/"+name, "cli":str(fake_gh)})
                api(port, "settings/source:github", "PUT", {"revision":source["revision"], "value":value})
                proc.terminate()
                proc.wait(timeout=12)
                # Use only this fresh managed DSH process's launch link.
                output.seek(0)
                output.truncate()
                start(1)
                wait_for(lambda: (api(port,"state")["setup"].get("accounts") or {}).get("repository")=="data/"+name, "test repository not ready")
                seed_path = home/(name+"-seed.json")
                wait_for(seed_path.is_file, "fixture session not created")
                fixture_ticket(home, name, json.loads(seed_path.read_text()))
                sid = json.loads(seed_path.read_text())["sessionId"]
                assert api(port, "tickets/"+sid.removeprefix("worker-"))["sessionId"] == sid
            except Exception:
                print(re.sub(r'http\S+|\S*token\S*', '[URL]', log.read_text(), flags=re.I)[-2800:], flush=True)
                raise
            print("ready:", name, port, flush=True)
        assert any(s["sessionId"] == "worker-"+"2"*32 for w in api(39100,"project-workspaces")["items"] for s in w["sessions"])
        # Only the ephemeral primary prints this one-time official login link. No cookies or token are emitted.
        login = re.search(r'http://127\.0\.0\.1:3082/\?[^\s\x1b]+', (home/"primary.log").read_text()).group()
        browser_env = {**os.environ, **({"LD_LIBRARY_PATH":args.browser_libs} if args.browser_libs else {})}
        run(["node", HERE/"browser.cjs", root/"node_modules", args.chrome, *(["--bootstrap-only"] if args.bootstrap_only else [])],
            input=login, text=True, env=browser_env)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    for key in ("release","chrome","puppeteer","isolated","fixtures","browser-libs"): parser.add_argument("--"+key)
    parser.add_argument("--bootstrap-only", action="store_true")
    parser.add_argument("--user", default="superagent")
    options=parser.parse_args()
    options.host_net = os.getenv("DSH_TEST_HOST_NET")
    if options.fixtures: fixtures(options)
    elif options.isolated: isolate(options)
    else:
        os.environ["DSH_TEST_HOST_NET"] = os.readlink("/proc/self/ns/net")
        bootstrap(options)
