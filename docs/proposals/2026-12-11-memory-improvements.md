# clue 记忆改进提案（2026-12-11）

> 状态：提案，未实现。只加文档，不改代码，供本地 Agent 评审。
> 目标：保留 clue 现有的本地优先、零向量库、零后台、低记忆税，在此基础上补上提炼、时间、语义和整理四块短板。

## 背景

clue v0.10 已有：`memories.jsonl`（preference / decision / pitfall）、`briefs.json`、FTS5 全文检索的 `recall.db`、置顶硬预算、事务写入与逻辑撤回、项目隐私围栏、人类独占置顶锁。

对比了以下系统后，认为值得借鉴：Magpie（yetone/magpie）、Hermes Agent + Hindsight、ChatGPT 记忆、Claude Code 记忆、Muse（uu）。

## P1：提炼进 candidate，dream 真正做整理（借鉴 Magpie）

现状：`clue dream` 只输出体检结果（置顶超额、重复、冷条目、未复盘对话），不做合并。

建议：

- 新增提炼：扫已结束的会话，抽出偏好、规则、项目事实，先存为 `candidate`，放在待审核列表里，未经确认不进入 active，不注入上下文。
- dream 从体检升级为整理：去重、合并、归档，30 天无人确认的 candidate 收起来，整理结果可 undo。
- 保持原则：自动提炼可以提议，不能直接写；置顶仍只能人改。

参考：Magpie 的 `memdistill` + 每日 3 点 dream tidy。

## P2：给记忆加时间有效期和 superseded（借鉴 Hindsight / Zep）

现状：preference 一旦写入就一直有效，旧偏好不会自动过期。

建议：

- 每条记忆加 `valid_from` / `invalid_at`（可选），旧的不删除，标为 `superseded`，并记录被哪条取代。
- 发生时间（事实何时为真）和提及时间（何时学到）分开记，检索时可按时间衰减。
- 冲突时保留新值，旧值留痕可查。

参考：Hindsight 的 occurrence / mention 双时间戳，Zep / Graphiti 的事实有效期窗口。

## P3：kind 从 3 类扩到 7 类（借鉴 Magpie）

现状：只有 preference / decision / pitfall。

建议（向后兼容，旧的 3 类继续有效）：

- `profile`、`preference`、`rule`、`reference`、`fact`、`procedure`、`episode`
- kind 决定默认 scope 和在 digest 里的位置，不只是标签。
- 暂不强制拆文件：先在 `memories.jsonl` 里加字段，文件拆分以后再评估。

## P4：可选的混合检索 + recall 预算（借鉴 Hindsight TEMPR）

现状：只有 FTS5 全文检索，换个说法就搜不到。

建议：

- 默认保持零向量、零成本的 FTS，不破坏现有卖点。
- 可选开启混合检索：语义 + 关键词 BM25 + 图关系 + 时间，四路并行再重排，按 token 预算裁剪。
- 加 `recall_budget`（low / mid / high），让调用方按上下文窗口调 token 用量。
- 不做强制向量库，语义层做成可选依赖。

参考：Hindsight 的 TEMPR 四策略检索 + token 预算裁剪；LongMemEval 91.4%（Gemini-3）、LoCoMo 89.61% 均为论文 / 厂商自报数字，仅作参考，不作承诺。

## P5：加 reflect，合成观察和心智模型（借鉴 Hindsight）

现状：只有存和取，没有跨会话合成。

建议：

- 新增 reflect：定期把相关的 world / experience 事实合成 entity 观察摘要，把反复出现的做法合成 mental model，存为可置顶的反思条目。
- reflect 的产物同样先走 candidate，确认后才生效。
- 与 P1 的 dream 共用同一套整理流程，避免两套机制。

参考：Hindsight 的 retain / recall / reflect 三操作，world / experience / observation / opinion 四网络。

## P6：写入回执 + feedback 标签（借鉴 ChatGPT / Claude Code）

现状：写入是静默的，错了要事后才发现。

建议：

- 每次写入返回回执：记了什么、为什么记、存在哪、什么 scope。
- 自动提炼的条目标签来源：`user` / `feedback` / `project` / `reference`，feedback（用户纠正过一次的）优先级最高，下次不能再犯。
- 参考 ChatGPT 的 “Memory Updated” 即时反馈，但保持本地透明，不走云端。

## P7：导出 / 导入 + 可复现的评测

建议：

- 导出到标准 Markdown，导入 ChatGPT / Gemini / Muse 的记忆摘要，clue 成为个人记忆的中转站，而不只是 coding 工具的记忆。
- 加一个固定评测 harness：LoCoMo / LongMemEval 子集，固定记录召回率、每次检索 token 数、延迟，每次改完都能跑。厂商数字不可直接比较，自己的数字才可信。
- 敏感信息（护照、薪资、生日等）默认不进记忆，或单独标记 TTL。

## 非目标

- 不变成云端记忆服务，不强制向量库，不强制图数据库。
- 不自动写记忆、不绕过人类确认、不破坏 Git 留痕和事务写入。
- 不改现有 `memories.jsonl` 的兼容性，旧数据无损迁移。

## 验收标准

- 每个 P 都有独立开关，默认关闭或默认安全。
- 每个 P 都有测试：提炼不污染 active、过期不丢历史、混合检索可关闭、reflect 产物可 undo。
- 文档先行，代码后行，本提案通过评审后再分批实现。
