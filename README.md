# EventPerps — 5 分钟可开盘的预测市场引擎（双路互审合并版）

**团队**：BluSky Studio
**赛道**：Solana Perps and Prediction Markets · Main Track
（主赛道奖金池 **$50,000**，第 1–6 名 $9,900 / $9,000 / $8,500 / $8,000 / $7,500 / $7,100；
另有 $PREDICT Spark $1,000 赏金，授予最佳接入 **$PREDICT pm-AMM** 的作品——本作品用的是**自研高斯 pm-AMM**，不参与该赏金赛道。
以上均以赛方官网 hackathons.solana.com 为准；原版 README 误写为 $100,000，已纠正。）
**截稿**：2026-12-08 16:00 EST

> **一句话价值**：给主办方一个开箱即用的预测市场引擎——填一个问题、设一个截止时间，5 分钟生成一个可交易、自动结算的 YES/NO 盘口。
> **钩子句**：从提问到开盘，5 分钟；从到期到派奖，0 人工。

## 1. 一条命令启动（零外部依赖）

环境要求：Node.js `>= 18.0.0`（无 `npm install`，纯原生模块；`package.json` 无 `dependencies` 字段）。

```bash
# 1. 启动服务（默认 http://127.0.0.1:3456）
node server.js

# 2. （可选）另一终端一条命令注入 2 分钟短到期演示盘口并执行首笔买入
node scripts/seed-demo.js

# 3. 运行全量冒烟与四项加固自测（含 Pyth 实时解析与降级双路径）
node scripts/smoke.js
```

启动后内置 5 个种子盘口（SOL / BTC / JUP 币价 Pyth 盘、SIMD-0228 治理盘、NBA 体育盘），演示账户 `demo-trader-1` 预置 10,000 tUSDC。

## 1.5 Pyth 实时喂价需要 API Key（双路评审共识，必读）

自 2026-08-26 起，`hermes.pyth.network` 的每个请求都要求 Pyth API Key（`Authorization: Bearer $PYTH_API_KEY`）。**不带 Key 时 Hermes 一律回 HTTP 401**，本服务会诚实降级为「模拟喂价（降级）」并照常跑通全链路（冒烟测试的 ORACLE-LIVE 一节用的是 mock 的 Hermes 响应，只验证解析与熔断逻辑，不代表真实联网已通）。

免费 Key 申请：https://app.pyth.com/signup ，拿到后这样启动即进入 `Pyth 实时` 模式：

```bash
PYTH_API_KEY=你的key node server.js
```

Key 只在服务端以 Authorization 头发送，绝不进浏览器。无 Key 时行为不变（模拟喂价）。

## 2. 它是什么、不是什么（评审后诚实口径）

- **是**：本地可运行的完整预测市场引擎——自研高斯 pm-AMM 定价、双向买卖、逐笔偿付校验、全链路守恒对账、Pyth Hermes 喂价到期自动结算（恰等目标价判 NO）、手工裁决、审计 JSON 导出。
- **不是（截至本版）**：链上程序。没有 Solana 合约、没有钱包连接、没有 devnet 部署；成交 Slot / 签名是本地模拟值（`sim_…`，cluster 标注 `local-devnet-sim`），不是真实交易。
  迁移路径已在代码内写明：喂价换成 Pyth Solana Receiver、账户与结算迁到 Anchor PDA，定价核心（`src/core/pmAmm.js`）零改动。
- **"永续式"用词已收回**：本版盘口均为到期结算的二元事件盘，没有永续合约的资金费率、杠杆与清算机制；赛道范围本身包含 prediction markets，产品定位是预测市场，不是 perps。
- **Pyth 实时**：启动时拉取 Hermes，成功显示 `Pyth 实时`，失败自动降级为 `模拟喂价（降级）` 并全程可用。
  注意：2026-12-07 在本评审机实测 Hermes 返回 HTTP 401（同机 example.com / api.github.com 正常），实时路径只通过 mock 层验证，未在真实联网下验证通过；评审机联网正常时可能恢复，提交前请在联网环境重跑一次 `node scripts/smoke.js` 并观察启动日志的 Oracle mode。

## 3. 功能清单（均经 `node scripts/smoke.js` 与手工 API 验证）

| 功能 | 状态 | 验证 |
| :--- | :--- | :--- |
| 三步创盘向导（模板 / 截止 / 结算源） | ✅ | UI + POST /api/markets |
| 高斯 pm-AMM 买入 YES/NO，实时报价（份额/均价/滑点/Δx/Δy） | ✅ | H1/H4，往返交易精确复原 |
| 可逆卖出（超持仓卖出被拒） | ✅ | H1 |
| 逐笔金库偿付校验（金库 ≥ 最大流通兑付） | ✅ | H4 |
| 开盘锁定抵押 ⌈L·φ(0)⌉ | ✅ | H4（L=1500 → 599 tUSDC） |
| Pyth 到期自动结算，恰等目标价判 NO | ✅ | H2 |
| 喂价过期（>120s）/置信区间过宽（>2%）熔断，暂停报价与下单；结算时同样拒绝过期价 | ✅ | ORACLE-LIVE + 修正 #6 |
| Hermes 不可达自动降级模拟喂价，全链路照常跑通 | ✅ | ORACLE-FALLBACK |
| 手工裁决（仅登记的仲裁人可裁决） | ✅ | MANUAL + 修正 #7 |
| 领奖 1:1、重复领取/败方领取被拒、延迟领取 | ✅ | H3 |
| 全链路守恒对账（发行 = 账户 + 金库，drift < 1e-6） | ✅ | H3（实测 drift ≈ 1.5e-11） |
| 审计 JSON 导出、结构化凭证复制 | ✅ | UI |
| 模拟时钟跟随墙钟、到期盘口 15 秒内自动结算 | ✅ | 修正 #2/#8（原版时钟冻结） |

