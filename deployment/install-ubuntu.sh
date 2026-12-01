#!/usr/bin/env bash
# Fresh installation only. Never use this script as an in-place upgrade tool.
set -Eeuo pipefail
umask 022
export DEBIAN_FRONTEND=noninteractive
export NEEDRESTART_MODE=l
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
say() { printf '\n%s\n' "$*"; }
mode=${1:-install}
if [[ $mode == --help ]]; then
  printf 'Usage: sudo bash deployment/install-ubuntu.sh [--activate-managed|--configure-mode]\nFresh Ubuntu 24.04 x86_64 installation; not an upgrade tool. See docs/INSTALL.md.\n'
  exit 0
fi
[[ $# -le 1 ]] || fail 'Usage: install-ubuntu.sh [--activate-managed|--configure-mode]'
[[ $mode == install || $mode == --activate-managed || $mode == --configure-mode ]] || fail 'Unknown mode'
[[ $EUID == 0 ]] || fail 'Run with sudo or as root.'
source /etc/os-release
[[ $ID == ubuntu && $VERSION_ID == 24.04 && $(uname -m) == x86_64 ]] || fail 'Supported target: Ubuntu 24.04 x86_64.'
[[ -d /run/systemd/system ]] || fail 'A running systemd host is required.'

SOURCE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
APP=/home/superagent/dsh-superagent-prototype
SERVICE_HOME=/home/superagent
TOOLCHAIN=/opt/superagent/toolchain
MARKER=/var/lib/superagent-install
PROFILE=$SERVICE_HOME/.dsh/profiles/superagent
CONTROL=/usr/local/lib/superagent-projects
DROPIN=/etc/systemd/system/superagent.service.d
POOL=$SERVICE_HOME/.dsh/project-manager/worker-pool.sqlite
NODE_VERSION=24.22.3
NODE_SHA=4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb
GH_VERSION=2.88.1
GH_SHA=36352a993b97e9758793cdb87f9ba674bd6d88c914488e122be78a1962203803
run_service() {
  (cd "$SERVICE_HOME" && runuser -u superagent -- env HOME="$SERVICE_HOME" DSH_HOME="$SERVICE_HOME/.dsh" \
    PATH="$SERVICE_HOME/.local/bin:$TOOLCHAIN/bin:/usr/local/bin:/usr/bin:/bin" "$@")
}

if [[ $mode != install ]]; then
  [[ -f $MARKER/complete ]] || fail 'Complete the fresh installation before changing its mode.'
  [[ -z $(git -C "$SOURCE" status --porcelain --untracked-files=no) ]] || fail 'Use a clean administrator-owned installation checkout.'
  [[ $(git -C "$SOURCE" rev-parse HEAD) == "$(cat "$MARKER/revision")" ]] || fail 'Use the exact installed revision for mode changes.'
  if [[ $mode == --activate-managed && -f $DROPIN/20-managed.conf ]]; then
    cmp -s "$SOURCE/deployment/superagent-managed-projects.conf" "$DROPIN/20-managed.conf" || fail 'Managed configuration has changed; inspect it manually.'
    say 'Already managed; no services were restarted.'
    exit 0
  fi
  if [[ $mode == --configure-mode && ! -e $DROPIN/20-managed.conf ]]; then
    say 'Already in configuration mode; no services were restarted.'
    exit 0
  fi
  # Never switch an established multi-project deployment into first-run setup.
  # This is deliberately stricter than the normal coordinated upgrade process.
  /usr/bin/python3 - "$CONTROL" "$mode" <<'PY'
import json, pathlib, re, sqlite3, sys, urllib.request
sys.path.insert(0, sys.argv[1])
import switch_repository as switch
from repository_state import project_settings, snapshot_config, assert_idle, validate_target
identity = switch.identity()
state = snapshot_config(switch.PROFILE)[1]
settings = project_settings(state)
if not settings.get('paused'):
    raise SystemExit('Pause processing in the panel before changing installation mode.')
request = urllib.request.Request('http://127.0.0.1:3082/orchestrator/api/state', headers={'x-orchestrator-request': '1'})
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), switch.LocalResponse())
with opener.open(request, timeout=10) as response:
    view = json.load(response)
