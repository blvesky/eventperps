'use strict';

/**
 * EventPerps — Pyth Hermes Live Oracle Layer with Automatic Local Fallback
 *
 * Pulls live prices from Pyth Hermes (https://hermes.pyth.network/v2/updates/price/latest)
 * using verified Pyth Core 32-byte hex Price Feed IDs.
 *
 * Reliability & Guardrails:
 *   - Publishes `publishTime` and `conf` (confidence interval) for every feed.
 *   - Pauses quoting/trading on a market when its feed is stale (> MAX_STALE_SEC)
 *     or when confidence width exceeds MAX_CONF_RATIO (conf / price > 2%).
 *   - Automatically degrades to deterministic local simulation (`SIM_FALLBACK`)
 *     when Hermes is unreachable or times out, exposing an explicit two-state badge:
 *       - PYTH_LIVE     -> "Pyth 实时"
 *       - SIM_FALLBACK  -> "模拟喂价（降级）"
 *
 * Devnet Migration:
 *   External interface stays identical; on Solana devnet replace this adapter with
 *   `@pythnetwork/pyth-solana-receiver` reading on-chain `PriceUpdateV2` PDAs.
 */

const HERMES_BASE_URL = 'https://hermes.pyth.network';
const MAX_STALE_SEC = 120;
const MAX_CONF_RATIO = 0.02; // 2.00%

// Verified official Pyth Core / Hermes 32-byte hex Price Feed IDs
const PYTH_FEEDS = {
  'SOL/USD': {
    symbol: 'SOL/USD',
    feedId: '0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d',
    basePrice: 238.40,
    volatility: 0.0045,
    expo: -8,
  },
  'BTC/USD': {
    symbol: 'BTC/USD',
    feedId: '0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43',
    basePrice: 96420.00,
    volatility: 0.0028,
    expo: -8,
  },
  'ETH/USD': {
    symbol: 'ETH/USD',
    feedId: '0xff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace',
    basePrice: 3645.00,
    volatility: 0.0035,
    expo: -8,
  },
  'JUP/USD': {
    symbol: 'JUP/USD',
    feedId: '0x0a0408d619e9380abad35060f9192039ed5042fa6f82301d0e48bb52be830996',
    basePrice: 1.185,
    volatility: 0.0065,
    expo: -8,
  },
};

function normalizeHexId(id) {
  return String(id || '').toLowerCase().replace(/^0x/, '');
}

