# 多项目面板

从原来的 SSH 隧道进入主面板，在 Superagent 的「项目」页操作。首次使用某个已登记的项目时，点击「启动项目」，等待它显示在线。用「管理接单」检查该项目的处理状态。「查看项目」只切换当前浏览器标签页的视图。可以打开两个浏览器标签页分别查看两个项目。

「查看历史工单」打开该项目已结束的工单。点开工单可以查看关联的 Worker 会话记录。主项目继续使用原端口 3082，其他项目的请求由主面板转发到服务器回环端口，使用原 SSH 隧道即可。

每个在线项目可以从自己的 GitHub 仓库接收任务。主项目保持飞书长连接，并把共享群中已选定仓库的话题交给对应项目。项目页会显示各项目加入的共享派单群。

## 在同一个飞书群派单

在配置的共享群新发一条消息，从候选列表 @ 机器人，并写上项目名和任务。例如 `@SuperAgent 编程助手 项目：tftagent 请核对 README 第一行。` 另一条独立消息可以指定 `项目：agentarts-sdk-python`。项目名也可以写完整的 `owner/repo`。每条新消息只指定一个项目。

在原消息下点「回复话题」即可继续追问，无需重写项目名。话题会记住所属项目和工单，已正常完成的工单可以在原 Worker 会话继续。两个仓库共用整机 Worker 名额。

启用自动选仓后，新话题可以只 @ 机器人并描述任务。例如，询问游戏阵容的统计口径可以归到游戏工具，询问智能体运行时的用法可以归到开发工具包。明确写出的仓库名优先。对于「请检查 README」等两边都能处理的请求，机器人先在原话题询问项目。发起者在该话题回复一个候选仓库名后，原始请求才进入所选仓库。已经派发的话题沿用原工单。

### 部署共享群

1. 选择一个机器人已经加入、未登记为任何项目专属群的飞书群。核对它的 `chat_id` 和每个项目允许派活的用户 `open_id`。
2. 在服务器建立 `/etc/superagent/shared-feishu.json`，仅允许管理员写入，允许 SuperAgent 服务用户读取。下面的占位值须替换为实际值，`since` 使用启用该群的 UTC 时间。

```json
{
  "chatId": "oc_GROUP",
  "chatName": "SuperAgent 多项目群",
  "since": "2026-11-19T09:00:00.000Z",
  "projects": [
    { "repository": "913540120/tftagent", "allowedUsers": ["ou_USER"] },
    { "repository": "913540120/agentarts-sdk-python", "allowedUsers": ["ou_USER"] }
  ]
}
```

3. 建立 `/etc/superagent/shared-feishu.env` 并设置以下两项。主服务、附加项目和项目控制器的 systemd 配置都会读取该文件。

```ini
DSH_SUPERAGENT_FEISHU_ROUTING_CONFIG=/etc/superagent/shared-feishu.json
DSH_SUPERAGENT_FEISHU_ROUTING_DB=/home/superagent/.dsh/project-manager/feishu-routing.sqlite
```

4. 排空并暂停项目，在维护窗口加载配套的扩展、控制器与 systemd 配置并重启服务。确认项目页列出的共享群名，再恢复接单。修改派活名单时，同时检查共享群配置和项目当前的飞书授权。保存配置后重启相关服务。备份时一起保存配置文件、路由数据库和各项目业务状态。回退到早期版本前，先保存升级后产生的工单、消息和会话。

### 配置自动选仓

在同一份 JSON 的顶层添加 `intentSince`，值为启用自动选仓的 UTC 时间。保留原有 `since` 和各项目 `allowedUsers`。每个参与自动选仓的项目增加 `intent`，用 `description` 写清项目处理的业务，用 `signals` 列出有区分度的术语。例如：

```json
"intent": {
  "description": "面向云顶之弈与金铲铲玩家的自走棋阵容分析和规划工具。处理对局数据、棋子与羁绊、装备搭配、平均名次和前四率，区分单个棋子的条件统计和整套阵容的胜率。",
  "signals": ["云顶之弈","金铲铲","DataTFT","棋子羁绊"]
}
```

模型判断只使用新消息与当前用户有权使用的项目资料。项目选择完成后，由对应项目原有的 Router 评估是否接单，并沿用本项目权限、工作目录和 Worker 名额。回退第三阶段时，同时恢复第三阶段的清单格式和程序，保留阶段四业务数据备份。

## 全机 Worker 名额

所有在线项目共用两个 Worker 名额，每个项目同时遵守「执行」设置中的本项目上限。例如 SDK 上限为 2、TFT 上限为 1 时，两仓各跑一单会占满整机。此时再发给 SDK 的工单进入队列，释放一个名额后会自动争取执行。同一个项目有空闲名额时也可以借用整机中的第二席。已有任务不会被抢占。

在「项目」页查看整机已占名额和正在等待全机名额的数量。「执行」页继续显示所选项目的工单。准备工作目录和正在运行的后台作业也会占用名额；等待模型判断是否接单的请求还没有进入 Worker 队列。

主服务、项目实例模板和项目控制器使用同一 `DSH_SUPERAGENT_WORKER_POOL` 绝对路径，指向服务用户拥有的本机 SQLite 文件。升级时先排空并暂停所有在线项目，再一起重启加载新版本的服务。回退到阶段一时沿用同样的排空顺序，恢复原程序和 systemd 配置，然后重新接单。

## 部署与数据

本目录的 `superagent-projects.service` 和 `superagent-projects.socket` 管理项目登记。`superagent-project@.service` 为每个附加项目启动独立进程，实例名取自 GitHub 数字仓库 ID。控制器的四个 Python 模块部署到 `/usr/local/lib/superagent-projects/`。模板 unit 与控制器 unit 安装到 `/etc/systemd/system/` 后，执行 `systemctl daemon-reload`，启用控制器 socket 和 service。升级这些文件时应一并升级主服务所加载的 SuperAgent 插件。

控制器记录已启动的项目，开机后重新启动它们。每个项目沿用自己的原工单数据库和 Git 工作目录。附加项目的 DSH 配置、会话文件和存储位于 `~superagent/.dsh/project-manager/instances/<仓库ID>/`。首次启动复制该项目已有的主会话和工单会话，此后新对话写入该实例。备份应包含原项目状态、实例目录、主会话目录、登记库以及仓库和工作树。

## 返回 V1

先在每个在线项目暂停接单并排空运行和排队工单，保存所有项目最新的数据及会话。记录各实例的数字仓库 ID。在维护窗口停止项目控制器及其 socket，逐个停止已启动的 `superagent-project@<ID>.service`，再按 [V1 恢复步骤](ROLLBACK.md) 恢复程序。V1 从原会话目录读取数据；若附加项目已产生新会话，应先在副本核对最新会话文件和对应工单，再决定恢复哪份数据。保留升级前和回退前两套快照，以便对账。
