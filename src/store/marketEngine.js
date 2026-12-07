'use strict';

const pmAmm = require('../core/pmAmm');
const { createOracleLayer } = require('../layers/oracle');
const { createAccountsLayer } = require('../layers/accounts');
const { createSettlementLayer } = require('../layers/settlement');

const MARKET_TEMPLATES = [
  {
    id: 'crypto-price',
    category: 'CRYPTO_PRICE',
    label: '币价涨跌（Pyth 自动结算）',
    shortLabel: '币价 / Pyth',
    defaultQuestion: 'SOL 在 1 小时后是否涨过 $240.00？',
    defaultDurationSec: 3600,
    defaultLiquidity: 1500,
    defaultInitialProb: 0.5,
    resolutionType: 'PYTH_PRICE',
    defaultSymbol: 'SOL/USD',
    defaultOperator: '>',
    defaultTargetPrice: 240,
    sourceNote: 'Pyth Hermes 实时喂价到期自动判定（恰等目标价判 NO），0 人工干预',
  },
  {
    id: 'sports',
    category: 'SPORTS',
    label: '体育赛事（主办方裁决）',
    shortLabel: '体育 / 裁决',
    defaultQuestion: 'NBA 常规赛：湖人本场是否净胜 5 分以上？',
    defaultDurationSec: 7200,
    defaultLiquidity: 1200,
    defaultInitialProb: 0.48,
    resolutionType: 'MANUAL',
    sourceNote: '以 NBA 官方终场技术统计为准，主办方多签确认结算',
  },
  {
    id: 'governance',
    category: 'GOVERNANCE',
    label: '链上治理（提案结果）',
    shortLabel: '治理 / DAO',
    defaultQuestion: 'Solana SIMD-0228 通胀动态调整提案本轮投票是否通过？',
    defaultDurationSec: 14400,
    defaultLiquidity: 2000,
    defaultInitialProb: 0.61,
    resolutionType: 'MANUAL',
    sourceNote: '以 Realms / Solana Validator 链上投票最终快照为准',
  },
];