if not view.get('paused'):
    raise SystemExit('The live runtime is not paused.')
if sys.argv[2] == '--activate-managed':
    # Validate account and execution bindings before the managed API locks them.
    # Model setup is intentionally separate: a paused installation can be
    # activated before choosing or authenticating its model provider.
    setup = view.get('setup') or {}
    accounts = setup.get('accounts') or {}
    github = settings.get('sources', {}).get('github', {})
    repository = github.get('config', {}).get('repository', '')
    if setup.get('machine', {}).get('stateDir') != str(state):
        raise SystemExit('The running state directory differs from the profile. Restart the prepared primary first.')
    if state.parent != switch.STATES or not re.fullmatch(r'github-[1-9][0-9]{0,18}', state.name):
        raise SystemExit('Prepare the numeric-ID primary project before managed activation.')
    if settings.get('paused') is not True or view.get('paused') is not True:
        raise SystemExit('Both the saved project and live runtime must be explicitly paused.')
    if (github.get('enabled') is not True or not switch.valid_slug(repository)
            or github.get('config', {}).get('cli') != switch.GH):
        raise SystemExit('Complete the primary GitHub source with the isolated gh-agent CLI before activation.')
    if (setup.get('problem') is not None
            or str(accounts.get('agent', '')).casefold() != identity.github_agent.casefold()
            or str(accounts.get('repository', '')).casefold() != repository.casefold()):
        raise SystemExit('The live GitHub account/repository is not verified against the administrator identity and saved project.')
    validate_target(state, repository, switch.HOME / 'src' / state.name, switch.HOME / 'workspaces' / state.name)
    feishu = settings.get('sources', {}).get('feishu', {})
    if feishu.get('enabled'):
        if (feishu.get('config', {}).get('cli') != switch.LARK or setup.get('feishuProblem') is not None
                or (accounts.get('feishu') or {}).get('botId') != identity.require_feishu()):
            raise SystemExit('The enabled Feishu source is not verified against the configured bot identity and CLI.')
assert_idle(state)
# Installed runtimes may contain independent work even when not currently online.
instances = pathlib.Path('/home/superagent/.dsh/project-manager/instances')
if instances.exists() and any(instances.iterdir()):
    raise SystemExit('Additional project instances exist. Use the documented coordinated maintenance procedure, not first-run mode switching.')
if not switch.valid_slug(settings['sources']['github']['config'].get('repository', '')):
    raise SystemExit('Configure the first GitHub repository before managed activation.')
print('Paused first project and empty work queues verified.')
PY
  [[ -z $(systemctl list-units --plain --no-legend --state=active,activating,deactivating 'superagent-project@*.service') ]] || fail 'Additional project services exist; use coordinated maintenance.'
  systemctl stop superagent-projects.service superagent-projects.socket superagent.service
  if ! /usr/bin/python3 - "$CONTROL" <<'PY'
import pathlib, sqlite3, sys
sys.path.insert(0, sys.argv[1])
import switch_repository as switch
from repository_state import snapshot_config, assert_idle
assert_idle(snapshot_config(switch.PROFILE)[1])
pool = pathlib.Path('/home/superagent/.dsh/project-manager/worker-pool.sqlite')
with sqlite3.connect(pool.as_uri()+'?mode=ro', uri=True) as db:
    if db.execute('SELECT 1 FROM worker_slot LIMIT 1').fetchone():
        raise SystemExit('Worker slots or queued admissions remain; inspect them before changing mode.')
