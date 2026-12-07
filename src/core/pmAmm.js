'use strict';

/**
 * EventPerps — Pure Mathematical Gaussian pm-AMM Core
 *
 * Implements Paradigm's static pm-AMM invariant for binary outcome tokens (YES / NO):
 *
 *   f(x, y; L) = (y - x) * Phi((y - x) / L) + L * phi((y - x) / L) - y = 0
 *
 * Marginal probability price of YES:
 *   P_YES = Phi((y - x) / L),  P_NO = 1 - P_YES
 *
 * Hardening bounds:
 *   - Maximum external collateral upper bound at p=0.5: ceil(L * phi(0))
 *   - Inventory difference guard: |y - x| / L <= MAX_Z (3.5) to prevent tail exhaustion
 */

const INV_SQRT_2PI = 1 / Math.sqrt(2 * Math.PI);
const SQRT_2 = Math.sqrt(2);
const DEFAULT_FEE_BPS = 30; // 0.30%
const EPS = 1e-12;
const MIN_PROB = 0.005;
const MAX_PROB = 0.995;
const MAX_Z = 3.5; // |y - x| <= 3.5 * L

function normalPdf(z) {
  return INV_SQRT_2PI * Math.exp(-0.5 * z * z);
}

function erf(x) {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const poly = ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t;
  return sign * (1 - poly * Math.exp(-ax * ax));
}

function normalCdf(z) {
  if (z < -8) return 0;
  if (z > 8) return 1;
  return 0.5 * (1 + erf(z / SQRT_2));
}

