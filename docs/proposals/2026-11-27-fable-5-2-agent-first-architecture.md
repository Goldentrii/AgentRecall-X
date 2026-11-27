# Fable 5.2 — Agent-First 架构演进方案（2026-11-27）

> 依据：实读 `packages/mcp-server/src/http/*`、`packages/core/src/{storage,tools-logic}/*`、`docs/internal/*`、`.claude/plans/memory-test-2026-11-19.md`（下称 MT）。行号为当前工作树（core 3.5.3 + 3.5.4 分支代码）实读所得。**未验证**：线上 agentrecallx.com 的任何生产数据，本文所有行为数字均来自本地实验。

## 第 1 章 现状源码级解剖

### 1.0 先纠正三个前提
1. **"0/13" 是两个实验**。Loop 3 的 0/13 是 predict-the-correction 关键词预测器的 LOO 召回（`helpers/blind-spots.ts:62-65`；本地语义 2/13，MiniLM 1/13，见 `docs/internal/loop13-embedding-experiment.md:35-38`）。另一个 0/13 是 prompt hook 在真实问题上 0/13 会话注入（MT d3-facts）。两者都与 "identity-card 只能 CLI 写" 无关，是三个独立问题。
2. **仓库自己的结论与"抽象才是护城河"部分相悖**：五次独立确认"上限是 DATA density，不是算法，杠杆是 capture"（`ORCHESTRATOR-PROTOCOL.md:284`）。
3. **"存原始记忆不是问题"对 Hosted 不成立**：Hosted 关闭 ambient capture（`serve.ts:300`），没有 transcript，服务端只看得到 Agent 自愿写入的内容。没有证据流就没有可编译的东西，这是全文最重要的一条。
4. "Phantom Rules" 在仓库中无此术语，第 4 章给出可操作定义。

### 1.1 真正有效的部分（有测量支撑）
- **打印出来的 P0 规则改变行为**：26/26 vs 空库对照 0/5；13 轮、/compact、resume 后仍成立（MT:11, :238）。这是全系统唯一被证明的行为通道。
- **Owner gate**：Agent 只能提议不能激活（`check.ts:487-506`、`check.ts:300-302`），id 绑定内容 digest。
- **租户隔离**：`tenantRoot` 路径牢笼（`tenant-paths.ts:16-23`）+ strict mode（`types.ts:206-215`）+ 每请求新建 server（`serve.ts:299-301`）。
- **崩溃/并发安全**：2,826 次确认写入 0 丢失（MT:29）。
- **Identity card 作为指令通道**：跨项目新会话遵循 3/3；但写成"关于主人的事实"几乎无效（昵称 0/2，MT:55）。此点直接决定 Habits 的表述形式。

### 1.2 四大结构性断层