PY
  then
    systemctl start superagent-projects.socket superagent.service
    fail 'Work was found during shutdown; original mode was retained and services restarted.'
  fi
  if [[ $mode == --activate-managed ]]; then
    install -m 0644 "$SOURCE/deployment/superagent-managed-projects.conf" "$DROPIN/20-managed.conf"
  else
    rm -- "$DROPIN/20-managed.conf"
  fi
  systemctl daemon-reload
  systemctl start superagent-projects.socket superagent.service
  say 'Mode changed. Processing remains paused. Run doctor, then bootstrap register when activating managed mode.'
  exit 0
fi

[[ -f $SOURCE/package.json && -f $SOURCE/pnpm-lock.yaml ]] || fail 'Run this script from a complete Git checkout.'
REVISION=$(git -C "$SOURCE" rev-parse HEAD)
[[ -z $(git -C "$SOURCE" status --porcelain --untracked-files=no) ]] || fail 'Installation source contains uncommitted changes. Commit or use a clean checkout.'
if [[ -e $MARKER/revision ]]; then
  [[ $(cat "$MARKER/revision") == "$REVISION" ]] || fail 'This installer does not upgrade existing installations. See deployment/ROLLBACK.md and the coordinated upgrade procedure.'
else
  [[ ! -e $PROFILE && ! -e $APP && ! -e $TOOLCHAIN ]] || fail 'An existing profile, app or toolchain was found; refusing to overwrite it.'
  [[ ! -d $SERVICE_HOME/.dsh || -z $(find "$SERVICE_HOME/.dsh" -mindepth 1 -maxdepth 1 -print -quit) ]] || fail 'An existing DSH home was found; this is a fresh installer only.'
  [[ ! -e $SERVICE_HOME/.local/bin/gh-agent && ! -e $SERVICE_HOME/.local/bin/lark-bot ]] || fail 'Existing account wrappers must not be overwritten.'
  [[ ! -e /etc/systemd/system/superagent.service && ! -e /etc/superagent/deployment-identity.json ]] || fail 'Existing SuperAgent deployment detected.'
  for name in dsh pnpm lark-cli; do
    [[ ! -e /usr/local/bin/$name ]] || fail "/usr/local/bin/$name already exists; preserve it and resolve the conflict manually."
  done
  available=$(df --output=avail -k "$SOURCE" | tail -1 | tr -d ' ')
  [[ $available -ge 5242880 ]] || fail 'At least 5 GiB free disk is required for initial tools and build; 10 GiB or more is recommended.'
  install -d -m 0755 "$MARKER"
  printf '%s\n' "$REVISION" > "$MARKER/revision"
fi
if [[ -f $MARKER/complete ]]; then
  say 'This exact revision is already installed. Configuration and running services were not changed.'
  say "Diagnostic: sudo python3 $CONTROL/doctor.py"
  exit 0
fi

say 'Installing OS dependencies (existing Node and application services are preserved).'
apt-get update -qq
apt-get install -y --no-install-recommends ca-certificates curl xz-utils git python3 python3-yaml \
  build-essential pkg-config libsecret-1-dev util-linux
if ! id superagent >/dev/null 2>&1; then
  useradd --create-home --home-dir "$SERVICE_HOME" --shell /bin/bash superagent
else
  [[ $(getent passwd superagent | cut -d: -f6) == "$SERVICE_HOME" ]] || fail 'Existing superagent user has another home directory.'
fi
install -d -m 0700 -o superagent -g superagent "$SERVICE_HOME/.dsh"
install -d -m 0755 -o superagent -g superagent "$SERVICE_HOME/.local/bin" "$SERVICE_HOME/src" "$SERVICE_HOME/workspaces"
install -d -m 0700 -o superagent -g superagent "$SERVICE_HOME/.dsh/project-manager"
install -d -m 0755 /opt/superagent "$TOOLCHAIN" "$CONTROL" "$DROPIN" /etc/superagent

