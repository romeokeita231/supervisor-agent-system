# M5 样本仓库候选与真实 tsc 错误采集

采集日期 2026-12-14。对应票 [#69](https://github.com/romeokeita231/supervisor-agent-system/issues/69)，目的地见决策 [#68](https://github.com/romeokeita231/supervisor-agent-system/issues/68)。

口径：不 vendor 源码；每个候选在「修复该批类型错误的 PR 的 base commit」上浅克隆（`--no-checkout` + `checkout <sha>`）、按 lockfile 装依赖、在仓库自带 tsconfig 下跑 `tsc --noEmit`，按正则 `\(\d+,\d+\): error TS\d+` 计数并二次运行比对。不含本仓库自身。

采集环境：Windows + PowerShell 5.1、Node v22.23.1、npm 10.9.8、git 2.52.0.windows.1、系统 pnpm 12.5.1、corepack 0.34.6。

## 结论

- **可入带（每仓 15–25 个目标错误）的三仓**：`sra2`（目标 21 错 / 9 文件）、`neat`（目标 25 错 / 12 文件）、`Astrym-Wallet`（目标 23 错 / 5 文件）。合计 **69 个目标错误、26 个任务**，落在 60–100 区间。
- 三仓在 base commit 上的**真实总错误数都大于 25**（88 / 32 / 310），15–25 靠「目标错误子集」截取——决策 #68 的清单字段本就是「目标错误」，故这是口径内的做法。截取原则：按文件整取、不切碎单个文件、避开把过半错误压在单文件的巨型文件、尽量保留错误码多样性。
- **淘汰对照四仓**：`bash.fan`（12 错 / 4 文件）、`paperwall`（3 错 / 2 文件）、`import2gmap`（4 错 / 3 文件）、`unrl`（5 错 / 2 文件）——都低于 15，且回看更早 commit 也不入带。
- 三仓的修复 PR 合并后复跑均为 **0 错误 / exit 0**，说明错误集边界闭合，可直接做「改前 / 改后」对照。
- 三仓 tsconfig 均 `skipLibCheck: true`，错误 **100% 落在仓库自身源码**，无 `node_modules` 类型声明噪声。
- 主要成本差异在**装依赖**：`sra2` 127s、`neat` ~120s（外加 29s 预构建）、`Astrym-Wallet` 71s；`node_modules` 152MB / 836MB / 578MB。`neat` 全流程需约 1.6GB 磁盘。

## 入选样本

### S1 sra2 —— 目标 21 错 / 9 文件（总 88 错 / 10 文件）

| 项 | 值 |
|---|---|
| 仓库 | https://github.com/VincentVk9373/sra2 |
| 固定 commit | `108d7a2c4f1f7a5a600179aa3047531dd1f3fca0`（Merge PR #141，即修复 PR #153 的 base） |
| 修复 PR | #153「fix(types): resolve the 88 TypeScript errors (tsc --noEmit)」，merge `27ada81`，fix commit `c898d54` |
| 真实总错误 | **88**（exit 2），10 个文件 |
| 目标错误子集 | **21**（排除 `src/module/helpers/npc-generator.ts` 的 67 条），**9 个文件 = 9 个任务** |
| 目标命令 | 仓库根：`node_modules\.bin\tsc.cmd --noEmit --pretty false`（等价 `npx tsc --noEmit` / `npm run typecheck`） |
| tsconfig | 根 `./tsconfig.json`；`include: ["src/**/*", "vite.config.ts", "item-search.ts"]`；`exclude: ["node_modules","dist","public"]`；`strict` + `noUncheckedIndexedAccess` + `noUnusedLocals` + `noUnusedParameters` + `noImplicitReturns` + `noImplicitOverride`，`skipLibCheck: true`，`moduleResolution: bundler` |
| tsc 版本 | **5.9.3**（lockfile 锁定；`typescript: ^5.9.3`） |
| 体积 | GitHub `size` 64879KB；工作树（去 `.git`/`node_modules`）**71.5MB / 5411 文件**；`.git` 64.5MB；`node_modules` 152MB |
| 克隆 | 21.4s（`--no-checkout`，另有近瞬时的 checkout） |
| 装依赖 | `npm ci` **126.7s**（398 包，需先设 `ELECTRON_SKIP_BINARY_DOWNLOAD=1`；未设时 39.1s 报网络错误失败） |

每文件错误分布（全部 10 个文件，错误码:行号为节选，数量为完整统计）：

| 文件 | 数量 | 错误码分布 |
|---|---|---|
| `src/module/helpers/npc-generator.ts` | 67 | TS2345×14、TS18048×36、TS2532×5、TS2538×6、TS2322×2、TS2769×1、TS6133×1 等（被排除出目标集） |
| `src/module/sra2-system.ts` | 9 | TS7016:48,57；TS6133:58,58；TS2769:180,2016；TS2339:755；TS2345:1349,1492 |
| `src/module/applications/character-sheet.ts` | 5 | TS2353:1095,1104；TS6133:1270；TS2345:1278；TS2322:2702 |
| `src/module/applications/ice-sheet.ts` | 1 | TS6133:75 |
| `src/module/applications/server-sheet.ts` | 1 | TS2556:24 |
| `src/module/config/npc-generator-data.ts` | 1 | TS1117:597 |
| `src/module/helpers/actor-uuid-resolver.ts` | 1 | TS18048:206 |
| `src/module/helpers/gemini-image.ts` | 1 | TS2322:279 |
| `src/module/models/actor-character.ts` | 1 | TS6133:369 |
| `vite.config.ts` | 1 | TS2353:19 |

错误码直方图（88）：TS18048≈46、TS2345≈18、TS2532×5、TS2538×6、TS2322×3、TS2769×3、TS6133×4、TS7016×2、TS2339×1、TS2353×2、TS1117×1、TS2556×1。

可复现性：

- 同一 commit 连续 3 次运行，88 条输出逐行零差异。
- 回看 3 个更早 commit（`12ddc5d`、`a3f537c`、`e2a6bda`）仍为 88 错；这些 commit 与 base 的 `package.json`/`package-lock.json` 完全相同，可直接复用 `node_modules`。即不存在天然落在 15–25 的相邻 commit，只能用子集口径。
- 修复后 `27ada81` 实测 exit 0 / 0 错；PR #153 恰好只改这 10 个源文件，未动 `package.json`/`package-lock.json`/`tsconfig.json`。
- **安装风险（最高的一仓）**：lockfile 内有 8 个 `git+ssh://git@github.com/foundry-vtt-types/pixi-*.git` 依赖（SHA 已锁），npm 会对它们内部再跑安装并触发 electron 二进制下载。需同时满足：能 SSH 访问 github.com、设 `ELECTRON_SKIP_BINARY_DOWNLOAD=1`（建议连 `PUPPETEER_SKIP_DOWNLOAD=1`）。若目标环境无 SSH key，可用 `git config url."https://github.com/".insteadOf "git@github.com:"` 改写，但该改写会改变安装路径，需在 harness 里显式固定。

### S2 neat —— 目标 25 错 / 12 文件（总 32 错 / 19 文件）

| 项 | 值 |
|---|---|
| 仓库 | https://github.com/neat-technologies/neat |
| 固定 commit | `d47cbe2b44106b9ca6cd87e87ae1326ce9bb554c`（修复 PR #2156 的 base） |
| 修复 PR | #2156「Clear core's 32 tsc errors, with no runtime change」，squash merge `e8033f34ab1a247e256d491790128e1dbbf39620` |
| 真实总错误 | **32**（exit 2），19 个文件，全部在 `packages/core/src` |
| 目标错误子集 | **25**（前 9 个文件 22 条 + `extract/calls/drizzle.ts`、`connectors/n8n/resolve.ts`、`connectors/neon/client.ts` 各 1 条），**12 个文件 = 12 个任务**；备选：9 文件 / 22 条 |
| 目标命令 | `<repo>\node_modules\.bin\tsc.cmd --noEmit -p packages\core\tsconfig.json --pretty false`（工作目录 = 仓库根） |
| 前置 | `npm ci`（整仓 957 包）+ `npm run build --workspace "@neat.is/types"` + `npm run build --workspace "@neat.is/instrumentation-registry"`；不构建这两个包会变成 541 / 36 条解析噪声（TS2307/TS7006） |
| tsconfig | `packages/core/tsconfig.json` extends `../../tsconfig.base.json`；`include: ["src/**/*"]`，`exclude: ["dist","node_modules","test"]`；base 含 `strict` + `noUncheckedIndexedAccess` + `skipLibCheck: true` |
| tsc 版本 | **5.9.3**（`typescript: ^5.6.0`，lockfile 解析为 5.9.3） |
| 体积 | GitHub `size` 17402KB；工作树 **22.1MB**（core 454 个 `.ts`）；`.git` 19MB；`node_modules` **836MB**；含 npm cache 全流程约 1.6GB |
| 克隆 | 15.9s（C:）/ 26s（D:，含 checkout） |
| 装依赖 | `npm ci` 约 120s；两个 workspace 预构建合计 28.7s；单次 tsc 21.7s |

每文件错误分布（全部 19 个文件，路径均在 `packages/core/src/`）：

| 文件 | 数量 | 错误码:行号 |
|---|---|---|
| `ask.ts` | 5 | TS2749:195,699,706,1000；TS2322:308 |
| `sandbox/ui-run.ts` | 3 | TS2339:294,295,295 |
| `codex-cli.ts` | 2 | TS2345:147,148 |
| `editors-cli.ts` | 2 | TS18048:400,400 |
| `extend/index.ts` | 2 | TS2532:217,225 |
| `connectors/railway/client.ts` | 2 | TS2345:135,136 |
| `connectors/render/index.ts` | 2 | TS2322:73；TS2345:159 |
| `sandbox/docker.ts` | 2 | TS18047:58,61 |
| `style.ts` | 2 | TS2345:147；TS2532:154 |
| `connector-cli.ts` | 1 | TS2532:410 |
| `connectors/n8n/resolve.ts` | 1 | TS2322:52 |
| `connectors/neon/client.ts` | 1 | TS2322:28 |
| `connectors/railway/index.ts` | 1 | TS2322:80 |
| `connectors/supabase/postgres-client.ts` | 1 | TS2322:81 |
| `extract/calls/dbapi-python.ts` | 1 | TS2339:204 |
| `extract/calls/drizzle.ts` | 1 | TS7022:197 |
| `extract/calls/mysql-js.ts` | 1 | TS2339:190 |
| `extract/services.ts` | 1 | TS18048:464 |
| `installers/javascript.ts` | 1 | TS2345:121 |

错误码直方图（32）：TS2345×7、TS2322×6、TS2339×5、TS2532×4、TS2749×4、TS18048×3、TS18047×2、TS7022×1。

可复现性：

- 同一 commit 连跑 2 次输出逐字节相同；回看 3 个更早 commit（`f341418c`、`c131df39`、`a24e3287`）仍为 32 错 / 19 文件，稳态，无法靠换 commit 入带。
- 修复后 `e8033f34` 实测 0 错 / exit 0；19 个文件与 PR 改动一一对应。
- 同 commit 其余工程：`types`/`instrumentation-registry`/`otel-node`/`vscode` 均 0 错；`mcp` 的 21 条是 core 未构建导致的解析级联，不可作为样本。
- 采集机磁盘告警：C 盘仅剩 1.9MB，首次安装 `ENOSPC` 失败，改在 D 盘完成。harness 需预留 ≥1.6GB 可用空间，或把工作目录放到非系统盘。

### S3 Astrym-Wallet —— 目标 23 错 / 5 文件（总 310 错 / 32 文件）

| 项 | 值 |
|---|---|
| 仓库 | https://github.com/MTheMoneyApe/Astrym-Wallet（package name `solanym-wallet`） |
| 固定 commit | `0142a7856cbf63951a1fd6d9fc8cdd0e78817b71`（Merge PR #44，即修复 PR #45 的 base） |
| 修复 PR | #45「fix(types): clear the 310 tsc errors」，merge `9194492a23fafd1bce1524451650ef5de4daedf7` |
| 真实总错误 | **310**（wallet-core 159 + extension 151，exit 1），32 个文件 |
| 目标错误子集 | **23**，**5 个文件 = 5 个任务**（单文件最大 6 条，见下表），跨两包、覆盖 5 类错误码 |
| 目标命令 | 分包跑：`packages\wallet-core` 与 `packages\extension` 下各跑 `<repo>\node_modules\.bin\tsc.cmd --noEmit --pretty false`；全量用 `pnpm -r --no-bail typecheck`（**必须 `--no-bail`**，否则第一个失败包即停，只会看到 159） |
| tsconfig | 根目录无 `tsconfig.json`；`tsconfig.base.json` + 每包 tsconfig。wallet-core `include: ["src","tests"]`；extension `include: ["src/**/*","tests/**/*"]`，`types: ["chrome"]`；base 含 `strict` + `noUncheckedIndexedAccess` + `exactOptionalPropertyTypes` + `noImplicitOverride` + `noPropertyAccessFromIndexSignature` + `skipLibCheck: true` |
| tsc 版本 | **7.0.2**（根 devDependencies 精确锁定） |
| 包管理器 | pnpm（`pnpm-lock.yaml` v9.0）；系统 pnpm 12 崩溃，实际用 `npx pnpm@10.34.10 install --frozen-lockfile` |
| 体积 | GitHub `size` 19463KB；工作树 **16.6MB / 616 文件**（388 个 `.ts(x)`）；`.git` 19.25MB；`node_modules` 578MB |
| 克隆 | 14.82s + checkout 4.82s |
| 装依赖 | `pnpm install --frozen-lockfile` **71.3s**（458 条；`bigint-buffer` 原生编译失败自动回落，不影响 tsc） |

目标子集（5 个文件 / 23 条）：

| 文件 | 数量 | 错误码 |
|---|---|---|
| `packages/extension/src/popup/Dashboard.tsx` | 6 | TS2379×4、TS2345×2 |
| `packages/extension/tests/spp-host/sppHostSessionSlot.test.ts` | 6 | TS4111×6 |
| `packages/extension/tests/nym-offscreen/runtime.test.ts` | 5 | TS4111×4、TS2352×1 |
| `packages/wallet-core/tests/stellar/spp/harness/browser/hostWorkerContainment.classify.test.ts` | 4 | TS2352、TS7006、TS7016、TS2322 |
| `packages/extension/tests/popup/App.test.tsx` | 2 | TS2769×2 |

全量每文件分布（32 个文件，`src` 71 条 / 10 文件，`tests` 238 条 / 21 文件，跨包 1 条）：

| 文件 | 数量 | 主要错误码 |
|---|---|---|
| `extension/src/background/nym/StellarHorizonProbe.ts` | 56 | TS4111×23、TS2783×21、TS2345×12 |
| `wallet-core/tests/stellar/spp/harness/ro1Broker/schema.ts` | 47 | TS4111×47 |
| `extension/tests/scripts/spp-cdp-wasm-only-analyze.test.ts` | 46 | TS7006×37、TS2532×4、TS2375×2、TS4111×2、TS7016×1 |
| `wallet-core/tests/stellar/spp/harness/approvedIntent/validate.ts` | 40 | TS4111×38、TS2322×1、TS2739×1 |
| `wallet-core/tests/stellar/spp/harness/browser/rpcFixtureSchema.ts` | 32 | TS4111×32 |
| `wallet-core/tests/stellar/spp/harness/semanticValidator/contract.ts` | 23 | TS4111×23 |
| `extension/tests/scripts/spp-cdp-harness.test.ts` | 19 | TS7006×11、TS4111×7、TS7016×1 |
| `extension/src/popup/Dashboard.tsx` | 6 | TS2379×4、TS2345×2 |
| `extension/tests/spp-host/sppHostSessionSlot.test.ts` | 6 | TS4111×6 |
| `extension/tests/nym-offscreen/runtime.test.ts` | 5 | TS4111×4、TS2352×1 |
| `wallet-core/.../hostWorkerContainment.classify.test.ts` | 4 | TS2352、TS7006、TS7016、TS2322 |
| `wallet-core/.../semanticValidator/validate.ts` | 2 | TS2345、TS2375 |
| `extension/tests/popup/App.test.tsx` | 2 | TS2769×2 |
| `wallet-core/.../approvedIntent.stateMachine.test.ts` | 2 | TS2532、TS4111 |
| `extension/src/spp-host/hostController.ts` | 2 | TS2367、TS2307 |
| `wallet-core/.../approvedIntent.adversarial.test.ts` | 2 | TS4111×2 |
| `extension` → `../wallet-core/src/index.ts` | 1 | TS6059 |
| `extension/src/spp-host/sppHostAccountSurface.ts` | 1 | TS2307 |
| `extension/tests/responsive/responsive.spec.ts` | 1 | TS5097 |
| `extension/src/spp-host/sppHostWritePoolFactory.ts` | 1 | TS2307 |
| `extension/src/spp-host/sppHostRemoteSigner.ts` | 1 | TS2307 |
| `extension/src/spp-host/openSppHost.ts` | 1 | TS2339 |
| `wallet-core/.../semanticValidator/fixtures.ts` | 1 | TS2345 |
| `wallet-core/.../semanticValidator.adversarial.binding.test.ts` | 1 | TS2345 |
| `wallet-core/.../semanticValidator/extract.ts` | 1 | TS2375 |
| `wallet-core/tests/nym/MixFetchOpts.test.ts` | 1 | TS2353 |
| `wallet-core/.../ro1Host.spike.test.ts` | 1 | TS7016 |
| `extension/src/background/nym/PublicDataClient.ts` | 1 | TS2322 |
| `extension/src/background/nym/stellarTransportFetch.ts` | 1 | TS2322 |
| `extension/src/background/nym/NymHttpSmoke.ts` | 1 | TS2322 |
| `wallet-core/.../semanticValidator.contract.test.ts` | 1 | TS2375 |
| `wallet-core/.../semanticValidator.test.ts` | 1 | TS2345 |

错误码直方图（310）：TS4111×185、TS7006×49、TS2783×21、TS2345×18、TS2375×5、TS2532×5、TS2322×5、TS2379×4、TS2307×4、TS7016×4、TS2769×2、TS2352×2、TS6059/TS5097/TS2339/TS2739/TS2353/TS2367 各 ×1。

可复现性：

- 两次运行逐条错误文本完全一致（159/151 稳定）。
- 已修复：merge commit `9194492` 两包均 0 错 / exit 0；修复只动 36 个文件（新增 5 个 `.d.mts` 等），未改 `package.json`/`pnpm-lock.yaml`/`tsconfig*`，故可用同一份 `node_modules` 做改前/改后对照。
- 个别错误消息里带本机绝对路径（TS6059、TS7016），断言时需按 `(line,col): error TSxxxx` 归一化。
- 4 条 TS2307（`stellar-private-payments`）依赖 pnpm 严格 node_modules 布局；若改用 `node-linker=hoisted` 会消失，采用前需固定安装方式。目标 5 文件子集不含这 4 条。
- 采集环境限制：沙箱内 pnpm 在项目目录建符号链接一律 `EBUSY`（pnpm 12 直接 stack overflow），连空项目也复现；沙箱外一次成功。这是环境限制，不是仓库缺陷。

## 淘汰对照

| 仓库 | 固定 commit | 真实错误 / 文件 | 目标命令 | 克隆 / 安装 | 判定 |
|---|---|---|---|---|---|
| https://github.com/rhotter/bash.fan | `9496ced743aa5c5a8d39f5855dc93a0bd277c76b`（PR #75 base，修复 12 条） | 12 / 4 | `pnpm install --frozen-lockfile` → `node node_modules\typescript\bin\tsc --noEmit`（Next 16 项目，无需 `.next` 产物） | 34.8s / ~120s（`node_modules` 651.7MB） | 低于 15；回看 4 个更早 commit 仍为 12。错误：`tests/admin-game-modal-schedule.test.tsx` 6（TS2769×5、TS2561）、`components/admin/edit-game-modal.tsx` 3（TS2551、TS2339、TS2352）、`app/api/bash/admin/seasons/[id]/schedule/[gameId]/route.ts` 2、`components/playoff-odds-league-charts.tsx` 1。增量缓存命中时退出码会从 2 变 1，harness 只能断言「非零 + 计数」。 |
| https://github.com/kobaru-io/paperwall | `39f3138901a05ceea0c748686823c618df690835`（PR #3 base，修复 3 条） | 3 / 2（`packages/agent`；sdk/extension 均为 0） | 根目录 `npm ci` → `node_modules\.bin\tsc.cmd --noEmit --project packages/agent/tsconfig.json`（根 `lint` 在 base 上不含 agent，会漏掉全部 3 条） | 6.9s / ~7min（`node_modules` 272MB） | 低于 15；回看 4 个更早 commit 合计 13（且 lockfile 不同步，`npm ci` 直接失败，无法干净复现）。安装成本与样本量最不划算。 |
| https://github.com/photom/import2gmap | `cb6da7d2927c42e91dc8c2bd73b7d6e94ec614dc`（PR #10 base，修复 4 条） | 4 / 3 | 根目录 `npm ci`（`postinstall: wxt prepare` 生成 `.wxt/tsconfig.json`，必需）→ `node_modules\.bin\tsc.cmd --noEmit` | 2.9s / 28.8s（`node_modules` 167MB） | 低于 15；回看 4 个更早 commit 仍为 4。tsc 强依赖代码生成：删掉 `.wxt` 后报 TS5083 + 大量 TS2307。 |
| https://github.com/maskarajr/unrl | `be45226d2d249e3239bd09158fa6b7abeb8689be`（PR #6 base） | 5 / 2 | 根目录 `npm ci` → `node_modules\.bin\tsc.cmd --noEmit -p tsconfig.json` | 未单独计时 / 166s（100 包） | 低于 15；错误全在 `src/**/*.test.ts`（TS2493×4、TS2552×1）。 |

## 对 harness 的直接影响（口径事实，不含新决策）

- **能解析的输出形态**：非 TTY 下 tsc 输出 `path(line,col): error TSxxxx: message`，与本仓库 `jobs/intake` 的正则一致；建议命令里显式带 `--pretty false`，避免终端着色格式差异。
- **退出码**：有错误时通常为 2，但增量缓存命中可返回 1（bash.fan 实测）；断言应写「exit ≠ 0 且错误计数一致」。
- **"任务数"取决于 tsconfig 的 include 面**：同一个仓库换工程/换 tsconfig，错误数与任务数都会变（paperwall 0 vs 3，neat core 32 vs 541，Astrym 分包 159+151 vs `-r` 只报 159）。清单必须同时记录「在哪个目录、用哪个 tsconfig、跑哪条命令」。
- **装依赖是主要成本**：28.8s–7min、152MB–836MB；`sra2` 还需要 `ELECTRON_SKIP_BINARY_DOWNLOAD` + SSH 访问，`neat` 需要两个 workspace 预构建，`Astrym-Wallet` 需要 pnpm 10 且必须 `--no-bail`。
- 目标错误子集与真实总错误数必须分开记录：真实总数用于说明仓库规模与残留噪声，目标错误集才是「一文件一任务」的输入。