| # | 断层 | 代码位置 | 证据 | 后果 |
|---|---|---|---|---|
| 1 | **项目坍缩为 `main`** | `tenant-paths.ts:12`；`project.ts:176-177`（tenant 下 `detectProject` 直接返回 defaultProject）；`serve.ts:299` | 不给项目名的召回 0/27；`project:"all"` 被当字面 slug（MT:113） | 所有不传 slug 的 Agent 把多项目写进一个桶；传了 slug 的 Agent 又看不到 `main` 里的规则 |
| 2 | **Corrections 项目级隔离 + 审批盲区** | `session-start.ts:1040-1042` 只 `readCorrections(slug)` 且只取 P0 前 10；staged 只渲染计数（`session-start-render.ts:151-155`）；TTL 14 天（`pending.ts:70`） | 规则 A→B 项目 0/12 表面可达；P1 0/6 被遵循；第 11+ 条 0/11；本地 pending 文本在 0/24 CLI、0/20 MCP 调用中出现（MT:42-45） | 用户"纠正过一次"在另一项目等于没发生。Hosted 上 `/review` 仅 OAuth 可用，审批漏斗（提议→查看→通过、耗时）**没有任何统计**（`stats.ts` 只计数工具调用），"休克"是合理推断而非已测事实 |
| 3 | **Owner 画像无 Hosted 写入口，派生画像无预测力** | `identity-card.ts:1`（"the CLI is the only writer"）；Hosted CLI 的 `identity` 子命令是账号绑定（`cli.ts:259`），唯一入口是 tar 导入且需勾选规则框（`tar-import.ts:174-177`）；Blind Spots 存在项目内（`blind-spots-store.ts:22-24`），caveat 硬编码"0/13 predictive"（`recognition-builder.ts:127-128`） | 真实库无 identity card（MT:171） | 新 Hosted 用户的 Owner 段永远为空。更糟：空库提示让 Agent "save each with remember"（`session-start.ts:1512`），而 `remember` 走 `smartRemember`（`tools/remember.ts:25`）只产生笔记，不进 HARD RULES（MT:97，0/3）——**首次引导把用户规则导进了一个不显示的通道** |
| 4 | **无 Hook 时测量饥饿** | `sid: randomUUID()` 每请求一个（`serve.ts:299` → `session.ts:76-77`）；`heeded` 唯一路径要求当日有 `triggered`（`session-end.ts:480-490`）；transcript-audit 依赖本地 Claude transcript（`transcript-audit.ts:7-9`） | Agent 自发调用 `check()` 约 0/140（MT:240）；真实库 21 条规则 heeded/recurrence 全为 0（MT:174） | Hosted 上能产生的只有 `retrieved` 与基于自述摘要的弱信号。Learning Curve 目前无数据可画 |

**顺带发现的缺陷（代码阅读推断，未压测）**：`claimSessionStartOnce` / `setCachedSessionEnd`（`session.ts:303-308, 327-329`）以 `root::sid::project` 为键写入进程级 Set/Map，没有 `ownedFiles` 那样的 tenant 短路（对比 `session.ts:93-104`）。Hosted 下 sid 每请求随机，键永不复用也永不清除，长驻进程内存应单调增长，且幂等保护实际失效。

## 第 2 章 UID-First 统一认知握手协议

### 2.1 设计原则
- **不新增工具**。Automaticity Law（`docs/internal/PERF-CHECK-2026-06-12.md:27-32`）：拉取式工具 0 次自发调用。握手必须长在 `session_start` 的返回里。
- **候选第二载体（假设，待测）**：Hosted 每请求在 tenant scope 内建 server（`serve.ts:299-300` → `server.ts:11`），因此 MCP `initialize.instructions` 可以按 uid 定制，连 `session_start` 都不必调用。但 Tier B 的调用率至今未在真实主机测量（`docs/internal/HOST-TIERS.md:49-53`），且 instructions 是系统级上下文，放入存储文本等于提权——只允许放 owner 亲手批准的内容。先测再定。

### 2.2 存储：新增用户层（纯增量）
```
tenants/<uid>/
  identity-card.md            # 已有，owner 手写
  user/corrections/*.json     # 新：scope=user 的规则，复用 CorrectionRecord
  user/corrections/_pending/  # 新：同一 owner gate
  user/habits.json            # 新：见第 3 章
  projects/<slug>/...         # 不变
```

### 2.3 握手载荷
```ts
interface Handshake {
  owner?: { version: number; body: string };          // 已有
  rules: Array<{ id; scope: "user"|"project"; severity: "p0"|"p1"; rule: string }>;
  rules_more?: number;                                // 截断必须显式
  habits?: Array<{ do: string; evidence_count: number; status: "active" }>;
  portfolio: Array<{ slug; goal?: string; next?: string; blockers: number;
                     age_days: number; current: boolean }>;
  project: { slug: string; routed_by: "explicit"|"context"|"credential"|"recency"|"none";
             state?: StateCard };
  pending_review?: { count: number; url?: string };
  session_ref: string;                                // 第 4 章
}
```
要点：`rules` 合并 user + 当前项目；P1 以标注块显示而非隐藏；habits 一律写成祈使句。

