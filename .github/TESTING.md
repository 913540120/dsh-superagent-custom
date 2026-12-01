# Validation gates

The `Checks` workflow runs for pull requests into any branch, pushes to `main`
and `release/**`, and manual dispatches. It tests Ubuntu 24.04 with Node.js 24.22.3
and Python 3.12. This is the CI platform matrix, not a claim that every OS or
DSH version has been tested.

Actions are pinned to full commit SHAs from their upstream releases. pnpm uses
the version in `package.json`; installation must respect `pnpm-lock.yaml`.
The workflow only has `contents: read`, does not retain Git credentials, and
does not use deployment credentials, model keys, `pull_request_target`, or a
production/self-hosted runner. A new contributor's fork may require the
maintainer to approve the workflow through GitHub's normal policy.

A separate job fetches the full branch and tag history and runs the official
Gitleaks 8.30.1 binary after checking its pinned SHA-256 checksum. It scans all
fetched refs with redacted findings and does not upload a report. Any entry in
`.gitleaksignore` must identify an individually reviewed false positive; do not
exclude entire test directories or use it to hide a real credential. A clean
automated scan is supporting evidence, not proof that no private data remains.

## Local checks

From a checkout with the Node.js version above, pnpm from `package.json`,
Python 3.12+, Git and (on Linux) `sh` available:

```sh
pnpm install --frozen-lockfile
pnpm check
python3 scripts/check-deployment.py
```

`pnpm check` runs application type checking, unit/integration tests and the
production build. The Python command runs `deployment/tests/test_*.py`, including
the live Node/Python shared-panel contract. It fails if no tests are discovered,
dependencies are missing, a test fails, or any test is skipped. A failure in one
command must not be ignored because another command passed.

The deployment tests create temporary databases and Git repositories. External
GitHub/Feishu CLI calls, service control and runtime launches are mocked at their
boundaries; the shared-panel contract uses a temporary localhost HTTP server and
a fixture Node process. No bot login, systemd installation or production state
is needed. Run tests in a development checkout or disposable CI runner, not in
the service's live state directory.

Windows/macOS developers may run the portable subset using their Python command:

```sh
python scripts/check-deployment.py --allow-skips
```

This prints an explicit subset result. It is not a substitute for the complete
Linux run; the generated Linux `sh`/Git-worktree test is platform-specific.

## Manual native-browser compatibility gate

The normal CI job does **not** validate the real DSH browser or model behavior.
Before a release that changes native UI integration, or any DSH upgrade, run
the existing isolated suite on a disposable Linux machine:

```sh
python3 deployment/tests/native_workspace_e2e/run.py \
  --release /absolute/path/to/built-checkout \
  --chrome /absolute/path/to/chrome-headless-shell \
  --puppeteer /absolute/path/to/node_modules \
  --user test-agent
```

This suite needs root to create private Linux mount, network and process
namespaces, an existing unprivileged test user, the supported DSH CLI, `iproute2`,
`setpriv`, Chromium and Puppeteer. The Node processes themselves run unprivileged.
See the script's help and [native workspace documentation](../deployment/PARALLEL_PROJECTS.md#同页项目工作区与原生会话)
for what it verifies. Missing prerequisites are a **blocked/not-run** gate, not
a pass. Do not run untrusted pull-request code with root on a production server.

Release notes should identify the tested commit, DSH/Node/Python/browser versions,
application and deployment results, native-browser result (or explicit omission),
and any real-message acceptance performed. The browser fixture uses no real model
or Feishu messages; those behaviors require a separate authorized acceptance test.
