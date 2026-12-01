# Ubuntu 新服务器安装与首次接单

> 这是安装教程第一版，覆盖新建服务用户、安装基础服务、配置模型与 GitHub 首仓，并完成首单和原讨论续接。安装器位于 `feat/fresh-server-install` 分支，**`v0.1.0-alpha.1` 标签不包含安装器**。本轮已完成独立新用户环境的基础安装及 GitHub 真实任务验证；飞书是可选后续步骤，本轮未在新环境实测。确切验证范围见文末记录。

本文面向个人或可信小团队自托管。Worker 可以用服务用户执行 shell，项目分离不是多租户安全隔离。先阅读 [安全边界](../SECURITY.md)。不要把管理端口直接开放到公网，也不要把现有生产服务器的凭据、会话或数据库复制到测试机。

## 1. 准备服务器与账号

本流程目标是 **Ubuntu 24.04 x86_64**，需要管理员权限、systemd 和可访问 npm、GitHub 及所选模型接口的网络。`2 核 / 4 GB` 适合验证低并发的轻量任务；编译大型仓库、跑浏览器和同时启动多个 Worker 的消耗取决于项目，不能据此保证负载能力。磁盘应留出源码、依赖、各工单工作树和历史记录的空间；试用可先准备至少 20 GB 可用空间，再按实际项目增长扩容。

准备以下资料，暂时不用把密钥写进命令：

| 项目 | 用途 |
| --- | --- |
| 服务器地址、SSH 用户与实际端口 | 安装和建立本地隧道；端口不一定是 22 |
| Agent 专用 GitHub 用户名 | 机器人读写仓库，和你本人账号分开 |
| 首个测试仓库 `owner/repo` | 已提交至少一份 README，Agent 已接受协作者邀请并具有写权限 |
| 允许派活的 GitHub 用户名 | 通常先只允许你本人 |
| 模型服务的 API 地址、模型 ID、API Key | 在 DSH 面板中配置，不能只填一个未经模型服务确认的名称 |
| 可选：独立飞书测试应用与群 | GitHub 首单通过后再添加，避免与已有机器人入口争用同一应用 |

公开仓库可以匿名读取，但 Agent 推送分支、评论和创建 PR 仍需要对应权限。先用专门的测试仓库完成验收。

若还没有测试仓库，用你本人账号在 GitHub 新建一个 **Private** 仓库并勾选添加 README；进入仓库 **Settings → Collaborators → Add people**，搜索 Agent 专用用户名并发送邀请。再用 Agent 账号接受邀请，回到本人账号确认列表中已是协作者，不再显示 Pending Invite。组织仓库需明确授予 Write 或更高的必要权限。后面的命令均使用这个仓库，不要用生产仓库代替安装验收。

本轮固定的依赖基线为 Node.js `24.22.3`、pnpm `11.7.0`、DSH CLI `0.2.1-rc.3` 和 Lark CLI `1.0.90`，Python 使用 Ubuntu 24.04 的 3.12 系列。DSH 开发 SDK 的 `0.2.1-alpha.2` 与运行 CLI 版本不是同一层。不要把安装命令改成 `@latest` 后继续沿用这里的验收结论。

先用实际端口确认 SSH 能登录。以下 `SSH_PORT` 要替换为服务器已有端口，例如 `22` 或 `2222`，不是要求修改服务端端口：

```sh
ssh -p SSH_PORT SSH_USER@SERVER_IP
```

保留现有的 SSHD 配置、密钥、云防火墙和已有应用；安装 SuperAgent 不需要重配 SSH。若服务器配置文件中的端口与当前进程监听不同，之后已有服务重启可能让原连接端口失效。安装前保留云控制台登录方式，并确认配置中的端口可访问；不要为排查这种端口差异重装服务器。

## 2. 安装基础服务

安装器建立独立的 `superagent` Linux 用户，使用固定目录布局：

| 路径 | 内容 |
| --- | --- |
| `/home/superagent/dsh-superagent-prototype` | 社区扩展源码与构建产物 |
| `/home/superagent/.dsh` | DSH profile、配置和会话 |
| `/home/superagent/.dsh/project-manager` | 项目登记、实例与全机 Worker 池 |
| `/home/superagent/src` | 各项目 Git clone |
| `/home/superagent/workspaces` | 工单工作树 |
| `/etc/superagent` | 管理员配置的预期身份与共享群清单 |
| `/usr/local/lib/superagent-projects` | 项目控制器、初始化和诊断工具 |
| `/opt/superagent/toolchain` | 独立的 Node.js、pnpm、DSH、Lark CLI 和 GitHub CLI 工具链 |

