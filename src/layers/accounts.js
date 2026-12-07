'use strict';

const crypto = require('crypto');

const INITIAL_TRADER_USDC = 10000;

function createAccountsLayer({ getNowMs }) {
  const accounts = new Map();
  const vaults = new Map();
  const circulating = new Map();
  const receipts = [];
  let currentSlot = 342819400;
  let totalMintedUsdc = 0;

  function ensureAccount(address) {
    const id = String(address || 'demo-trader-1').trim();
    if (!accounts.has(id)) {
      accounts.set(id, {
        address: id,
        usdcBalance: INITIAL_TRADER_USDC,
        positions: {},
        createdAt: getNowMs(),
      });
      totalMintedUsdc += INITIAL_TRADER_USDC;
    }
    return accounts.get(id);
  }

  function ensurePosition(account, marketId) {
    if (!account.positions[marketId]) {
      account.positions[marketId] = {
        yesShares: 0,
        noShares: 0,
        costBasisUsdc: 0,
        claimedUsdc: 0,
      };
    }
    return account.positions[marketId];
  }

  function ensureCirculating(marketId) {
    if (!circulating.has(marketId)) {
      circulating.set(marketId, { yes: 0, no: 0 });
    }
    return circulating.get(marketId);
  }

  function nextTxMeta(tag, payload) {
    currentSlot += 1;
    const hash = crypto
      .createHash('sha256')
      .update(`${currentSlot}:${tag}:${JSON.stringify(payload)}`)
      .digest('hex');
    return {
      signature: `sim_${hash.slice(0, 44)}`,
      slot: currentSlot,
      timestamp: getNowMs(),
      cluster: 'local-devnet-sim',
    };
  }

  function recordReceipt(type, marketId, address, details) {
    const tx = nextTxMeta(type, { marketId, address, details });
    const entry = {
      type,
      marketId,
      address,
      ...details,
      ...tx,
    };
    receipts.unshift(entry);
    if (receipts.length > 500) receipts.pop();
    return entry;
  }

  function initVault(marketId, seedUsdc) {
    const amt = Number(seedUsdc || 0);
    vaults.set(marketId, amt);
    ensureCirculating(marketId);
    totalMintedUsdc += amt;
  }

  function getVaultBalance(marketId) {
    return vaults.get(marketId) || 0;
  }

  function getCirculatingShares(marketId) {
    const c = ensureCirculating(marketId);
    return { yes: c.yes, no: c.no };
  }

  function debitUsdcToVault(address, marketId, amountUsdc) {
    const acc = ensureAccount(address);
    const amt = Number(amountUsdc);
    if (acc.usdcBalance + 1e-9 < amt) {
      throw new Error(
        `Insufficient test USDC balance: need ${amt.toFixed(2)}, have ${acc.usdcBalance.toFixed(2)}`
      );
    }
    acc.usdcBalance = Math.max(0, acc.usdcBalance - amt);
    vaults.set(marketId, (vaults.get(marketId) || 0) + amt);
    return acc;
  }

  function creditUsdcFromVault(address, marketId, amountUsdc) {
    const acc = ensureAccount(address);
    const amt = Number(amountUsdc);
    const vaultBal = vaults.get(marketId) || 0;
    if (vaultBal + 1e-6 < amt) {
      throw new Error(
        `Vault insolvency guard triggered for ${marketId}: need ${amt.toFixed(4)}, vault has ${vaultBal.toFixed(4)}`
      );
    }
    vaults.set(marketId, Math.max(0, vaultBal - amt));
    acc.usdcBalance += amt;
    return acc;
  }

  function creditShares(address, marketId, outcome, shares, costUsdc) {
    const acc = ensureAccount(address);
    const pos = ensurePosition(acc, marketId);
    const circ = ensureCirculating(marketId);
    if (outcome === 'YES') {
      pos.yesShares += shares;
      circ.yes += shares;
    } else {
      pos.noShares += shares;
      circ.no += shares;
    }
    pos.costBasisUsdc += costUsdc;
    return pos;
  }

  function debitShares(address, marketId, outcome, shares) {
    const acc = ensureAccount(address);
    const pos = ensurePosition(acc, marketId);
    const circ = ensureCirculating(marketId);
    if (outcome === 'YES') {
      if (pos.yesShares + 1e-9 < shares) {
        throw new Error(`Insufficient YES shares: need ${shares.toFixed(4)}, have ${pos.yesShares.toFixed(4)}`);
      }
      pos.yesShares = Math.max(0, pos.yesShares - shares);
      circ.yes = Math.max(0, circ.yes - shares);
    } else {
      if (pos.noShares + 1e-9 < shares) {
        throw new Error(`Insufficient NO shares: need ${shares.toFixed(4)}, have ${pos.noShares.toFixed(4)}`);
      }
      pos.noShares = Math.max(0, pos.noShares - shares);
      circ.no = Math.max(0, circ.no - shares);
    }
    return pos;
  }

  function burnSettledShares(marketId, yesBurned, noBurned) {
    const circ = ensureCirculating(marketId);
    circ.yes = Math.max(0, circ.yes - (yesBurned || 0));
    circ.no = Math.max(0, circ.no - (noBurned || 0));
  }

  function faucet(address, amount = 5000) {
    const acc = ensureAccount(address);
    const amt = Math.min(50000, Math.max(10, Number(amount)));
    acc.usdcBalance += amt;
    totalMintedUsdc += amt;
    const receipt = recordReceipt('FAUCET_MINT', 'USDC_MINT', acc.address, { amountUsdc: amt });
    return { account: getAccountSnapshot(acc.address), receipt };
  }

  function getAccountSnapshot(address) {
    const acc = ensureAccount(address);
    return {
      address: acc.address,
      usdcBalance: Number(acc.usdcBalance.toFixed(6)),
      positions: JSON.parse(JSON.stringify(acc.positions)),
    };
  }

  function getConservationSnapshot() {
    let totalAccountUsdc = 0;
    let totalClaimedUsdc = 0;
    for (const acc of accounts.values()) {
      totalAccountUsdc += acc.usdcBalance;
      for (const pos of Object.values(acc.positions)) {
        totalClaimedUsdc += pos.claimedUsdc || 0;
      }
    }
    let totalVaultUsdc = 0;
    for (const bal of vaults.values()) {
      totalVaultUsdc += bal;
    }
    const totalSystemUsdc = totalAccountUsdc + totalVaultUsdc;
    const drift = Math.abs(totalSystemUsdc - totalMintedUsdc);
    return {
      totalMintedUsdc: Number(totalMintedUsdc.toFixed(6)),
      totalAccountUsdc: Number(totalAccountUsdc.toFixed(6)),
      totalVaultUsdc: Number(totalVaultUsdc.toFixed(6)),
      totalClaimedUsdc: Number(totalClaimedUsdc.toFixed(6)),
      totalSystemUsdc: Number(totalSystemUsdc.toFixed(6)),
      drift: Number(drift.toExponential(3)),
      conserved: drift < 1e-6,
    };
  }

  function getReceipts({ marketId, address, limit = 50 } = {}) {
    return receipts
      .filter((r) => (!marketId || r.marketId === marketId) && (!address || r.address === address))
      .slice(0, limit);
  }

  return {
    INITIAL_TRADER_USDC,
    ensureAccount,
    ensurePosition,
    initVault,
    getVaultBalance,
    getCirculatingShares,
    debitUsdcToVault,
    creditUsdcFromVault,
    creditShares,
    debitShares,
    burnSettledShares,
    faucet,
    recordReceipt,
    getAccountSnapshot,
    getConservationSnapshot,
    getReceipts,
  };
}

module.exports = {
  createAccountsLayer,
};