temp=$(mktemp -d /var/tmp/superagent-install.XXXXXXXX)
trap 'rm -rf -- "$temp"' EXIT
download() { curl --fail --location --retry 3 --connect-timeout 20 --max-time 600 "$1" -o "$2"; }
if [[ ! -f $MARKER/node ]]; then
  say "Installing isolated Node $NODE_VERSION with pinned SHA256."
  download "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-x64.tar.xz" "$temp/node.tar.xz"
  printf '%s  %s\n' "$NODE_SHA" "$temp/node.tar.xz" | sha256sum --check --status || fail 'Node archive checksum mismatch.'
  tar -xJf "$temp/node.tar.xz" --strip-components=1 -C "$TOOLCHAIN"
  touch "$MARKER/node"
fi
export PATH="$TOOLCHAIN/bin:$PATH"
[[ $(node --version) == v$NODE_VERSION ]] || fail 'Unexpected isolated Node version.'
if [[ ! -f $MARKER/gh ]]; then
  download "https://github.com/cli/cli/releases/download/v$GH_VERSION/gh_${GH_VERSION}_linux_amd64.tar.gz" "$temp/gh.tar.gz"
  printf '%s  %s\n' "$GH_SHA" "$temp/gh.tar.gz" | sha256sum --check --status || fail 'GitHub CLI archive checksum mismatch.'
  tar -xzf "$temp/gh.tar.gz" -C "$temp"
  install -m 0755 "$temp/gh_${GH_VERSION}_linux_amd64/bin/gh" "$TOOLCHAIN/bin/gh"
  touch "$MARKER/gh"
fi
if [[ ! -f $MARKER/cli ]]; then
  say 'Installing the pinned DSH, pnpm and Feishu CLIs.'
  npm install --global --prefix "$TOOLCHAIN" --no-audit --no-fund \
    --strict-allow-scripts \
    --allow-scripts='@larksuite/cli@1.0.90,@deepseek-ai/dsh-subprocess-local@0.2.1-rc.3,koffi@3.1.1,node-pty@1.2.0-beta.15,protobufjs@7.6.6' \
    @deepseek-ai/dsh@0.2.1-rc.3 pnpm@11.7.0 @larksuite/cli@1.0.90
  install -m 0644 "$SOURCE/deployment/verify_toolchain.py" "$CONTROL/verify_toolchain.py"
  run_service /usr/bin/python3 "$CONTROL/verify_toolchain.py" --json
  touch "$MARKER/cli"
fi
for name in dsh pnpm lark-cli; do
  wrapper="$temp/$name"
  printf '#!/bin/sh\n# Managed by dsh-superagent fresh installer.\nexport PATH="%s/bin:$PATH"\nexec "%s/bin/%s" "$@"\n' "$TOOLCHAIN" "$TOOLCHAIN" "$name" > "$wrapper"
  install -m 0755 "$wrapper" "/usr/local/bin/$name"
done
if [[ ! -d $APP/.git ]]; then
  [[ ! -e $APP ]] || fail 'Incomplete app directory exists without Git metadata; inspect it before resuming.'
  git clone --no-hardlinks -- "$SOURCE" "$APP"
  git -C "$APP" remote set-url origin https://github.com/913540120/dsh-superagent-custom.git
  chown -R superagent:superagent "$APP"
fi
[[ $(run_service git -C "$APP" rev-parse HEAD) == "$REVISION" ]] || fail 'App revision differs from this installation.'
if [[ ! -f $MARKER/build ]]; then
  say 'Installing locked project dependencies and building the plugin.'
  run_service bash -c 'cd /home/superagent/dsh-superagent-prototype && pnpm install --frozen-lockfile && NODE_OPTIONS=--max-old-space-size=1536 pnpm build'
  [[ -s $APP/lib/index.js && -s $APP/lib/client.js ]] || fail 'Build returned without the expected plugin artifacts; inspect its output before resuming.'
  touch "$MARKER/build"
fi