function createMarketEngine({ startTimeMs, hermesBaseUrl, fetchImpl, pythApiKey } = {}) {
  // GPT 评审修复 #2：模拟时钟跟随墙钟走动（原代码 simNowMs 冻结，除非调 API，
  // 导致 UI 倒计时静止、"到期自动结算"永远不会自己触发）。
  const simBaseMs = Number.isFinite(startTimeMs) ? startTimeMs : Date.now();
  const wallBaseMs = Date.now();
  let manualOffsetMs = 0;
  const getNowMs = () => simBaseMs + manualOffsetMs + (Date.now() - wallBaseMs);
  function setSimNowMs(v) {
    manualOffsetMs = v - simBaseMs - (Date.now() - wallBaseMs);
  }

  const oracle = createOracleLayer({ getNowMs, hermesBaseUrl, fetchImpl, pythApiKey });
  const accounts = createAccountsLayer({ getNowMs });
  const settlement = createSettlementLayer({ oracle, accounts, getNowMs });

  const markets = new Map();
  let marketSeq = 100;

  function createMarket(input) {
    const question = String(input.question || '').trim();
    if (question.length < 4) {
      throw new Error('盘口问题至少需要 4 个字符。');
    }

    const category = ['CRYPTO_PRICE', 'SPORTS', 'GOVERNANCE'].includes(input.category)
      ? input.category
      : 'CRYPTO_PRICE';

    // GPT 评审修复 #1：拒绝非有限数输入；费率限定 [0, 10000] bps。
    // 原代码接受 durationSec="abc" 会产生 expiresAt=NaN 的盘口（永不过期却可立即结算），
    // 接受 feeBps=-5000 会让交易者以负费率套利（实测 100 tUSDC 得 279 份而非约 199 份）。
    function finiteNumber(value, name) {
      const n = Number(value);
      if (!Number.isFinite(n)) throw new Error(`${name} 必须为有限数字。`);
      return n;
    }
    const durationSec = Math.max(30, Math.min(30 * 86400, finiteNumber(input.durationSec ?? 3600, 'durationSec')));
    const liquidity = Math.max(200, Math.min(100000, finiteNumber(input.liquidity ?? 1500, 'liquidity')));
    const initialProb = Math.min(0.92, Math.max(0.08, finiteNumber(input.initialProb ?? 0.5, 'initialProb')));
    const feeBpsRaw = input.feeBps === undefined || input.feeBps === null
      ? pmAmm.DEFAULT_FEE_BPS
      : finiteNumber(input.feeBps, 'feeBps');
    if (feeBpsRaw < 0 || feeBpsRaw > 10000) {
      throw new Error('feeBps 必须在 0–10000 bps（0%–100%）之间。');
    }
    const feeBps = feeBpsRaw;
    const creator = String(input.creator || 'demo-trader-1').trim();

    let resolution;
    const resType = String(input.resolutionType || (category === 'CRYPTO_PRICE' ? 'PYTH_PRICE' : 'MANUAL')).toUpperCase();
    if (resType === 'PYTH_PRICE') {
      const symbol = String(input.symbol || 'SOL/USD').toUpperCase();
      const feed = oracle.getFeed(symbol);
      if (!feed) {
        throw new Error(`不支持的 Pyth 喂价标的: ${symbol}`);
      }
      const operator = input.operator === '<' || input.operator === '<=' ? '<' : '>';
      const targetPrice = Number(input.targetPrice);
      if (!(targetPrice > 0) || !Number.isFinite(targetPrice)) {
        throw new Error('目标价格必须为正数。');
      }
      resolution = {
        type: 'PYTH_PRICE',
        symbol,
        feedId: feed.feedId,
        operator,
        targetPrice,
        sourceNote: `Pyth ${symbol} ${operator} $${targetPrice}（恰等判 NO）`,
      };
    } else {
      resolution = {
        type: 'MANUAL',
        arbiter: creator,
        sourceNote: String(input.sourceNote || '主办方 / 多签仲裁按公开结果结算').trim(),
      };
    }

    marketSeq += 1;
    const id = `EP-${marketSeq}`;
    const createdAt = getNowMs();
    const expiresAt = createdAt + durationSec * 1000;
    const pool = pmAmm.initPool({ initialProb, liquidity, feeBps });

    // Hardening #4: Lock ceiling of max external collateral upper bound (ceil(L * phi(0)) at p=0.5)
    const seedCollateralUsdc = pmAmm.requiredSeedCollateral(pool);
    accounts.initVault(id, seedCollateralUsdc);

    const market = {
      id,
      question,
      category,
      creator,
      createdAt,
      expiresAt,
      durationSec,
      status: 'OPEN',
      settledAt: null,
      winningOutcome: null,
      settlementProof: null,
      settlementReceipt: null,
      resolution,
      pool,
      seedCollateralUsdc,
      priceHistory: [
        {
          ts: createdAt,
          priceYes: Number(pool.priceYes.toFixed(6)),
          priceNo: Number(pool.priceNo.toFixed(6)),
          volumeUsdc: 0,
          side: 'INIT',
        },
      ],
      trades: [],
    };

    markets.set(id, market);
    const receipt = accounts.recordReceipt('CREATE_MARKET', id, creator, {
      question,
      category,
      liquidity,
      initialProb,
      seedCollateralUsdc,
      expiresAt,
      resolutionType: resolution.type,
    });
    market.createReceipt = receipt;

    return { market: formatMarket(market), receipt };
  }

  function getRawMarket(marketId) {
    const m = markets.get(marketId);
    if (!m) throw new Error(`盘口 ${marketId} 不存在。`);
    return m;
  }

  function getMarketFeedHealth(m) {
    if (m.resolution.type !== 'PYTH_PRICE') {
      return { healthy: true, paused: false, pauseReason: null, ageSec: 0, confRatio: 0 };
    }
    return oracle.checkFeedHealth(m.resolution.symbol, getNowMs());
  }

  function assertOracleTradable(m) {
    if (m.status !== 'OPEN') return;
    const health = getMarketFeedHealth(m);
    if (health.paused) {
      throw new Error(health.pauseReason);
    }
  }

  function assertPreTradeSolvency(marketId, { deltaVaultUsdc, deltaCircYes, deltaCircNo }) {
    const vaultAfter = accounts.getVaultBalance(marketId) + deltaVaultUsdc;
    const circ = accounts.getCirculatingShares(marketId);
    const yesAfter = circ.yes + deltaCircYes;
    const noAfter = circ.no + deltaCircNo;
    const worstCaseLiability = Math.max(yesAfter, noAfter);
    if (vaultAfter + 1e-6 < worstCaseLiability) {
      throw new Error(
        `金库偿付校验未通过：交易后金库 $${vaultAfter.toFixed(4)} 不足覆盖最大流通兑付 $${worstCaseLiability.toFixed(4)}。`
      );
    }
  }

  function quoteTrade(marketId, { action = 'BUY', outcome = 'YES', amount }) {
    const m = getRawMarket(marketId);
    // GPT 评审修复：报价与成交保持同一状态门（原代码可对已结算/已到期盘口正常报价）。
    if (m.status !== 'OPEN') {
      throw new Error(`盘口 ${marketId} 已结算（结果：${m.winningOutcome}），无法报价。`);
    }
    if (getNowMs() >= m.expiresAt) {
      throw new Error(`盘口 ${marketId} 已到期，请先触发结算。`);
    }
    assertOracleTradable(m);
    const act = String(action).toUpperCase();
    if (act === 'BUY') {
      return pmAmm.quoteBuy(m.pool, outcome, Number(amount));
    }
    if (act === 'SELL') {
      return pmAmm.quoteSell(m.pool, outcome, Number(amount));
    }
    throw new Error(`Unsupported action: ${action}`);
  }

  function executeTrade(marketId, { address = 'demo-trader-1', action = 'BUY', outcome = 'YES', amount }) {
    const m = getRawMarket(marketId);
    // GPT 评审修复 #3：成交时间一律取服务端模拟时钟。原代码接受客户端 recordTimeMs，
    // 传入过去的时间戳即可绕过"已到期"检查、在过期盘口上继续交易（已实测复现）。
    const nowMs = getNowMs();

    if (m.status !== 'OPEN') {
      throw new Error(`盘口 ${marketId} 已结算（结果：${m.winningOutcome}），无法继续交易。`);
    }
    if (nowMs >= m.expiresAt) {
      throw new Error(`盘口 ${marketId} 已到期，请先触发结算。`);
    }
    assertOracleTradable(m);

    const act = String(action).toUpperCase();
    const side = String(outcome).toUpperCase();
    const qty = Number(amount);

    if (act === 'BUY') {
      const quote = pmAmm.quoteBuy(m.pool, side, qty);
      assertPreTradeSolvency(m.id, {
        deltaVaultUsdc: quote.amountUsdc,
        deltaCircYes: side === 'YES' ? quote.sharesOut : 0,
        deltaCircNo: side === 'NO' ? quote.sharesOut : 0,
      });

      accounts.debitUsdcToVault(address, m.id, quote.amountUsdc);
      accounts.creditShares(address, m.id, side, quote.sharesOut, quote.amountUsdc);
      m.pool = quote.nextPool;

      const receipt = accounts.recordReceipt('BUY_OUTCOME', m.id, address, {
        outcome: side,
        amountUsdc: Number(quote.amountUsdc.toFixed(6)),
        feeUsdc: Number(quote.feeUsdc.toFixed(6)),
        sharesOut: Number(quote.sharesOut.toFixed(6)),
        avgPrice: Number(quote.avgPrice.toFixed(6)),
        priceYesAfter: Number(quote.priceYesAfter.toFixed(6)),
        slippageBps: Number(quote.slippageBps.toFixed(2)),
      });

      const tradeRecord = {
        id: receipt.signature.slice(0, 14),
        ts: nowMs,
        address,
        action: 'BUY',
        outcome: side,
        amountUsdc: Number(quote.amountUsdc.toFixed(4)),
        shares: Number(quote.sharesOut.toFixed(4)),
        avgPrice: Number(quote.avgPrice.toFixed(4)),
        priceYesAfter: Number(quote.priceYesAfter.toFixed(6)),
        slippageBps: Number(quote.slippageBps.toFixed(2)),
        feeUsdc: Number(quote.feeUsdc.toFixed(4)),
        signature: receipt.signature,
        slot: receipt.slot,
      };
      m.trades.unshift(tradeRecord);
      m.priceHistory.push({
        ts: nowMs,
        priceYes: Number(quote.priceYesAfter.toFixed(6)),
        priceNo: Number(quote.priceNoAfter.toFixed(6)),
        volumeUsdc: Number(m.pool.totalVolumeUsdc.toFixed(4)),
        side: `BUY_${side}`,
      });

      return {
        trade: tradeRecord,
        quote: sanitizeQuote(quote),
        market: formatMarket(m),
        account: accounts.getAccountSnapshot(address),
        receipt,
      };
    }

    if (act === 'SELL') {
      const quote = pmAmm.quoteSell(m.pool, side, qty);
      assertPreTradeSolvency(m.id, {
        deltaVaultUsdc: -quote.netUsdcOut,
        deltaCircYes: side === 'YES' ? -quote.sharesIn : 0,
        deltaCircNo: side === 'NO' ? -quote.sharesIn : 0,
      });

      accounts.debitShares(address, m.id, side, quote.sharesIn);
      accounts.creditUsdcFromVault(address, m.id, quote.netUsdcOut);
      m.pool = quote.nextPool;

      const receipt = accounts.recordReceipt('SELL_OUTCOME', m.id, address, {
        outcome: side,
        sharesIn: Number(quote.sharesIn.toFixed(6)),
        netUsdcOut: Number(quote.netUsdcOut.toFixed(6)),
        feeUsdc: Number(quote.feeUsdc.toFixed(6)),
        avgPrice: Number(quote.avgPrice.toFixed(6)),
        priceYesAfter: Number(quote.priceYesAfter.toFixed(6)),
        slippageBps: Number(quote.slippageBps.toFixed(2)),
      });

      const tradeRecord = {
        id: receipt.signature.slice(0, 14),
        ts: nowMs,
        address,
        action: 'SELL',
        outcome: side,
        amountUsdc: Number(quote.netUsdcOut.toFixed(4)),
        shares: Number(quote.sharesIn.toFixed(4)),
        avgPrice: Number(quote.avgPrice.toFixed(4)),
        priceYesAfter: Number(quote.priceYesAfter.toFixed(6)),
        slippageBps: Number(quote.slippageBps.toFixed(2)),
        feeUsdc: Number(quote.feeUsdc.toFixed(4)),
        signature: receipt.signature,
        slot: receipt.slot,
      };
      m.trades.unshift(tradeRecord);
      m.priceHistory.push({
        ts: nowMs,
        priceYes: Number(quote.priceYesAfter.toFixed(6)),
        priceNo: Number(quote.priceNoAfter.toFixed(6)),
        volumeUsdc: Number(m.pool.totalVolumeUsdc.toFixed(4)),
        side: `SELL_${side}`,
      });

      return {
        trade: tradeRecord,
        quote: sanitizeQuote(quote),
        market: formatMarket(m),
        account: accounts.getAccountSnapshot(address),
        receipt,
      };
    }

    throw new Error(`Unsupported action: ${action}`);
  }

  function sanitizeQuote(q) {
    const { nextPool, ...rest } = q;
    return {
      ...rest,
      nextReserves: {
        x: Number(nextPool.x.toFixed(6)),
        y: Number(nextPool.y.toFixed(6)),
        L: nextPool.L,
      },
    };
  }

  function settleMarket(marketId, opts = {}) {
    const m = getRawMarket(marketId);
    const result = settlement.settleMarket(m, opts);
    return {
      alreadySettled: result.alreadySettled,
      market: formatMarket(result.market),
      receipt: result.receipt,
    };
  }

  function autoSettleExpired() {
    const nowMs = getNowMs();
    const settled = [];
    for (const m of markets.values()) {
      if (m.status === 'OPEN' && m.resolution.type === 'PYTH_PRICE' && nowMs >= m.expiresAt) {
        // GPT 评审修复：单个盘口结算失败（如喂价过期被熔断）不得拖垮整批自动结算。
        try {
          const res = settlement.settleMarket(m, { settler: 'pyth-auto-keeper' });
          if (!res.alreadySettled) {
            settled.push({
              marketId: m.id,
              winningOutcome: m.winningOutcome,
              proof: m.settlementProof,
              signature: res.receipt.signature,
            });
          }
        } catch (err) {
          settled.push({ marketId: m.id, skipped: true, reason: err.message });
        }
      }
    }
    return settled;
  }

  function claimMarketPayout(marketId, address = 'demo-trader-1') {
    const m = getRawMarket(marketId);
    const claim = settlement.claimPayout(m, address);
    return {
      claim,
      market: formatMarket(m),
      account: accounts.getAccountSnapshot(address),
    };
  }

  function advanceClock(seconds) {
    const deltaSec = Math.max(1, Math.min(30 * 86400, Number(seconds || 60)));
    manualOffsetMs += deltaSec * 1000;
    oracle.tickFeeds();
    const autoSettled = autoSettleExpired();
    return {
      simNowMs: getNowMs(),
      advancedSeconds: deltaSec,
      autoSettled,
      feeds: oracle.getAllFeeds(),
      oracleStatus: oracle.getStatus(),
    };
  }

  function fastForwardToMarketExpiry(marketId) {
    const m = getRawMarket(marketId);
    if (getNowMs() < m.expiresAt) {
      setSimNowMs(m.expiresAt + 2000);
      oracle.carryPricesToExpiry();
    }
    const autoSettled = autoSettleExpired();
    return {
      simNowMs: getNowMs(),
      market: formatMarket(m),
      autoSettled,
      feeds: oracle.getAllFeeds(),
      oracleStatus: oracle.getStatus(),
    };
  }

  function formatMarket(m) {
    const nowMs = getNowMs();
    const remainingMs = Math.max(0, m.expiresAt - nowMs);
    const liveFeed = m.resolution.type === 'PYTH_PRICE' ? oracle.getFeed(m.resolution.symbol) : null;
    const feedHealth = getMarketFeedHealth(m);
    const residual = pmAmm.invariantResidual(m.pool);
    const circ = accounts.getCirculatingShares(m.id);
    return {
      id: m.id,
      question: m.question,
      category: m.category,
      creator: m.creator,
      createdAt: m.createdAt,
      expiresAt: m.expiresAt,
      durationSec: m.durationSec,
      remainingMs,
      isExpired: nowMs >= m.expiresAt,
      status: m.status,
      settledAt: m.settledAt,
      winningOutcome: m.winningOutcome,
      settlementProof: m.settlementProof,
      settlementReceipt: m.settlementReceipt,
      createReceipt: m.createReceipt,
      resolution: m.resolution,
      liveOracleFeed: liveFeed,
      feedHealth,
      seedCollateralUsdc: m.seedCollateralUsdc,
      pool: {
        x: Number(m.pool.x.toFixed(6)),
        y: Number(m.pool.y.toFixed(6)),
        L: m.pool.L,
        feeBps: m.pool.feeBps,
        priceYes: Number(m.pool.priceYes.toFixed(6)),
        priceNo: Number(m.pool.priceNo.toFixed(6)),
        poolValueUsdc: Number(pmAmm.poolValue(m.pool).toFixed(4)),
        vaultUsdc: Number(accounts.getVaultBalance(m.id).toFixed(4)),
        circulatingYes: Number(circ.yes.toFixed(4)),
        circulatingNo: Number(circ.no.toFixed(4)),
        collectedFees: Number(m.pool.collectedFees.toFixed(4)),
        totalVolumeUsdc: Number(m.pool.totalVolumeUsdc.toFixed(4)),
        tradeCount: m.pool.tradeCount,
        invariantResidual: Number(residual.toExponential(3)),
      },
      priceHistory: m.priceHistory,
      trades: m.trades.slice(0, 40),
    };
  }

  function listMarkets({ category, status } = {}) {
    return Array.from(markets.values())
      .filter((m) => (!category || category === 'ALL' || m.category === category))
      .filter((m) => (!status || status === 'ALL' || m.status === status))
      .sort((a, b) => {
        if (a.status !== b.status) return a.status === 'OPEN' ? -1 : 1;
        return a.expiresAt - b.expiresAt;
      })
      .map(formatMarket);
  }

  function exportMarketAudit(marketId) {
    const m = formatMarket(getRawMarket(marketId));
    return {
      schema: 'eventperps.market.audit.v1',
      exportedAt: new Date(getNowMs()).toISOString(),
      simClockMs: getNowMs(),
      oracleStatus: oracle.getStatus(),
      conservation: accounts.getConservationSnapshot(),
      ammEngine: {
        model: 'Gaussian pm-AMM (Static Invariant)',
        formula: '(y - x) * Phi((y - x)/L) + L * phi((y - x)/L) - y = 0',
        invariantResidual: m.pool.invariantResidual,
        maxZ: pmAmm.MAX_Z,
      },
      market: m,
      receipts: accounts.getReceipts({ marketId: m.id, limit: 100 }),
    };
  }

  function seedInitialMarkets() {
    const seedSpecs = [
      {
        question: 'SOL 在 1 小时后是否涨过 $240.00？',
        category: 'CRYPTO_PRICE',
        resolutionType: 'PYTH_PRICE',
        symbol: 'SOL/USD',
        operator: '>',
        targetPrice: 240,
        durationSec: 3600,
        liquidity: 1800,
        initialProb: 0.48,
        seedTrades: [
          { trader: 'mm-alpha', side: 'YES', amount: 180 },
          { trader: 'mm-beta', side: 'NO', amount: 95 },
          { trader: 'mm-alpha', side: 'YES', amount: 240 },
          { trader: 'mm-gamma', side: 'YES', amount: 140 },
          { trader: 'mm-beta', side: 'NO', amount: 160 },
        ],
      },
      {
        question: 'BTC 在 4 小时后是否涨过 $97,000？',
        category: 'CRYPTO_PRICE',
        resolutionType: 'PYTH_PRICE',
        symbol: 'BTC/USD',
        operator: '>',
        targetPrice: 97000,
        durationSec: 14400,
        liquidity: 2600,
        initialProb: 0.44,
        seedTrades: [
          { trader: 'mm-beta', side: 'NO', amount: 220 },
          { trader: 'mm-alpha', side: 'YES', amount: 310 },
          { trader: 'mm-gamma', side: 'YES', amount: 270 },
          { trader: 'mm-beta', side: 'NO', amount: 110 },
        ],
      },
      {
        question: 'JUP 在 2 小时后是否涨过 $1.20？',
        category: 'CRYPTO_PRICE',
        resolutionType: 'PYTH_PRICE',
        symbol: 'JUP/USD',
        operator: '>',
        targetPrice: 1.2,
        durationSec: 7200,
        liquidity: 1200,
        initialProb: 0.41,
        seedTrades: [
          { trader: 'mm-gamma', side: 'YES', amount: 130 },
          { trader: 'mm-beta', side: 'NO', amount: 190 },
          { trader: 'mm-alpha', side: 'YES', amount: 210 },
        ],
      },
      {
        question: 'Solana SIMD-0228 动态通胀提案本轮验证者投票是否通过？',
        category: 'GOVERNANCE',
        resolutionType: 'MANUAL',
        sourceNote: '以 Solana Validator 链上投票最终快照为准',
        durationSec: 21600,
        liquidity: 2200,
        initialProb: 0.58,
        seedTrades: [
          { trader: 'mm-alpha', side: 'YES', amount: 260 },
          { trader: 'mm-beta', side: 'NO', amount: 140 },
          { trader: 'mm-gamma', side: 'YES', amount: 190 },
        ],
      },
      {
        question: 'NBA 常规赛焦点战：勇士本场三分命中数是否超过 16 记？',
        category: 'SPORTS',
        resolutionType: 'MANUAL',
        sourceNote: '以 NBA 官方终场 Box Score 数据为准',
        durationSec: 10800,
        liquidity: 1400,
        initialProb: 0.53,
        seedTrades: [
          { trader: 'mm-beta', side: 'NO', amount: 175 },
          { trader: 'mm-gamma', side: 'YES', amount: 120 },
          { trader: 'mm-alpha', side: 'NO', amount: 90 },
        ],
      },
    ];

    ['mm-alpha', 'mm-beta', 'mm-gamma'].forEach((bot) => accounts.ensureAccount(bot));

    const baseNow = getNowMs();
    seedSpecs.forEach((spec, idx) => {
      setSimNowMs(baseNow - (25 - idx * 2) * 60 * 1000);
      oracle.touchSimulatedPublishTimes();
      const { market } = createMarket({
        ...spec,
        creator: 'eventperps-seed',
      });
      const raw = markets.get(market.id);
      raw.expiresAt = baseNow + spec.durationSec * 1000;

      const stepMs = Math.floor(((baseNow - getNowMs()) * 0.85) / Math.max(1, spec.seedTrades.length));
      spec.seedTrades.forEach((t) => {
        manualOffsetMs += stepMs;
        oracle.touchSimulatedPublishTimes();
        executeTrade(market.id, {
          address: t.trader,
          action: 'BUY',
          outcome: t.side,
          amount: t.amount,
        });
      });
    });

    setSimNowMs(baseNow);
    oracle.touchSimulatedPublishTimes();
    accounts.ensureAccount('demo-trader-1');
  }

  seedInitialMarkets();

  return {
    templates: MARKET_TEMPLATES,
    getNowMs,
    oracle,
    accounts,
    createMarket,
    listMarkets,
    getMarket: (id) => formatMarket(getRawMarket(id)),
    quoteTrade,
    executeTrade,
    settleMarket,
    autoSettleExpired,
    claimMarketPayout,
    advanceClock,
    fastForwardToMarketExpiry,
    exportMarketAudit,
  };
}

module.exports = {
  MARKET_TEMPLATES,
  createMarketEngine,
};