function normalInvCdf(p) {
  if (!(p > 0 && p < 1)) {
    throw new Error(`Probability p must be in (0, 1), got ${p}`);
  }
  const a = [
    -3.969683028665376e+01,
    2.209460984245205e+02,
    -2.759285104469687e+02,
    1.383577518672690e+02,
    -3.066479806614716e+01,
    2.506628277459239e+00,
  ];
  const b = [
    -5.447609879822406e+01,
    1.615858368580409e+02,
    -1.556989798598866e+02,
    6.680131188771972e+01,
    -1.328068155288572e+01,
  ];
  const c = [
    -7.784894002430293e-03,
    -3.223964580411365e-01,
    -2.400758277161838e+00,
    -2.549732539343734e+00,
    4.374664141464968e+00,
    2.938163982698783e+00,
  ];
  const d = [
    7.784695709041462e-03,
    3.224671290700398e-01,
    2.445134137142996e+00,
    3.754408661907416e+00,
  ];

  const pLow = 0.02425;
  const pHigh = 1 - pLow;
  let z;

  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    z = (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
        ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  } else if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    z = (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q /
        (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  } else {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    z = -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
         ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }

  for (let i = 0; i < 3; i++) {
    const err = normalCdf(z) - p;
    const pdf = normalPdf(z);
    if (pdf < 1e-15) break;
    z -= err / pdf;
  }
  return z;
}

/** Maximum external collateral upper bound: ceil(L * phi(0)) */
function maxCollateralUpperBound(L) {
  const scale = Number(L);
  if (!(scale > 0)) throw new Error('Liquidity L must be positive');
  return Math.ceil(scale * normalPdf(0));
}

/** Required seed collateral at creation: ceil(max(L * phi(0), x0, y0)) */
function requiredSeedCollateral(pool) {
  return Math.ceil(Math.max(pool.L * normalPdf(0), pool.x, pool.y));
}

function reservesFromZ(z, L) {
  const Phi = normalCdf(z);
  const phi = normalPdf(z);
  const y = L * (z * Phi + phi);
  const x = y - L * z;
  return { x, y, priceYes: Phi, priceNo: 1 - Phi };
}

function initPool({ initialProb = 0.5, liquidity = 1000, feeBps = DEFAULT_FEE_BPS } = {}) {
  const p = Math.min(MAX_PROB, Math.max(MIN_PROB, Number(initialProb)));
  const L = Number(liquidity);
  if (!(L > 0)) throw new Error('Liquidity L must be positive');
  const z = normalInvCdf(p);
  if (Math.abs(z) > MAX_Z) {
    throw new Error(`Initial probability places inventory diff |z|=${Math.abs(z).toFixed(3)} beyond MAX_Z=${MAX_Z}`);
  }
  const { x, y, priceYes, priceNo } = reservesFromZ(z, L);
  return {
    x,
    y,
    L,
    feeBps: Number.isFinite(feeBps) ? feeBps : DEFAULT_FEE_BPS,
    priceYes,
    priceNo,
    collectedFees: 0,
    totalVolumeUsdc: 0,
    tradeCount: 0,
  };
}

function getPrices(pool) {
  const z = (pool.y - pool.x) / pool.L;
  const priceYes = normalCdf(z);
  return {
    z,
    priceYes,
    priceNo: 1 - priceYes,
  };
}

function invariantResidual(pool) {
  const z = (pool.y - pool.x) / pool.L;
  return (pool.y - pool.x) * normalCdf(z) + pool.L * normalPdf(z) - pool.y;
}

function poolValue(pool) {
  const z = (pool.y - pool.x) / pool.L;
  return pool.L * normalPdf(z);
}

function assertInventoryBounds(nextX, nextY, L) {
  const nextZ = (nextY - nextX) / L;
  if (!Number.isFinite(nextZ) || Math.abs(nextZ) > MAX_Z) {
    throw new Error(
      `库存差越界：|(y - x) / L| = ${Math.abs(nextZ).toFixed(4)} 超过上限 ${MAX_Z}，拒绝报价/下单。`
    );
  }
}

function solveZForY(targetY, L, initialZ) {
  if (!(targetY > 0)) {
    throw new Error(`Target reserve y must be positive, got ${targetY}`);
  }
  let z = Number.isFinite(initialZ) ? initialZ : 0;
  let lo = -7.5;
  let hi = Math.max(7.5, targetY / L + 4);

  for (let i = 0; i < 60; i++) {
    const Phi = normalCdf(z);
    const phi = normalPdf(z);
    const f = L * (z * Phi + phi) - targetY;
    if (Math.abs(f) < EPS * Math.max(1, targetY)) return z;

    if (f < 0) lo = Math.max(lo, z);
    else hi = Math.min(hi, z);

    const df = L * Phi;
    let nextZ = df > 1e-14 ? z - f / df : 0.5 * (lo + hi);
    if (nextZ <= lo || nextZ >= hi || !Number.isFinite(nextZ)) {
      nextZ = 0.5 * (lo + hi);
    }
    if (Math.abs(nextZ - z) < 1e-13) return nextZ;
    z = nextZ;
  }
  return z;
}

function solveZForX(targetX, L, initialZ) {
  if (!(targetX > 0)) {
    throw new Error(`Target reserve x must be positive, got ${targetX}`);
  }
  let z = Number.isFinite(initialZ) ? initialZ : 0;
  let lo = Math.min(-7.5, -(targetX / L) - 4);
  let hi = 7.5;

  for (let i = 0; i < 60; i++) {
    const Phi = normalCdf(z);
    const phi = normalPdf(z);
    const f = L * (phi - z * (1 - Phi)) - targetX;
    if (Math.abs(f) < EPS * Math.max(1, targetX)) return z;

    if (f > 0) lo = Math.max(lo, z);
    else hi = Math.min(hi, z);

    const df = -L * (1 - Phi);
    let nextZ = Math.abs(df) > 1e-14 ? z - f / df : 0.5 * (lo + hi);
    if (nextZ <= lo || nextZ >= hi || !Number.isFinite(nextZ)) {
      nextZ = 0.5 * (lo + hi);
    }
    if (Math.abs(nextZ - z) < 1e-13) return nextZ;
    z = nextZ;
  }
  return z;
}

function quoteBuy(pool, outcome, amountUsdc) {
  const side = String(outcome).toUpperCase();
  if (side !== 'YES' && side !== 'NO') {
    throw new Error(`Invalid outcome "${outcome}". Expected YES or NO.`);
  }
  const gross = Number(amountUsdc);
  if (!(gross > 0) || !Number.isFinite(gross)) {
    throw new Error('Trade amount must be a positive number.');
  }

  const feeRate = pool.feeBps / 10000;
  const feeUsdc = gross * feeRate;
  const netUsdc = gross - feeUsdc;

  const before = getPrices(pool);
  const spotBefore = side === 'YES' ? before.priceYes : before.priceNo;

  let nextX;
  let nextY;
  let sharesOut;

  if (side === 'YES') {
    nextY = pool.y + netUsdc;
    const nextZ = solveZForY(nextY, pool.L, before.z);
    nextX = nextY - pool.L * nextZ;
    const swapOut = pool.x - nextX;
    sharesOut = netUsdc + swapOut;
  } else {
    nextX = pool.x + netUsdc;
    const nextZ = solveZForX(nextX, pool.L, before.z);
    nextY = nextX + pool.L * nextZ;
    const swapOut = pool.y - nextY;
    sharesOut = netUsdc + swapOut;
  }

  if (!(sharesOut > 0) || nextX <= 0 || nextY <= 0) {
    throw new Error('Trade size exceeds pool numerical bounds.');
  }
  assertInventoryBounds(nextX, nextY, pool.L);

  const nextPool = {
    ...pool,
    x: nextX,
    y: nextY,
    collectedFees: pool.collectedFees + feeUsdc,
    totalVolumeUsdc: pool.totalVolumeUsdc + gross,
    tradeCount: pool.tradeCount + 1,
  };
  const after = getPrices(nextPool);
  nextPool.priceYes = after.priceYes;
  nextPool.priceNo = after.priceNo;

  const avgPrice = gross / sharesOut;
  const avgPriceExFee = netUsdc / sharesOut;
  const spotAfter = side === 'YES' ? after.priceYes : after.priceNo;
  const priceImpactBps = ((spotAfter - spotBefore) / spotBefore) * 10000;
  const slippageBps = ((avgPriceExFee - spotBefore) / spotBefore) * 10000;

  return {
    action: 'BUY',
    outcome: side,
    amountUsdc: gross,
    feeUsdc,
    netUsdc,
    sharesOut,
    avgPrice,
    avgPriceExFee,
    spotBefore,
    spotAfter,
    priceYesBefore: before.priceYes,
    priceYesAfter: after.priceYes,
    priceNoBefore: before.priceNo,
    priceNoAfter: after.priceNo,
    priceImpactBps,
    slippageBps,
    deltaX: nextX - pool.x,
    deltaY: nextY - pool.y,
    invariantResidual: invariantResidual(nextPool),
    nextPool,
  };
}

function quoteSell(pool, outcome, sharesIn) {
  const side = String(outcome).toUpperCase();
  if (side !== 'YES' && side !== 'NO') {
    throw new Error(`Invalid outcome "${outcome}". Expected YES or NO.`);
  }
  const q = Number(sharesIn);
  if (!(q > 0) || !Number.isFinite(q)) {
    throw new Error('Sell shares must be a positive number.');
  }

  const before = getPrices(pool);
  const spotBefore = side === 'YES' ? before.priceYes : before.priceNo;

  let nextZ;
  let nextX;
  let nextY;
  let grossUsdcOut;

  if (side === 'YES') {
    nextZ = before.z - q / pool.L;
    assertInventoryBounds(0, nextZ * pool.L, pool.L);
    const nextRes = reservesFromZ(nextZ, pool.L);
    nextX = nextRes.x;
    nextY = nextRes.y;
    grossUsdcOut = pool.y - nextY;
  } else {
    nextZ = before.z + q / pool.L;
    assertInventoryBounds(0, nextZ * pool.L, pool.L);
    const nextRes = reservesFromZ(nextZ, pool.L);
    nextX = nextRes.x;
    nextY = nextRes.y;
    grossUsdcOut = pool.x - nextX;
  }

  if (!(grossUsdcOut > 0) || nextX <= 0 || nextY <= 0) {
    throw new Error('Sell size exceeds pool liquidity bounds.');
  }
  assertInventoryBounds(nextX, nextY, pool.L);

  const feeRate = pool.feeBps / 10000;
  const feeUsdc = grossUsdcOut * feeRate;
  const netUsdcOut = grossUsdcOut - feeUsdc;

  const nextPool = {
    ...pool,
    x: nextX,
    y: nextY,
    collectedFees: pool.collectedFees + feeUsdc,
    totalVolumeUsdc: pool.totalVolumeUsdc + grossUsdcOut,
    tradeCount: pool.tradeCount + 1,
  };
  const after = getPrices(nextPool);
  nextPool.priceYes = after.priceYes;
  nextPool.priceNo = after.priceNo;

  const avgPrice = netUsdcOut / q;
  const avgPriceExFee = grossUsdcOut / q;
  const spotAfter = side === 'YES' ? after.priceYes : after.priceNo;
  const priceImpactBps = ((spotBefore - spotAfter) / spotBefore) * 10000;
  const slippageBps = ((spotBefore - avgPriceExFee) / spotBefore) * 10000;

  return {
    action: 'SELL',
    outcome: side,
    sharesIn: q,
    grossUsdcOut,
    feeUsdc,
    netUsdcOut,
    avgPrice,
    avgPriceExFee,
    spotBefore,
    spotAfter,
    priceYesBefore: before.priceYes,
    priceYesAfter: after.priceYes,
    priceNoBefore: before.priceNo,
    priceNoAfter: after.priceNo,
    priceImpactBps,
    slippageBps,
    deltaX: nextX - pool.x,
    deltaY: nextY - pool.y,
    invariantResidual: invariantResidual(nextPool),
    nextPool,
  };
}

module.exports = {
  DEFAULT_FEE_BPS,
  MAX_Z,
  normalPdf,
  normalCdf,
  normalInvCdf,
  maxCollateralUpperBound,
  requiredSeedCollateral,
  reservesFromZ,
  initPool,
  getPrices,
  invariantResidual,
  poolValue,
  quoteBuy,
  quoteSell,
};