在服务器上取得**包含安装器的源码检出**，不要检出仍缺少它的 `v0.1.0-alpha.1`。以下命令使用安装功能分支，并记录实际检出的提交；基础安装的实测提交及后续修复范围见文末，正式发布后可改用对应固定标签或提交：

```sh
sudo apt-get update
sudo env NEEDRESTART_MODE=l apt-get install -y ca-certificates git
git clone https://github.com/913540120/dsh-superagent-custom.git superagent-install
cd superagent-install
git checkout feat/fresh-server-install
git rev-parse HEAD
sudo bash deployment/install-ubuntu.sh
```

安装器要求源码是干净的 Git 检出、Ubuntu 24.04 x86_64、systemd 正常运行且至少 5 GiB 磁盘可用。它为 SuperAgent 安装独立的 Node.js 24 工具链，`/usr/local/bin/dsh`、`pnpm`、`lark-cli` 通过 wrapper 使用它，不替换系统 `/usr/bin/node` 或 `/usr/bin/npm`。如果这些 wrapper 路径已存在，或发现已有 SuperAgent profile、源码、工具链和身份配置，它会拒绝覆盖，需先核对冲突。

安装器设置 `NEEDRESTART_MODE=l`，让 `needrestart` 只列出需要重启的既有服务，不主动批量重启 SSH、Docker、代理等旧服务，也不修改 SSHD 配置。这不是对所有系统包维护脚本或管理员后续升级的保证；系统维护仍应使用服务器原有端口和运维方式。

相同提交可以从安装器已经记录完成的阶段继续；这不保证在任何时刻中断后都能自动恢复。例如 profile 已生成但完成标记尚未写入时，重跑会安全拒绝覆盖。若提示半成品或路径冲突，先核对现场和日志，不要删除配置绕过检查。已完成的相同提交会直接退出，不重启服务或重置配置。它不是修复任意丢失文件或自动升级到新提交的工具。保留这份由管理员控制的 `superagent-install` 检出目录，下面的模式切换都从这里运行；不要用服务用户可以修改的源码副本执行 root 安装操作。不要用上游 `SETUP.md` 的 tmux 启动流程代替这里的 systemd 服务，也不要在已有生产 profile 上执行 `--from-default-profile`。

如果 SSH 连接不稳定，可以在开始安装时，用下面的后台方式**替代**前面的 `sudo bash deployment/install-ubuntu.sh`。把两处绝对路径替换为管理员控制的同一份源码目录；不要同时运行两份安装器：

```sh
sudo systemd-run --unit=superagent-install \
  --property=WorkingDirectory=/ABS/PATH/superagent-install \
  /bin/bash /ABS/PATH/superagent-install/deployment/install-ubuntu.sh
sudo systemctl status superagent-install.service --no-pager
sudo journalctl -u superagent-install.service -f
```

安装由 systemd 承载，断开 SSH 不会同时关闭安装进程及其输出管道。后台启动命令成功返回只代表已提交启动，仍需查看安装日志和服务退出状态，之后运行诊断。若同名 unit 已存在，先检查它是否仍在运行。日志只用于本机核对，对外分享前删除认证链接、token 和其他私人内容。

基础安装先启动不启用多项目控制器接管的主服务，方便通过正式设置接口初始化第一仓。随后才激活 managed 模式。完成基础安装并不代表已经接单；此时还缺 GitHub、模型和项目设置。

安装后可以单独复核 Worker 所需的原生进程工具链：

```sh
sudo -u superagent -H python3 /usr/local/lib/superagent-projects/verify_toolchain.py
```

需要结构化结果时追加 `--json`。该探针使用这份 DSH 安装自己的原生依赖：加载 `koffi` 并调用 `getpid`，再通过 `node-pty` 启动一个短暂 shell，核对固定输出与退出码。退出 `0` 表示通过，`1` 表示失败。它不调用模型、GitHub 或飞书，也不修改仓库文件；CLI 版本正常、HTTP 面板可访问或后文 `doctor` 通过都不能替代这项进程启动验证。本轮新环境已通过该原生探针，平台任务仍须分别验收。

依赖安装来源已经核对：

