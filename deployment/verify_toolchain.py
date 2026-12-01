"""Exercise installed native Worker dependencies without a model or platform call.

Run as the superagent service user after CLI installation. This starts one
short-lived /bin/sh in a PTY, printing a fixed marker without writing files.
It complements doctor: a CLI version or a healthy web page alone does not prove
that native process spawning works. Exit 0 means the local probe passed.
"""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys

sys.dont_write_bytecode = True

TOOLCHAIN = Path("/opt/superagent/toolchain")
PROBE = r"""
const { createRequire } = require('node:module');
const path = require('node:path');
let step = 'resolve';
let terminal;
let timer;
let ended = false;
const finish = (ok) => {
  if (ended) return;
  ended = true;
  clearTimeout(timer);
  if (!ok && terminal) { try { terminal.kill(); } catch {} }
  process.stdout.write(JSON.stringify({ ok, step }) + '\n');
  process.exitCode = ok ? 0 : 1;
};
try {
  if (process.platform !== 'linux') throw new Error('Unsupported platform');
  const fromDsh = createRequire(path.join(process.argv[1], 'lib/node_modules/@deepseek-ai/dsh/package.json'));
  const fromSubprocess = createRequire(fromDsh.resolve('@deepseek-ai/dsh-subprocess-local'));
  step = 'native-ffi';
  const koffi = fromSubprocess('koffi');
  const libc = koffi.load('libc.so.6');
  if (libc.func('int getpid(void)')() !== process.pid) throw new Error('FFI probe failed');
  step = 'pty-load';
  const pty = fromSubprocess('node-pty');
  step = 'pty-spawn';
  terminal = pty.spawn('/bin/sh', ['-c', "printf 'SUPERAGENT_PTY_OK\\n'"], {
    name: 'xterm', cols: 80, rows: 24, cwd: '/',
    env: { PATH: '/usr/bin:/bin', LANG: 'C', HOME: '/home/superagent' },
  });
  let output = '';
  terminal.onData(data => {
    output += data;
    if (output.length > 4096) finish(false);
  });
  terminal.onExit(({ exitCode, signal }) => {
    step = 'pty-exit';
    // Give any queued PTY data callback a turn before inspecting the marker.
    setImmediate(() => finish(exitCode === 0 && !signal && output.replace(/\r/g, '') === 'SUPERAGENT_PTY_OK\n'));
  });
  timer = setTimeout(() => { step = 'pty-timeout'; finish(false); }, 5000);
} catch {
  finish(false);
}
"""

MESSAGES = {
    "resolve": "Cannot resolve the installed DSH subprocess dependency.",
    "native-ffi": "Native koffi loading/getpid failed; inspect its approved install/build step.",
    "pty-load": "Native node-pty module cannot load; inspect its approved install/build step.",
    "pty-spawn": "PTY shell spawn failed; verify node-pty binaries and spawn-helper executable permission.",
    "pty-exit": "PTY did not return the expected marker with a successful exit.",
    "pty-timeout": "PTY shell did not finish within five seconds.",
}


def verify(run=subprocess.run, toolchain=TOOLCHAIN):
    environment = {key: value for key, value in os.environ.items() if key not in ("NODE_OPTIONS", "NODE_PATH")}
    # Native module resolution follows this DSH installation, not the project's
    # dev node_modules or a different globally installed Node.
    argv = [str(toolchain / "bin/node"), "--input-type=commonjs", "-e", PROBE, str(toolchain)]
    try:
        result = run(argv, cwd="/", stdin=subprocess.DEVNULL, capture_output=True, text=True,
                     timeout=12, check=False, env=environment)
        report = json.loads(result.stdout)
        if (result.returncode == 0 and isinstance(report, dict)
                and report.get("ok") is True and report.get("step") == "pty-exit"):
            return {"ok": True, "message": "Installed koffi FFI and node-pty shell spawn/output/exit passed.",
                    "limits": "No model, GitHub or Feishu request was made; repository files were not modified."}
        step = report.get("step") if isinstance(report, dict) else None
        return {"ok": False, "message": MESSAGES.get(step, "Installed native toolchain returned an invalid probe result.")}
    except (OSError, subprocess.SubprocessError, ValueError):
        # Native loader errors may contain the caller's environment or paths.
        # Keep raw stdout/stderr out of the human-facing result.
        return {"ok": False, "message": "Native toolchain probe could not complete; check the isolated Node installation and native dependencies."}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    result = verify()
    if args.json:
        print(json.dumps(result))
    else:
        print(("PASS: " if result["ok"] else "FAIL: ") + result["message"])
        if result.get("limits"):
            print("NOTE: " + result["limits"])
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
