'use strict';

const assert = require('assert');
const pmAmm = require('../src/core/pmAmm');
const { PYTH_FEEDS } = require('../src/layers/oracle');
const { createMarketEngine } = require('../src/store/marketEngine');
const { createAppServer } = require('../server');

async function httpJson(baseUrl, path, options = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json();
  return { status: res.status, data };
}

async function verifyH1ReversibleSell(baseUrl) {
  const created = await httpJson(baseUrl, '/api/markets', {
    method: 'POST',
    body: JSON.stringify({
      question: 'H1 可逆卖出校验盘口：SOL 是否涨过 $250？',
      category: 'CRYPTO_PRICE',
      initialProb: 0.5,
      durationSec: 3600,
      liquidity: 1500,
      feeBps: 0,
      resolutionType: 'PYTH_PRICE',
      symbol: 'SOL/USD',
      operator: '>',
      targetPrice: 250,
      creator: 'h1-creator',
    }),
  });
  assert.strictEqual(created.status, 201);
  const marketId = created.data.market.id;
  const poolBefore = created.data.market.pool;
  const accBefore = (await httpJson(baseUrl, '/api/account?trader=h1-trader')).data.account;

  const buyRes = await httpJson(baseUrl, `/api/markets/${marketId}/trade`, {
    method: 'POST',
    body: JSON.stringify({ address: 'h1-trader', action: 'BUY', outcome: 'YES', amount: 250 }),
  });
  assert.strictEqual(buyRes.status, 200);
  const exactShares = buyRes.data.quote.sharesOut;

  const oversell = await httpJson(baseUrl, `/api/markets/${marketId}/trade`, {
    method: 'POST',
    body: JSON.stringify({ address: 'h1-trader', action: 'SELL', outcome: 'YES', amount: exactShares + 5 }),
  });
  assert.strictEqual(oversell.status, 400, 'Selling more than held shares must be rejected');

  const sellRes = await httpJson(baseUrl, `/api/markets/${marketId}/trade`, {
    method: 'POST',
    body: JSON.stringify({ address: 'h1-trader', action: 'SELL', outcome: 'YES', amount: exactShares }),
  });
  assert.strictEqual(sellRes.status, 200);
  const accAfter = sellRes.data.account;
  const poolAfter = sellRes.data.market.pool;

  assert.ok(Math.abs(accAfter.usdcBalance - accBefore.usdcBalance) < 1e-4, 'Round-trip cash mismatch');
  assert.ok(Math.abs((accAfter.positions[marketId].yesShares || 0)) < 1e-6, 'Position shares did not return to 0');
  assert.ok(Math.abs(poolAfter.x - poolBefore.x) < 1e-4, 'Pool YES reserve x did not return to initial');
  assert.ok(Math.abs(poolAfter.y - poolBefore.y) < 1e-4, 'Pool NO reserve y did not return to initial');
  assert.ok(Math.abs(poolAfter.priceYes - poolBefore.priceYes) < 1e-5, 'Pool YES price did not return to initial');

  console.log('[PASS][H1] 可逆卖出：买后原额卖出 cash 精确抵消、账户与池状态完全复原，超持仓卖出被拒');
}

async function verifyH2ExactTieResolvesNo(baseUrl) {
  const target = 242.5;
  const created = await httpJson(baseUrl, '/api/markets', {
    method: 'POST',
    body: JSON.stringify({
      question: `H2 边界校验：SOL 到期是否涨过 $${target}？`,
      category: 'CRYPTO_PRICE',
      initialProb: 0.5,
      durationSec: 600,
      liquidity: 1000,
      resolutionType: 'PYTH_PRICE',
      symbol: 'SOL/USD',
      operator: '>',
      targetPrice: target,
      creator: 'h2-creator',
    }),
  });
  assert.strictEqual(created.status, 201);
  const marketId = created.data.market.id;

  const setExact = await httpJson(baseUrl, '/api/oracle/set-price', {
    method: 'POST',
    body: JSON.stringify({ symbol: 'SOL/USD', price: target }),
  });
  assert.strictEqual(setExact.status, 200);

  const ff = await httpJson(baseUrl, `/api/markets/${marketId}/fast-forward`, { method: 'POST' });
  assert.strictEqual(ff.status, 200);
  assert.strictEqual(ff.data.market.status, 'SETTLED');
  assert.strictEqual(ff.data.market.winningOutcome, 'NO', 'Exact tie (observed === target) MUST resolve to NO');

  console.log('[PASS][H2] 恰等目标价判 NO：到期喂价 $242.5 === 目标价 $242.5 时严格判 NO 胜');
}

