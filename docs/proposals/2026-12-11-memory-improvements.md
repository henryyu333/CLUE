# clue 记忆改进提案（2026-12-11，修订版）

> 状态：提案，未实现。只加文档，不改代码，供本地 Agent 评审。
> 给评审者的说明：这是一份讨论稿，不是实施指令。请独立核查代码，质疑每一项建议，不要直接按推荐修复或合并。下面的“分析过程”就是这份提案是怎么来的，哪里是推测、哪里是核查过的、哪里还不确定。
> 修订说明：初版把新功能排在前面，顺序错了。经代码核查后修订：先修安全边界和兼容性，再谈新功能。另纠正两处：P6 回执、P7 导出已有实现，不是新功能。

## 背景

clue v0.10 已有：`memories.jsonl`（preference / decision / pitfall）、`briefs.json`、FTS5 全文检索的 `recall.db`、置顶硬预算、事务写入与逻辑撤回、项目隐私围栏、人类独占置顶锁。

对比了以下系统后整理：Magpie（yetone/magpie）、Hermes Agent + Hindsight、ChatGPT 记忆、Claude Code 记忆、Muse。

## 分析过程：这份提案是怎么来的

### 1. 最初的对比：没通读代码，主观排名不可当结论

一开始的对比只读了 README、目录结构和外部系统文档，没有逐行审 clue 代码。给出的排名（例如 Magpie、Hermes+Hindsight、Muse、CLUE 的分数）是主观判断，没有统一基准，换个标准就会变，只能当方向参考。

这个阶段得出的方向是对的，但细节不可信：哪些功能已有、哪些是新功能、优先级怎么排，都没经过代码验证。

### 2. 外部评价：GPT 的评价，不是用户的结论

之后收到一份 GPT 对 CLUE 的评价（注意：这是 GPT 的结论，不是用户的结论）。它给的分数是公开标准 5.5/10、自用潜力 7/10，核心判断是：设计思路好于一般个人记忆项目，但还不能称为可靠的跨 Harness 记忆基础设施；最大问题不是功能不够，而是安全边界和兼容性承诺还没被证明。

它指出的问题包括：项目隔离 Fail-open、memory_show 无检查、七个 Harness 兼容性承诺过大、FTS 无语义检索、秘密过滤只是正则、recall.db 明文且无 Git 备份、性能数字无独立基准、README 没写 PATH 安装。

### 3. 代码核查：逐项对照，查实了大部分，也纠正了一处

针对上面那份评价，逐项对照了代码（main 分支，v0.10.0，HEAD 99fc6c7）：

查实了的：

- Fail-open：`project.ts` 在 home 或工作区根目录返回 `projectKey: null`；`store.ts` 的 `recallSessions` 只有 projKey 非空才加 `s.project IN (?, 'global')`，null 时不加过滤。
- memory_show 无检查：`showSessionWindow` 没有 project 参数，`server.ts` 的 `memory_show` 只按 sessionId 查。
- Hermes 只装 Skill 文件：`install.ts:258`，config.yaml 和 Hook 要手动改。
- Codex 不校验已有配置：`mergeCodexTomlMcp` 只要已有 `[mcp_servers.clue]` 就直接返回。
- 无 Adapter 测试、无 GitHub Actions，只有 core / mcp / recall 三组测试。
- 无语义检索，只有 FTS5 trigram + 中文 bigram；单条消息截断 8000 字符。
- README 写 clone 后直接 `clue install --all`，没写 PATH 安装步骤。

纠正了一处：

- GPT 说 recall.db 被 .gitignore 排除，位置不精确。仓库根目录的 .gitignore 里没有，是 `~/.clue` 下生成的 gitignore（`config.ts:100`）排除了 recall.db。结论相同（memories.jsonl 有 Git 历史，recall.db 没有），但位置要说准。

### 4. 初版 PR 的错误：优先级反了，两条撞了已有功能

初版 PR 的问题是在这一步才发现的：

- 优先级反了：先写了 reflect、混合检索等新功能，没把修隔离放最前面。
- P6 写成“新增回执”，实际 clue 已有 `clue receipt` 和 `src/core/receipt.ts` 的 `buildReceiptData`。
- P7 写成“新增导出”，实际 clue 已有 `clue export / restore` 和 `src/core/export.ts`。

所以修订版把 P0 / P0b 放最前面，P6 / P7 改成“已有功能补齐”。

### 5. Hermes + Hindsight 为什么值得借鉴：分析过程

Hermes 自带记忆很小（`MEMORY.md` 约 2200 字符，会话开始就冻结），所以它用 `MemoryProvider` 接口挂外部记忆，Hindsight 是其中效果较好的一个。

Hindsight 好在三点：四张网（world / experience / observation / opinion）分开存；retain / recall / reflect 三个动作，其中 reflect 能跨会话合成观察和心智模型；TEMPR 四路检索（语义 + BM25 + 实体图 + 时间）再重排、按 token 预算裁剪。

但它的数字要打折：LongMemEval 91.4%（Gemini-3）、LoCoMo 89.61% 都是论文 / 厂商自报，模型依赖强，不能直接横向比较。它的代价是 Postgres + pgvector 重栈、LLM 抽事实的成本、reflect 合成错的风险。clue 借鉴时只取 reflect、时间有效期、可选混合检索这三点，不要照搬重栈。

## 未决问题：需要评审者自己判断的

以下问题这份提案没有定论，请评审者核查后决定，不要直接照抄：

- Fail-closed 的具体 UX：无法识别项目时，是直接拒绝、只给 global、还是提示授权？哪种对日常使用影响最小？
- Hermes 自动写 config.yaml 的风险：自动改用户配置文件，备份和回滚怎么做才安全？还是只明确手动边界就够了？
- Codex 修复错误配置时：怎么判断“错误”，备份后修复的边界在哪？
- P4 混合检索是否值得：增加语义层会不会违背 clue 轻量、零向量库的卖点？可选依赖的维护成本谁来承担？
- P5 reflect 合成错的风险：产物走 candidate 确认够不够？有没有更严格的校验？
- 性能数字要什么规模的基准才算可信：多少会话、多大数据库、多进程并发，才算证明了 <50ms / 毫秒级检索？
- P3 kind 扩到 7 类：是真的需要，还是只加标签就够了？会不会让记忆模型变复杂？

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
