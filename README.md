# dsh-codegraph

让 DSH 会话直接使用 [CodeGraph](https://github.com/colbymchenry/codegraph)
（`@colbymchenry/codegraph`）的预索引代码知识图谱能力。

这是一个**可一键安装的 DSH 插件**（bundle）：它把 `codegraph` CLI 包装成
**模型可见的原生工具**，模型在分析代码时无需 grep/读大量文件，直接按符号、
按区域、按调用链查询索引，并能自举并维护索引（`init`/`index`/`sync`）。

> **工具面（surface）**：借鉴上游项目「`codegraph_explore` 是唯一稳定赢得模型调用的工具」
> 的实测结论（其官方 MCP server 默认只暴露 explore），本插件**默认只注册 4 个核心工具**
> （`codegraph_status` / `codegraph_init` / `codegraph_sync` / `codegraph_explore`），
> 保持模型工具列表精简、引导集中。需要全部 13 个工具时，在组合层配置
> `surface: 'full'`（见下文「配置」）。

## 提供的工具

| 工具 | 对应 CLI | 用途 |
|---|---|---|
| `codegraph_status` | `status --json` | 索引状态（是否已初始化、版本、文件/节点/边数、待同步变更、建议重建等） |
| `codegraph_init` | `init` | 初始化项目并建立初始索引（`.codegraph/`） |
| `codegraph_index` | `index` | 全量（重）索引；`status` 建议 reindex 时用 |
| `codegraph_sync` | `sync` | 增量同步索引（改代码后调用，让查询反映新代码） |
| `codegraph_uninit` | `uninit -f` | 显式指定项目路径并确认后删除索引 |
| `codegraph_query` | `query --json` | 按名称/子串搜索符号，返回结构化 JSON |
| `codegraph_node` | `node` | 单个符号源码 + 调用/被调用轨迹，或带行号读文件 + 依赖 |
| `codegraph_explore` | `explore` | 自然语言探索一块代码区域，直接返回相关文件源码与调用路径 |
| `codegraph_files` | `files --json` | 索引内的项目文件结构 |
| `codegraph_callers` | `callers --json` | 谁调用了某个符号 |
| `codegraph_callees` | `callees --json` | 某个符号调用了什么 |
| `codegraph_impact` | `impact --json` | 改动某个符号会波及哪些代码（重构/改名前用） |
| `codegraph_affected` | `affected --json` | 改动若干源文件后应运行哪些测试文件 |

工具名与 CodeGraph 官方 MCP 工具同名，模型的使用心智与官方文档一致。

## 前置要求

1. 已安装 [DSH](https://github.com/deepseek-ai/deepseek-harness)。插件 **1.7.0** 保留
   `0.1.x`、`0.2.x` 和 `0.3.x` 支持，并支持从 **`0.4.0-rc.1`** 起的 `0.4.x`。
   `engines.dsh` 为 `>=0.0.1-rc.1 <0.4.0-0 || ^0.4.0-rc.1`。旧插件 1.3.0 会被
   DSH 0.4 拒绝加载（`incompatible-version`），请更新插件，不需要设置版本豁免。

   插件仅操作本地项目。它优先使用 `subprocess`，没有该服务时使用
   `shell.execute(spec)` 返回的执行句柄获取结果，旧版仍可使用 `shell.run(spec)`。

2. 已安装 `codegraph` CLI 且其可执行文件在 `PATH` 上（插件在运行时按名字 `codegraph`
   解析可执行文件）：

   ```bash
   npm i -g @colbymchenry/codegraph     # 或按官方 install.sh / npm thin shim 安装
   codegraph --version                  # 确认可用（≥ 1.0）
   ```

## 一键安装

**安装本地源码**：在项目根目录按下方「测试」安装与宿主匹配的依赖，然后在 DSH
的「插件 → 添加插件」中选择本项目根目录。已有同名 npm 版时先移除旧版，再添加本地目录。
本项目直接加载 JavaScript，无需构建。修改工作区源码不会更新已安装的 npm 副本。

在 DSH 应用的 web profile 中安装（一条命令，无需手动改任何配置文件）：

```bash
dsh plugin --profile web add github:jiangzhenguo/dsh-codegraph
```

做了什么：

- `dsh plugin` 会在 profile 目录里跑 `pnpm add github:jiangzhenguo/dsh-codegraph`；
- 因为本包的 `package.json` 声明了 `dsh.bundle.patch`，DSH 的 plugin 管理器会把它自动
  加入 profile 的 `dsh.profile.bundles` 层栈（`cordis.patch.yml` 里那一条 `insert` 就是它的
  组合层，不需要你手动加）；
- 重启 DSH 应用后，任意会话里模型即可看到 `codegraph_*` 工具（默认 core 面 4 个）。

> 其他 profile：把 `--profile web` 换成 `--profile tui` 等即可。

### 从 npm 安装

本包已发布到 npm（[`@jiangzhenguo/dsh-codegraph`](https://www.npmjs.com/package/@jiangzhenguo/dsh-codegraph)，
无 scope 的 `dsh-codegraph` 名字已被他人占用），用包名替换 `github:` 源即可：

```bash
dsh plugin --profile web add @jiangzhenguo/dsh-codegraph
```

### 卸载

```bash
# 从 npm 安装的
dsh plugin --profile web remove @jiangzhenguo/dsh-codegraph

# 从 GitHub 安装的
dsh plugin --profile web remove dsh-codegraph
```

## 一装上就会优先调用 codegraph 搜代码

插件不只是一个「把工具放出来」的包，它还会**在系统提示词里注入一条高优先级指引**
（`tool:codegraph`，`order: 98`），让模型在搜索/探索代码时**优先用 `codegraph_*` 而不是
grep / glob / read**：

- 指引的顺序值 **98** 早于 DSH 内置文件工具（0.4.0-rc.1 中 `read`=1100、
  `glob`=1400、`grep`=1500）。
- 指引措辞采用上游官方 MCP server instructions 的同款策略（软性 "Prefer" 会被模型忽略，
  实测会退回 grep/bash 反射路径）：**命令式**（MUST use `codegraph_explore` INSTEAD of
  grep/glob/read）+ **反模式清单**（不要先 grep「找文件」、不要用 grep 复核 codegraph
  结果——它来自完整 AST 解析）+ **未索引项目的硬停止规则**（不自行初始化时，本会话
  不再调用 codegraph 工具，索引与否是用户的决定）。
- 指引只点名 core surface 的工具：`codegraph_status` 检查状态 → 未初始化时先征求用户是否
  创建索引 → 用 `codegraph_explore` 获取相关源码与调用链；明确目标仓库后再初始化、同步。

也就是说：**装上即生效，无需每个会话单独配置**——其他会话也一样会优先走 codegraph
来完成代码搜索。

## 结构化 prompt 自动前置注入（frontload）

**从 1.5.0 起默认关闭自动查询**。默认仍注册 Core 工具并提供检索指引。要在用户提问时预取源码，
请在组合层显式设置 `frontload: true`。已有的显式配置继续生效。

- 插件只处理 `agent/inbox/inserted` 中进入 next-turn 的真实用户输入。
- “谁调用了这个函数？”、“who calls …”等明确的调用、重构问题直接探索。较宽泛的 “how does”、
  “trace”、“流程”等还要包含类似 `fetchQuote`、`price_route`、文件名或反引号标记的代码线索。
  仅出现符号或“哪里”等日常用语不再发起探测。精确符号可手动用 `codegraph_explore` 查询。
- 从会话当前目录向上找最近的 `.codegraph/` 索引根；未索引则跳过，不自动初始化。
  预跑 `codegraph_explore` 后，仅在有命中时以 `<codegraph_context>` 包裹结果（正文上限 12000 字符）。
  新版通过 `agent.inject()` 加入下一次可接收上下文的模型步骤，不唤醒空闲会话；
  旧版没有该接口时使用 `agent.steer()`。查询期间切换目录、新提示到达或 agent 结束都会丢弃旧结果。
- **绝不弄坏用户 prompt**：所有失败路径（无索引、门控未命中、CLI 报错）都是静默 no-op；
  监听器只处理 next-turn 中的用户输入，跳过插件自己的注入内容，避免循环。
- **去重**：每个 agent 最多保留 20 条「目录 + 问题」记录。并发同问共享查询，成功注入后去重 10 分钟。
  查询开始即占位，超出容量时移除最早插入的记录，即使新查询失败也不会恢复旧记录。失败、无索引、空结果可立即重试。
  索引数据库、非空 SQLite 写前日志（WAL）或已索引成员变化后可立即重查；查询过程中索引变化则丢弃旧结果。
  插件检测的是索引而非未同步的源文件，修改代码后仍需 `codegraph_sync`。
- **预算**：每条提示最多调用 6 次 CLI，共享 45 秒期限；超时不注入、不缓存。聚合工作区优先查点名成员，
  仅在未点名且未要求跨仓遍历时，才会因结果达到 8,000 字符而提前停止。需要继续查时请手动指定成员 `path`。
  正文超限时先按实际长度保留短段，其余空间由长段均分；成员顺序不变，标题、分隔符和截断提示都计入上限。
- 注入消息的 `source.kind` 为 `plugin:dsh-codegraph`，区分插件上下文和用户输入。

## 配置

在组合层（如 `cordis.patch.yml` 的 insert 行）可为插件传配置：

```yaml
- insert:
    - id: dsh-codegraph
      name: '@jiangzhenguo/dsh-codegraph'
      config:
        guideSearch: true    # 默认 true：注入上述系统提示指引；false 只注册工具
        surface: core        # 默认 core：只注册 status/init/sync/explore 共 4 个工具；
                             # 设为 full 注册全部 13 个
        frontload: false     # 默认 false；改为 true 才会自动预取结构问题的上下文
```

## 使用流程

1. 在项目目录开一个新的 DSH 会话（cwd = 项目根）。
2. 先运行 `codegraph_status`。若未初始化，先询问用户是否同意创建索引；获准后再运行 `codegraph_init`，否则使用 DSH 内置文件工具。
3. 之后用 `codegraph_explore` 查代码（一次调用返回相关符号源码 + 调用链）；
   `surface: 'full'` 下还可用 `codegraph_query` / `codegraph_node` /
   `codegraph_callers` / `codegraph_callees` / `codegraph_impact` 做更细的查询。
4. 改动代码后用 `codegraph_sync`，需要跑测试时用 `codegraph_affected`（full）。

所有工具默认使用 `workingDirectory.get(session)` 的当前目录，旧宿主没有该服务时回退到
会话头的 `cwd`。显式 `path` 可以是绝对路径或相对于当前目录的路径。切换到远程执行主机时，
插件不会在本机同名目录运行查询或注入上下文。

### 多仓链接工作区

在聚合根目录下，省略 `path`、传 `path: "."` 或传根目录绝对路径效果相同：`codegraph_status` 列出全部成员，
不能直接对聚合根初始化、重建或同步。`node_modules` 下的依赖链接不算工作区成员。
手动 `codegraph_explore` 和显式开启的预取共用以下顺序：

- 例如“谁调用了 `backend/orders` 和 `client-web` 中的 `priceRoute`？”先查这两个链接指向的仓，按提及顺序返回。识别链接别名和分组路径，忽略大小写，支持 `/` 和 `\`；`apiClient`、`api-old` 不会点名 `api`。
- 普通词匹配别名只影响排序。例如 `Who calls a shared priceRoute?` 不会因为有个 `a` 仓就只查它。同名叶目录 `api` 会优先查所有匹配成员，写 `web/api` 可消歧。
- 路径或“只看 a 仓”等明确提示允许在点名成员均有可展示结果后停止。要求“跨仓”或 `across all repositories` 时，举例点名只影响顺序。否则需扩大查询时，按相对路径的字典序继续查；手动遍历其余已索引成员，预取仍受调用和时间限制。
- 只查一个仓时传 `path`，即使查询失败也不访问别仓。`maxFiles` 按仓生效。

手动结果按成员展示源码，另列未索引、无匹配、查询失败、预算省略（已查但未展示）和未查询（点名仓已返回结果）的成员。预取不注入这些诊断。返回结果并不保证已找到所有相关符号。

在聚合根使用 Full 工具时，`codegraph_affected` 可直接接收 `codegraph_files` 返回的成员路径，
例如 `web/api/src/x.ts` 只交给 `web/api` 仓查询 `src/x.ts`。不带成员前缀的仓内路径仍会在各已索引成员中查询。

初始化、重建和同步在多仓工作区必须显式指定一个成员路径。`codegraph_uninit` 在任何工作区
都必须传入单个 `path` 和 `confirm: true`；这只是防误调用参数，实际删除仍须符合用户授权。

## 为什么会话级 MCP server 不理想（本插件为何存在）

codegraph 的官方 MCP server 在工作区**未建立索引时暴露 0 个工具**（并提示模型
“不要自己索引”）。本插件始终暴露工具——包括模型自举和维护索引所需的
`init`/`index`/`sync`——因此是比 MCP 更顺手的集成方式。

## 测试

`test/run-plugin-test.mjs` 是一个自带真实 `codegraph` CLI + 桩 cordis 服务的运行时测试
harness：加载本插件的 `lib/index.js`，挂载 `tools`/`subprocess` 服务并调用工具的真实
`execute`。以 DSH `0.4.0-rc.1` 为例，在项目根目录运行（Node.js 24.22.3+ 或 26.13.1+）：

```bash
npm install --no-save @deepseek-ai/dsh-tools@0.4.0-rc.1 @deepseek-ai/dsh-llm@0.4.0-rc.1 @deepseek-ai/schemastery@3.21.0
node test/run-plugin-test.mjs
```

覆盖：mount 不抛错、**`tool:codegraph` 提示词注入（order 98 < 100，先于 grep/glob/read）**、
**默认 core surface 只注册 status/init/sync/explore 共 4 个工具**、`surface: 'full'` 下
13 个工具全部注册，并真实执行 `status`→`init`→`query`→`node`→`files` 主流程、
`sync`/`impact`/`affected` 等；**frontload 前置注入**（显式开启后结构性 prompt 注入 `<codegraph_context>`、
同文重发去重、真实同步后同题重查、非结构性/未索引/自循环/rpc 来源静默跳过、默认不注册监听器）、
**无执行器服务时 apply 不抛错**（惰性解析，启动顺序安全）、
显式 `path` 覆盖、以及「无 cwd 且无 path 时报错」的错误路径。

```bash
node --test test/output.test.mjs test/frontload.test.mjs
```

独立回归用例覆盖：多仓 0 / 部分 / 全部索引时写操作必须显式限定目标、清理必须确认、局部错误
可见；JSON 超预算后仍可解析并带省略标记；注入只记录成功结果、合并并发同问、每条 prompt 最多
6 次调用和 45 秒总期限，并丢弃新消息/agent 结束/目录切换后的过期结果。

### 本地回放

```bash
node --test test/replay/*.test.mjs
node test/replay/ranking.mjs
# 可选：在同一批索引上先运行可信的旧版插件入口，再运行当前版本
node test/replay/ranking.mjs --baseline .tmp/baseline-150/lib/index.js
node test/replay/run.mjs --rounds 3
# 可选：在安装上述 DSH 开发依赖时一并指定 node-llama-cpp@3.22.5，并准备本地 GGUF 权重
node test/replay/run.mjs --rounds 3 --model /path/to/model.gguf
```

`ranking.mjs` 建立 8 份同名同路径的真实索引，测试点名末仓、将目标换到首位和点名两仓。手动与预取分开计分，预取不能手动补查。单目标须在前 3 个不同的 `成员/文件` 中找到预期源码行，双目标准确返回两仓的预期行才算完整。可选基线需自行准备旧版的 `package.json` 和 `lib/`，并能解析同一套 DSH 依赖；不传时只测当前版。

`node test/replay/scope.mjs` 用两组双仓索引检查普通词、限定范围、同名目录与跨仓举例，逐题列出预期行、实际行、访问顺序及未查询原因。也可传 `--baseline <旧版入口>` 做同索引对照。仅问定义而未触发预取时，自动调用为零，不补查、不计命中。

`run.mjs` 保留原 9 题，使用合成问题和临时代码。每次建好两份索引后，三组共用它们：按固定符号查找并带行号读文件、
Core 手动探索、Core 先等待自动注入再按需手动探索。未索引样本走文件回退，闲聊不发起手动查询。
脚本固定检索步骤，不让模型选择工具；模型只根据拿到的正文回答，追问沿用上题会话。

标准输出为 JSON，不含源码、原始提问和回答。首轮为插件冷启动，后续轮复用插件并重建会话，
不清空系统文件缓存。建索引、加载模型不计时；CLI 次数按插件发起的查询统计，不含启动器探测。
首证据时间从提问计至返回首份含预期文件及行号的源码，未命中为 `null`。总耗时含可选的本地 CPU 推理。
输入 Token 取模型计量器增量；回答需包含全部预期 `文件:行号` 才算命中，闲聊不计分。
未传模型时，Token 与回答命中率为 `null`，不按字符估算。此回放不代表完整 DSH 会话的账单或延迟。

### 跨 DSH 版本验证

harness 走 node_modules 解析**真实的** `@deepseek-ai/dsh-tools` / `@deepseek-ai/dsh-llm`
（不是桩），因此「装上哪个 DSH 版本，就用哪个版本的参数校验、Config schema 与消息工厂
来跑插件」。这让测试套件本身成为跨版本闸门：

- **第 0 节 · 版本与安装门槛**：从插件入口解析实际 `dsh-tools` / `dsh-llm` 版本，
  用 `semver` 检查 `engines.dsh` 和 DSH peer 范围，覆盖旧版本、`0.4.0-rc.1`、
  `0.4.0`，并确认不会放行更早的 0.4 alpha 或 0.5。
- **第 4b 节 · ToolDefinition 契约**：断言 `name`/`description`/`parameters`/`output`/`execute`
  齐备；`output.render` 返回 `ContentBlock[]` 且对非法输入不抛错；`presentCall` 返回
  **带 `card: 'terminal'` 标签**的 view（0.2.0 起 `ToolCallView` 是
  `'generic' | 'terminal' | 'diff'` 的可辨识联合，无标签对象不再合法）；
  `timeoutMs` 声明时为正数。
- **第 19 节 · 消息形状**：断言 frontload 注入的消息带 `source.kind ===
  'plugin:dsh-codegraph'`（**不是** `'user'`——否则 Chat UI 会把它渲染成一整条用户气泡，
  而不是折叠的「注入上下文」行）、且被 `createUserMessage` 冻结。

- **第 25–26 节**：检查会话目录、Shell 新旧接口、上下文注入和多仓关系查询的命令分派。

CI（`.github/workflows/test.yml`）以 `0.1.5-rc.3`、`0.2.0-rc.2`、`0.3.0-rc.1` 和
`0.4.0-rc.1` 四个 DSH 版本运行同一套用例。两个 DSH peer 对这四个版本都按 npm 默认 semver 规则校验。
CI 还用 `npm pack --dry-run --json` 检查发布包是否包含入口、运行时模块、组合层补丁、清单、说明和许可。

本地对指定版本跑：

```bash
# 直接跑（用仓库 node_modules 里的 peer）
node test/run-plugin-test.mjs

# 或指向已安装本插件的 profile 的 node_modules
CG_PROFILE_NM=<profile>/node_modules node test/run-plugin-test.mjs
```

> 说明：`callers`/`callees` 在本机 `codegraph@1.0.1` 上返回空数组是 **CLI 侧数据/索引特性**
> （该版本的调用图边未解析到），与插件无关——插件忠实返回 CLI 的真实输出；`impact` 已能
> 返回真实的受影响节点与边。

## 仓库结构

```
├── package.json        # DSH bundle 声明（dsh.bundle.patch）+ @deepseek-ai/dsh-tools peerDependency
├── cordis.patch.yml    # 组合层 patch（把本插件的 node half 插入 host 组合）
├── lib/index.js        # 插件实现：注册 codegraph_* 工具（core 4 个 / full 13 个）
├── test/               # 运行时测试 harness（真实 CLI + 桩 cordis 服务）
└── plugin-host.js      # （旧）会话级 host-only 动态版，仅作参考
```

## 许可

MIT