### 2.4 无 cwd 时的项目吸附路由
按证据强度依次尝试，命中即停，并把 `routed_by` 回显给 Agent：
1. 显式 `project`。
2. `session_start.context`（参数已存在，`tools/session-start.ts:103`）与各项目 slug、state card 的 goal/next 做词重叠；仅当第一名明显领先时采用。
3. 该 credential 上次使用的项目（`activity.ts` 已按 credential 记账，加一个 `last_project` 字段）。
4. 全租户最近会话（`recency-index.ts`，已是跨项目账本）。
5. 都不成立：`routed_by:"none"`，只返回 owner + user 规则 + portfolio，**不猜**；此时写入走已有的 `_unclaimed` 暂存（`paths.ts:43`），不落 `main`。

`main` 保留为普通项目，旧数据不迁移。风险：第 2、3 步可能吸附错项目，所以读取可以吸附，**写入只在 1 或高置信 2 时落项目**。

### 2.5 Token 预算（估算，需用 `bench:injection` 实测）
现状实测：cards 模式中位 87-93 tokens；带 3 行 identity card 为 390-610（MT:33, :162）；总上限 16,384 字节（`session-start-render.ts:18`）。

| 段 | 上限依据 | 典型估算 |
|---|---|---|
| Owner | 1,600 字符（`identity-card.ts:9`） | ~400 tok |
| Rules（user + project 全部 P0） | 每条 ≤300（`corrections.ts:835`） | 20 条 ≈ 750 tok |
| Habits | ≤8 条 × 120 字符 | ~240 tok |
| Portfolio | ≤6 项目 × 1 行 | ~200 tok |
| 当前项目 state | 2,400 字符（`state-card.ts:9`） | ~150-600 tok |
| **合计** | | **约 1.7k-2.2k tok** |

估算按仓库自用的 chars/4（`session-start.ts:185`）；中文约 1 字 1 token（`session-start.ts:218-220`），中文用户应按上表 2-3 倍预留。裁剪顺序沿用现有 rank 机制：先丢 portfolio 尾部和 habits，规则永不静默丢弃。


## 第 3 章 Hosted Epistemic Compiler 与 Habit Induction

### 3.1 先解决"编译什么"
Hosted 服务端今天能看到的只有四类输入：
1. **工具参数**：`session_start.context`、`check` 的 goal / action_description / human_correction、`remember` 内容、`session_end` 的 summary / state / insights。
2. **Owner 的审批动作**：`/review` 上的 approve / reject（`review.ts:94-116`）。这是唯一的**人工标注**信号，目前只写一行日志。
3. **元数据**：哪个 credential、哪个客户端、什么时间、调了哪个工具（`activity.ts:32-40`）。
4. **Owner 主动上传**：`/connect/import`（已有）。

其中 1 是被测 Agent 的自述。仓库自己的设计法则是"被测 Agent 的摘要永远不是证据"（`transcript-audit.ts:8-9`）。所以编译器的输出只能是**候选**，不能是事实。

### 3.2 三种编译模式

| 模式 | 做法 | 现有基础 | 代价 |
|---|---|---|---|
| **C 确定性** | 无 LLM：计数、聚类、阈值晋升 | `safety-consolidation.ts`、`dream-admission.ts`（admit-then-vote，≥3 次确认晋升，`:21-37`）、`deriveBlindSpots` | 只能发现词面重复 |
| **A Agent 即编译器** | 服务端备好素材包，由已连接的 Agent 在自己的回合里综合，结果以提议形式写回 | `session-end-reflect.ts:10-19`（"core never calls an LLM"）、`prompts/consolidation-prompt.ts` | 花用户的 token；依从率未知，需测 |
| **B 运营方 LLM** | 服务端异步调用模型 | 无 | 与 `PRIVACY.md:43`（处理方仅 AWS）及 `vector/embedding.ts:45`（拒绝用运营方 key 处理租户文本）冲突；需改隐私政策、签 DPA、承担成本 |

