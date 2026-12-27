# 扩展钩子接线回归

把 DSH_ROOT 指向本地 dsh-roost 检出根目录。用 Node 22 或更高版本在 harness 根执行。无需外部服务。每个 CLI 可用 CHAIN_OUT 单独指定输出文件。

```sh
node --test test/hook-state.test.mjs test/hook-mutations.test.mjs
node mock-live/v040/evolution/hooks.mjs
node mock-live/v040/evolution/hooks.mjs 47 101
node mock-live/v040/evolution/hook-mutations.mjs
```

hooks.mjs 依次用 11、47、101、307、20261227 各生成 100 次操作。每一步对照独立 Map 模型核对当前顺序、注销返回值、所有者清理、回调次数、入参隔离与异常处理。首次失败按原断言类别删除连续操作块，报告的 cases 中保存 failingStep 和 minimal。重放时可使用 replay(createExtHookRegistry, minimal)。仅删除操作，不保证全局最短。

hook-mutations.mjs 先运行未变异基线，再分别包装真实注册表的调用边界。模拟丢失注销 token、忽略 owner 清理、重复分发、漏掉 clear 及入参污染。每次收缩都重新创建注册表。只有命中指定规则才记 killed。survived 表示未检测到，invalid 表示触发不同规则。默认报告位于 reports/hook-state.json 和 reports/hook-mutations.json，均使用 roost-harness/v1。时间戳不参与复现比较。退出码 0 为通过，1 为断言失败、变异幸存或无效，2 为基线或运行环境异常。

集成时在 ci-fast 既有步骤之后依次运行两个 CLI，保留两份报告，任一非零阻断。无需修改服务端、现有套件分派器或产品检出。变异注入限于内存调用边界，结果不能外推为端到端模型权限覆盖率。
