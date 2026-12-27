# D8 · 扩展钩子生命周期与接线变异

## 返工复验 · 2026-12-27

**CodeHealth 待验。** 本地未提供 CodeScene MCP。下文先列修订结论，后附首轮报告供对照。

R1 和 R6 对应提交 `db8f50a8`、`3c05f878`。回放函数拆分为登记、按归属卸载、操作分派和真实分发比对。快层的原五项顺序不变，末尾直接执行两项新检查。运行前只清理各步骤自己预定生成的子报告，避免上一轮通过的报告覆盖失败。原 `mock-live/run-suite.mjs` 与 14 套件分派未变。所有 CLI 可单独调用。

复验时指定三个检出根目录的环境变量 `DSH_ROOT`、`PLUGINS_ROOT`、`FRAMEWORK_ROOT`，框架与宿主保持同级，插件仓含 Git 索引。执行 `node --test test/hook-state.test.mjs test/hook-mutations.test.mjs` 通过 6/6。再执行 `node mock-live/v040/ci-fast.mjs`，冻结宿主通过 7/7，5 个种子 500 步和变异 5/5 均与上一版独立报告的 steps、metrics、cases 相同。

独立反证在临时副本中移开变异入口，保留上次成功输出再运行快层。前六项通过，最后一项失败，汇总退出 1，旧成功文件未被复用。见 `evidence/rework/missing-cli.log`。不接真实模型或 Electron。

---

## 首轮记录

**CodeHealth 待验。** 会话无 CodeHealth MCP，无法提供前后评分、review、safeguard 或 change set 结论。未上传代码。

## 1. 基本信息
2026-12-27，本地 roost-qq/roost-test-harness 分支 external/d8-harness-evolution。冻结基线 ed5b0b513bd41d59a9844d63050728cce26083e2。69459da 引入状态模型，428c4ba 引入变异判定。未推送。

## 2. 边界
仅新增 mock-live/v040/evolution 下的独立运行器和说明、test 下两个自测文件及本报告。run-suite.mjs、server.mjs、工作流、发布文件和产品仓均未修改。无新增依赖，无真实网络会话。

## 3. 设计与取舍
选择任务书第 2 和第 1 项。现有策略属性测试无法观察共享注册表在多次替换、卸载、旧句柄注销之后的行为。新状态机每一步都向真实 createExtHookRegistry 发出操作，并用独立顺序模型对照。变异器只包装该 API，不写产品代码。基线失败、环境异常、未命中断言分开判定，避免用异常冒充有效变异。删除新增目录、测试和报告即可回滚。

## 4. 证据
- hook-state 在 dsh-roost 1bea636 上完成 5 个种子共 500 次状态转换，零失败。
- hook-mutations 使用种子 47。丢失 token、忽略归属卸载、重复分发、遗漏清空、污染输入均命中预期规则，报告含缩小反例。
- 两份纯自测分别 3/3，合计 6/6。自测刻意注入 survived 与 invalid，日志中的这两个 FAIL 是对错误分类的合成检查，未计入产品通过数。

## 5. 验证
用 Node 24.20.0，DSH_ROOT 指向冻结版导出，FRAMEWORK_ROOT 指向 qq-bot-roost 8e2cda2379003c1643760fe8b0b3b476e3318803，PLUGINS_ROOT 指向插件 ad417bbe4ce0a09203a5833c00fa92b7acc05334 的 Git 检出。第一次用插件归档缺少 Git 索引，快层 3/5。改用相同提交的独立检出后 node mock-live/v040/ci-fast.mjs 5/5，约 9.15 秒。新能力命令与复现方法见同目录 README。两项独立 CLI 分别约 0.22、0.25 秒。

## 6. CodeHealth
见文首。保留 git diff --check 和实际测试记录。

## 7. 关键数字
变异 5 killed、0 survived、0 invalid。仅覆盖列出的接线故障。状态机 500 步与旧策略组合的覆盖对象不同，分开报告。

## 8. 残余
未运行 Electron、真实模型或 0.4 完整基座，未修改现有 14 套件分派。建议发包方将两个独立 CLI 接在快层之后。后续可把同一方法扩展到会话权限变化和多回合故障恢复。