**建议**：默认 C + A；B 只作为显式 opt-in 的付费层，且在隐私政策更新之后。模式 A 不能做成拉取工具（会 0 调用），应挂在 `session_end` 的**返回值**里："有 2 组待归纳的素材，请用 check 提交提议"。

### 3.3 Habit 记录
```ts
interface Habit {
  id: string;
  do: string;                      // 一句祈使句，≤120 字符
  scope: "user" | { project: string };
  cites: string[];                 // ≥2 个真实记录 id，不可为空
  observed_days: number;           // 不同 (日, 项目) 对的个数
  sources: Array<"review_decision"|"correction_cluster"|"state_pattern"|"agent_proposal">;
  status: "candidate" | "proposed" | "active" | "retired";
}
```
设计依据：
- **必须祈使句**：事实式描述不改变行为（MT:55）。
- **`cites` 非空**沿用 Mirror 的反捏造不变量（`mirror-builder.ts:16-18`）。
- **观测单位**沿用 `dream-admission.ts:42-44`：同日同项目重复只算一次，防止一次会话刷出"习惯"。

### 3.4 确定性归纳信号（模式 C 可立即实现）
- 同一规则身份（`distillRuleIdentity`）在 ≥2 个项目被 owner 批准 → 提议升为 `scope:"user"`。
- Owner 连续 reject 同类提议 → 生成负向习惯候选（"不要再提议 X"）。
- 多个项目 state card 反复出现相同 blocker / pointer 模式 → 候选。
- **兄弟规则展开**：规则只在字面范围生效，兄弟场景 0/6，即使写了原因（MT:245）。Agent 不会替你泛化，所以由编译器显式生成兄弟规则候选，交 owner 批准。这是"抽象"最具体、最可测的落点。

### 3.5 防幻觉
1. 任何 habit 进入 `active` 都必须经过 owner（同 `confirmPendingCorrection`）。
2. `candidate` 永不渲染给 Agent。
3. 画像类陈述保留低置信 caveat，直到 `scripts/eval/predict-loo.mjs` 显示有预测力；目前是 0-2/13。
4. 每次归纳运行写 yield 记录（复用 `dream-yield.ts`），避免重演"22 个零产出夜晚被报绿"（`dream-admission.ts:18-19`）。

### 3.6 防 Prompt Injection 提权
- **威胁**：持 token 者（或被注入的 Agent）经 `session_end` 写入伪装成惯例的文本。已证实 fence 只是建议性的：state card 里的纯文本惯例被遵循 3/3（MT:139）；`docs/hosted-server.md:276` 也承认 state card 不在 gate 之内。
- **对策**：
  1. 编译器产物只进 `_pending`，复用 `cleanProposalText` 与 200/600 字符上限（`check.ts:213, :237`）。
  2. 模式 A 的 Agent 读到的是不可信文本，因此其产出等同普通 Agent 提议，无任何特权；`authored_by`（`pending.ts:108`）记录是谁提的，审批页显示来源。
  3. 每 credential 每日提议数设上限，防止用数量淹没 owner。
  4. `initialize.instructions` 载体只放 owner 批准的文本。
  5. 新增一条：state card 字段出现 never/always/必须 等规则语气时，在渲染时标注"未经 owner 确认的状态文本"。此项效果未知，需行为实验。

## 第 4 章 无 Hook 的 Learning Curve 闭环引擎

### 4.1 先补会话身份
没有稳定 sid，任何"第 N 次会话"都无从谈起。方案：服务端派生 `sid = hash(credential, project, window_start)`，同一 credential 空闲超过 30 分钟开新窗口；窗口状态放在已有的 `ActivityStore`。`session_start` 返回 `session_ref`，`session_end` 可选回传以区分同一 credential 的并行会话。同时修掉 1.2 的 Map 增长问题。已知局限：两个窗口共用一个 OAuth grant 且都不回传时会被合并。