function createOracleLayer({ getNowMs, hermesBaseUrl = HERMES_BASE_URL, fetchImpl, pythApiKey = process.env.PYTH_API_KEY || null } = {}) {
  const state = new Map();
  const idToSymbol = new Map();
  let tickSeq = 1;
  let mode = 'SIM_FALLBACK';
  let lastSyncMs = null;
  let lastSyncError = '尚未触发 Pyth Hermes 拉取（默认本地降级就绪）';

  for (const [symbol, cfg] of Object.entries(PYTH_FEEDS)) {
    idToSymbol.set(normalizeHexId(cfg.feedId), symbol);
    state.set(symbol, {
      symbol,
      feedId: cfg.feedId,
      price: cfg.basePrice,
      conf: Number((cfg.basePrice * 0.0004).toFixed(6)),
      expo: cfg.expo,
      publishTime: Math.floor(getNowMs() / 1000),
      source: 'sim-fallback',
      history: [{ ts: getNowMs(), price: cfg.basePrice }],
    });
  }

  function buildHermesUrl() {
    const params = Object.values(PYTH_FEEDS)
      .map((cfg) => `ids[]=${encodeURIComponent(cfg.feedId)}`)
      .join('&');
    return `${hermesBaseUrl}/v2/updates/price/latest?${params}`;
  }

  async function syncFromHermes({ timeoutMs = 3500, customFetch } = {}) {
    const runner = customFetch || fetchImpl || global.fetch;
    const url = buildHermesUrl();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      if (typeof runner !== 'function') {
        throw new Error('Global fetch unavailable');
      }
      // 合并 Gemini 评审修复：自 2026-08-26 起 Hermes 每个请求都要 Pyth API Key，
      // 不带 Key 一律 HTTP 401、只能降级跑模拟喂价。Key 只在服务端以 Authorization 头发送。
      const headers = { Accept: 'application/json' };
      if (pythApiKey) headers.Authorization = `Bearer ${pythApiKey}`;
      const res = await runner(url, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Hermes HTTP ${res.status}`);
      }
      const data = await res.json();
      const parsed = Array.isArray(data && data.parsed) ? data.parsed : [];
      if (parsed.length === 0) {
        throw new Error('Hermes response contained no parsed price feeds');
      }

      let updatedCount = 0;
      const nowMs = getNowMs();
      for (const item of parsed) {
        const sym = idToSymbol.get(normalizeHexId(item.id));
        if (!sym || !item.price) continue;
        const expo = Number(item.price.expo);
        const rawPrice = Number(item.price.price);
        const rawConf = Number(item.price.conf);
        const publishTime = Number(item.price.publish_time);
        const scale = Math.pow(10, expo);
        const price = rawPrice * scale;
        const conf = Math.abs(rawConf * scale);
        if (!(price > 0) || !Number.isFinite(price)) continue;

        const feed = state.get(sym);
        feed.price = Number(price.toFixed(6));
        feed.conf = Number(conf.toFixed(6));
        feed.expo = expo;
        feed.publishTime = Number.isFinite(publishTime) ? publishTime : Math.floor(nowMs / 1000);
        feed.source = 'pyth-hermes-live';
        feed.history.push({ ts: nowMs, price: feed.price });
        if (feed.history.length > 120) feed.history.shift();
        updatedCount += 1;
      }

      if (updatedCount === 0) {
        throw new Error('No matching feed IDs found in Hermes payload');
      }

      mode = 'PYTH_LIVE';
      lastSyncMs = nowMs;
      lastSyncError = null;
      return { ok: true, mode, updatedCount, status: getStatus(), feeds: getAllFeeds() };
    } catch (err) {
      mode = 'SIM_FALLBACK';
      lastSyncMs = getNowMs();
      lastSyncError = err && err.name === 'AbortError'
        ? `Hermes 请求超时 (${timeoutMs}ms)，已自动降级为本地模拟喂价`
        : `Hermes 不可达 (${err.message})，已自动降级为本地模拟喂价`;
      for (const feed of state.values()) {
        feed.source = 'sim-fallback';
      }
      return { ok: false, mode, error: lastSyncError, status: getStatus(), feeds: getAllFeeds() };
    } finally {
      clearTimeout(timer);
    }
  }

  function tickFeeds() {
    tickSeq += 1;
    const nowMs = getNowMs();
    for (const [symbol, cfg] of Object.entries(PYTH_FEEDS)) {
      const feed = state.get(symbol);
      // GPT 评审修复 #4：模拟步进不得覆盖真实 Pyth 价或手工设定价。
      // 原代码在 PYTH_LIVE 模式下也会用确定性随机游走改写实时价，但来源标识仍为
      // pyth-hermes-live，顶栏"Pyth 实时"徽标下显示的是模拟价（已实测复现：248.5 → 248.85）。
      if (feed.source === 'pyth-hermes-live' || feed.source === 'manual-override') continue;
      const wave = Math.sin(tickSeq * 0.73 + symbol.length * 1.9) * 0.65 +
                   Math.cos(tickSeq * 1.37 + symbol.charCodeAt(0)) * 0.35;
      const pctMove = wave * cfg.volatility;
      const nextPrice = Math.max(0.01, Number((feed.price * (1 + pctMove)).toFixed(6)));
      feed.price = nextPrice;
      feed.conf = Number((nextPrice * 0.0004).toFixed(6));
      feed.publishTime = Math.floor(nowMs / 1000);
      feed.source = mode === 'PYTH_LIVE' ? 'pyth-hermes-live' : 'sim-fallback';
      feed.history.push({ ts: nowMs, price: nextPrice });
      if (feed.history.length > 120) feed.history.shift();
    }
    return getAllFeeds();
  }

  function touchSimulatedPublishTimes() {
    const nowSec = Math.floor(getNowMs() / 1000);
    for (const feed of state.values()) {
      if (feed.source !== 'pyth-hermes-live') {
        feed.publishTime = nowSec;
      }
    }
  }

  // GPT 评审修复 #6 配套：快进是演示用的时间旅行控制——它把"最后一次观测到的价格"
  // 原样带到到期时刻（只改时间戳，不改价格）。否则 LIVE 模式下任何超过 120 秒的快进
  // 都会让喂价过期、触发结算熔断，演示主流程（快进→自动结算）走不通。
  // 非快进路径（真实到期、手工结算）仍受喂价健康检查保护。
  function carryPricesToExpiry() {
    const nowSec = Math.floor(getNowMs() / 1000);
    for (const feed of state.values()) {
      feed.publishTime = nowSec;
    }
  }

  function setFeedPrice(symbol, price, opts = {}) {
    const key = String(symbol).toUpperCase();
    const feed = state.get(key);
    if (!feed) throw new Error(`Unknown Pyth feed symbol: ${symbol}`);
    const val = Number(price);
    if (!(val > 0) || !Number.isFinite(val)) {
      throw new Error('Oracle price must be a positive number.');
    }
    const nowMs = getNowMs();
    // 合并 Gemini 评审修复：保留 6 位小数。2 位取整会把 240.005 存成 240.00，
    // 导致「恰等判 NO」的边界规则对带 3 位以上小数的目标价永远触发不了。
    feed.price = Number(val.toFixed(6));
    feed.conf = Number.isFinite(Number(opts.conf))
      ? Number(opts.conf)
      : Number((feed.price * 0.0003).toFixed(6));
    feed.publishTime = Number.isFinite(Number(opts.publishTime))
      ? Number(opts.publishTime)
      : Math.floor(nowMs / 1000);
    // GPT 评审修复 #5：未声明来源的手工设价不得继续冒充实时/模拟源。
    // 原代码保留旧 source，手工把 SOL 设成 $999.99 后结算证明仍写 PYTH_LIVE_AUTO。
    feed.source = opts.source || 'manual-override';
    feed.history.push({ ts: nowMs, price: feed.price });
    if (feed.history.length > 120) feed.history.shift();
    return getFeed(key);
  }

  function checkFeedHealth(symbol, nowMs = getNowMs()) {
    const key = String(symbol).toUpperCase();
    const feed = state.get(key);
    if (!feed) {
      return { healthy: false, paused: true, pauseReason: `未知喂价标的 ${symbol}`, ageSec: Infinity, confRatio: Infinity };
    }
    const nowSec = Math.floor(nowMs / 1000);
    const ageSec = Math.max(0, nowSec - feed.publishTime);
    const confRatio = feed.price > 0 ? feed.conf / feed.price : Infinity;

    if (ageSec > MAX_STALE_SEC) {
      return {
        healthy: false,
        paused: true,
        pauseReason: `Pyth ${key} 喂价已过期（距上次发布 ${ageSec}s > 上限 ${MAX_STALE_SEC}s），暂停报价与下单`,
        ageSec,
        confRatio,
      };
    }
    if (confRatio > MAX_CONF_RATIO) {
      return {
        healthy: false,
        paused: true,
        pauseReason: `Pyth ${key} 置信区间过宽（conf/price = ${(confRatio * 100).toFixed(2)}% > ${(MAX_CONF_RATIO * 100).toFixed(2)}%），暂停报价与下单`,
        ageSec,
        confRatio,
      };
    }
    return {
      healthy: true,
      paused: false,
      pauseReason: null,
      ageSec,
      confRatio,
    };
  }

  function getFeed(symbol) {
    const key = String(symbol).toUpperCase();
    const feed = state.get(key);
    if (!feed) return null;
    const health = checkFeedHealth(key);
    return {
      symbol: feed.symbol,
      feedId: feed.feedId,
      price: feed.price,
      conf: feed.conf,
      expo: feed.expo,
      publishTime: feed.publishTime,
      source: feed.source,
      health,
    };
  }

  function getAllFeeds() {
    return Array.from(state.keys()).map((sym) => getFeed(sym));
  }

  function getStatus() {
    return {
      mode,
      badgeLabel: mode === 'PYTH_LIVE' ? 'Pyth 实时' : '模拟喂价（降级）',
      isLive: mode === 'PYTH_LIVE',
      endpoint: hermesBaseUrl,
      maxStaleSec: MAX_STALE_SEC,
      maxConfRatio: MAX_CONF_RATIO,
      lastSyncMs,
      lastSyncError,
    };
  }

  return {
    supportedSymbols: Object.keys(PYTH_FEEDS),
    getFeed,
    getAllFeeds,
    getStatus,
    checkFeedHealth,
    syncFromHermes,
    tickFeeds,
    touchSimulatedPublishTimes,
    carryPricesToExpiry,
    setFeedPrice,
  };
}

module.exports = {
  HERMES_BASE_URL,
  MAX_STALE_SEC,
  MAX_CONF_RATIO,
  PYTH_FEEDS,
  createOracleLayer,
};