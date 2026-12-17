# 技术细节

## 组成

| 部分 | 位置 | 职责 |
|---|---|---|
| 页面按钮 | `client.js` | 在 `sidebar.footer.action` 插槽注册「重启客户端」，点击时向 Host 取本次启动的控制键并发送重启请求 |
| Host 路由 | `index.js` | 注册 `GET /plugins/dsh-restart-button/status` 与 `POST /plugins/dsh-restart-button/restart`；首次启动时把 `kit/` 复制到 `<DSH_HOME>\restart-kit` 并调用 `install.ps1` |
| 守护 | `restart-kit/guard/guard.ps1` | 隐藏的 PowerShell 进程，由计划任务派生；拥有备份、关停、会话尾部校验、重试、熔断和安全模式的全部逻辑 |
| 启动器 | `restart-kit/launch-client.ps1` | 计划任务唯一调用的客户端拉起脚本 |
| 会话检查 | `restart-kit/tools/session-check.mjs` | 无依赖 Node 脚本，逐帧解码 zstd 并比较备份与 live 的追加行；必要时把完整行合并回写 |

## 请求链

```text
页面按钮
  └─ GET  /plugins/dsh-restart-button/status   → { key, guardTokenPresent, provisioning, error }
  └─ POST /plugins/dsh-restart-button/restart  (x-restart-key: 本次启动 controlKey)
        └─ Host 校验：loopback peer + loopback Host + same-origin + 方法 + JSON + UUID
        └─ Host 定位当前会话的 session.v4.jsonl.zstd
        └─ Host → 守护 POST /restart  (x-restart-token: 64 位十六进制 guard token)
              └─ 校验 loopback、拒绝 Origin / X-Forwarded-*、校验 token
              └─ 校验请求方进程确实来自它声称的主进程
              └─ 备份会话文件 → 登记计划任务 → 返回 202
              └─ WM_CLOSE 温和关闭 → 按 pid + 启动时间精确结束旧进程
              └─ session-check 校验/必要时合并尾部 → 经计划任务拉起新客户端
              └─ 等新实例写 ready.json 并通过带认证 URL 的 GET / 探针 → 记录 last-result.json
```

## 安全边界

- 页面拿不到 guard token；token 只存在于 `<restart-kit>\guard\token.txt`，由守护首次启动时生成，长度 64 个十六进制字符。
- `status` 路由不要求控制键，但只接受 loopback、loopback Host、同源请求；它返回的控制键只在本次 Host 进程生命周期内有效。
- `restart` 路由要求本次启动的 controlKey、JSON Content-Type、UUID requestId、同源信号。
- 守护只接受 loopback 客户端；任何带 `Origin` 或 `X-Forwarded-*` 头的请求都会被拒绝，即使带了正确 token；`/restart` 只接受 POST。
- 会话备份路径必须位于 `<DSH_HOME>\sessions` 下；备份失败时不会停止客户端。
- 首次部署只写 `<DSH_HOME>\restart-kit`、当前用户的两个计划任务（`DSH Restart Guard`、`DSH Restart Client`）和 `logs\desktop.log` 的一行就绪日志；不联网、不需要管理员权限。
- 以上防护针对浏览器跨源与误触；本机同一用户下的其他进程仍然可以读取 token 并控制守护，这不是针对本机恶意软件的沙箱。

## 状态文件（都在 `<DSH_HOME>\restart-kit`）

| 文件 | 写入方 | 用途 |
|---|---|---|
| `config.json` | Host | 守护/启动器配置：DSH_HOME、profile 目录、客户端 exe、端口、任务名 |
| `ready.json` | Host（每次启动） | 新实例的 pid / ppid / 端口 / 带认证的探测 URL；守护读取后删除 |
| `page-click.log` | Host | 每次点击的 requestId、时间、HTTP 状态 |
| `provision.log` | Host | 首次部署/升级时的安装输出 |
| `guard/guard.log` | 守护 | 状态、拒绝原因、备份、关停、重试与成功记录 |
| `guard/guard.pid`、`guard/guard.json` | 守护 | 运行中守护的 pid 与监听信息 |
| `guard/token.txt` | 守护 | 本地共享密钥，请勿公开 |
| `guard/attempts.json` | 守护 | 60 秒内的启动失败次数 |
| `last-trigger.json` | 守护 | 3 秒重复触发防抖 |
| `old-procs.json` | 守护 | 被重启实例的进程身份快照 |
| `last-result.json` | 守护 | 最近一次重启的完整结果 |
| `last-error.txt` | 守护 | 失败说明（含 requestId 与熔断文件位置） |
| `circuit-open.json` | 守护 | 熔断标记；删除它可复位 |
| `backup/<时间戳>/session.v4.jsonl.zstd` | 守护 | 关停前对当前会话文件的备份 |
| `quarantine/<时间戳>/dsh-restart-button` | 守护 | 连续两次启动失败后隔离的插件目录（安全模式） |

## 失败处理

- 备份失败、找不到会话文件、拉起任务不存在、请求方身份不符：直接返回错误，不关闭客户端。
- 新实例 20 秒内未就绪：结束失败的新实例并重试一次。
- 第二次仍未就绪：写入 `circuit-open.json`，把 profile 的 `node_modules\dsh-restart-button` 移到 `quarantine/<时间戳>/`，再经计划任务做一次安全模式启动（此时新实例没有重启按钮，因此只确认主进程出现）。
- 熔断打开后，守护对后续 `/restart` 返回 429，直到手动删除 `circuit-open.json`。
- 重启后的会话若发现 live 尾部截断或不可解析，`session-check.mjs` 用备份加完整可解析的额外行合并重写 live；原 live 保存在同次备份目录的 `live-before-merge.zstd`。

## 验证状态（1.0.0）

- 已在隔离的临时状态目录验证：插件部署（文件复制 + PowerShell 安装器自动注册任务）、守护启动与 `/health`、无 token / 错 token 401、带 Origin 403、未知路径 404、GET `/restart` 405、各类错误请求体均被安全拒绝且不会关停任何进程。
- 在隔离目录用模拟的旧/新客户端进程跑通了完整守护链路：202 应答、备份内容与原会话逐字节一致、旧进程按 pid + 启动时间精确结束、会话尾部 `appendedOnly=true`、经计划任务拉起新实例、就绪探针 200、`last-result.json` 记录成功；并确认测试时已运行的其他 DSH 进程全部存活。该模拟还暴露并修复了多实例下误认已运行进程的缺陷（新主进程候选现在必须晚于本次拉起尝试启动）。
- 页面按钮布局、禁用态以及真实点击后的备份—关停—拉起—就绪链路，已在作者机器的预发布版本上用真实 DSH Desktop 多轮实测通过。1.0.0 的守护代码在此基础上做了通用化（去掉测试/截图代码，路径与任务名改为来自配置）并重新通过了上面的隔离与模拟测试；发布前没有再次真实点击正在使用的客户端（那会中断当前工作）。
- 自动部署依赖 Windows PowerShell 5.1 与 `ScheduledTasks` 模块（Windows 10/11 自带）。企业安全策略若禁止注册计划任务或运行 PowerShell，按钮会在状态/提示里报告准备失败。
- 环境变量 `DSH_RESTART_PORT`、`DSH_RESTART_GUARD_TASK`、`DSH_RESTART_CLIENT_TASK`、`DSH_RESTART_STATE_DIR`、`DSH_RESTART_CLIENT_EXE` 可用于隔离测试或特殊部署；一般使用无需设置。