- [DeepSeek Harness 官方源码](https://github.com/deepseek-ai/deepseek-harness)与 [DSH `0.2.1-rc.3` 的 npm 元数据](https://registry.npmjs.org/@deepseek-ai/dsh/0.2.1-rc.3)。固定版本全局包提供 `dsh` 命令。
- [Lark CLI 官方源码](https://github.com/larksuite/cli)与 [Lark CLI `1.0.90` 的 npm 元数据](https://registry.npmjs.org/@larksuite/cli/1.0.90)。该版本的 [安装脚本](https://github.com/larksuite/cli/blob/v1.0.90/scripts/install.js)下载对应平台的二进制并核对包内 SHA-256 校验值；本流程不运行最新版交互安装向导。
- Node.js `24.22.3` 来自 [nodejs.org 官方版本目录](https://nodejs.org/dist/v24.22.3/)，Linux x64 压缩包校验值来自该目录的 `SHASUMS256.txt`。GitHub CLI `2.88.1` 来自 [cli/cli 官方 Release](https://github.com/cli/cli/releases/tag/v2.88.1)，使用对应 `gh_2.88.1_checksums.txt`。安装器固定校验值，不把网络下载成功当成版本核验。

在新 profile 中，安装器使用 DSH 的 Web profile 模板并通过本地插件链接装配本项目。源码目录与构建产物必须保留，移动或删除后插件链接会失效。

## 3. 打开面板并配置模型

在你自己的电脑上打开一个终端，替换实际 SSH 端口、登录用户和服务器地址后执行：

```sh
ssh -p SSH_PORT -N -L 3082:127.0.0.1:3082 SSH_USER@SERVER_IP
```

保持该终端运行，面板入口为 `http://127.0.0.1:3082`；首次使用须先按下方步骤完成浏览器认证。**当前版本要求本机和服务器的面板端口同为 `3082`**：管理接口按服务端端口进行严格同源检查，把其他本机端口转发到服务器 `3082` 会导致管理请求返回 `403`。不要通过改 Origin 或关闭安全检查绕过它。

如果本机 `3082` 已被占用，先确认占用者是否是你自己的旧 SSH 隧道；确认后关闭旧隧道，再连接本次服务器。只需断开本地隧道，不要停止旧服务器的 SuperAgent 服务，也不要结束用途不明的进程。

例如服务器已使用 SSH 端口 `2222`，命令为 `ssh -p 2222 -N -L 3082:127.0.0.1:3082 SSH_USER@SERVER_IP`。`2222` 是已有 SSH 端口，与面板端口用途不同。服务仍只监听服务器回环地址；云防火墙不需要放行 `3082` 或附加项目端口。

首次认证需要使用 **这台新部署的 DSH Web 启动日志提供的完整认证 URL**。只打开不含认证参数的普通地址可能显示 `authentication required`，重建 SSH 隧道并不能完成认证。

1. 保持上面的隧道终端运行，另开一个终端，仍用实际 SSH 端口登录这台服务器。
2. 在自己的 SSH 终端中查看主服务本次开机以来的启动日志：

   ```sh
   sudo journalctl -u superagent.service -b --no-pager
   ```

3. 找到 DSH Web 启动时输出、含认证 token 的访问 URL，在本机浏览器打开这条**完整 URL**。保留其路径和认证参数，使用本机隧道入口 `127.0.0.1:3082` 或日志给出的 `localhost:3082`；不要改成本机其他端口，也不要使用另一台服务器的旧认证链接。
4. 在同一浏览器完成授权并确认能进入 DSH 原生界面后，再使用普通面板地址。如果更换浏览器或清理浏览器数据后又出现 `authentication required`，先检查是否需要按同一流程重新授权。

认证 URL 含可授予访问权的 token，只在你自己的安全 SSH 终端和本机浏览器间使用。不要把这段日志或完整 URL 粘贴到聊天、截图、Issue 或公开文档。管理面板能展示部分内容也不代表原生 Worker 页面已经完成认证。

进入 **DSH 全局模型设置**，登记模型提供商。自定义 API 需要填写 Provider ID、显示名称、API 地址、协议、API Key 和准确的模型 ID；以模型服务官方文档为准。保存后把它设为 DSH 默认模型。

这一步先不要保存 SuperAgent 的来源、评估、执行或其他项目设置。第 5 节的 `prepare` 只允许接管没有项目设置与工单历史的初始状态；提前保存这些设置会触发拒绝覆盖保护。各项目的模型覆盖值应在首仓初始化后再设置。

在临时工作区发一条简短消息，检查模型能正常回复。API Key 只在面板或服务用户的隐藏输入中填写，不粘贴到 Issue、群消息、安装日志或本仓库中。

## 4. 登录 Agent 的 GitHub 账号并登记预期身份

由管理员执行，登录时确认浏览器当前账号是 **Agent 专用账号**：

```sh
sudo -u superagent -H /home/superagent/.local/bin/gh-agent auth login --hostname github.com --git-protocol https --web
sudo -u superagent -H /home/superagent/.local/bin/gh-agent api user --jq .login
```

第二条只输出用户名。核对它与准备的 Agent 账号一致。不要用打印 token 的命令检查登录，也不要把个人 GitHub 配置复制到服务用户目录。

用管理员权限编辑 `/etc/superagent/deployment-identity.json`，例如执行 `sudoedit /etc/superagent/deployment-identity.json`。这里保存预期身份标识，不保存密码或 token：

```json
{
  "version": 1,
  "githubAgent": "YOUR-AGENT-ACCOUNT"
}
```

保存后设置所属用户与权限：

```sh
sudo chown root:root /etc/superagent/deployment-identity.json
sudo chmod 0644 /etc/superagent/deployment-identity.json
```

文件须由 root 拥有、组与其他用户不可写，且不是符号链接，父目录由管理员控制。`githubAgent` 必须与上一步实际登录一致。新装只需上述两项；初始化工具使用数字仓库 ID 的独立主状态和已核验的登记映射作为以后项目的模板。`originalProject` 用于已有部署迁移，不要为了新装而复制生产环境的旧仓映射。

以后启用飞书时再补入机器人真实 `open_id` 对应的 `feishuBotId`。修改身份文件后重启项目控制器，使其读取新配置。

## 5. 初始化首仓，然后启用多项目管理

以下 `OWNER/REPO` 和 `YOUR-GITHUB-LOGIN` 均需替换；后者是允许发任务的你本人账号，不是机器人账号。按下面顺序初始化，`configure` 会在保存来源配置前暂停处理，全部就绪后再明确恢复接单。

先停止尚未接单的主服务，再准备首仓：

```sh
sudo systemctl stop superagent.service
sudo -u superagent -H python3 /usr/local/lib/superagent-projects/bootstrap_project.py prepare --repository OWNER/REPO
sudo systemctl start superagent.service
```

准备工具核对 Agent 账号及仓库权限、clone 仓库，并把主 profile 指向这个仓库的独立状态目录。它不是复制生产数据库的迁移工具。

服务启动后，通过正式设置接口保存来源、派活名单与执行环境：

```sh
sudo -u superagent -H python3 /usr/local/lib/superagent-projects/bootstrap_project.py configure \
  --repository OWNER/REPO --github-user YOUR-GITHUB-LOGIN
```

如需把 README 等只读核验加入主动评估的接纳范围，可以给命令追加可选参数 `--read-only-rule`。**授权用户显式 `@` 机器人的任务走直接接单路径，不依赖这条规则。** `observe`（仅观察）模式只限制推断出的任务自动接单，不会阻止授权用户的显式 `@` 请求；推断任务要自动接单才需要 `auto` 模式及相应评估规则。只读规则与任务中的只读要求都是行为指引，不是阻止文件写入的操作系统沙箱。

需要多个人派活时可重复提供 `--github-user`。初始化关闭新 Issue、PR、评论和 CI 的主动观察，并保留暂停状态，不会因为账号登录成功就评估派工。**暂停处理不等于关闭来源接收**：GitHub 来源仍可能拉取并保存旧通知，显式 `@` 也可能被接收。因此应使用干净测试仓，在恢复接单前核对工单与消息记录。

现在可以在 SuperAgent 的评估 / 执行设置中检查模型：沿用 DSH 默认值，或显式选择已配置的服务商和模型。保持暂停；此时「项目」页还没有首仓登记也正常，下一步才建立登记。

确认设置已完成后，运行安装器的 `--activate-managed` 步骤，再登记首仓：

```sh
sudo bash deployment/install-ubuntu.sh --activate-managed
sudo -u superagent -H python3 /usr/local/lib/superagent-projects/bootstrap_project.py register --repository OWNER/REPO
```

激活步骤要求暂停且空闲，避免切换服务模式打断任务。在 SuperAgent「项目」页确认首仓可见、仓库归属正确；配置检查通过后，再按后文完成验收并恢复接单。

## 6. 设置容量并验证 GitHub 首单

基础容量策略为全机 2 个 Worker、60% 内存启动门槛。对于 2 核 / 4 GB 的新机器，建议首次模型验收先降为 1：

```sh
sudo -u superagent -H python3 /usr/local/lib/superagent-projects/configure_worker_capacity.py \
  --pool /home/superagent/.dsh/project-manager/worker-pool.sqlite \
  --limit 1 --memory-limit-percent 60
```

门槛按 `(MemTotal - MemAvailable) / MemTotal` 判断全机内存。达到 60% 时，新任务排队，已经运行的任务继续；这不是运行时内存硬限制。已有 Docker、代理或其他应用也计入全机占用，可能使 Worker 一开始就在等内存。

运行只读诊断并核对面板：

```sh
sudo python3 /usr/local/lib/superagent-projects/doctor.py
sudo python3 /usr/local/lib/superagent-projects/doctor.py --json
```

诊断只检查本地文件、状态、CLI 版本和服务，不触发登录或向 GitHub / 飞书发送测试消息。退出码 `0` 表示它覆盖的本地配置和运行状态通过；`2` 表示基础安装通过但尚缺账号或仓库设置；`1` 表示环境或一致性异常。即使退出 `0`，也还需要真实模型请求及平台任务验收，不能据此判断密钥一定可用或飞书一定能收发消息。

JSON 输出的 `stage` 用于区分进度：

| `stage` | 退出码 | 含义 |
| --- | --- | --- |
| `installation-incomplete` | `1` | 基础组件尚未安装完整 |
| `inconsistent` | `1` | 已有配置、运行服务或状态之间存在不一致 |
| `configuration-pending` | `2` | 基础安装可用，仍待身份、模型或首仓配置 |
| `locally-ready` | `0` | 本地检查通过，可继续真实模型及任务验收 |

初装后出现 `configuration-pending` 是预期的未配置状态。根据 `checks` 的具体项目继续配置；不要用手工清空数据库把它改成「通过」。

确认仓库、Agent 账号、模型、允许派活名单和准备目录匹配后，在面板选中首仓，进入 **Superagent → 概览 → 恢复处理**，确认不再显示「处理已暂停」。然后用授权的人类账号在测试仓库新建一条 Issue，或在现有 Issue 新增评论：

```text
@YOUR-AGENT-ACCOUNT 请只读核对根目录 README.md，回复第一行和相对路径，并给出当前仓库 HEAD。不要修改文件、提交或创建 PR。
```

确认以下结果后，才认为 GitHub 首单通过：

1. 面板出现对应仓库的工单，并启动 Worker。
2. Worker 读取的是这台新部署的目标仓库，模型没有认证或配额报错。
3. 答案回到原 GitHub 讨论，工单正常完成。
4. 在原讨论追问「复述上次的 README 第一行」，仍沿用原工单和会话。

仅在正文中编辑补上 `@` 不等价于新评论事件。测试过程中若出现权限错误，先修权限，不要为绕过错误把个人管理员账号交给 Worker。

## 7. 可选：接入飞书

当前还有一项已知的新装限制：共享群新增项目表单的派活人员候选仍读取旧部署模板；使用本教程的新身份配置时，候选名单可能为空。GitHub 首仓和原 Issue 续接不受影响。该问题已记录在 [下一步待办](NEXT.md)，修复前不要把本节理解为新装多项目共享群的完整验收结论，也不要伪造 `originalProject` 来绕过身份检查。

本节是可选的后续操作，不是完成 GitHub 首仓安装的前提。飞书长连接、共享群及多项目在本轮新环境中未实测，不能从 GitHub 首单成功推断这些步骤已经通过。先完成 GitHub 首单，再按需要创建独立的企业自建应用并添加机器人。以下权限均开给**应用身份**：

| 权限 | 本部署用途 |
| --- | --- |
| `im:chat:read` | 列出和核对机器人所在群 |
| `im:chat.members:read` | 读取群成员，选择或同步可派活人员 |
| `im:message.group_at_msg:readonly` | 接收用户在群里 `@` 机器人的事件 |
| `im:message:send_as_bot` | 以机器人身份回复 |
| `im:message:readonly` | 读取消息和话题上下文 |
| `im:message.group_msg` | 群消息补读及无需再次 `@` 的原话题追问；这是敏感权限，仅把机器人放入已授权的群 |
| `im:message.p2p_msg:readonly` | 可选：接收用户发给机器人的单聊消息 |

权限依据：[接收消息事件](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive.md)、[回复消息](https://open.feishu.cn/document/server-docs/im-v1/message/reply.md)、[读取聊天历史](https://open.feishu.cn/document/server-docs/im-v1/message/list.md)。只开 `@` 权限不能替代群历史读取权限。

先发布包含机器人和权限的应用版本，把机器人加入测试群；长连接事件订阅在服务接入后完成。当前服务器采用长连接接收事件，不需要给飞书暴露面板端口。后续配置与 [多项目飞书说明](../deployment/PARALLEL_PROJECTS.md#在同一个飞书群派单)一致。

以 `superagent` 用户打开交互 shell，使用安装器提供的 `lark-bot` wrapper。它指向独立的 bot 配置目录，不能混用你个人的飞书 CLI 用户登录。示例隐藏读取 Secret，通过标准输入传递：

```sh
sudo -iu superagent
set +x
read -r -p 'Feishu App ID: ' FEISHU_APP_ID
read -r -s -p 'Feishu App Secret: ' FEISHU_APP_SECRET
printf '\n'
printf '%s\n' "$FEISHU_APP_SECRET" | /home/superagent/.local/bin/lark-bot config init \
  --app-id "$FEISHU_APP_ID" --app-secret-stdin --brand feishu
unset FEISHU_APP_SECRET
/home/superagent/.local/bin/lark-bot config strict-mode bot --global
exit
```

bot 模式只需应用凭据，不运行 `lark-cli auth login`。核对应用返回的机器人 `open_id` 后，由管理员把它写到身份配置的 `feishuBotId`；这不是 `cli_...` App ID。

安装器默认关闭 `dsh-superagent-feishu`，所以初始来源页没有飞书卡片属于正常情况。**建议在登记第二仓之前完成首次飞书配置。** 只有首仓、尚无附加项目实例时，在面板暂停处理，确认所有工单、评估和回复都空闲后，进入配置模式：

```sh
sudo bash deployment/install-ubuntu.sh --configure-mode
```

该命令在检查通过后停止服务、移除 managed 接管并重新启动，处理仍保持暂停。如果已经存在附加项目实例，它会拒绝此首次配置快捷路径；应按多项目运维流程协调维护，不要删除实例目录绕过检查。

在配置模式的插件管理中启用 `dsh-superagent-feishu`，再在 SuperAgent 来源页填写 `/home/superagent/.local/bin/lark-bot`，保存授权人员。只使用共享群时，首仓普通来源的群列表保持空、单聊关闭、其他群不接收；共享群由基础路由清单和面板接入配置控制。不要直接编辑运行中的数据库。

确认服务器长连接成功后，在飞书开发者后台「事件与回调」选择「使用长连接接收事件」，添加「接收消息」事件 `im.message.receive_v1` 并保存。如后台提示版本变更，再创建并发布版本。

首个共享群仍按 [共享群基础清单](../deployment/PARALLEL_PROJECTS.md#为已有多项目部署配置共享群)配置；安装器不会自动创建飞书应用或群。新共享群应使用当前 UTC 启用时间，不使用文档的示例日期补读旧消息。清单先包含已登记的首仓，并核对机器人在群中、授权人员的 `open_id` 正确。

管理员安装基础清单和环境文件后，重新执行 `--activate-managed`，检查服务启动。在项目面板编辑首仓，把它接入该**已有共享群**，不要同时把同一个群登记为专属群。确认主入口和目标项目显示同一接入版本且「已生效」，再恢复首仓接单。后续项目可以从面板直接接入这个共享群。

在群主界面从候选列表 `@` 机器人，先明确写「项目：仓库名」发送只读 README 测试；答复后在原话题追问。确认项目、工单和 Worker 会话一致，再尝试自动选仓。不要把另一个正在运行的服务器所用的飞书应用直接复制到测试机同时接收事件。

## 8. 服务管理、排错与回退

```sh
sudo systemctl status superagent.service superagent-projects.socket superagent-projects.service --no-pager
sudo journalctl -u superagent.service -n 80 --no-pager
sudo journalctl -u superagent-projects.service -n 80 --no-pager
```

日志用于本机排错，发到公开 Issue 前先删除认证 URL、密钥、业务消息和个人信息。浏览器断开 SSH 隧道只影响你访问面板，systemd 服务继续运行。在已完成浏览器认证的情况下，重建相同端口的隧道即可再次访问；出现认证提示时按第 3 节处理。

| 现象 | 优先检查 |
| --- | --- |
| SSH 在系统维护后连不上 | 确认服务器既有 SSH 端口、云防火墙和实际监听；可从云控制台核对，不要假定一定是 22 |
| 浏览器打不开或管理接口返回 `403` | SSH 隧道是否还在、本机 `3082` 是否被旧隧道占用、是否保持 `3082:127.0.0.1:3082`、主服务是否监听回环地址 |
| 面板能开但不能接单 | 模型配置、来源检查、派活名单、暂停状态 |
| 任务一直排队 | 全机名额、60% 内存门槛、其他服务占用，以及项目自身上限 |
| 仓库权限不足 | Agent 是否接受邀请，CLI 登录是否与预期身份一致 |
| 飞书收不到消息 | 应用版本是否发布、机器人是否入群、权限与事件订阅、bot-only 配置、授权用户名单 |
| 原生页面显示 `authentication required` | 是否通过本次新部署启动日志中的完整认证 URL 完成浏览器授权；只打开普通面板地址或重建隧道不够 |
| 原生会话拒绝访问 | DSH 浏览器认证和所选项目归属；不要通过放开公网认证解决 |

日常升级与回退分别遵循 [多项目运维](../deployment/PARALLEL_PROJECTS.md#日常发布和真实验收)和 [回退与数据恢复](../deployment/ROLLBACK.md)。不要用重新初始化首仓覆盖已有工单、会话或数据库；安装失败也不应通过删除服务用户目录「重试」。

## 本轮新环境验收记录

本轮在 **Ubuntu 24.04 x86_64、2 核 / 4 GB** 服务器完成验收，保留原有 Docker、代理及开发环境。基础安装使用提交 `53a4e74926e5d0dad7b6b3df270734aa7c18581d`，随后补充了诊断工具对空数据库的处理及文档修正。验收范围是**全新的 `superagent` 用户与 DSH 配置**，不是操作系统重装后的纯净镜像；既有应用继续共享整机资源。

| 检查 | 状态 |
| --- | --- |
| 固定版本官方依赖安装源核对 | 已核对 npm 元数据、官方 Lark 安装脚本及项目内 profile 装配方式 |
| 应用与部署自动测试 | Linux 上 71 个测试文件中的 1,323 项应用测试，以及 87 项部署测试全部通过 |
| 诊断工具后续修复 | 空数据库处理修复后，另有 19 项诊断工具测试在 Linux 上通过；不能将其等同于重新跑过前述全套测试 |
| 新用户基础服务与首仓初始化 | 已完成实机安装、面板访问、模型与 GitHub 身份配置、首仓初始化及 managed 登记 |
| DSH 原生工具链探针 | 已在本轮新环境通过：`koffi` 调用和 `node-pty` 的 shell 启动、固定输出及正常退出；不包含模型或平台调用 |
| SSH 隧道端口约束 | 实测发现替换本机面板端口会触发管理 API 同源检查并返回 `403`；当前流程固定本机与服务端均为 `3082` |
| 同提交重复安装 | 已验证安装器直接退出，服务 PID 与 profile 保持不变 |
| 服务模式切换 | 从初始配置模式进入 managed 模式时的服务重启已通过；未额外测试完成工单后的服务重启或整机重启恢复 |
| 真实模型与 GitHub 首单 | 私有验收仓库的只读 README 任务成功，答案返回原 Issue；工作区保持干净，HEAD 核验正确 |
| 原讨论续接 | 两轮沿用同一工单、同一 Worker 会话；未误报 HEAD 变化 |
| 飞书长连接、共享群与多项目 | 本轮新环境未实测，保留为第 7 节的可选后续操作 |
| 纯净 Ubuntu 镜像复现 | 本轮未验证，不以现有主机的新用户部署代替该项 |

这份记录证明了本轮基础安装与 GitHub 只读首单、续接流程。它不代表大型项目负载、跨仓并发、飞书收发或重启恢复也已在新机器通过；这些未执行项不从其他服务器的历史验收结果推断。后续复现时应记录自己的确切提交、依赖版本和验收范围。
