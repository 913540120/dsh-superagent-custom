# 贡献与验证

本仓库维护 DeepSeek SuperAgent 的社区多项目扩展。上游为 [deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)，保留其 MIT 版权和许可；请清楚区分上游行为与本分支扩展。

## 开始前

阅读 [README](README.md) 和 [安全边界](SECURITY.md)。首次从空服务器部署的完整流程仍在待办中；本说明用于开发与隔离测试，不会为你配置真实 GitHub/飞书凭据或启动线上服务。

首发验证环境为 Ubuntu 24.04、Node.js 24 和 Python 3.12。使用 `package.json` 中声明的 pnpm 版本。DSH 运行宿主基线为 `0.2.1-rc.3`，开发 SDK 由 lockfile 固定为 `0.2.1-alpha.2`；修改兼容范围需要额外运行真实 DSH 浏览器验收。

```sh
pnpm install --frozen-lockfile
pnpm check:all
```

`pnpm check` 执行 TypeScript 类型检查、应用测试和构建；`pnpm check:deployment` 执行 Python 部署回归，发布验证要求 Linux 且不能跳过测试。Windows 可以运行类型检查与部分测试，但不能据此宣称完整部署套件通过。开发机只有 `python` 命令时，可直接执行 `python scripts/check-deployment.py --allow-skips`，其结果仅用于开发参考。

GitHub Actions 运行不需要生产凭据的应用和部署回归。测试应使用临时目录、隔离 SQLite、假消息及受控 CLI，不能调用生产服务或向真实聊天发消息。真实浏览器验收位于 `deployment/tests/native_workspace_e2e/`，需要 Linux 隔离环境、匹配版本的 DSH 和 Chromium/Puppeteer；它是单独的发布检查，不包含在普通 `pnpm check:all` 中，不调用真实模型。

## 提交改动

- 从当前 `main` 建分支，每个 PR 解决一个可描述的问题。说明触发条件、最终行为、验证结果和兼容性影响。
- 不提交凭据、认证链接、真实群消息、数据库、日志或个人服务器备份。示例使用 `example-org/project-a`、`example-agent-bot` 等虚构标识。报告中的真实项目、用户和话题信息先脱敏。
- 改路由或授权时验证拒绝路径、原话题归属和重复消息；改并发时验证跨进程争抢、释放和排队恢复；改原生界面时验证草稿与会话归属。文档和低风险外观修正不需要人为增加镜像实现的测试。
- 部署身份、共享状态 schema、服务启动或版本兼容性变更需要同步升级与回退说明。不要通过删除身份校验或放宽源请求检查来解决接入问题。
- 提交前检查 `git diff --check`、暂存文件清单和作者邮箱。可使用 GitHub 提供的 noreply 邮箱，避免公开私人联系信息。

## 版本与发布

`0.1.0-alpha.1` 是首个公开预览版的候选版本号。候选分支、合并到主分支、创建 Release 和上线服务是不同状态；任何一项完成都不能替代其他项的验收。`package.json` 保留 `private: true` 防止误发 npm，这不影响 GitHub 开源。

发布前完成 [首发准备记录](docs/reviews/2026-12-01-open-source-readiness.md) 中适用的检查，保留与构建对应的提交和测试证据。Git 历史、PR/Issue、Actions 日志与附件应分别检查；扫描器通过不代表所有隐私或安全风险已排除。不要为清理记录而重写上游版权或未经协调地强推共享分支。