async function verifyH3ConservationAndClaims(baseUrl) {
  const created = await httpJson(baseUrl, '/api/markets', {
    method: 'POST',
    body: JSON.stringify({
      question: 'H3 守恒对账：SOL 到期是否涨过 $245？',
      category: 'CRYPTO_PRICE',
      initialProb: 0.5,
      durationSec: 1200,
      liquidity: 1500,
      resolutionType: 'PYTH_PRICE',
      symbol: 'SOL/USD',
      operator: '>',
      targetPrice: 245,
      creator: 'h3-creator',
    }),
  });
  const marketId = created.data.market.id;

  const aBuy = await httpJson(baseUrl, `/api/markets/${marketId}/trade`, {
    method: 'POST',
    body: JSON.stringify({ address: 'h3-alice', action: 'BUY', outcome: 'YES', amount: 300 }),
  });
  const bBuy = await httpJson(baseUrl, `/api/markets/${marketId}/trade`, {
    method: 'POST',
    body: JSON.stringify({ address: 'h3-bob', action: 'BUY', outcome: 'NO', amount: 220 }),
  });
  const cBuy = await httpJson(baseUrl, `/api/markets/${marketId}/trade`, {
    method: 'POST',
    body: JSON.stringify({ address: 'h3-charlie', action: 'BUY', outcome: 'YES', amount: 180 }),
  });
  assert.strictEqual(aBuy.status, 200);
  assert.strictEqual(bBuy.status, 200);
  assert.strictEqual(cBuy.status, 200);

  const aSell = await httpJson(baseUrl, `/api/markets/${marketId}/trade`, {
    method: 'POST',
    body: JSON.stringify({ address: 'h3-alice', action: 'SELL', outcome: 'YES', amount: 25 }),
  });
  assert.strictEqual(aSell.status, 200);

  await httpJson(baseUrl, '/api/oracle/set-price', {
    method: 'POST',
    body: JSON.stringify({ symbol: 'SOL/USD', price: 255 }),
  });
  const ff = await httpJson(baseUrl, `/api/markets/${marketId}/fast-forward`, { method: 'POST' });
  assert.strictEqual(ff.data.market.winningOutcome, 'YES');

  const immediateClaim = await httpJson(baseUrl, `/api/markets/${marketId}/claim`, {
    method: 'POST',
    body: JSON.stringify({ address: 'h3-alice' }),
  });
  assert.strictEqual(immediateClaim.status, 200);
  assert.ok(immediateClaim.data.claim.payoutUsdc > 400);

  const dupClaim = await httpJson(baseUrl, `/api/markets/${marketId}/claim`, {
    method: 'POST',
    body: JSON.stringify({ address: 'h3-alice' }),
  });
  assert.strictEqual(dupClaim.status, 400, 'Duplicate claim must be rejected');

  const loserClaim = await httpJson(baseUrl, `/api/markets/${marketId}/claim`, {
    method: 'POST',
    body: JSON.stringify({ address: 'h3-bob' }),
  });
  assert.strictEqual(loserClaim.status, 400, 'Loser claim must be rejected');

  await httpJson(baseUrl, '/api/clock/advance', {
    method: 'POST',
    body: JSON.stringify({ seconds: 3600 }),
  });
  const delayedClaim = await httpJson(baseUrl, `/api/markets/${marketId}/claim`, {
    method: 'POST',
    body: JSON.stringify({ address: 'h3-charlie' }),
  });
  assert.strictEqual(delayedClaim.status, 200);
  assert.ok(delayedClaim.data.claim.payoutUsdc > 180);

  const recon = (await httpJson(baseUrl, '/api/reconcile')).data;
  assert.strictEqual(recon.conserved, true, `tUSDC conservation failed: drift=${recon.drift}`);
  assert.ok(recon.totalClaimedUsdc >= immediateClaim.data.claim.payoutUsdc + delayedClaim.data.claim.payoutUsdc - 1e-4);

  console.log(
    `[PASS][H3] 全链路守恒对账：总发行=$${recon.totalMintedUsdc}，账户+金库=$${recon.totalSystemUsdc} (drift=${recon.drift})，及时领取与延迟领取均通过，重复领取被拒`
  );
}