## 4. 架构（五层解耦）

```
public/                 演示 UI（列表 / 详情 / 创盘向导 / 结算演练控制器）
server.js               原生 http 服务 + REST API（无框架）
src/store/marketEngine.js   盘口生命周期、交易编排、偿付校验、种子盘口
src/core/pmAmm.js           高斯 pm-AMM 数学核心（纯函数，可直接移植）
src/layers/oracle.js        Pyth Hermes 实时层 + 本地模拟降级
src/layers/accounts.js      账户 / 金库 / 流通份额 / 回执（模拟账本）
src/layers/settlement.js    结算判定（Pyth 自动 / 手工裁决）与领奖
scripts/smoke.js            H1–H4 加固断言 + Pyth 双路径 + 手工裁决闭环
scripts/seed-demo.js        2 分钟演示盘口一键注入
```

高斯 pm-AMM 不变量：`f(x,y;L) = (y-x)·Φ((y-x)/L) + L·φ((y-x)/L) − y = 0`，
YES 边际价 `P_YES = Φ((y-x)/L)`；库存差护栏 `|(y−x)/L| ≤ 3.5`；实测交易后残差量级约 1e-12（首笔约 2.7e-12），
随机压力测试 200 笔后最大残差约 1.3e-9，演示脚本宣称的 `< 1e-12` 已按实测放宽为 `< 1e-8`。

## 5. API 速查

| 方法 | 路径 | 用途 |
| :--- | :--- | :--- |
| GET | `/api/health` | 健康检查 + 预言机状态 |
| GET | `/api/bootstrap?trader=…` | 首屏聚合（模板/喂价/盘口/账户/守恒/回执） |
| GET/POST | `/api/markets` | 盘口列表 / 创建盘口 |
| GET | `/api/markets/:id` · `/api/markets/:id/audit` | 盘口详情 / 审计 JSON |
| POST | `/api/markets/:id/quote` · `/trade` · `/settle` · `/claim` · `/fast-forward` | 报价 / 交易 / 结算 / 领奖 / 快进到期 |
| POST | `/api/oracle/sync` · `/tick` · `/set-price` | 拉取 Pyth / 模拟步进 / 手工设价（设价会标记 `manual-override`，不冒充实时源） |
| POST | `/api/clock/advance` | 推进模拟时钟 |
| GET/POST | `/api/account` · `/api/account/faucet` | 账户快照 / 领测试资金 |
| GET | `/api/reconcile` | 守恒对账快照 |

## 6. GPT 评审修正清单（相对原版 `app/`，详见 `../review-gpt.md`）

1. 创盘输入校验：`durationSec` / `liquidity` / `initialProb` / `feeBps` 必须为有限数；`feeBps` 限定 0–10000 bps。
   原版接受 `durationSec="abc"` 会产生 `expiresAt=NaN` 的盘口（可立即结算），接受 `feeBps=-5000` 会让交易者套利。
2. 模拟时钟跟随墙钟走动；15 秒轮询顺带触发到期自动结算（原版时钟冻结，"自动结算"须手动调接口才触发）。
3. 成交时间一律取服务端时钟，删除客户端 `recordTimeMs` 覆盖（原版可凭过去的时间戳在过期盘口上继续交易）。
4. 报价增加与成交一致的状态/到期门（原版可对已结算、已到期盘口正常报价）。
5. 模拟步进不再覆盖真实 Pyth 价与手工设定价（原版 LIVE 模式下随机游走改写实时价，徽标仍显示 `Pyth 实时`）。
6. 手工设价标记 `manual-override`，结算证明如实写 `PYTH_MANUAL_OVERRIDE`（原版人工价冒充 `PYTH_LIVE_AUTO`）。
7. Pyth 结算前检查喂价健康度，拒绝过期价结算（原版结算侧无熔断）。
8. 手工裁决只接受登记的仲裁人（原版任何人可裁决任意手工盘口；本地无签名，此为策略层校验，上链后应改为多签 PDA）。
9. 自动结算单盘口失败不再拖垮整批（跳过并记录原因）。
10. UI：时钟每秒递进、列表视图每 10 秒自动同步；README 补全并纠正奖金池为 $50,000；DEMO_SCRIPT 残差宣称按实测放宽。

## 7. 已知未修复 / 未核实项

- 无链上部署、无钱包连接（赛前如有时间是最优先补强项；本评审未做，需另派工）。
- Pyth 四个 feed ID 未在真实 Hermes 下验证（本机 Hermes 返回 401，见第 2 节）。
- 演示视频脚本（DEMO_SCRIPT.md）中的 GitHub 仓库地址 `github.com/blvesky/eventperps` 未核实是否存在，提交前核对。
- 本地模拟无身份体系：所有接口信任客户端传的地址字符串；修正 #7 只是策略层校验。
