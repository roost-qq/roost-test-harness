# roost-test-harness

栖 Roost / dsh-roost 的本地模拟 AI 与全链路测试工具集：不接真实 QQ 网关、不调用任何官方 AI 服务，用本地模拟模型驱动真实打包版 Roost Desktop / 宿主插件，覆盖从协议层到桌面界面、从框架消息页到 `dsh-roost` 宿主工具的完整链路。

当前只保留基于 **0.4 原生受管链路** 的分层测试套件（旧 0.3 基座注入套件已归档移除）。

## 组成

### 1. `mock-live/` —— 常驻本地模拟 AI + 0.4 分层测试套件

本地常驻服务提供与真实 LLM API 同形的 Anthropic `/v1/messages` 与 OpenAI `/v1/chat/completions`，带可编程剧本、思考块、流式断连、429/字段级故障注入与请求抓包。

- 端口：`18090` 控制台 / agent API；`18100` 模拟 LLM；`18080` LLMSpy 抓包 UI（`/@roost-mock-live/mock/v1`）
- 模型名固定 `roost-test-model`，显式标注「本地模拟·非官方」，不冒充任何官方模型或服务
- 控制台可实时修改：思考时长 / 思考文字块 / 默认与自定义输出 / 工具链 / 错误注入 / 字段级故障 / 流式断连 / 结构化 JSON，并查看请求 JSON、对话视图、脱敏 headers、LLMSpy 原始抓包
- 可编程控制：`agent-client.mjs`（`callAnthropic/callOpenAI/saveScenario/pushQueue/waitFor/streamEvents/getDetail/snapshot`）；单请求覆盖走 `X-Roost-Mock-Config`（base64 JSON）/ `X-Roost-Mock-Preset` / body `metadata.roost_mock`
- 启动：双击 `mock-live/start.cmd`，或 `node mock-live/server.mjs`；停止：`mock-live/stop.cmd`

**一键入口**（自动拉起 mock-live + 框架 `--mock`）：

```bash
node mock-live/run-suite.mjs                       # 0.4 原生受管链路，直链被测 dsh-roost（免重打包）
node mock-live/run-suite.mjs --builtin             # 改测 0.4 打包版内置内核
node mock-live/run-suite.mjs --desktop             # 追加 0.4 桌面 GUI 全链路（协议15 + UI 9）
node mock-live/run-suite.mjs --matrix              # 追加扩展矩阵/不变量/插件矩阵/字段故障/属性测试/黄金集
node mock-live/run-suite.mjs --ux                  # 追加 axe/状态矩阵/直达页请求探测/ARIA 快照
node mock-live/run-suite.mjs --audit               # 追加装卸循环/性能预算/安全隐私审计
node mock-live/v040/ci-fast.mjs                    # PR 快层（不依赖 exe / Electron / mock-live）
```

原理：`run-suite.mjs` 增量 `build-ts` 被测源码树（默认 `../douluo/dsh-roost`，可用 `DSH_SOURCE_DIR` 覆盖），复制到 `fixture/kernel-root/node_modules/dsh-roost`，再由 0.4 受管 profile 以自定义 bundle 名 `roost-kernel-under-test` 注入，绕过 `app.asar` 内置旧内核；每次更新 `dsh-roost` 无需重打包 0.4 底座。

| 脚本 | 覆盖 |
|---|---|
| `framework-host-chain-v040.mjs` | 0.4 原生受管链路 11 项（`V040_INJECT_KERNEL=1` 直链被测内核） |
| `agent-dsh-full-test.mjs` | 0.4 桌面 GUI 协议矩阵 15 项 + UI 9 组 |
| `v040/gui-fixture.mjs` | 0.4 GUI 隔离受管面板 launcher（需 0.4 源码 `main.ts` 尊重外部 `ROOST_DESKTOP_QQ_DIR`） |
| `v040/plugin-matrix.mjs` | 32 项清单/hash/命令冲突（git 索引口径）+ 21 框架插件 testkit 契约 + `--mock` 真实加载与装卸隔离 |
| `v040/ext-matrix.mjs` | 11 个 dsh 扩展清单/scope/密钥 + `V1_ROUTES↔V1_IMPLEMENTED_HOOKS` + 55 对两两 + registry 装卸 |
| `v040/invariants.mjs` | 常驻不变量：deny 展开后生效、chatOnly 硬承诺与 owner 豁免、persona 空集、试运行总闸、长 id、secret |
| `v040/fault-injection.mjs` | 字段级故障 5 类 × 2 协议 × 2 传输 + 触发验证 + 间歇概率 |
| `v040/property-test.mjs` | 360 组随机策略属性测试 + shrinking + `pass^3` |
| `v040/golden-v1/cases.json` + `golden-suite.mjs` | 15 条已修 bug 回归清单与门禁 |
| `v040/ux-audit.mjs` / `visual-snapshot.mjs` | axe WCAG 2.1 AA、状态矩阵、直达页请求探测、0.4 外壳对比度记录、ARIA/视觉基线 |
| `v040/lifecycle-perf.mjs` / `security-audit.mjs` | 装卸循环、切换耗时与堆稳态、运行时凭据扫描、可诊断性、ASAR 完整性 |
| `v040/report-diff.mjs` / `common.mjs` | 统一 `roost-harness/v1` 报告 schema、基线 diff、动态会话 id 归一化 |