async function verifyH4CollateralAndInventoryBounds(baseUrl) {
  const L = 1500;
  const expectedSeed = Math.ceil(L * pmAmm.normalPdf(0));
  const created = await httpJson(baseUrl, '/api/markets', {
    method: 'POST',
    body: JSON.stringify({
      question: 'H4 抵押上下界与库存差越界校验盘口',
      category: 'GOVERNANCE',
      initialProb: 0.5,
      durationSec: 1800,
      liquidity: L,
      resolutionType: 'MANUAL',
      creator: 'h4-creator',
    }),
  });
  assert.strictEqual(created.status, 201);
  const marketId = created.data.market.id;
  assert.strictEqual(created.data.market.seedCollateralUsdc, expectedSeed);
  assert.strictEqual(created.data.market.pool.vaultUsdc, expectedSeed);

  const normalBuy = await httpJson(baseUrl, `/api/markets/${marketId}/trade`, {
    method: 'POST',
    body: JSON.stringify({ address: 'h4-trader', action: 'BUY', outcome: 'YES', amount: 400 }),
  });
  assert.strictEqual(normalBuy.status, 200);
  const p = normalBuy.data.market.pool;
  assert.ok(p.vaultUsdc >= Math.max(p.circulatingYes, p.circulatingNo), 'Vault must cover worst-case circulating shares');

  const hugeQuote = await httpJson(baseUrl, `/api/markets/${marketId}/quote`, {
    method: 'POST',
    body: JSON.stringify({ action: 'BUY', outcome: 'YES', amount: 25000 }),
  });
  assert.strictEqual(hugeQuote.status, 400, 'Quote exceeding inventory diff bound must be rejected');

  const hugeTrade = await httpJson(baseUrl, `/api/markets/${marketId}/trade`, {
    method: 'POST',
    body: JSON.stringify({ address: 'h4-trader', action: 'BUY', outcome: 'YES', amount: 25000 }),
  });
  assert.strictEqual(hugeTrade.status, 400, 'Order exceeding inventory diff bound must be rejected');

  console.log(
    `[PASS][H4] 抵押上下界：开盘锁定抵押=$${expectedSeed}=ceil(L·φ(0))，逐笔偿付覆盖校验通过，库存差越界(|z|>${pmAmm.MAX_Z})报价与下单均被拒`
  );
}

async function verifyDualOraclePaths() {
  const nowSec = Math.floor(Date.UTC(2026, 11, 1, 14, 0, 0) / 1000);

  const liveFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      parsed: [
        { id: PYTH_FEEDS['SOL/USD'].feedId.slice(2), price: { price: '24850000000', conf: '12000000', expo: -8, publish_time: nowSec } },
        { id: PYTH_FEEDS['BTC/USD'].feedId.slice(2), price: { price: '9725000000000', conf: '3500000000', expo: -8, publish_time: nowSec } },
        { id: PYTH_FEEDS['ETH/USD'].feedId.slice(2), price: { price: '368000000000', conf: '150000000', expo: -8, publish_time: nowSec } },
        { id: PYTH_FEEDS['JUP/USD'].feedId.slice(2), price: { price: '121500000', conf: '80000', expo: -8, publish_time: nowSec } },
      ],
    }),
  });

  const liveEngine = createMarketEngine({ startTimeMs: nowSec * 1000, fetchImpl: liveFetch });
  const syncLive = await liveEngine.oracle.syncFromHermes();
  assert.strictEqual(syncLive.ok, true);
  assert.strictEqual(syncLive.status.badgeLabel, 'Pyth 实时');
  assert.strictEqual(liveEngine.oracle.getFeed('SOL/USD').price, 248.5);

  const liveM = liveEngine.createMarket({
    question: 'Live Pyth 校验：SOL 是否涨过 $246？',
    category: 'CRYPTO_PRICE',
    initialProb: 0.5,
    durationSec: 300,
    liquidity: 1000,
    resolutionType: 'PYTH_PRICE',
    symbol: 'SOL/USD',
    operator: '>',
    targetPrice: 246,
    creator: 'live-user',
  }).market;

  liveEngine.oracle.setFeedPrice('SOL/USD', 248.5, { conf: 12.5, publishTime: nowSec });
  assert.throws(() => liveEngine.quoteTrade(liveM.id, { action: 'BUY', outcome: 'YES', amount: 50 }), /置信区间过宽/);

  liveEngine.oracle.setFeedPrice('SOL/USD', 248.5, { conf: 0.12, publishTime: nowSec - 300 });
  assert.throws(() => liveEngine.quoteTrade(liveM.id, { action: 'BUY', outcome: 'YES', amount: 50 }), /喂价已过期/);

  liveEngine.oracle.setFeedPrice('SOL/USD', 248.5, { conf: 0.12, publishTime: nowSec, source: 'pyth-hermes-live' });
  liveEngine.executeTrade(liveM.id, { address: 'live-trader', action: 'BUY', outcome: 'YES', amount: 150 });
  const liveFF = liveEngine.fastForwardToMarketExpiry(liveM.id);
  assert.strictEqual(liveFF.market.status, 'SETTLED');
  assert.strictEqual(liveFF.market.winningOutcome, 'YES');
  const liveClaim = liveEngine.claimMarketPayout(liveM.id, 'live-trader');
  assert.ok(liveClaim.claim.payoutUsdc > 150);
  console.log('[PASS][ORACLE-LIVE] Pyth 实时路径：Hermes v2 解析、conf过宽/过期熔断、下单→自动结算→领奖全通');

  const deadFetch = async () => {
    throw new Error('ENETUNREACH simulated');
  };
  const fbEngine = createMarketEngine({ startTimeMs: nowSec * 1000, fetchImpl: deadFetch });
  const syncFb = await fbEngine.oracle.syncFromHermes();
  assert.strictEqual(syncFb.ok, false);
  assert.strictEqual(syncFb.status.badgeLabel, '模拟喂价（降级）');
  const fbM = fbEngine.createMarket({
    question: 'Fallback 校验：SOL 是否涨过 $230？',
    category: 'CRYPTO_PRICE',
    initialProb: 0.5,
    durationSec: 300,
    liquidity: 1000,
    resolutionType: 'PYTH_PRICE',
    symbol: 'SOL/USD',
    operator: '>',
    targetPrice: 230,
    creator: 'fb-user',
  }).market;
  fbEngine.executeTrade(fbM.id, { address: 'fb-trader', action: 'BUY', outcome: 'YES', amount: 100 });
  const fbFF = fbEngine.fastForwardToMarketExpiry(fbM.id);
  assert.strictEqual(fbFF.market.status, 'SETTLED');
  assert.strictEqual(fbFF.market.winningOutcome, 'YES');
  const fbClaim = fbEngine.claimMarketPayout(fbM.id, 'fb-trader');
  assert.ok(fbClaim.claim.payoutUsdc > 100);
  console.log('[PASS][ORACLE-FALLBACK] 降级路径：Hermes 不可达自动切换为「模拟喂价（降级）」并跑通全链路');
}

