'use strict';

/**
 * EventPerps — Settlement & Redemption Layer (Devnet-Portable)
 *
 * Boundary Rule (Hardening #2 — Exact-Target Tie Resolves to NO):
 *   When the expiry oracle price is EXACTLY equal to `targetPrice`
 *   (Math.abs(observedPrice - targetPrice) <= 1e-12), the market ALWAYS resolves to NO.
 *   - Bullish markets ('>' / legacy '>='): YES iff observedPrice > targetPrice, else NO.
 *   - Bearish markets ('<' / legacy '<='): YES iff observedPrice < targetPrice, else NO.
 */

function createSettlementLayer({ oracle, accounts, getNowMs }) {
  function evaluatePythCondition(market, feed) {
    const { operator, targetPrice } = market.resolution;
    const observed = Number(feed.price);
    const target = Number(targetPrice);

    // Boundary rule: exact equality (observed === target) ALWAYS resolves to NO.
    let winningOutcome;
    if (Math.abs(observed - target) <= 1e-12) {
      winningOutcome = 'NO';
    } else if (operator === '<' || operator === '<=') {
      winningOutcome = observed < target ? 'YES' : 'NO';
    } else {
      winningOutcome = observed > target ? 'YES' : 'NO';
    }

    return {
      winningOutcome,
      observedPrice: observed,
      targetPrice: target,
      operator: operator === '<' || operator === '<=' ? '<' : '>',
      tieRule: 'observed === target => NO',
      feedId: feed.feedId,
      publishTime: feed.publishTime,
      conf: feed.conf,
    };
  }

  function settleMarket(market, { manualOutcome, settler = 'pyth-keeper-bot' } = {}) {
    if (market.status === 'SETTLED') {
      return { alreadySettled: true, market, receipt: market.settlementReceipt };
    }

    const nowMs = getNowMs();
    if (nowMs < market.expiresAt) {
      const remainingSec = Math.ceil((market.expiresAt - nowMs) / 1000);
      throw new Error(
        `Market has not expired yet (${remainingSec}s remaining). Fast-forward clock or wait until expiry.`
      );
    }

    if (market.resolution.type === 'PYTH_PRICE') {
      const feed = oracle.getFeed(market.resolution.symbol);
      if (!feed) {
        throw new Error(`Oracle feed ${market.resolution.symbol} unavailable.`);
      }
      // GPT 评审修复 #6：拒绝用过期/低置信度喂价结算。原代码结算时不查喂价健康度，
      // 过期价也会被当作到期价判定胜负；报价/交易侧的熔断在结算侧没有对应检查。
      if (feed.health && feed.health.paused) {
        throw new Error(`无法结算：${feed.health.pauseReason}`);
      }
      const evalResult = evaluatePythCondition(market, feed);
      market.status = 'SETTLED';
      market.settledAt = nowMs;
      market.winningOutcome = evalResult.winningOutcome;
      market.settlementProof = {
        mode:
          feed.source === 'pyth-hermes-live'
            ? 'PYTH_LIVE_AUTO'
            : feed.source === 'manual-override'
              ? 'PYTH_MANUAL_OVERRIDE'
              : 'PYTH_SIM_AUTO',
        symbol: market.resolution.symbol,
        feedId: evalResult.feedId,
        observedPrice: evalResult.observedPrice,
        conf: evalResult.conf,
        publishTime: evalResult.publishTime,
        condition: `${market.resolution.symbol} ${evalResult.operator} $${evalResult.targetPrice} (恰等判 NO)`,
        winningOutcome: evalResult.winningOutcome,
      };
      const receipt = accounts.recordReceipt('SETTLE_AUTO_PYTH', market.id, settler, {
        winningOutcome: evalResult.winningOutcome,
        observedPrice: evalResult.observedPrice,
        targetPrice: evalResult.targetPrice,
        feedId: evalResult.feedId,
      });
      market.settlementReceipt = receipt;
      return { alreadySettled: false, market, receipt };
    }

    const outcome = String(manualOutcome || '').toUpperCase();
    if (outcome !== 'YES' && outcome !== 'NO') {
      throw new Error('Manual settlement requires manualOutcome to be "YES" or "NO".');
    }
    // GPT 评审修复 #7：手工裁决只接受盘口创建时登记的仲裁人（arbiter = 创建者）。
    // 原代码接受任意 settler，任何人都能裁决任意手工盘口（已实测：陌生人可裁决）。
    // 注意：本本地模拟无钱包签名，此处只是策略层校验，不是密码学授权；上链后应改为多签 PDA。
    if (settler !== market.resolution.arbiter) {
      throw new Error(`手工结算须由仲裁人 ${market.resolution.arbiter} 发起，当前 settler=${settler} 无权裁决。`);
    }
    market.status = 'SETTLED';
    market.settledAt = nowMs;
    market.winningOutcome = outcome;
    market.settlementProof = {
      mode: 'MANUAL_ARBITER',
      arbiter: settler,
      sourceNote: market.resolution.sourceNote || 'Organizer multisig attestation',
      winningOutcome: outcome,
    };
    const receipt = accounts.recordReceipt('SETTLE_MANUAL', market.id, settler, {
      winningOutcome: outcome,
      arbiter: settler,
    });
    market.settlementReceipt = receipt;
    return { alreadySettled: false, market, receipt };
  }

  function claimPayout(market, address) {
    if (market.status !== 'SETTLED' || !market.winningOutcome) {
      throw new Error('Market is not settled yet.');
    }
    const acc = accounts.ensureAccount(address);
    const pos = accounts.ensurePosition(acc, market.id);
    const yesBefore = pos.yesShares;
    const noBefore = pos.noShares;
    const winningShares = market.winningOutcome === 'YES' ? yesBefore : noBefore;

    if (winningShares <= 1e-9) {
      throw new Error(
        `No claimable ${market.winningOutcome} winning shares found for ${acc.address}.`
      );
    }

    const payoutUsdc = winningShares;
    pos.yesShares = 0;
    pos.noShares = 0;
    pos.claimedUsdc += payoutUsdc;
    accounts.burnSettledShares(market.id, yesBefore, noBefore);

    accounts.creditUsdcFromVault(acc.address, market.id, payoutUsdc);
    const receipt = accounts.recordReceipt('CLAIM_PAYOUT', market.id, acc.address, {
      winningOutcome: market.winningOutcome,
      redeemedShares: Number(winningShares.toFixed(6)),
      payoutUsdc: Number(payoutUsdc.toFixed(6)),
    });

    return {
      marketId: market.id,
      address: acc.address,
      winningOutcome: market.winningOutcome,
      redeemedShares: Number(winningShares.toFixed(6)),
      payoutUsdc: Number(payoutUsdc.toFixed(6)),
      newUsdcBalance: Number(acc.usdcBalance.toFixed(6)),
      receipt,
    };
  }

  return {
    evaluatePythCondition,
    settleMarket,
    claimPayout,
  };
}

module.exports = {
  createSettlementLayer,
};