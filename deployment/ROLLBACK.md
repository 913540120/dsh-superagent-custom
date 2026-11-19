# 回退到一仓一群面板

Git 标签是 `baseline/panel-v1-20261119`。生产切仓控制器会检查应用目录的 Git HEAD，必须等于上游提交 `8c32a9dc5d72c033816c6a8110b37f40cf94fba4`。恢复后的目录应当是这个提交加上面板改动。直接在生产目录 checkout 标签会使切仓预检失败。

下面用于恢复原服务器。命令在同一个 root Bash 会话运行。准备恢复目录可以提前完成，停服务放在最后。

### 1. 确认备份和数据版本

在 `/var/backups/superagent-projects/` 找到对应的 `panel-v1-20261119-*`。选择同一批次的 `runtime-files.tar.gz` 和 Git bundle。前者包含实际部署的改动、完整 `lib/`、控制器、systemd 配置以及 CLI 包装器。业务数据和登录凭据单独保管。

**在升级到下一版之前**，记录活跃项目、并行工单数、暂停状态和代表性工单。暂停并排空工单后，在一致的停机窗口留存 `/home/superagent/.dsh`、`src` 和 `workspaces` 的私有备份。跨机器恢复还需保存或重新配置 GitHub、飞书和模型凭据，并保持服务用户和绝对路径一致。确认磁盘能同时容纳候选版本和备份。

若后续版本迁移了 SQLite、会话格式或项目登记结构，先在副本验证旧版本能读取它们。不能确认兼容时，应在停机窗口使用升级前的配套数据快照，保留升级后快照供对账。恢复旧数据会把升级后的新工单、回复和会话留在较新的快照里。

### 2. 在独立目录重建

以下命令使用这次基线快照的实际路径。

```bash
set -euo pipefail
B=/var/backups/superagent-projects/panel-v1-20261119-ybjalk_u
BUNDLE="$B/superagent-panel-v1.bundle"
TAG=baseline/panel-v1-20261119
BASE=8c32a9dc5d72c033816c6a8110b37f40cf94fba4
LIVE=/home/superagent/dsh-superagent-prototype
STAMP=$(date +%Y%m%d-%H%M%S)
NEXT=$(mktemp -d /home/superagent/.panel-restore-XXXXXXXX)
TMP=$(mktemp -d /var/backups/superagent-projects/.verify-XXXXXXXX)
test -r "$BUNDLE"
tar -xzf "$B/runtime-files.tar.gz" -C "$TMP"
test -f "$TMP/app/lib/index.js"
test -f "$TMP/deployment/project_service.py"
chown superagent:superagent "$NEXT"
as_agent() { runuser -u superagent -- env HOME=/home/superagent "$@"; }
install -o superagent -g superagent -m 0600 "$BUNDLE" "$NEXT/offline.bundle"
as_agent git -C "$NEXT" init -q
as_agent git -C "$NEXT" bundle verify "$NEXT/offline.bundle"
as_agent git -C "$NEXT" fetch "$NEXT/offline.bundle" "refs/tags/$TAG:refs/tags/$TAG"
as_agent git -C "$NEXT" merge-base --is-ancestor "$BASE" "$TAG"
as_agent git -C "$NEXT" checkout -q --detach "$BASE"
mv "$NEXT/offline.bundle" "$TMP/verified.bundle"
as_agent git -C "$NEXT" remote add origin https://github.com/deepseek-ai/dsh-superagent-prototype.git
cp -a "$TMP/app/." "$NEXT/"
chown -R superagent:superagent "$NEXT"
as_agent pnpm --dir "$NEXT" install --frozen-lockfile
test "$(as_agent git -C "$NEXT" rev-parse HEAD)" = "$BASE"
for file in index client github-watch feishu-watch; do test -s "$NEXT/lib/$file.js"; done
diff -qr "$TMP/app/lib" "$NEXT/lib"
```

这条路径优先复用线上已编译产物。若需要验证从源码构建，可在独立的源码副本使用 Node.js 24.22.3、pnpm 11.7.0 运行 `pnpm install --frozen-lockfile` 和 `pnpm build`。安装依赖需要可用的包仓库或完整的 pnpm 缓存。原机 DSH 版本为 `0.2.1-rc.3`。

### 3. 在维护窗口切回

在面板暂停接单，确认执行中、排队中工单与项目切换均已结束。记下当前 unit 和生效的 drop-in（`systemctl cat superagent superagent-projects.service superagent-projects.socket`）。若新版本增设了监听同一群或数据库的服务，先按该版本清单停用它们。检查 v2 独有的 drop-in，并将冲突项单独移出加载目录保存。

```bash
systemctl stop superagent-projects.socket superagent-projects.service superagent.service
umask 077
tar -C /home/superagent -czf "$TMP/pre-rollback-business.tar.gz" .dsh src workspaces
tar -tzf "$TMP/pre-rollback-business.tar.gz" >/dev/null
tar -C / -czf "$TMP/pre-rollback-services.tar.gz" \
    etc/systemd/system \
    home/superagent/.local/bin/gh-agent home/superagent/.local/bin/lark-bot
```

此时按第 1 步确认的数据兼容结论决定是否恢复升级前的数据。下面保留原应用和控制器目录，并用完整候选目录替换它们，这样 v2 新增的源码和编译产物会一起移出运行路径。

```bash
D="$TMP/deployment"
CTRL=/usr/local/lib/superagent-projects
CTRL_NEXT=$(mktemp -d /usr/local/lib/.superagent-projects-XXXXXXXX)
chmod 0755 "$CTRL_NEXT"
for f in project_service.py switch_repository.py repository_state.py; do
    install -o root -g root -m 0644 "$D/$f" "$CTRL_NEXT/$f"
done
test ! -e "$LIVE.before-$STAMP"
test ! -e "$CTRL.before-$STAMP"
mv -T "$LIVE" "$LIVE.before-$STAMP"
mv -T "$NEXT" "$LIVE"
mv -T "$CTRL" "$CTRL.before-$STAMP"
mv -T "$CTRL_NEXT" "$CTRL"
for unit in superagent.service superagent-projects.service superagent-projects.socket; do
    install -o root -g root -m 0644 "$D/$unit" "/etc/systemd/system/$unit"
done
install -d -o root -g root -m 0755 /etc/systemd/system/superagent.service.d
install -o root -g root -m 0644 "$D/superagent-managed-projects.conf" \
    /etc/systemd/system/superagent.service.d/managed-projects.conf
for f in gh-agent lark-bot; do
    install -o superagent -g superagent -m 0700 "$D/$f" "/home/superagent/.local/bin/$f"
done
systemctl daemon-reload
systemctl enable --now superagent-projects.socket superagent.service
```

### 4. 核验工单后恢复接单

```bash
systemctl is-active superagent.service superagent-projects.socket
curl --retry 10 --retry-connrefused --retry-delay 2 -fsS \
    -H 'x-orchestrator-request: 1' http://127.0.0.1:3082/orchestrator/api/state |
    jq '{paused, load, setup: .setup.problem}'
curl -fsS -H 'x-orchestrator-request: 1' http://127.0.0.1:3082/orchestrator/api/projects |
    jq '{current, projects: (.projects | length)}'
```

核对面板中的活跃仓库、飞书群、并行数，分别打开原项目的代表性工单和会话。项目页首次查询会激活 socket 对应的控制器。确认数据与升级前的记录吻合后，在面板恢复接单；若有异常，保留暂停状态，并用 `journalctl -u superagent -u superagent-projects -n 100` 检查。