(async () => {
  const pool = pmAmm.initPool({ initialProb: 0.5, liquidity: 1000, feeBps: 0 });
  assert.ok(Math.abs(pmAmm.invariantResidual(pool)) < 1e-10);

  const engine = createMarketEngine({ startTimeMs: Date.UTC(2026, 11, 1, 12, 0, 0) });
  const server = createAppServer(engine);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const health = await httpJson(baseUrl, '/api/health');
    assert.strictEqual(health.status, 200);
    assert.strictEqual(health.data.ok, true);

    await verifyH1ReversibleSell(baseUrl);
    await verifyH2ExactTieResolvesNo(baseUrl);
    await verifyH3ConservationAndClaims(baseUrl);
    await verifyH4CollateralAndInventoryBounds(baseUrl);

    const gov = await httpJson(baseUrl, '/api/markets', {
      method: 'POST',
      body: JSON.stringify({
        question: 'DAO 提案 #42 是否通过？',
        category: 'GOVERNANCE',
        initialProb: 0.55,
        durationSec: 600,
        liquidity: 1000,
        resolutionType: 'MANUAL',
        sourceNote: 'Realms 链上快照',
        creator: 'dao-multisig',
      }),
    });
    const govId = gov.data.market.id;
    await httpJson(baseUrl, `/api/markets/${govId}/trade`, {
      method: 'POST',
      body: JSON.stringify({ address: 'gov-bob', action: 'BUY', outcome: 'NO', amount: 150 }),
    });
    await httpJson(baseUrl, `/api/markets/${govId}/fast-forward`, { method: 'POST' });
    const settledGov = await httpJson(baseUrl, `/api/markets/${govId}/settle`, {
      method: 'POST',
      body: JSON.stringify({ manualOutcome: 'NO', settler: 'dao-multisig' }),
    });
    assert.strictEqual(settledGov.data.market.winningOutcome, 'NO');
    const claimGov = await httpJson(baseUrl, `/api/markets/${govId}/claim`, {
      method: 'POST',
      body: JSON.stringify({ address: 'gov-bob' }),
    });
    assert.ok(claimGov.data.claim.payoutUsdc > 150);
    console.log(`[PASS][MANUAL] 手工裁决闭环：${govId} 裁决 NO 胜并领取 $${claimGov.data.claim.payoutUsdc.toFixed(2)} tUSDC`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  await verifyDualOraclePaths();
  console.log('PASS');
})().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});