### 4.2 远程可得的证据分层

| 层 | 信号 | 可信度 | 现状 |
|---|---|---|---|
| E1 | `retrieved`（规则被注入） | 事实 | 已有（`session-start.ts:1072-1094`） |
| E2 | `triggered`（`check` 带 action_description 命中） | 强，但稀少 | 已有，约 0/140 |
| **E3** | **重复纠正**：新提议的规则身份命中一条已激活且已注入过的规则 | **强，人源** | 未利用：pending 只累加 `seen_count`（`pending.ts:34-39`），从不记为 `recurred` |
| E4 | Owner approve / reject | 强，人源 | 只写日志 |
| E5 | `session_end` 自述 | 弱，仅入 LOOSE 层（`heed-tiers.ts:146-153`） | 已有 |
| E6 | 注入后 N 个会话无重复纠正 | 删失数据，**不是 heeded** | 未利用 |

C3 的原则不能退：没有证据不等于遵守（`docs/proposals/c3-heed-instrumentation-design.md:38-44`）。所以无 Hook 模式下**诚实可测的不是 heed rate，而是 re-correction rate**。

### 4.3 Learning Curve 的定义
对每个 uid，按会话序号 n 分桶：
- **R(n) 重犯率** = 桶内 E3 事件数 ÷ 桶内"至少注入过一条规则"的会话数。
- **N(n) 新规则到达率** = 桶内 owner 新批准的规则数 ÷ 会话数。
- **收敛** = R(n) 下降且 N(n) 下降。只有 N 下降而 R 不降，说明用户放弃纠正了，不是学会了。
- 每个点带 Wilson 区间；样本不足不画线（C3 基线 n=32 时区间宽 39 个点，`c3-heed-instrumentation-design.md:18`）。
- 因果证明用已有的 A/B 臂（`ab-experiment.ts`，OFF 臂不注入规则），否则曲线下降可能只是模型升级。

"第 50 次比第 1 次好"在这个定义下可证伪。

### 4.4 Phantom Rule：定义与处置
**定义**：处于 active，但没有证据表明它到达过 Agent 或改变过行为。五种可从现有字段判定的子类：

| 子类 | 判定 | 依据 |
|---|---|---|
| 未送达 | P1，或 P0 排名 >10 | `session-start.ts:1042` |
| 被截断 | 3.5.4 前存储的 100 字符规则 | MT:76-82（3.5.4 已用 `fullRuleOf` 缓解） |
| 无声 | `retrieved_count` 高，E2/E3/E4 全为 0 | KPI 字段 |
| 失效 | 注入后仍出现 E3 | 措辞或范围有问题 |
| 陈旧 / 幽灵 | `isStaleCorrection`；retract 后残留的"follow strictly"行 | MT:251 |

**处置**：**不自动重写**。"失效"类由编译器生成重写提议（拆成单一行为、补范围、改为祈使），owner 批准后用 `superseded_by`（`corrections.ts:129`）替换，旧记录留档。"无声"类只提示 owner 复核，不降级——现有按不可靠计数器自动降级的做法已被证实会把真规则挤出前 10（MT:256）。

### 4.5 给用户看什么（`/connect`）
- 一条重犯率曲线 + 区间，样本不足时显示"还需 N 次会话"。
- 规则三栏：守住了（注入多次、零重犯）/ 仍在重犯 / 从未送达。
- 按 Agent 拆分（credential 维度已有），回答"哪个 Agent 不听话"。
- 一律显示范围而非单一百分比（`heed-tiers.ts:15-21` 的教训：单一数字曾有 75.8% 来自无证据的默认记分）。


## 第 5 章 最小破坏性分步落地路线图（v3.6 → v4.0）

