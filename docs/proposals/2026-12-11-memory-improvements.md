# clue 记忆改进提案（2026-12-11，修订版）

> 状态：提案，未实现。只加文档，不改代码，供本地 Agent 评审。
> 修订说明：初版把新功能排在前面，顺序错了。经代码核查后修订：先修安全边界和兼容性，再谈新功能。另纠正两处：P6 回执、P7 导出已有实现，不是新功能。

## 背景

clue v0.10 已有：`memories.jsonl`（preference / decision / pitfall）、`briefs.json`、FTS5 全文检索的 `recall.db`、置顶硬预算、事务写入与逻辑撤回、项目隐私围栏、人类独占置顶锁。

对比了以下系统后整理：Magpie（yetone/magpie）、Hermes Agent + Hindsight、ChatGPT 记忆、Claude Code 记忆、Muse。

## P0：先修项目隔离 Fail-open 和 memory_show 绕过（最优先）

现状（已核查代码）：

- `src/core/project.ts`：cwd 是 home 或工作区根目录时返回 `projectKey: null`。
- `src/recall/store.ts`：`recallSessions` 只有 `projKey` 非空且不为 `global` 时才加 `s.project IN (?, 'global')` 过滤，`null` 时不加过滤，等于全量检索。
- `src/recall/store.ts`：`showSessionWindow` 没有 project 参数；`src/mcp/server.ts` 的 `memory_show` 只按 sessionId 查，不核验会话是否属于当前项目。

也就是说隔离只保护了搜索入口，没保护原文读取入口，模型拿到别的项目 sessionId 就能展开。

建议：

- 改为 Fail-closed：无法识别项目时，默认只能访问 global，或明确要求传 `allProjects: true` 才跨项目，绝不默认放行。
- `memory_show` 加同样的项目检查：会话的 project 不在 `[当前项目, global]` 时拒绝，除非显式跨项目授权。
- `memory_search` 的 scope 默认值同样按此规则收紧。
- 测试：home 目录启动、workspace 根目录启动、跨项目 recall、跨项目 show、显式 allProjects 放行，四种情况都要有。

在修好之前，不要把 CLUE 描述成具备可靠项目隐私隔离能力。

## P0b：七个 Harness 的兼容性测试矩阵和安装修复

现状（已核查代码）：

- 只有 core、mcp、recall 三组测试，没有独立 Adapter 测试；仓库没有 GitHub Actions。
- Hermes：`src/adapters/install.ts` 的 `install hermes` 只装 Skill 文件，`~/.hermes/config.yaml`、原生记忆关闭、Hook 配置都要手动改，与 README 的统一安装体验不一致。
- Codex：`mergeCodexTomlMcp` 只要配置里已有 `[mcp_servers.clue]` 就直接返回，不校验命令是否正确，错误配置重装也不会修复。
- README Quick Start 写 `git clone` 后直接 `clue install --all`，没写怎么把 clue 装到 PATH；`package.json` 虽有 bin，clone 本身不会注册。

建议：

- 建测试矩阵，至少覆盖 7 个 Harness 的安装、重复安装、卸载、Hook 是否真正触发、MCP 工具是否完整、不同版本会话文件格式、Harness 更新后解析是否还正常。
- Hermes：明确手动配置边界，或实现自动写 config.yaml（备份 + 可回滚）；至少在安装输出里把手动步骤写清楚。
- Codex：已有 block 时校验 command / args / env 是否正确，不正确就备份后修复，而不是直接跳过。
- README 补 PATH 安装步骤；加 GitHub Actions 跑测试和类型检查。
- 实际工作流主要集中在 OMP / Tern 时，先把 OMP 的安装、启动、写入、召回、撤回做成几乎不出错的链路，再扩展其他 Harness。

## P1：提炼进 candidate，dream 真正做整理（借鉴 Magpie）

> 在 P0 / P0b 之后再做。

现状：`clue dream` 只输出体检结果（置顶超额、重复、冷条目、未复盘对话），不做合并。

建议：

- 新增提炼：扫已结束的会话，抽出偏好、规则、项目事实，先存为 `candidate`，放在待审核列表里，未经确认不进入 active，不注入上下文。
- dream 从体检升级为整理：去重、合并、归档，30 天无人确认的 candidate 收起来，整理结果可 undo。
- 保持原则：自动提炼可以提议，不能直接写；置顶仍只能人改。

参考：Magpie 的 `memdistill` + 每日 3 点 dream tidy。

## P2：给记忆加时间有效期和 superseded（借鉴 Hindsight / Zep）

> 在 P0 / P0b 之后再做。

现状：preference 一旦写入就一直有效，旧偏好不会自动过期。

建议：

