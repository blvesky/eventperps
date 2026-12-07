'use strict';

/**
 * EventPerps — One-Command Reproducible Demo Seeder
 * Usage:
 *   1. Terminal A: node server.js
 *   2. Terminal B: node scripts/seed-demo.js
 */

const BASE_URL = process.env.EVENTPERPS_URL || 'http://127.0.0.1:3456';

async function api(path, options = {}) {
  const res = await fetch(`${BASE_URL}${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

(async () => {
  const boot = await api('/api/bootstrap');
  const solFeed = boot.feeds.find((f) => f.symbol === 'SOL/USD');
  const liveSol = solFeed ? solFeed.price : 238.4;
  const targetPrice = Math.round(liveSol + 1.5);

  const created = await api('/api/markets', {
    method: 'POST',
    body: JSON.stringify({
      question: `SOL 在 2 分钟后是否涨过 $${targetPrice}.00？`,
      category: 'CRYPTO_PRICE',
      initialProb: 0.5,
      durationSec: 120,
      liquidity: 1500,
      resolutionType: 'PYTH_PRICE',
      symbol: 'SOL/USD',
      operator: '>',
      targetPrice,
      creator: 'demo-trader-1',
    }),
  });

  const marketId = created.market.id;
  const trade = await api(`/api/markets/${marketId}/trade`, {
    method: 'POST',
    body: JSON.stringify({
      address: 'demo-trader-1',
      action: 'BUY',
      outcome: 'YES',
      amount: 200,
    }),
  });

  console.log('=== EventPerps Demo Seed Injected ===');
  console.log(`Oracle Mode : ${boot.oracleStatus.badgeLabel}`);
  console.log(`Market ID   : ${marketId}`);
  console.log(`Question    : ${created.market.question}`);
  console.log(`Seed Vault  : $${created.market.seedCollateralUsdc} tUSDC (ceil(L * phi(0)))`);
  console.log(`Initial Buy : demo-trader-1 bought ${trade.trade.shares.toFixed(3)} YES @ $${trade.trade.avgPrice.toFixed(4)} (YES prob -> ${(trade.market.pool.priceYes * 100).toFixed(1)}%)`);
  console.log(`Open Detail : ${BASE_URL}/?market=${marketId}`);
  console.log('Next step   : Click "设定 Pyth 价" (> target) -> "快进到期并自动结算" -> "一键领取测试 USDC"');
})().catch((err) => {
  console.error('Seed failed (is `node server.js` running?):', err.message);
  process.exit(1);
});