CI 分层：`.github/workflows/fast.yml`（PR 托管 runner，多仓检出跑 `ci-fast.mjs`）、`full.yml`（合并门禁，自托管 Windows + 预构建 0.4 基座）、`nightly.yml`（夜间全量）。`axe.min.js` 由本机缓存 `.tmp/axe/package/axe.min.js` 提供（可用 `AXE_PATH` 指定），不入库。

### 2. `harness.js` + `lib/` —— 工具清单与场景化底座

入口 `node harness.js <command> [flags]`，输出 JSON。详见 [`llms.txt`](llms.txt)。新套件主要使用 `harness tools` 读取被测内核工具清单；`sync` 已移除（无需再同步内核）。

### 3. `config/` / `scenarios/` / `bin/` / `vendor/`

- `config/base`：VidaiMock 基础 provider / 模板；`config/pf86-shim.cjs`、`build-native.py`、`eb-test.config.mjs`：Electron 原生依赖编译/测试辅助
- `scenarios/*.yaml`：L1 场景（`smoke-multi-turn`、`smoke-tool-call`）
- `bin/vidaimock/`：第三方模拟服务（Apache-2.0，保留 `LICENSE`）
- `vendor/`：`llmspy`、`yaml` 依赖

## 环境与路径约定

- 以 Windows 工作区组织：`<workspace>/roost-test-harness`、`<workspace>/douluo/dsh-roost`、`<workspace>/douluo/bot`（`qq-bot-roost`）、`<workspace>/douluo/qq-bot-roost-plugins`、`<workspace>/Roost-Desktop`
- 0.4 基座默认 `V040_SOURCE_DIR=D:/WorkBuddy/rd-main-test/v040/src`（`Roost-Desktop 90123fce` 干净源码导出并构建，仅 `main.ts` 加一处外部 `ROOST_DESKTOP_QQ_DIR` 尊重）；`PLAYWRIGHT` 默认指向本地 Playwright 1.61.1，可用环境变量覆盖
- Node 路径默认 `C:/Program Files/nodejs/node.exe`；0.4 链路运行器用基座自带的 Node 24 + tsx CLI
- 端口可用 `ROOST_HARNESS_LLMSPY_PORT` / `ROOST_HARNESS_MOCK_PORT` / `FRAMEWORK_HOST_PORT` 避开本机占用

## 模拟 AI 测试约定（重要口径）

- **只测试、不接真服务**：`mock-live` 仅连 `127.0.0.1`；不启动真实 QQ 网关、不调用真实模型 API、不把工具指向真实群
- **0.4 受管链路 5 配方**：`ROOST_HOME` 与受管面板代码根同目录（否则 `verifyIdentity` dirHash 拒绝）、`panel-fixture.json` 写在 ROOST_HOME、panelLauncher 应答 `roost-panel-session` IPC（port=面板自身端口、sid=64 位 hex）、拦截 `/api/host` 返回 `direct={state:{port:6807,state:'running'},cfg:{enabled:true,tokenSet:true}}`、显式 `POST /roost/api/setup/start`
- **进程树回收**：Electron `close()` 不回收 gpu/utility/renderer/host-job 子进程，必须经 `killElectronTree()` 调 `taskkill /PID /T /F`；ux 套件结束要 `applyPreset('default')` 复位，否则污染后续 ARIA 快照
- **清单口径**：插件 CRLF 与 sha256_v2 必须按 git 索引 / tracked 文件算，Windows `core.autocrlf` 与被忽略运行目录会误报
- OpenAI 标题生成辅助请求可能使用 `role:"developer"`（不是 `system`）；`classifyRequest`/`mock-live` 需同时兼容，否则 `toolCount:0` 的标题请求会抢走 `waitFor(mainOnly)`
- 框架测试会话注入走 `/api/mock/message`，参数是 `groupId/userId/userName`（不是 `chatId/name`）；配置写到 `<DSH_HOME>/data/dsh-roost/config.json`
- 429 / 流式断连触发 DSH 宿主 5/5 重试，异常用例应各自独立 fixture + 独立 Electron 会话（也避开 Windows 同 `DSH_HOME` 缓存目录锁）
- **责任面**：0.4 桌面外壳 UI 的对比度/视觉问题非 dsh-roost 责任面，ux 套件仅记录取证、不判门禁；axe serious/critical 仍为门禁

## 不入库内容

`fixture/`（含真实账号/会话/桌面前目录等本机数据）、`reports/`、`runs/`、`.tmp/`、`downloads/`、`mock-live/config.json`、`mock-live/seen.jsonl`、`mock-live/desktop-launch.log`、`mock-live/verify-last.*` 已在 `.gitignore` 排除。**任何真实凭据 / openid / AppSecret 都不得提交**；文中 `local-test-key` 仅为本地占位密钥。

## 许可

AGPL-3.0-only（见 [`LICENSE`](LICENSE)）。`bin/vidaimock/`、`vendor/` 第三方组件保留各自许可（VidaiMock 为 Apache-2.0）。