# Install the complete import closure. No secrets or state files are copied.
for module in "$SOURCE"/deployment/*.py; do install -m 0644 "$module" "$CONTROL/"; done
install -m 0755 "$SOURCE/deployment/gh-agent" "$SERVICE_HOME/.local/bin/gh-agent"
install -m 0755 "$SOURCE/deployment/lark-bot" "$SERVICE_HOME/.local/bin/lark-bot"
chown superagent:superagent "$SERVICE_HOME/.local/bin/gh-agent" "$SERVICE_HOME/.local/bin/lark-bot"
if [[ ! -f $MARKER/profile ]]; then
  [[ ! -d $PROFILE ]] || fail 'Profile exists before initialization marker; inspect it rather than recreating it.'
  run_service dsh superagent --from-default-profile web --dump-config > /dev/null
  touch "$MARKER/profile"
fi
if [[ ! -f $MARKER/plugin ]]; then
  run_service dsh plugin --profile superagent add "link:$APP"
  /usr/bin/python3 - "$PROFILE/package.json" "$APP" <<'PY'
import json, pathlib, sys
package = json.loads(pathlib.Path(sys.argv[1]).read_text())
if package.get('dependencies', {}).get('dsh-superagent') != 'link:' + sys.argv[2]:
    raise SystemExit('DSH plugin installation did not register the expected local bundle.')
PY
  touch "$MARKER/plugin"
fi
if [[ ! -f $MARKER/profile-patch ]]; then
  /usr/bin/python3 - "$PROFILE/cordis.patch.yml" <<'PY'
import pathlib, sys, yaml
path = pathlib.Path(sys.argv[1])
if path.is_symlink() or (path.exists() and (not path.is_file() or yaml.safe_load(path.read_text()) not in (None, []))):
    raise SystemExit('A custom profile patch already exists; refusing to overwrite it.')
PY
  cat > "$temp/profile.yml" <<'YAML'
- id: webserver
  config:
    host: 127.0.0.1
    port: 3082
- id: dsh-superagent
  config:
    stateDir: /home/superagent/.dsh/state/superagent
- id: dsh-superagent-feishu
  disabled: true
YAML
  install -m 0600 -o superagent -g superagent "$temp/profile.yml" "$PROFILE/cordis.patch.yml"
  touch "$MARKER/profile-patch"
fi
for unit in superagent.service superagent-project@.service superagent-projects.service superagent-projects.socket; do
  install -m 0644 "$SOURCE/deployment/$unit" "/etc/systemd/system/$unit"
done
cat > "$temp/pool.conf" <<'UNIT'
[Service]
Environment=DSH_SUPERAGENT_WORKER_POOL=/home/superagent/.dsh/project-manager/worker-pool.sqlite
UNIT
install -m 0644 "$temp/pool.conf" "$DROPIN/10-worker-pool.conf"
systemctl daemon-reload
systemctl enable --now superagent-projects.socket superagent.service
say 'Waiting for the first runtime and shared capacity database.'
ready=0
for ((i=0;i<90;i++)); do
  if curl --fail --silent --max-time 2 -H 'x-orchestrator-request: 1' \
      http://127.0.0.1:3082/orchestrator/api/state > /dev/null && [[ -f $POOL ]]; then
    ready=1; break
  fi
  sleep 2
done
[[ $ready == 1 ]] || fail 'Runtime did not become ready. Inspect journalctl -u superagent.service; rerun this revision after fixing the reported error.'
run_service /usr/bin/python3 "$CONTROL/configure_worker_capacity.py" --pool "$POOL" --limit 2 --memory-limit-percent 60
touch "$MARKER/complete"
say 'Base installation complete. External accounts, model and first project are not configured yet.'
say 'SSH tunnel: ssh -N -L 3082:127.0.0.1:3082 YOUR_SSH_USER@YOUR_SERVER'
say 'Then open http://127.0.0.1:3082 and follow docs/INSTALL.md.'
say "Diagnostic: sudo python3 $CONTROL/doctor.py"
