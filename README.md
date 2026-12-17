# dsh-restart-button

为 **DeepSeek Harness Desktop（Windows）** 侧栏底部增加一键「重启客户端」按钮。

点一下：先备份当前查看的会话文件 → 关闭整个桌面客户端 → 校验会话尾部 → 由独立于客户端的隐藏守护通过计划任务重新拉起 DSH Desktop，并回到默认首页。不弹确认框，不恢复也不跳到旧会话。

> 只在 Windows 上的 DSH Desktop 可用。安装后首次启动会自动准备本地守护，耗时几秒；无需管理员权限，不联网。

## 安装

- 市场（收录后）：在 DSH 的插件市场搜索 `dsh-restart-button` 点安装。
- 直接从 GitHub 安装（在终端执行；DSH Desktop 的 profile 通常是 `desktop`，需要时加 `--profile <名字>`）：

```powershell
dsh plugin add github:fyx123fyx/dsh-restart-button
```

- 或使用 GitHub Release 预打包文件：

```powershell
dsh plugin add https://github.com/fyx123fyx/dsh-restart-button/releases/download/v1.0.0/dsh-restart-button-1.0.0.tgz
```

安装后 DSH 加载插件时会自动把守护套件复制到 `%USERPROFILE%\.dsh\restart-kit`（设置了 `DSH_HOME` 则为 `%DSH_HOME%\restart-kit`），并注册两个仅对当前登录用户生效的计划任务：

- `DSH Restart Guard`：隐藏运行的守护进程（仅监听 `127.0.0.1:3917`）。
- `DSH Restart Client`：守护唯一使用的客户端拉起入口。

刚装好时等几秒；侧栏底部动作超过两个时，按钮会按宿主布局收成 36×36 的图标。按钮就绪后点击即可。

## 重启时发生了什么

1. 页面携带本次启动的临时控制键调用 Host 的同源接口；Host 再用本机守护密钥联系守护。
2. 守护核验请求确实来自当前客户端实例，并把**当前查看的会话文件**复制到 `restart-kit\backup\<时间戳>\session.v4.jsonl.zstd`。备份失败则什么都不关，按钮会显示失败原因。
3. 页面立即进入禁用的「正在重启客户端…」状态；守护先温和关闭窗口，再按 pid + 启动时间精确结束该实例的旧进程（不使用按名称批量结束）。
4. 重新拉起前检查会话文件尾部：正常追加则保留；出现截断则用备份 + 完整可解析的行合并修复，原文件另存。
5. 通过计划任务启动全新实例，等待它写入就绪信息并通过带认证的探测请求后完成重启。新实例从默认首页开始。
6. 新实例 20 秒内没就绪会自动重试一次；两次都失败则写入 `circuit-open.json`、把插件目录隔离到 `quarantine\<时间戳>\`，再做一次不带插件的安全模式启动。删除 `circuit-open.json` 可复位熔断。

## 你需要知道

- **范围**：仅 Windows + DSH Desktop。只备份当前查看的会话文件用于完整性检查；不会备份工作区文件或其他会话。它不保存未保存的编辑内容。
- **实例**：同一用户按一个 `DSH_HOME` 设计；同时多开桌面客户端或多个 profile 可能互相覆盖 `ready.json` 并争用端口 3917。
- **自动部署**：首次加载会写 `restart-kit\`、注册上面两个计划任务并运行隐藏的 PowerShell 守护。若公司策略/安全软件阻止计划任务或 PowerShell，会准备失败并在按钮提示中说明原因（详见 `restart-kit\provision.log`）。
- **安全**：仅回环访问、同源校验、一次性控制键、64 位十六进制守护密钥；页面永远不直接接触守护。它是防误触/防跨站，不是对抗本机同用户恶意进程的沙箱。
- **离线**：运行时不需要网络；所有脚本都在仓库的 `kit/` 里，可审计。

## 文件与排查

都在 `%USERPROFILE%\.dsh\restart-kit\`：

| 文件 | 内容 |
|---|---|
| `guard\guard.log` | 守护日志：请求、拒绝原因、备份、关停、重试、成功/失败 |
| `provision.log` | 首次自动部署/升级的安装输出 |
| `page-click.log` | 每次点击的请求 ID 与 HTTP 状态 |
| `last-result.json` | 最近一次重启的结果（成功时的旧/新进程、备份路径、会话校验等） |
| `last-error.txt` | 失败时的原因摘要 |
| `backup\<时间戳>\` | 关停前的会话文件备份 |
| `circuit-open.json` | 存在即熔断；删除后允许再次尝试 |

更多架构、状态文件与验证说明见 [docs/DETAIL.md](docs/DETAIL.md)。

## 卸载

1. 先在 DSH 的插件管理里停用或移除 `dsh-restart-button`（否则下次启动会重新部署）。
2. 执行卸载脚本，移除守护与两个计划任务：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\.dsh\restart-kit\uninstall.ps1"
```

3. 备份、日志和配置保留在 `restart-kit\`；确认不需要后可手动删除该目录。

## 许可

[MIT](LICENSE) © fyx123fyx

---

## English

**dsh-restart-button** adds a one-click **Restart client** action to the sidebar footer of DeepSeek Harness Desktop on Windows. Clicking it backs up the session file currently on screen, quits every process of that Desktop instance, checks the session log tail, and relaunches DSH Desktop through an external per-user guard so it opens on the default page. It never restores or jumps to the previous session.

- **Install**: `dsh plugin add github:fyx123fyx/dsh-restart-button` (or the `.tgz` from Releases).
- **On first launch** the plugin copies its bundled kit to `%USERPROFILE%\.dsh\restart-kit` and registers two per-user scheduled tasks (`DSH Restart Guard`, `DSH Restart Client`). No administrator rights, no network access. Provisioning takes a few seconds on first start.
- **Safety**: loopback-only guard, same-origin + per-launch control key for the Host route, a 64-hex guard token, backup before any process is stopped, append-only tail check with merge repair, one bounded retry, and a circuit breaker that quarantines the plugin for a safe-mode launch.
- **Limits**: Windows and DSH Desktop only; one client instance per `DSH_HOME`; the backup covers only the currently viewed session file, not workspace files or other sessions.
- **Uninstall**: remove/disable the plugin first, then run `restart-kit\uninstall.ps1`. Backups and logs stay in `restart-kit\`.

MIT © fyx123fyx

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
