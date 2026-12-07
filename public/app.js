'use strict';

(function () {
  const TRADER_ID = 'demo-trader-1';

  const state = {
    simNowMs: Date.now(),
    templates: [],
    feeds: [],
    oracleStatus: null,
    markets: [],
    account: null,
    selectedCategory: 'ALL',
    selectedStatus: 'ALL',
    activeMarketId: null,
    tradeAction: 'BUY',
    tradeOutcome: 'YES',
    wizardStep: 1,
    wizardTemplateId: 'crypto-price',
    wizardResType: 'PYTH_PRICE',
    lastQuote: null,
    lastSyncWallMs: 0,
  };

  async function api(url, options = {}) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json' },
      ...options,
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  function fmtUsdc(n) {
    return Number(n || 0).toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  }

  function fmtProb(p) {
    return `${(Number(p || 0) * 100).toFixed(1)}%`;
  }

  function fmtDuration(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const d = Math.floor(totalSec / 86400);
    const h = Math.floor((totalSec % 86400) / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const pad = (v) => String(v).padStart(2, '0');
    if (d > 0) return `${d}d ${pad(h)}:${pad(m)}:${pad(s)}`;
    return `${pad(h)}:${pad(m)}:${pad(s)}`;
  }

  function fmtClock(ms) {
    const dt = new Date(ms);
    return dt.toTimeString().slice(0, 8);
  }

  function catLabel(cat) {
    if (cat === 'CRYPTO_PRICE') return '币价 · Pyth';
    if (cat === 'SPORTS') return '体育赛事';
    if (cat === 'GOVERNANCE') return '链上治理';
    return cat;
  }

  let toastTimer = null;
  function showToast(msg, kind = 'ok') {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.className = `toast ${kind === 'warn' ? 'toast-warn' : 'toast-ok'}`;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 4200);
  }

  async function syncBootstrap() {
    const data = await api(`/api/bootstrap?trader=${encodeURIComponent(TRADER_ID)}`);
    state.simNowMs = data.simNowMs;
    state.lastSyncWallMs = Date.now();
    state.templates = data.templates;
    state.feeds = data.feeds;
    state.oracleStatus = data.oracleStatus;
    state.markets = data.markets;
    state.account = data.account;
    renderHeader();
    renderMarketList();
    if (state.activeMarketId) {
      renderDetailView();
    }
  }

  function getActiveMarket() {
    return state.markets.find((m) => m.id === state.activeMarketId) || null;
  }

  function renderHeader() {
    if (state.account) {
      document.getElementById('walletAddr').textContent = state.account.address;
      document.getElementById('walletBalance').textContent = fmtUsdc(state.account.usdcBalance);
    }
    document.getElementById('simClock').textContent = fmtClock(state.simNowMs);

    const badge = document.getElementById('oracleModeBadge');
    const led = document.getElementById('oracleLed');
    if (state.oracleStatus) {
      badge.textContent = state.oracleStatus.badgeLabel;
      badge.className = `oracle-badge ${state.oracleStatus.isLive ? 'is-live' : 'is-fallback'}`;
      badge.title = state.oracleStatus.lastSyncError || `Pyth Hermes 实时同步 (${state.oracleStatus.endpoint})`;
      led.className = `led led-live ${state.oracleStatus.isLive ? 'is-pyth-live' : ''}`;
    }

    const tickerEl = document.getElementById('oracleTicker');
    tickerEl.innerHTML = state.feeds
      .map((f) => {
        const priceStr = f.price < 10
          ? f.price.toFixed(4)
          : f.price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        const confStr = f.conf < 1 ? f.conf.toFixed(4) : f.conf.toFixed(2);
        return `<span class="ticker-item"><span class="ticker-sym">PYTH ${f.symbol}</span><span class="ticker-price">$${priceStr} ±${confStr}</span></span>`;
      })
      .join('');
  }

  function renderMarketList() {
    const grid = document.getElementById('marketGrid');
    const filtered = state.markets.filter((m) => {
      if (state.selectedCategory !== 'ALL' && m.category !== state.selectedCategory) return false;
      if (state.selectedStatus !== 'ALL' && m.status !== state.selectedStatus) return false;
      return true;
    });

    if (filtered.length === 0) {
      grid.innerHTML = `<div class="panel">当前筛选条件下暂无盘口。点击右上角「＋ 创建盘口」立即开盘。</div>`;
      return;
    }

    grid.innerHTML = filtered
      .map((m) => {
        const yesPct = (m.pool.priceYes * 100).toFixed(1);
        const noPct = (m.pool.priceNo * 100).toFixed(1);
        let statusText = '交易中';
        let statusClass = '';
        let rightTime = `距结算 ${fmtDuration(m.remainingMs)}`;

        if (m.status === 'SETTLED') {
          statusText = `已结算 · ${m.winningOutcome} 胜`;
          statusClass = 'settled';
          rightTime = m.settlementProof && m.settlementProof.mode !== 'MANUAL_ARBITER' ? 'Pyth 自动判定' : '裁决完成';
        } else if (m.feedHealth && m.feedHealth.paused) {
          statusText = '暂停报价';
          statusClass = 'expired';
        } else if (m.isExpired) {
          statusText = '已到期待结算';
          statusClass = 'expired';
          rightTime = '00:00:00';
        }

        const resTag = m.resolution.type === 'PYTH_PRICE'
          ? `PYTH ${m.resolution.symbol} ${m.resolution.operator} $${m.resolution.targetPrice} (恰等判NO)`
          : '主办方裁决';

        return `
          <article class="market-card" data-market-id="${m.id}">
            <div class="card-meta-row">
              <span class="id-tag tabular">${m.id}</span>
              <span class="cat-tag">${catLabel(m.category)}</span>
              <span class="status-pill ${statusClass}">${statusText}</span>
              <span class="countdown-tag tabular">${rightTime}</span>
            </div>
            <h3 class="card-question">${escapeHtml(m.question)}</h3>
            <div class="prob-meter-block">
              <div class="prob-labels tabular">
                <span class="prob-yes-readout">YES ${yesPct}% <small>($${m.pool.priceYes.toFixed(2)})</small></span>
                <span class="prob-no-readout">NO ${noPct}% <small>($${m.pool.priceNo.toFixed(2)})</small></span>
              </div>
              <div class="prob-bar-track" aria-label="YES 概率 ${yesPct}%">
                <div class="prob-bar-yes" style="width:${yesPct}%"></div>
              </div>
            </div>
            <div class="card-footer tabular">
              <span>成交量 <strong>$${fmtUsdc(m.pool.totalVolumeUsdc)}</strong> · ${m.pool.tradeCount} 笔</span>
              <span>${escapeHtml(resTag)}</span>
            </div>
          </article>
        `;
      })
      .join('');

    grid.querySelectorAll('.market-card').forEach((card) => {
      card.addEventListener('click', () => openMarketDetail(card.dataset.marketId));
    });
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function openMarketDetail(marketId) {
    state.activeMarketId = marketId;
    document.getElementById('listView').classList.add('hidden');
    document.getElementById('detailView').classList.remove('hidden');
    renderDetailView();
    refreshQuote();
  }

  function closeMarketDetail() {
    state.activeMarketId = null;
    document.getElementById('detailView').classList.add('hidden');
    document.getElementById('listView').classList.remove('hidden');
  }

  function renderDetailView() {
    const m = getActiveMarket();
    if (!m) return;

    const pauseBanner = document.getElementById('pauseBanner');
    if (m.status === 'OPEN' && m.feedHealth && m.feedHealth.paused) {
      pauseBanner.textContent = `报价暂停：${m.feedHealth.pauseReason}`;
      pauseBanner.classList.remove('hidden');
    } else {
      pauseBanner.classList.add('hidden');
    }

    document.getElementById('detailId').textContent = m.id;
    document.getElementById('detailCat').textContent = catLabel(m.category);
    document.getElementById('detailQuestion').textContent = m.question;

    const statusEl = document.getElementById('detailStatus');
    const cdEl = document.getElementById('detailCountdown');
    if (m.status === 'SETTLED') {
      statusEl.textContent = `已结算 · ${m.winningOutcome} 胜`;
      statusEl.className = 'status-pill settled';
      cdEl.textContent = `结算于 ${fmtClock(m.settledAt)}`;
    } else if (m.feedHealth && m.feedHealth.paused) {
      statusEl.textContent = '暂停报价';
      statusEl.className = 'status-pill expired';
      cdEl.textContent = `距结算 ${fmtDuration(m.remainingMs)}`;
    } else if (m.isExpired) {
      statusEl.textContent = '已到期待结算';
      statusEl.className = 'status-pill expired';
      cdEl.textContent = '00:00:00';
    } else {
      statusEl.textContent = '交易中';
      statusEl.className = 'status-pill';
      cdEl.textContent = `距结算 ${fmtDuration(m.remainingMs)}`;
    }

    const resEl = document.getElementById('detailResolution');
    if (m.resolution.type === 'PYTH_PRICE') {
      const livePrice = m.liveOracleFeed ? `$${m.liveOracleFeed.price} ±${m.liveOracleFeed.conf}` : '--';
      const proofHtml = m.settlementProof
        ? `<span><strong>最终判定：</strong>$${m.settlementProof.observedPrice} → <strong>${m.winningOutcome}</strong></span>`
        : `<span>当前 Pyth 喂价：<strong>${livePrice}</strong></span>`;
      resEl.innerHTML = `
        <span>结算源：<strong>Pyth ${m.resolution.symbol} ${m.resolution.operator} $${m.resolution.targetPrice}（恰等判 NO）</strong></span>
        ${proofHtml}
      `;
    } else {
      resEl.innerHTML = `
        <span>结算源：<strong>主办方裁决</strong>（${escapeHtml(m.resolution.sourceNote)}）</span>
        <span>${m.status === 'SETTLED' ? `最终裁决：<strong>${m.winningOutcome}</strong>` : '到期后由主办方触发'}</span>
      `;
    }

    document.getElementById('detailProbYes').textContent = fmtProb(m.pool.priceYes);
    document.getElementById('detailPriceYes').textContent = `$${m.pool.priceYes.toFixed(4)} / YES`;
    document.getElementById('detailPriceNo').textContent = `NO $${m.pool.priceNo.toFixed(4)}`;
    document.getElementById('detailVol').textContent = `$${fmtUsdc(m.pool.totalVolumeUsdc)}`;
    document.getElementById('detailL').textContent = m.pool.L;
    document.getElementById('detailTradesCount').textContent = m.pool.tradeCount;

    renderPriceChart(m);
    renderSimControls(m);

    document.getElementById('detailResidual').textContent = `|f(x,y;L)| = ${m.pool.invariantResidual}`;
    document.getElementById('poolMetricsGrid').innerHTML = `
      <div class="kv-cell"><span class="mono-label">YES 库存 (x)</span><div class="kv-val">${m.pool.x.toFixed(3)}</div></div>
      <div class="kv-cell"><span class="mono-label">NO 库存 (y)</span><div class="kv-val">${m.pool.y.toFixed(3)}</div></div>
      <div class="kv-cell"><span class="mono-label">金库锁定 tUSDC</span><div class="kv-val">$${fmtUsdc(m.pool.vaultUsdc)}</div></div>
      <div class="kv-cell"><span class="mono-label">池子市值 V(p)</span><div class="kv-val">$${fmtUsdc(m.pool.poolValueUsdc)}</div></div>
      <div class="kv-cell"><span class="mono-label">累计手续费</span><div class="kv-val">$${fmtUsdc(m.pool.collectedFees)}</div></div>
      <div class="kv-cell"><span class="mono-label">费率</span><div class="kv-val">${(m.pool.feeBps / 100).toFixed(2)}%</div></div>
    `;

    const tbody = document.getElementById('tradesTableBody');
    if (m.trades.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" style="color:#585A60">暂无成交记录，右侧下单即可驱动 pm-AMM 曲线。</td></tr>`;
    } else {
      tbody.innerHTML = m.trades
        .map((t) => `
          <tr>
            <td>${t.action}</td>
            <td class="${t.outcome === 'YES' ? 'badge-yes' : 'badge-no'}">${t.outcome}</td>
            <td>$${fmtUsdc(t.amountUsdc)}</td>
            <td>${Number(t.shares).toFixed(2)}</td>
            <td>$${Number(t.avgPrice).toFixed(4)}</td>
            <td>${Number(t.slippageBps).toFixed(1)} bps</td>
            <td>#${t.slot} · ${t.signature.slice(0, 12)}</td>
          </tr>
        `)
        .join('');
    }

    document.getElementById('btnPriceYes').textContent = `$${m.pool.priceYes.toFixed(3)}`;
    document.getElementById('btnPriceNo').textContent = `$${m.pool.priceNo.toFixed(3)}`;
    updateOrderControlsUI(m);
    renderPositionPanel(m);
  }

  function renderPriceChart(m) {
    const wrap = document.getElementById('priceChartWrap');
    const pts = m.priceHistory || [];
    const W = 720;
    const H = 220;
    const padL = 44;
    const padR = 16;
    const padT = 16;
    const padB = 26;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const coords = pts.map((p, i) => {
      const x = pts.length === 1 ? padL + plotW / 2 : padL + (i / (pts.length - 1)) * plotW;
      const y = padT + (1 - p.priceYes) * plotH;
      return { x, y, p };
    });

    const polyPoints = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
    const areaPoints = coords.length > 0
      ? `${coords[0].x.toFixed(1)},${(padT + plotH).toFixed(1)} ${polyPoints} ${coords[coords.length - 1].x.toFixed(1)},${(padT + plotH).toFixed(1)}`
      : '';

    const gridLines = [0.25, 0.5, 0.75].map((lvl) => {
      const y = padT + (1 - lvl) * plotH;
      return `
        <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="#C5C2B8" stroke-dasharray="3 3" stroke-width="1"/>
        <text x="${padL - 6}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-family="IBM Plex Mono, monospace" font-size="10" fill="#585A60">${Math.round(lvl * 100)}%</text>
      `;
    }).join('');

    const dots = coords.map((c, idx) => {
      const isLast = idx === coords.length - 1;
      return `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="${isLast ? 4.5 : 2.5}" fill="${isLast ? '#FF4F00' : '#161719'}" />`;
    }).join('');

    wrap.innerHTML = `
      <svg class="chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-label="YES 概率曲线">
        <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#161719" stroke-width="1"/>
        <line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" stroke="#161719" stroke-width="1"/>
        <text x="${padL - 6}" y="${padT + 4}" text-anchor="end" font-family="IBM Plex Mono, monospace" font-size="10" fill="#585A60">100%</text>
        <text x="${padL - 6}" y="${padT + plotH + 4}" text-anchor="end" font-family="IBM Plex Mono, monospace" font-size="10" fill="#585A60">0%</text>
        ${gridLines}
        ${areaPoints ? `<polygon points="${areaPoints}" fill="rgba(255, 79, 0, 0.10)"/>` : ''}
        ${polyPoints ? `<polyline points="${polyPoints}" fill="none" stroke="#FF4F00" stroke-width="2.4"/>` : ''}
        ${dots}
        <text x="${padL}" y="${H - 6}" font-family="IBM Plex Mono, monospace" font-size="10" fill="#585A60">开盘</text>
        <text x="${W - padR}" y="${H - 6}" text-anchor="end" font-family="IBM Plex Mono, monospace" font-size="10" fill="#585A60">最新 (${pts.length} 点)</text>
      </svg>
    `;
  }

  function renderSimControls(m) {
    const body = document.getElementById('simControlsBody');
    const hint = document.getElementById('simHint');

    if (m.status === 'SETTLED') {
      hint.textContent = `已结算 · 胜出方向 ${m.winningOutcome} · 签名 ${m.settlementReceipt ? m.settlementReceipt.signature.slice(0, 14) : ''}`;
      body.innerHTML = `<span class="mono-note">盘口已完成链上风格结算，请在右侧「我的持仓与派奖」领取测试 USDC。</span>`;
      return;
    }

    if (m.resolution.type === 'PYTH_PRICE') {
      const currentVal = m.liveOracleFeed ? m.liveOracleFeed.price : m.resolution.targetPrice;
      hint.textContent = '设定模拟 Pyth 喂价并快进到期，0 人工自动结算（恰等目标价判 NO）';
      body.innerHTML = `
        <div class="inline-price-group">
          <span class="mono-label">${m.resolution.symbol}</span>
          <input id="simPriceInput" class="inline-input" type="number" step="any" value="${currentVal}" />
          <button type="button" class="btn-secondary" id="applyOraclePriceBtn">设定 Pyth 价</button>
        </div>
        <button type="button" class="btn-primary" id="fastForwardBtn">快进到期并自动结算</button>
      `;

      document.getElementById('applyOraclePriceBtn').addEventListener('click', async () => {
        try {
          const val = Number(document.getElementById('simPriceInput').value);
          await api('/api/oracle/set-price', {
            method: 'POST',
            body: JSON.stringify({ symbol: m.resolution.symbol, price: val }),
          });
          await syncBootstrap();
          showToast(`Pyth ${m.resolution.symbol} 已更新为 $${val}`);
        } catch (err) {
          showToast(err.message, 'warn');
        }
      });

      document.getElementById('fastForwardBtn').addEventListener('click', async () => {
        try {
          const res = await api(`/api/markets/${m.id}/fast-forward`, { method: 'POST' });
          await syncBootstrap();
          if (res.market.status === 'SETTLED') {
            showToast(`已快进到期 · Pyth 自动结算触发：${res.market.winningOutcome} 胜`);
          } else {
            showToast('时钟已推进至截止时间');
          }
        } catch (err) {
          showToast(err.message, 'warn');
        }
      });
    } else {
      hint.textContent = '手工裁决模板：到期后由主办方点击判定结果';
      body.innerHTML = `
        ${!m.isExpired ? `<button type="button" class="btn-secondary" id="fastForwardBtn">快进至截止时间</button>` : ''}
        <button type="button" class="btn-primary" id="settleYesBtn" ${!m.isExpired ? 'disabled' : ''}>裁决 YES 胜</button>
        <button type="button" class="btn-secondary" id="settleNoBtn" ${!m.isExpired ? 'disabled' : ''}>裁决 NO 胜</button>
      `;

      const ffBtn = document.getElementById('fastForwardBtn');
      if (ffBtn) {
        ffBtn.addEventListener('click', async () => {
          await api(`/api/markets/${m.id}/fast-forward`, { method: 'POST' });
          await syncBootstrap();
          showToast('时钟已快进到期，现在可执行主办方裁决');
        });
      }
      document.getElementById('settleYesBtn').addEventListener('click', () => triggerManualSettle(m, 'YES'));
      document.getElementById('settleNoBtn').addEventListener('click', () => triggerManualSettle(m, 'NO'));
    }
  }

  async function triggerManualSettle(market, outcome) {
    try {
      await api(`/api/markets/${market.id}/settle`, {
        method: 'POST',
        // GPT 评审修复：仲裁人即盘口创建者，服务端校验 settler === arbiter。
        body: JSON.stringify({ manualOutcome: outcome, settler: market.creator }),
      });
      await syncBootstrap();
      showToast(`盘口 ${market.id} 已裁决为 ${outcome} 胜`);
    } catch (err) {
      showToast(err.message, 'warn');
    }
  }

  function updateOrderControlsUI(m) {
    const pos = state.account && state.account.positions[m.id]
      ? state.account.positions[m.id]
      : { yesShares: 0, noShares: 0 };

    const isBuy = state.tradeAction === 'BUY';
    const isPaused = m.feedHealth && m.feedHealth.paused;
    const isOpen = m.status === 'OPEN' && !m.isExpired && !isPaused;

    document.getElementById('amountLabel').textContent = isBuy
      ? '投入金额 (tUSDC)'
      : `卖出 ${state.tradeOutcome} 份额`;

    const avail = isBuy
      ? `${fmtUsdc(state.account ? state.account.usdcBalance : 0)} tUSDC`
      : `${(state.tradeOutcome === 'YES' ? pos.yesShares : pos.noShares).toFixed(4)} 份`;
    document.getElementById('availableHint').textContent = `可用: ${avail}`;

    const quickEl = document.getElementById('quickAmounts');
    if (isBuy) {
      quickEl.innerHTML = [50, 100, 250, 500]
        .map((v) => `<button type="button" class="quick-btn" data-val="${v}">$${v}</button>`)
        .join('');
    } else {
      const held = state.tradeOutcome === 'YES' ? pos.yesShares : pos.noShares;
      quickEl.innerHTML = [0.25, 0.5, 0.75, 1]
        .map((r) => `<button type="button" class="quick-btn" data-val="${(held * r).toFixed(4)}">${Math.round(r * 100)}%</button>`)
        .join('');
    }

    quickEl.querySelectorAll('.quick-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.getElementById('tradeAmountInput').value = btn.dataset.val;
        refreshQuote();
      });
    });

    const submitBtn = document.getElementById('submitTradeBtn');
    submitBtn.disabled = !isOpen;
    if (isPaused && m.status === 'OPEN') {
      submitBtn.textContent = '喂价异常 · 暂停下单';
    } else if (!isOpen) {
      submitBtn.textContent = m.status === 'SETTLED' ? '盘口已结算' : '已到期，请先触发结算';
    } else {
      submitBtn.textContent = `${isBuy ? '买入' : '卖出'} ${state.tradeOutcome}`;
    }
  }

  async function refreshQuote() {
    const m = getActiveMarket();
    if (!m) return;
    const errEl = document.getElementById('orderError');
    errEl.classList.add('hidden');

    const amount = Number(document.getElementById('tradeAmountInput').value);
    if (!(amount > 0)) {
      ['qShares', 'qAvgPrice', 'qSlippage', 'qPriceAfter', 'qFee', 'qDeltaXY'].forEach((id) => {
        document.getElementById(id).textContent = '--';
      });
      return;
    }

    try {
      const { quote } = await api(`/api/markets/${m.id}/quote`, {
        method: 'POST',
        body: JSON.stringify({
          action: state.tradeAction,
          outcome: state.tradeOutcome,
          amount,
        }),
      });
      state.lastQuote = quote;
      if (state.tradeAction === 'BUY') {
        document.getElementById('qShares').textContent = `${quote.sharesOut.toFixed(3)} ${quote.outcome} 份`;
      } else {
        document.getElementById('qShares').textContent = `$${quote.netUsdcOut.toFixed(3)} tUSDC`;
      }
      document.getElementById('qAvgPrice').textContent = `$${quote.avgPrice.toFixed(4)}`;
      document.getElementById('qSlippage').textContent = `${quote.slippageBps.toFixed(1)} bps`;
      document.getElementById('qPriceAfter').textContent = fmtProb(quote.priceYesAfter);
      document.getElementById('qFee').textContent = `$${quote.feeUsdc.toFixed(4)}`;
      document.getElementById('qDeltaXY').textContent = `${quote.deltaX >= 0 ? '+' : ''}${quote.deltaX.toFixed(2)} / ${quote.deltaY >= 0 ? '+' : ''}${quote.deltaY.toFixed(2)}`;
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  }

  function renderPositionPanel(m) {
    const container = document.getElementById('positionContent');
    const pos = state.account && state.account.positions[m.id]
      ? state.account.positions[m.id]
      : { yesShares: 0, noShares: 0, costBasisUsdc: 0, claimedUsdc: 0 };

    const markValue = m.status === 'SETTLED'
      ? (m.winningOutcome === 'YES' ? pos.yesShares : pos.noShares)
      : pos.yesShares * m.pool.priceYes + pos.noShares * m.pool.priceNo;

    let claimHtml = '';
    if (m.status === 'SETTLED') {
      const winShares = m.winningOutcome === 'YES' ? pos.yesShares : pos.noShares;
      if (winShares > 1e-6) {
        claimHtml = `
          <div class="claim-banner">
            <strong>可领取派奖：$${fmtUsdc(winShares)} tUSDC</strong>
            <span>持仓 ${winShares.toFixed(3)} 份 ${m.winningOutcome}（1:1 兑付）</span>
            <button type="button" class="btn-primary" id="claimPayoutBtn">一键领取测试 USDC</button>
          </div>
        `;
      } else if (pos.claimedUsdc > 0) {
        claimHtml = `
          <div class="claim-banner">
            <strong>已领奖到账：$${fmtUsdc(pos.claimedUsdc)} tUSDC</strong>
            <span>链上风格回执已写入审计记录</span>
          </div>
        `;
      } else {
        claimHtml = `<div class="mono-note">本盘口已结算（${m.winningOutcome} 胜），当前无可领取胜方持仓。</div>`;
      }
    }

    container.innerHTML = `
      <div class="pos-row"><span>YES 持仓</span><strong class="badge-yes">${pos.yesShares.toFixed(4)} 份</strong></div>
      <div class="pos-row"><span>NO 持仓</span><strong class="badge-no">${pos.noShares.toFixed(4)} 份</strong></div>
      <div class="pos-row"><span>估算市值</span><strong>$${fmtUsdc(markValue)} tUSDC</strong></div>
      <div class="pos-row"><span>已领派奖</span><strong>$${fmtUsdc(pos.claimedUsdc)} tUSDC</strong></div>
      ${claimHtml}
    `;

    const claimBtn = document.getElementById('claimPayoutBtn');
    if (claimBtn) {
      claimBtn.addEventListener('click', async () => {
        try {
          const res = await api(`/api/markets/${m.id}/claim`, {
            method: 'POST',
            body: JSON.stringify({ address: TRADER_ID }),
          });
          await syncBootstrap();
          showToast(`领奖成功：+$${fmtUsdc(res.claim.payoutUsdc)} tUSDC 已到账（tx ${res.claim.receipt.signature.slice(0, 14)}）`);
        } catch (err) {
          showToast(err.message, 'warn');
        }
      });
    }
  }

  function openWizard() {
    state.wizardStep = 1;
    renderTemplates();
    applyTemplate(state.wizardTemplateId);
    updateWizardUI();
    document.getElementById('createModal').classList.remove('hidden');
  }

  function closeWizard() {
    document.getElementById('createModal').classList.add('hidden');
  }

  function renderTemplates() {
    const grid = document.getElementById('templateGrid');
    grid.innerHTML = state.templates
      .map((t) => `
        <button type="button" class="template-card ${t.id === state.wizardTemplateId ? 'active' : ''}" data-tpl="${t.id}">
          <strong>${escapeHtml(t.shortLabel)}</strong>
          <span>${t.resolutionType === 'PYTH_PRICE' ? 'Pyth 到期自动判定' : '主办方 / 多签裁决'}</span>
        </button>
      `)
      .join('');

    grid.querySelectorAll('.template-card').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.wizardTemplateId = btn.dataset.tpl;
        renderTemplates();
        applyTemplate(state.wizardTemplateId);
      });
    });

    const symSelect = document.getElementById('fSymbol');
    symSelect.innerHTML = state.feeds
      .map((f) => `<option value="${f.symbol}">${f.symbol} ($${f.price})</option>`)
      .join('');
  }

  function applyTemplate(tplId) {
    const tpl = state.templates.find((t) => t.id === tplId) || state.templates[0];
    if (!tpl) return;
    document.getElementById('fQuestion').value = tpl.defaultQuestion;
    document.getElementById('fInitialProb').value = Math.round(tpl.defaultInitialProb * 100);
    document.getElementById('fInitialProbVal').textContent = `${Math.round(tpl.defaultInitialProb * 100)}%`;
    document.getElementById('fDurationMin').value = Math.round(tpl.defaultDurationSec / 60);
    document.getElementById('fLiquidity').value = tpl.defaultLiquidity;
    updateSeedHint();

    state.wizardResType = tpl.resolutionType;
    if (tpl.resolutionType === 'PYTH_PRICE') {
      document.getElementById('fSymbol').value = tpl.defaultSymbol || 'SOL/USD';
      document.getElementById('fOperator').value = tpl.defaultOperator || '>';
      document.getElementById('fTargetPrice').value = tpl.defaultTargetPrice || 240;
    } else {
      document.getElementById('fSourceNote').value = tpl.sourceNote || '';
    }
    syncResolutionBlocks();
  }

  function updateSeedHint() {
    const L = Number(document.getElementById('fLiquidity').value || 1500);
    const upperBound = Math.ceil(L / Math.sqrt(2 * Math.PI));
    document.getElementById('seedCollateralHint').textContent = String(upperBound);
  }

  function syncResolutionBlocks() {
    const isPyth = state.wizardResType === 'PYTH_PRICE';
    document.getElementById('pythConfigBlock').classList.toggle('hidden', !isPyth);
    document.getElementById('manualConfigBlock').classList.toggle('hidden', isPyth);
    document.querySelectorAll('#resTypeToggle .preset-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.restype === state.wizardResType);
    });
    const sym = document.getElementById('fSymbol').value;
    const feed = state.feeds.find((f) => f.symbol === sym);
    document.getElementById('fLiveFeedHint').textContent = feed ? `当前 Pyth 价: $${feed.price}` : '';
    renderWizardSummary();
  }

  function renderWizardSummary() {
    const q = document.getElementById('fQuestion').value.trim() || '(未填写问题)';
    const min = Number(document.getElementById('fDurationMin').value || 60);
    const L = Number(document.getElementById('fLiquidity').value || 1500);
    const prob = Number(document.getElementById('fInitialProb').value || 50);
    const resDesc = state.wizardResType === 'PYTH_PRICE'
      ? `Pyth 自动结算：${document.getElementById('fSymbol').value} ${document.getElementById('fOperator').value} $${document.getElementById('fTargetPrice').value}（恰等判 NO）`
      : `主办方裁决：${document.getElementById('fSourceNote').value || '公开结果确认'}`;

    document.getElementById('wizardSummary').innerHTML = `
      <div><strong>开盘确认摘要</strong></div>
      <div>问题：${escapeHtml(q)}</div>
      <div>定价：pm-AMM 高斯不变量 · 初始 YES ${prob}% · 深度 L = ${L}</div>
      <div>截止：${min} 分钟后 · ${escapeHtml(resDesc)}</div>
    `;
  }

  function updateWizardUI() {
    document.querySelectorAll('[data-step-panel]').forEach((el) => {
      el.classList.toggle('hidden', Number(el.dataset.stepPanel) !== state.wizardStep);
    });
    document.querySelectorAll('#stepIndicator .step-item').forEach((el) => {
      const s = Number(el.dataset.step);
      el.classList.toggle('active', s === state.wizardStep);
      el.classList.toggle('done', s < state.wizardStep);
    });
    document.getElementById('wizardPrevBtn').classList.toggle('hidden', state.wizardStep === 1);
    document.getElementById('wizardNextBtn').classList.toggle('hidden', state.wizardStep === 3);
    document.getElementById('wizardSubmitBtn').classList.toggle('hidden', state.wizardStep !== 3);
    document.getElementById('wizardError').classList.add('hidden');
    if (state.wizardStep === 3) syncResolutionBlocks();
  }

  async function copyStructuredReceipt() {
    const m = getActiveMarket();
    if (!m) return;
    const pos = state.account && state.account.positions[m.id]
      ? state.account.positions[m.id]
      : { yesShares: 0, noShares: 0, claimedUsdc: 0 };
    const lines = [
      `[EventPerps 盘口凭证 · ${m.id}]`,
      `问题: ${m.question}`,
      `状态: ${m.status === 'SETTLED' ? `已结算 (${m.winningOutcome} 胜)` : '交易中'}`,
      `喂价模式: ${state.oracleStatus ? state.oracleStatus.badgeLabel : '模拟喂价（降级）'}`,
      `pm-AMM 概率: YES ${fmtProb(m.pool.priceYes)} / NO ${fmtProb(m.pool.priceNo)} (L=${m.pool.L}, 残差 ${m.pool.invariantResidual})`,
      `累计成交: $${fmtUsdc(m.pool.totalVolumeUsdc)} tUSDC (${m.pool.tradeCount} 笔)`,
      `我的持仓: YES ${pos.yesShares.toFixed(4)} / NO ${pos.noShares.toFixed(4)} / 已领 $${fmtUsdc(pos.claimedUsdc)} tUSDC`,
      m.settlementReceipt ? `结算交易签名: ${m.settlementReceipt.signature} (slot #${m.settlementReceipt.slot})` : `开盘签名: ${m.createReceipt ? m.createReceipt.signature : 'local'}`,
    ];
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      showToast('已复制结构化盘口凭证到剪贴板');
    } catch (_err) {
      showToast(lines[0] + ' — 已生成凭证（剪贴板受限，可使用导出 JSON）');
    }
  }

  async function downloadAuditJson() {
    const m = getActiveMarket();
    if (!m) return;
    const audit = await api(`/api/markets/${m.id}/audit`);
    const blob = new Blob([JSON.stringify(audit, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${m.id}-pmamm-audit.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`已导出 ${m.id}-pmamm-audit.json 完整审计报告`);
  }

  function bindEvents() {
    document.getElementById('brandHome').addEventListener('click', closeMarketDetail);
    document.getElementById('backToListBtn').addEventListener('click', closeMarketDetail);
    document.getElementById('openCreateBtn').addEventListener('click', openWizard);
    document.getElementById('closeCreateBtn').addEventListener('click', closeWizard);

    document.getElementById('faucetBtn').addEventListener('click', async () => {
      await api('/api/account/faucet', {
        method: 'POST',
        body: JSON.stringify({ address: TRADER_ID, amount: 5000 }),
      });
      await syncBootstrap();
      showToast('已领取 +5,000.00 tUSDC 测试资金');
    });

    document.getElementById('syncPythBtn').addEventListener('click', async () => {
      const res = await api('/api/oracle/sync', { method: 'POST' });
      await syncBootstrap();
      if (res.ok) {
        showToast(`Pyth 实时喂价已同步（更新 ${res.updatedCount} 条 feed）`);
      } else {
        showToast(res.error || 'Hermes 不可达，保持模拟喂价（降级）', 'warn');
      }
    });

    document.getElementById('advance10mBtn').addEventListener('click', async () => {
      const res = await api('/api/clock/advance', {
        method: 'POST',
        body: JSON.stringify({ seconds: 600 }),
      });
      await syncBootstrap();
      const settledCount = (res.autoSettled || []).filter((s) => !s.skipped).length;
      const extra = settledCount ? `，自动结算 ${settledCount} 个到期盘口` : '';
      showToast(`模拟时钟已快进 +10 分钟${extra}`);
    });

    document.getElementById('tickOracleBtn').addEventListener('click', async () => {
      await api('/api/oracle/tick', { method: 'POST' });
      await syncBootstrap();
      showToast('模拟喂价已步进刷新');
    });

    document.querySelectorAll('#categoryFilters .tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.selectedCategory = btn.dataset.cat;
        document.querySelectorAll('#categoryFilters .tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
        renderMarketList();
      });
    });

    document.querySelectorAll('#statusFilters .tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.selectedStatus = btn.dataset.status;
        document.querySelectorAll('#statusFilters .tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
        renderMarketList();
      });
    });

    document.querySelectorAll('.order-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.tradeAction = btn.dataset.action;
        document.querySelectorAll('.order-tab').forEach((b) => b.classList.toggle('active', b === btn));
        const m = getActiveMarket();
        if (m) updateOrderControlsUI(m);
        refreshQuote();
      });
    });

    document.querySelectorAll('.outcome-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.tradeOutcome = btn.dataset.outcome;
        document.querySelectorAll('.outcome-btn').forEach((b) => b.classList.toggle('active', b === btn));
        const m = getActiveMarket();
        if (m) updateOrderControlsUI(m);
        refreshQuote();
      });
    });

    document.getElementById('tradeAmountInput').addEventListener('input', refreshQuote);

    document.getElementById('submitTradeBtn').addEventListener('click', async () => {
      const m = getActiveMarket();
      if (!m) return;
      const errEl = document.getElementById('orderError');
      errEl.classList.add('hidden');
      try {
        const amount = Number(document.getElementById('tradeAmountInput').value);
        const res = await api(`/api/markets/${m.id}/trade`, {
          method: 'POST',
          body: JSON.stringify({
            address: TRADER_ID,
            action: state.tradeAction,
            outcome: state.tradeOutcome,
            amount,
          }),
        });
        await syncBootstrap();
        refreshQuote();
        showToast(
          `${res.trade.action} ${res.trade.outcome} 成交 · ${res.trade.shares.toFixed(2)} 份 @ $${res.trade.avgPrice.toFixed(4)} (slot #${res.trade.slot})`
        );
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      }
    });

    document.getElementById('copyReceiptBtn').addEventListener('click', copyStructuredReceipt);
    document.getElementById('exportAuditBtn').addEventListener('click', downloadAuditJson);

    document.getElementById('fInitialProb').addEventListener('input', (e) => {
      document.getElementById('fInitialProbVal').textContent = `${e.target.value}%`;
    });

    document.getElementById('fLiquidity').addEventListener('input', updateSeedHint);

    document.querySelectorAll('#durationPresets .preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#durationPresets .preset-btn').forEach((b) => b.classList.toggle('active', b === btn));
        document.getElementById('fDurationMin').value = Math.round(Number(btn.dataset.sec) / 60);
      });
    });

    document.querySelectorAll('#resTypeToggle .preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.wizardResType = btn.dataset.restype;
        syncResolutionBlocks();
      });
    });

    ['fSymbol', 'fOperator', 'fTargetPrice', 'fSourceNote'].forEach((id) => {
      document.getElementById(id).addEventListener('change', syncResolutionBlocks);
      document.getElementById(id).addEventListener('input', renderWizardSummary);
    });

    document.getElementById('wizardPrevBtn').addEventListener('click', () => {
      state.wizardStep = Math.max(1, state.wizardStep - 1);
      updateWizardUI();
    });

    document.getElementById('wizardNextBtn').addEventListener('click', () => {
      const errEl = document.getElementById('wizardError');
      if (state.wizardStep === 1 && document.getElementById('fQuestion').value.trim().length < 4) {
        errEl.textContent = '请填写至少 4 个字符的预测问题。';
        errEl.classList.remove('hidden');
        return;
      }
      state.wizardStep = Math.min(3, state.wizardStep + 1);
      updateWizardUI();
    });

    document.getElementById('createForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('wizardError');
      errEl.classList.add('hidden');
      try {
        const tpl = state.templates.find((t) => t.id === state.wizardTemplateId);
        const payload = {
          question: document.getElementById('fQuestion').value.trim(),
          category: tpl ? tpl.category : 'CRYPTO_PRICE',
          initialProb: Number(document.getElementById('fInitialProb').value) / 100,
          durationSec: Math.max(60, Number(document.getElementById('fDurationMin').value) * 60),
          liquidity: Number(document.getElementById('fLiquidity').value),
          resolutionType: state.wizardResType,
          symbol: document.getElementById('fSymbol').value,
          operator: document.getElementById('fOperator').value,
          targetPrice: Number(document.getElementById('fTargetPrice').value),
          sourceNote: document.getElementById('fSourceNote').value.trim(),
          creator: TRADER_ID,
        };
        const res = await api('/api/markets', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        closeWizard();
        await syncBootstrap();
        openMarketDetail(res.market.id);
        showToast(`新盘口 ${res.market.id} 已开盘（slot #${res.receipt.slot}）`);
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      }
    });
  }

  bindEvents();
  syncBootstrap()
    .then(() => {
      const params = new URLSearchParams(window.location.search);
      const deepMarket = params.get('market');
      if (deepMarket && state.markets.some((m) => m.id === deepMarket)) {
        openMarketDetail(deepMarket);
      }
    })
    .catch((err) => showToast(`初始化失败: ${err.message}`, 'warn'));

  // GPT 评审修复：模拟时钟每秒本地递进显示；列表视图每 10 秒自动同步一次，
  // 使倒计时真实走动、到期盘口状态及时刷新。仅列表视图自动同步，避免打断
  // 详情页正在输入的下单/设价框。
  setInterval(() => {
    const el = document.getElementById('simClock');
    if (el && state.lastSyncWallMs) {
      el.textContent = fmtClock(state.simNowMs + (Date.now() - state.lastSyncWallMs));
    }
  }, 1000);
  setInterval(() => {
    if (!state.activeMarketId) syncBootstrap().catch(() => {});
  }, 10000);
})();