### 5.0 前置条件
- 3.5.4 MUST（规则整条存储与显示）先发布；3.5.5 的逐轮 capture 不阻塞 Hosted 路线，因为 Hosted 本来就没有 hook。
- 每个 PR 沿用仓库既有纪律：先写能得出否定结果的测量，再实现；实现者与复核者不同（`ORCHESTRATOR-PROTOCOL.md:225-229`）。
- 工作量未估算：我没有足够依据给出可信的人天数字。

### 5.1 v3.6 — UID 层读路径（让握手成立）

| PR | 内容 | 改动文件 | 验收 |
|---|---|---|---|
| **1 Hosted 卫生** | 幂等 Map 加 tenant 短路；空库提示改为"用 check 的结构化 human_correction 提议规则" | `core/src/storage/session.ts:303-329`、`core/src/tools-logic/session-start.ts:1512` | 1 万次请求后堆不增长；新用户首条规则进入 `_pending` |
| **2 User 级规则** | `user/corrections/` 读写；`session_start` 合并 user + project；`human_correction.scope` | `storage/paths.ts`（新增 `userSubPath`）、`storage/corrections.ts`（读函数加 scope）、`storage/pending.ts`、`tools-logic/check.ts`、`tools-logic/session-start.ts:1040`、`mcp-server/src/tools/check.ts`、`http/review.ts:64-85`、`http/tar-import.ts`、`http/export-tar.ts` | 在项目 A 批准的 user 规则出现在项目 B 的握手里（现状 0/12） |
| **3 Owner 卡网页编辑** | `/connect` 增加表单，owner 会话内调用 `writeIdentityCard` | `http/site-pages.ts`、`http/oauth-app.ts`（路由）、复用 `http/web-session.ts` 的 CSRF | 带 `Authorization` 头的请求得 403；保存后下一次 `session_start` 可见 |
| **4 Portfolio + 路由** | 新段落与 2.4 的吸附路由；`routed_by` 回显 | 新增 `tools-logic/portfolio.ts`；`storage/project.ts:173-177`；`tools-logic/session-start-render.ts`（新 section + rank）；`http/tenant-paths.ts`；`http/activity.ts`（`last_project`） | 不带 slug 的召回从 0/27 起有可测提升；错吸附率单独统计 |
| **5 全量 P0 + P1 标注块** | 即 3.5.4-scope 中的 RW-4 / RW-5 | `session-start.ts:1042`、`session-start-render.ts:125-135` | 第 11+ 条规则被遵循率（现状 0/11） |

### 5.2 v3.7 — 测量地基

| PR | 内容 | 改动文件 |
|---|---|---|
| **6 派生会话 id** | `sid` 由 credential + 项目 + 空闲窗口派生；返回 `session_ref` | `http/serve.ts:299`、`http/activity.ts`、`core/src/types.ts`（TenantContext 注释）、两个工具的 schema |
| **7 重复纠正 → recurred** | 提议命中已激活规则身份时写 `recurred`，evidence 前缀 `owner-recorrection:`，并在 `heed-tiers.ts` 归入 ADJUDICATED | `storage/pending.ts`、`tools-logic/check.ts`、`storage/corrections.ts:1787`（新前缀门）、`storage/heed-tiers.ts` |
| **8 审批漏斗计数** | 提议数、查看数、通过/拒绝数、中位等待时长；只存计数 | `http/stats.ts`、`http/review.ts` |
| **9 Tier-B 调用率评测** | 真实 Codex / Cursor / claude.ai 上 `session_start`、`session_end` 的调用率 | 新增 `scripts/eval/hosted-callrate.mjs`；结果回填 `docs/internal/HOST-TIERS.md` |

PR 9 的结果决定 v4.0 是否启用 `initialize.instructions` 载体，应最早启动。

### 5.3 v3.8 — 编译器（模式 C，再模式 A）