- 每条记忆加 `valid_from` / `invalid_at`（可选），旧的不删除，标为 `superseded`，并记录被哪条取代。
- 发生时间（事实何时为真）和提及时间（何时学到）分开记，检索时可按时间衰减。
- 冲突时保留新值，旧值留痕可查。

参考：Hindsight 的 occurrence / mention 双时间戳，Zep / Graphiti 的事实有效期窗口。

## P3：kind 从 3 类扩到 7 类（借鉴 Magpie）

> 在 P0 / P0b 之后再做。

现状：只有 preference / decision / pitfall。

建议（向后兼容，旧的 3 类继续有效）：

- `profile`、`preference`、`rule`、`reference`、`fact`、`procedure`、`episode`
- kind 决定默认 scope 和在 digest 里的位置，不只是标签。
- 暂不强制拆文件：先在 `memories.jsonl` 里加字段，文件拆分以后再评估。

## P4：可选的混合检索 + recall 预算（借鉴 Hindsight TEMPR）

> 在 P0 / P0b 之后再做。

现状：只有 FTS5 全文检索，换个说法就搜不到。单条消息截断 8000 字符，定位是经过清理和截断的对话文本索引，不是完整无损的原始会话档案。

建议：

- 默认保持零向量、零成本的 FTS，不破坏现有卖点。
- 可选开启混合检索：语义 + 关键词 BM25 + 图关系 + 时间，四路并行再重排，按 token 预算裁剪。
- 加 `recall_budget`（low / mid / high），让调用方按上下文窗口调 token 用量。
- 不做强制向量库，语义层做成可选依赖。

参考：Hindsight 的 TEMPR 四策略检索 + token 预算裁剪；LongMemEval 91.4%（Gemini-3）、LoCoMo 89.61% 均为论文 / 厂商自报数字，仅作参考，不作承诺。

## P5：加 reflect，合成观察和心智模型（借鉴 Hindsight）

> 在 P0 / P0b 之后再做。

现状：只有存和取，没有跨会话合成。

建议：

- 新增 reflect：定期把相关的 world / experience 事实合成 entity 观察摘要，把反复出现的做法合成 mental model，存为可置顶的反思条目。
- reflect 的产物同样先走 candidate，确认后才生效。
- 与 P1 的 dream 共用同一套整理流程，避免两套机制。

参考：Hindsight 的 retain / recall / reflect 三操作，world / experience / observation / opinion 四网络。

## P6：回执已有，补齐 feedback 标签（借鉴 ChatGPT / Claude Code）

> 纠正：初版写成“新增回执”是错的。clue 已有 `clue receipt` 和 `src/core/receipt.ts` 的 `buildReceiptData`，不是新功能。

建议改为补齐：

- 回执里加来源标签：`user` / `feedback` / `project` / `reference`，feedback（用户纠正过一次的）优先级最高，下次不能再犯。
- 每次写入的回执写清记了什么、为什么记、存在哪、什么 scope。
- 参考 ChatGPT 的 “Memory Updated” 即时反馈，但保持本地透明，不走云端。

## P7：导出已有，补齐导入 + 可复现的评测

> 纠正：初版写成“新增导出”是错的。clue 已有 `clue export / restore` 和 `src/core/export.ts`，不是新功能。

建议改为补齐：

- 导入 ChatGPT / Gemini / Muse 的记忆摘要，clue 成为个人记忆的中转站，而不只是 coding 工具的记忆。
- 加一个固定评测 harness：LoCoMo / LongMemEval 子集，固定记录召回率、每次检索 token 数、延迟，每次改完都能跑。厂商数字不可直接比较，自己的数字才可信。
- 性能数字（README 的 <50ms、毫秒级检索）要有独立基准测试和大规模会话数据下的结果，不能只靠单元测试样本。
- 敏感信息（护照、薪资、生日等）默认不进记忆，或单独标记 TTL；`recall.db` 是本地明文 SQLite，正则扫描不等于完整防泄漏，`recall.db` 不在 Git 备份里，丢了且 Harness 原文件也没了就无法恢复，这三点要在文档里写清楚。

## 非目标

- 不变成云端记忆服务，不强制向量库 / 图数据库。
- 不自动写记忆、不绕过人类确认、不破坏 Git 留痕和事务写入。
- 不改现有 `memories.jsonl` 的兼容性，旧数据无损迁移。
- 暂时不继续增加功能，先把现有能力做可靠。

## 验收标准

- P0 / P0b 先行，每个 P 都有独立开关，默认关闭或默认安全。
- 每个 P 都有测试：提炼不污染 active、过期不丢历史、混合检索可关闭、reflect 产物可 undo、隔离 fail-closed。
- 文档先行，代码后行，本提案通过评审后再分批实现。
