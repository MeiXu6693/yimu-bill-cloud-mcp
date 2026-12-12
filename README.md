# yimu-bill-cloud-mcp

[![test](https://github.com/MeiXu6693/yimu-bill-cloud-mcp/actions/workflows/test.yml/badge.svg)](https://github.com/MeiXu6693/yimu-bill-cloud-mcp/actions/workflows/test.yml)
[![app-version](https://github.com/MeiXu6693/yimu-bill-cloud-mcp/actions/workflows/app-version.yml/badge.svg)](https://github.com/MeiXu6693/yimu-bill-cloud-mcp/actions/workflows/app-version.yml)

一木记账（yimubill.com）云端 MCP：把网页版 API 封装成 **11 个语义化工具**，供 AI Agent 记账、查询与对账。

> Fork 自 [`@powercess/yimu-mcp`](https://github.com/powercess/yimu-mcp) v0.2.0（MIT），
> 复用了 `vendor/api.js`、`vendor/crypto.js`，在其上补齐语义化写入、自动余额、App 对等查询与重试。见 `NOTICE`。
>
> 非官方项目，与一木记账官方无关联；接口来自其公开网页端，升级或调整后可能失效。
>
> 这是 MCP 协议层；DSH 宿主侧的扫码登录插件见 [`MeiXu6693/dsh-yimu-bill`](https://github.com/MeiXu6693/dsh-yimu-bill)。

## 特性

- **语义化写入**：`bill_add` / `bills_add` / `bill_update` / `bill_delete` / `transfer_add` 只传业务参数（账户名、分类名、金额、优惠…），payload 构造、字段校验、账户/分类解析都在服务端完成。
- **写入可验证**：`bills_add` 分批写入后逐条回读确认；缺失项单条重试，仍缺失则记 `rejected` 并给原因，
  余额只按确认落库的账单校正，不会「部分成功却报成功」。
- **自动余额**：网页 API 的增删改不维护资产余额；MCP 统一计算 Δ、写 `save_asset`、回读校验（容差 0.005）。
- **App 对等查询**：`overview` / `query_bills` / `stats` / `accounts` / `report`（流水、预算、持仓、目录），统计口径排除「不计收支」与「报销中」。
- **增量同步**：首次拉一次全量并落盘到本地快照，之后只按游标拉变更、并按删除历史剔除已删记录；
  不再每次读工具都请求云端全量同步（官方对该接口限流，`code=1 too_frequent`）。
- **瞬时失败自动重试**：网络/超时/5xx 自动重试 3 次；写请求额外重试 `code=1`；耗尽后只返回「云端暂时不可用」。
- **可测试**：`npm test` 用本地 mock API，不连真实账号。

## 快速开始

要求 Node.js >= 22。

```bash
git clone https://github.com/MeiXu6693/yimu-bill-cloud-mcp.git
cd yimu-bill-cloud-mcp
npm install
npm test          # 45 个用例（含离线清单、独立登录、增量同步、写入契约）

node src/index.js
```

首次使用：在 MCP 客户端里调用 `login_start`，用一木记账 App 扫描返回的二维码（图片或终端二维码）；
扫码后调用 `login_poll`，成功后直接使用 11 个业务工具。登录态由 MCP 自动保存，之后启动不需要重新扫码；
`logout` 清除本机登录态。

命令行参数：

| 参数 | 作用 |
|---|---|
| `--list-tools` | 离线输出工具清单及 JSON Schema（JSON），不需要 token；无 token 时 14 个（11 业务 + 3 登录），有 `YIMU_TOKEN` 时 11 个 |
| `--version` | 打印版本后退出 |
| `--help` | 打印用法与环境变量说明后退出 |

未知参数会打印用法并以退出码 2 结束。

- `YIMU_TOKEN`：可选。已有网页版 JWT 时显式传入，跳过扫码登录（DSH、CI、headless 场景）。
- `YIMU_USER_ID`：可选，缺省从 token 的 `aud` 推断。
- `YIMU_STATE_DIR`：仅测试/容器隔离用，一般不需要设置。
- `YIMU_CACHE_TTL_MS`：快照内存缓存时长，默认 `30000`；`0` 表示每次读都同步。
- `YIMU_TAXONOMY_TTL_MS`：资产/分类/账本名称缓存时长，默认 `600000`。
- `YIMU_FULL_REFRESH_MS`：本地快照多久后重新全量，默认 24 小时。
- `YIMU_SYNC_COOLDOWN_MS`：被服务端限流后的本地冷却，默认 `60000`。
- `YIMU_BOOTSTRAP_TIMEOUT_MS`：首次全量请求超时（约 300KB），默认 `120000`。
- `YIMU_WRITE_CHUNK`：批量写入每批条数，默认 `50`（最大 100）。
- `YIMU_WRITE_VERIFY_MS`：写后回读确认的最长等待，默认 `15000`。
- 测试专用：`YIMU_MOCK_BASE` 可把官方域名重写到本地 mock。

### 作为 MCP 服务注册（Claude Desktop、其他 MCP 客户端）

```json
{
  "mcpServers": {
    "yimu_cloud": {
      "command": "node",
      "args": ["<path-to-repo>/src/index.js"],
      "cwd": "<path-to-repo>"
    }
  }
}
```

不需要预先准备 token：第一次在客户端调用 `login_start`，扫码后 `login_poll`，MCP 会自动保存登录态。

### DSH 宿主

DSH 侧不使用 `@deepseek-ai/dsh-mcp-client`，也不走 `mcpManager`：由
[`dsh-yimu-bill`](https://github.com/MeiXu6693/dsh-yimu-bill) 插件作为**私有 MCP 宿主**
（兼容层）在「记账模式」的会话作用域内拉起本服务，并把工具映射成原生 DSH 工具。
插件设置页负责扫码登录与凭据写入，token 只出现在子进程环境变量里。

## 工具（11 个）

### 登录（仅独立无 token 时）

| 工具 | 作用 |
|---|---|
| `login_start` | 生成扫码二维码（图片 + 终端二维码）；首次使用或需要重新登录时调用 |
| `login_poll` | 轮询扫码结果；成功后自动保存登录态 |
| `logout` | 清除本机登录态；服务端 token 仍有效 |

DSH 插件模式由插件注入 `YIMU_TOKEN`，不会注册这 3 个工具。

### 一级（高频）

| 工具 | 作用 |
|---|---|
| `overview` | 今日/本月收支、结余、预算摘要 |
| `query_bills` | 账单筛选/分页（日期/账户/分类/类型/标签/关键词/金额） |
| `stats` | 分类/天/月/标签统计（金额、笔数、占比） |
| `accounts` | 资金/信贷/债务/报销账户 + 理财成本口径 |
| `bill_add` | 语义记一笔（名称→ID、优惠、标签、非收支、报销），自动校正余额 |
| `bills_add` | 批量 ≤100 笔；同秒同额多笔逐笔创建，不合并 |
| `bill_update` | 改单（金额/优惠/账户/分类/时间/备注/标签），按差额校正余额 |
| `bill_delete` | 删单并反向校正余额（须 `confirm:true`） |
| `transfer_add` | 转账/还款；有优惠自动建关联收入账单，校正双方余额 |

### 分组（低频）

| 工具 | 路由 |
|---|---|
| `report` | `flow` / `budget` / `holdings` / `refunds`（逐笔退款+关联账单，`month` 过滤） / `investment_records` / `books` / `categories` / `tags` / `currency` / `share_accounts` / `account_members` / `delete_history` / `category_info` |
| `admin` | `payment`（`refund` / `refund_delete` / `transfer_delete` / `asset_adjust`）、`entity`（资产/账本/标签/分类/借贷/报销/附件记录/导入记录/资产变动 save/delete）、`system`（`refresh_cache` / `token_status` / `sync_start` / `sync_end` / `parse_bill_text` / `schema`） |

## 关键语义

- **统计口径**：默认排除「不计入收支」（`notIntoTotal`）和「报销中」（`reimbursement && !reimbursementEnd`）；`include_excluded:true` 放开。`stats` 默认只算支出（`type` 可 income/all）。
- **时间区间**：`month`（`yyyy-MM`）优先；`from`/`to` 为 `yyyy-MM-dd` 闭区间（含当天 00:00–23:59:59），`from` 不能晚于 `to`。
  `overview` 只支持 `month`，传 `from/to` 会明确报错（避免静默返回本月）。
- **批量写入结果**：`bills_add` 返回 `results[{bill_id,status:created|existing|invalid|rejected,reason}]` 与
  `summary{requested,created,existing,invalid,rejected}`、`errors[]`、`complete`；余额只按 `created` 项校正。
  单条 `bill_add` 失败会直接报错，不返回“看起来成功”的结构。
- **bill_id**：由客户端生成，范围 1e8–2147483646；越界在参数层就被拒绝。重复传同一 ID 按幂等跳过。
- **退款**：`query_bills` 每条带 `refunded`（已退金额）、`refund_count`、`net`（实付−已退）；明细用 `report type=refunds`。
- **账户**：`accounts` 的 `funds/credit/debt` 每项带 `transferable`；投资持仓在 `investments.holdings`（成本口径），
  不支持 `transfer_add`——传基金名会得到「投资账户不支持转账」而不是「找不到账户」。
- **缓存**：读工具数据来自本地快照（30s TTL）与名称缓存（10 分钟）；所有写操作会自动失效两者，写后立即可读。
- **余额**：支出 `-cost`、收入 `+cost`；转账转出 `-cost`、转入 `+toCost`，`serviceCharge` 是优惠/手续费展示字段，优惠会另建关联收入账单（`billId` 指向它）；退款 `+refundNum`；删除取反；改单按新旧差额。
- **完整校验**：账单必须包含 `billId/inAssetTime/updateTime/billShareInfo/discountNumber` 等字段，缺字段直接拒绝（防“账单页看不见”的 ghost 记录）。
- **幂等**：账单可显式传 `bill_id`（1e8–2^31-1），已存在则跳过。
- **分类**：内置分类 id↔名称随包发布（`src/data/categories_default.json`），与云端自定义分类合并；支持 `"食品餐饮"`、`"食品餐饮-午餐"`、数字 ID。
- **缓存**：快照内存 TTL 30s、taxonomy 10 分钟；写后失效并退避回读确认。

## 同步与本地快照

一木网页端把「全量同步」和「增量同步」分开：前者（`time=0`）服务端限流，短时间内重复调用会返回
`{"code":1,"msg":"too_frequent"}`；后者按 `syncTime` 只取变更。本 MCP 按网页端 `updateByTime()` 的做法实现：

1. **首次**（本机没有快照、快照损坏、或超过 `YIMU_FULL_REFRESH_MS`）：拉一次全量。
   这里用 `time=1` 走普通增量通道拿到等价的全量数据，避免官方对 `time=0` 的全量限流。
2. **之后**：先取删除历史（按 `tableType/typeId` 剔除），再按游标拉变更并按主键合并；
   游标回退 10 秒，覆盖客户端/服务端时钟差与本进程刚写入的记录。
3. **落盘**：`$XDG_STATE_HOME/yimu-bill-cloud-mcp/snapshot-<userId>.json`（默认 `~/.local/state/...`），
   目录 0700、文件 0600、原子写入；只含账本数据，不含 token。`logout` 会一并删除。
   容器里 HOME 常被挂成只读（DSH 默认如此），此时快照退到 `$TMPDIR/yimu-bill-cloud-mcp-<uid>`，
   容器重启后丢失、下次全量重拉一次；登录态始终只写 HOME，不退到临时目录。
4. **降载**：快照 TTL 30 秒内复用、并发请求单飞；写后回读用 0.3/0.7/1.5/3 秒退避；
   服务端仍返回 `too_frequent` 时进入 60 秒本地冷却，并提示「云端同步限流，请约 1 分钟后再试」。

`admin domain=system action=refresh_cache` 会忽略本地状态重新全量拉一次，是数据异常时的人工兜底。

## 瞬时失败自动重试

网络错误/超时/HTTP 5xx 自动重试（默认 3 次、退避 300ms）；写请求额外重试服务端 `code=1`。
重试耗尽后返回「云端暂时不可用（已自动重试 N 次）」，不暴露底层 code/堆栈。
调试时 `YIMU_DEBUG=1` 可把重试细节写 stderr；`YIMU_RETRY_ATTEMPTS` / `YIMU_RETRY_DELAY_MS` 可调。

## 明确不支持

- 预算写入（App 也无对应 API；预算用量可算）
- 理财现价/市值/盈亏（云端无行情接口，`holdings` 只有成本口径）
- 附件文件上传（STS 未开放）、分期、账单拆分
- 账号管理（登录方式、改密、注销等）

## 目录

```
src/index.js          bin：参数解析 + stdio 启动
src/version.js        版本唯一来源（读 package.json）
src/server.js         注册 11 个业务工具（独立无 token 时再加 3 个登录工具）
src/config.js         env 配置，或加载本机保存的登录态
src/auth-store.js     独立登录态读写（0600）
src/state-dir.js      状态目录（登录态与快照共用）
src/store.js          本地账本快照读写（0600、原子写）
src/sync.js           增量同步：游标、删除历史、按主键合并
src/client.js         官方 API 薄封装 + 瞬时失败重试
src/taxonomy.js       名称↔ID、内置分类默认表
src/cache.js          快照缓存/单飞/冷却 + 写后退避回读
src/view.js           查询/统计/概览/账户/流水/预算视图
src/write.js          语义写入（账单/转账/退款/余额）
src/validate.js       payload 校验
src/balance.js        Δ 引擎
src/tools/            一级工具、grouped，以及 auth（登录）
vendor/               上游 MIT 代码 + LICENSE
test/                 mock API + 用例；live.test.mjs 为真实接口测试
scripts/              CI 用 App 版本探测
```

## 发布

- 版本号只在 `package.json` 维护；`src/server.js` 与 CLI 都从 `src/version.js` 读取。
- 打 tag 并推送：`git tag -a vX.Y.Z -m "..." && git push origin vX.Y.Z`。
- tag 触发 [`.github/workflows/release.yml`](.github/workflows/release.yml)：`npm ci` → 测试 → 打包校验 →
  tag 与 `package.json` 版本校验 → npm 发布 → GitHub Release（优先 `release-notes/<tag>.md`）→ 等 registry 生效。
- npm 发布走 **Trusted Publishing（GitHub OIDC）**：npm 包设置的 Trusted Publisher 里登记
  `MeiXu6693` / `yimu-bill-cloud-mcp` / workflow `release.yml`；workflow 已声明 `id-token: write`，
  发布自动带 provenance，整条流程不依赖任何 secret。发布状态以 `npm view yimu-bill-cloud-mcp version` 为准。
- 重复 tag 重跑或补发：Actions → **release** → *Run workflow*，`tag` 填已存在的 tag；
  已发布的 npm 版本与已存在的 GitHub Release 都会幂等跳过。

## CI：跟随一木记账 App 版本

| Workflow | 触发 | 内容 |
|---|---|---|
| [`test.yml`](.github/workflows/test.yml) | push / PR | Node 22/24 的 mock 契约测试 + 打包白名单 |
| [`app-version.yml`](.github/workflows/app-version.yml) | 每 6 小时 / 手动 / 探测脚本变更 | 检测 App Store 与应用宝版本，版本变化时跑 mock + 真实接口测试 |

版本探测不需要密钥：iOS 读 Apple App Store lookup，Android 读腾讯应用宝（小米应用商店兜底）；
任一平台取不到版本会让 workflow 变红，避免版本信号悄悄丢失。版本没变时用 actions/cache 跳过测试，
变了才跑：

- **匿名扫码**（始终执行）：启动真实 MCP 子进程，调用 `login_start` / `login_poll`，验证官方信封、
  二维码 PNG 与 pending 状态；
- **登录态只读**（配置 `YIMU_TOKEN` secret 后执行）：`overview` / `accounts` / `query_bills` / `stats`，
  只读、不写账单（写入路径由 mock 契约测试覆盖，避免 CI 改动真实账本）。未配置时给出 warning 并跳过，
  匿名部分照常运行；配置后同一版本会自动补跑一次（缓存 key 区分 `live` / `anon`）。

手动重跑：Actions → **app-version** → *Run workflow*（勾选 force 忽略已测标记）。本地：

```bash
YIMU_LIVE=1 npm run test:live                 # 匿名扫码接口
YIMU_TOKEN=<JWT> YIMU_LIVE=1 npm run test:live # 追加登录态只读测试
```

> `YIMU_TOKEN` 与独立 MCP 的 `YIMU_TOKEN` 相同（网页版 JWT）。只放进仓库 Secrets，不要提交，
> 也不要写进日志；测试失败时 workflow 不写已测标记，下一轮 schedule 会继续重试。

## 安全

- 独立 MCP 在首次扫码登录后，把登录态保存在 `$XDG_STATE_HOME/yimu-bill-cloud-mcp/auth.json`
  （默认 `~/.local/state/yimu-bill-cloud-mcp/auth.json`），目录 0700、文件 0600；同 OS 用户可读。
- **保存的是 token，不是密码**。一木网页端的「记住密码」是浏览器本地行为（且密钥在前端包里），
  本 MCP 不复刻；需要跳过扫码时用 `YIMU_TOKEN` 显式传入。
- 一木网页端的「退出登录」只清浏览器本地状态，实测**不会**让服务端 token 失效；重新扫码也不保证旧
  token 失效。token 泄露时按账号凭据泄露处理（改密/联系官方支持），不要假设重新登录即可吊销。
- DSH 插件模式由 DSH 凭据库管理登录态，不读取/写入上述 auth store。
- 本地快照 `snapshot-<userId>.json` 含账单明细（金额、商户、备注），同为 0700 目录、0600 文件权限，
  与 `auth.json` 一样属于敏感数据；退出登录会删除，备份 DSH/家目录时按隐私数据处理。
- 本仓库不含任何真实 token；测试全部走 mock。

## 免责声明

非官方项目，与一木记账官方无关联。`vendor/` 下的 API 客户端来自社区项目
[`@powercess/yimu-mcp`](https://github.com/powercess/yimu-mcp)，接口若变更可能随时失效；
写入类工具会真实改动账本，请自行备份并在小范围试跑后再全量使用。

## 致谢与授权

- 上游：[`@powercess/yimu-mcp`](https://github.com/powercess/yimu-mcp) v0.2.0，MIT，
  Copyright (c) 2026 powercess。
- 本仓库复用的上游代码保存在 `vendor/`，其许可证原文见 `vendor/LICENSE`，来源与改动说明见 `NOTICE`；
  上游版权声明与许可声明随源码一并分发。
- 本 fork 新增与修改的代码同样以 MIT 发布，见 `LICENSE`。