| PR | 内容 | 改动文件 |
|---|---|---|
| **10 Habits 存储与确定性归纳** | 3.3 的结构 + 3.4 的信号；产物进 `_pending` | 新增 `storage/habits.ts`、`tools-logic/habit-induction.ts`；`http/review.ts` + `review-pages.ts`（Habits 页签）；`session-start-render.ts` |
| **11 `session_end` 带内归纳请求** | 返回值附素材包与提交说明；记录依从率 | `tools-logic/session-end.ts`、`tools-logic/session-end-reflect.ts`、`mcp-server/src/tools/session-end.ts` |

PR 11 发布门槛：依从率与提议通过率达到事先写定的阈值，否则不默认开启。

### 5.4 v3.9 — 曲线与 Phantom Rule
- **12 Learning Curve**：R(n)、N(n)、Wilson 区间。新增 `tools-logic/learning-curve.ts`；`/connect` 页面渲染（`http/site-pages.ts`，纯 SVG，守住现有 CSP）。
- **13 Phantom Rule 报告与重写提议**：新增 `tools-logic/phantom-rules.ts`；复用 `retier.ts` 的判定但不触发自动降级。

### 5.5 v4.0 — 需要创始人拍板的三件事
- **14** 按 uid 定制的 `instructions` 握手（取决于 PR 9）。
- **15** 模式 B 运营方 LLM（取决于隐私政策与定价）。
- **16** `correction` 记录类型作为公开交换格式（`docs/proposals/2026-07-06-x-is-cross-agent-correction-record-type.md`），把 4.3 的 R(n) 对齐其中的 RMR。

### 5.6 数据兼容性
- **全部为增量**：`user/` 是新目录；`scope`、`session_ref`、`last_project`、`habits` 均为可选字段，旧记录读取时走默认值，与 `applyCorrectionDefaults` 的既有做法一致。
- **`main` 不迁移、不改名**；`HOSTED_DEFAULT_PROJECT` 保留为路由第 5 步之前的兼容别名。
- **本地 stdio 行为不变**：路由改动只在 `getTenantContext()` 分支内（`project.ts:176`）；user 级规则在本地为 opt-in。
- **导入/导出**：`user/**` 加入 `tar-import.ts` 白名单，且归入"always-follow 规则需勾选"一类；导出同步加入。注意现有导出会漏文件（818/3,120，MT:275），应在 PR 2 之前修复，否则新层也会被漏掉。
- **回滚**：删除 `user/` 目录即回到现状，无格式升级。

### 5.7 安全边界（逐条对应现有机制）
1. **租户隔离不变**：新路径全部经 `tenantRoot` 与 `assertInsideRoot`；需补一条双租户测试覆盖 `user/`（参照 `hosted-server.test.mjs`）。
2. **Owner gate 不放宽**：user 级规则、habits、重写提议全部走 `stagePendingCorrection` → `confirmPendingCorrection`；后者在 Agent 通道内拒绝执行（`check.ts:300-302`）。user 级规则影响面是全部项目，审批页必须醒目标注范围。
3. **无新特权身份**：编译器不持有 `asOwner`；`asOwner` 调用点仍只有 CLI 与 owner 浏览器会话（`tenant-paths.ts:36-43`）。
4. **Owner 卡编辑**沿用 `/review` 的防护：拒绝 `Authorization` 头、CSRF、同源检查。残余风险与现状相同：能操控用户已登录浏览器的程序可以批准（`docs/hosted-server.md:283`）。
5. **路由不引入跨项目写**：低置信时写入 `_unclaimed`。
6. **未解决的风险**：state card 仍是未设防的 Agent 写入面；3.6 第 5 条只是标注，不是防线。握手载荷越大，被污染文本的影响面越大。

### 5.8 明确不做
- 不为画像引入 embedding 重写（已五次否证）。
- 不在有 E3/E4 数据之前对外宣传"学习曲线"数字。
- 不新增默认工具。
