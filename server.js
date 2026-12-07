'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { createMarketEngine } = require('./src/store/marketEngine');

const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        reject(new Error('Request payload too large.'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (_err) {
        reject(new Error('Invalid JSON body.'));
      }
    });
    req.on('error', reject);
  });
}

function createAppServer(engine) {
  return http.createServer(async (req, res) => {
    const parsed = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = parsed.pathname;
    const method = req.method.toUpperCase();

    try {
      if (pathname === '/api/health' && method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          service: 'EventPerps',
          simNowMs: engine.getNowMs(),
          marketCount: engine.listMarkets().length,
          oracleStatus: engine.oracle.getStatus(),
        });
      }

      if (pathname === '/api/reconcile' && method === 'GET') {
        return sendJson(res, 200, engine.accounts.getConservationSnapshot());
      }

      if (pathname === '/api/bootstrap' && method === 'GET') {
        const trader = parsed.searchParams.get('trader') || 'demo-trader-1';
        return sendJson(res, 200, {
          simNowMs: engine.getNowMs(),
          templates: engine.templates,
          feeds: engine.oracle.getAllFeeds(),
          oracleStatus: engine.oracle.getStatus(),
          markets: engine.listMarkets(),
          account: engine.accounts.getAccountSnapshot(trader),
          conservation: engine.accounts.getConservationSnapshot(),
          recentReceipts: engine.accounts.getReceipts({ limit: 25 }),
        });
      }

      if (pathname === '/api/markets' && method === 'GET') {
        const category = parsed.searchParams.get('category') || 'ALL';
        const status = parsed.searchParams.get('status') || 'ALL';
        return sendJson(res, 200, {
          simNowMs: engine.getNowMs(),
          oracleStatus: engine.oracle.getStatus(),
          markets: engine.listMarkets({ category, status }),
        });
      }

      if (pathname === '/api/markets' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = engine.createMarket(body);
        return sendJson(res, 201, result);
      }

      const marketMatch = pathname.match(/^\/api\/markets\/([^/]+)(?:\/([^/]+))?$/);
      if (marketMatch) {
        const marketId = decodeURIComponent(marketMatch[1]);
        const sub = marketMatch[2] || '';

        if (!sub && method === 'GET') {
          return sendJson(res, 200, {
            simNowMs: engine.getNowMs(),
            market: engine.getMarket(marketId),
            feeds: engine.oracle.getAllFeeds(),
            oracleStatus: engine.oracle.getStatus(),
          });
        }

        if (sub === 'quote' && method === 'POST') {
          const body = await readJsonBody(req);
          const quote = engine.quoteTrade(marketId, body);
          const { nextPool, ...clean } = quote;
          return sendJson(res, 200, {
            quote: {
              ...clean,
              nextReserves: {
                x: Number(nextPool.x.toFixed(6)),
                y: Number(nextPool.y.toFixed(6)),
                L: nextPool.L,
              },
            },
          });
        }

        if (sub === 'trade' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = engine.executeTrade(marketId, body);
          return sendJson(res, 200, result);
        }

        if (sub === 'settle' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = engine.settleMarket(marketId, body);
          return sendJson(res, 200, result);
        }

        if (sub === 'claim' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = engine.claimMarketPayout(marketId, body.address || 'demo-trader-1');
          return sendJson(res, 200, result);
        }

        if (sub === 'fast-forward' && method === 'POST') {
          const result = engine.fastForwardToMarketExpiry(marketId);
          return sendJson(res, 200, result);
        }

        if (sub === 'audit' && method === 'GET') {
          const audit = engine.exportMarketAudit(marketId);
          return sendJson(res, 200, audit);
        }
      }

      if (pathname === '/api/oracle/feeds' && method === 'GET') {
        return sendJson(res, 200, {
          feeds: engine.oracle.getAllFeeds(),
          oracleStatus: engine.oracle.getStatus(),
          simNowMs: engine.getNowMs(),
        });
      }

      if (pathname === '/api/oracle/sync' && method === 'POST') {
        const syncRes = await engine.oracle.syncFromHermes();
        const autoSettled = engine.autoSettleExpired();
        return sendJson(res, 200, {
          ...syncRes,
          autoSettled,
          simNowMs: engine.getNowMs(),
        });
      }

      if (pathname === '/api/oracle/tick' && method === 'POST') {
        const feeds = engine.oracle.tickFeeds();
        const autoSettled = engine.autoSettleExpired();
        return sendJson(res, 200, {
          feeds,
          oracleStatus: engine.oracle.getStatus(),
          autoSettled,
          simNowMs: engine.getNowMs(),
        });
      }

      if (pathname === '/api/oracle/set-price' && method === 'POST') {
        const body = await readJsonBody(req);
        const feed = engine.oracle.setFeedPrice(body.symbol, body.price, {
          conf: body.conf,
          publishTime: body.publishTime,
        });
        const autoSettled = engine.autoSettleExpired();
        return sendJson(res, 200, {
          feed,
          feeds: engine.oracle.getAllFeeds(),
          oracleStatus: engine.oracle.getStatus(),
          autoSettled,
        });
      }

      if (pathname === '/api/clock/advance' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = engine.advanceClock(body.seconds || 600);
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/account' && method === 'GET') {
        const trader = parsed.searchParams.get('trader') || 'demo-trader-1';
        return sendJson(res, 200, {
          account: engine.accounts.getAccountSnapshot(trader),
          receipts: engine.accounts.getReceipts({ address: trader, limit: 30 }),
        });
      }

      if (pathname === '/api/account/faucet' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = engine.accounts.faucet(body.address || 'demo-trader-1', body.amount || 5000);
        return sendJson(res, 200, result);
      }

      if (method === 'GET') {
        const relPath = pathname === '/' ? '/index.html' : pathname;
        const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
        const fullPath = path.join(PUBLIC_DIR, safePath);
        if (fullPath.startsWith(PUBLIC_DIR) && fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
          const ext = path.extname(fullPath);
          res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
          fs.createReadStream(fullPath).pipe(res);
          return;
        }
      }

      sendJson(res, 404, { error: `Route not found: ${method} ${pathname}` });
    } catch (err) {
      sendJson(res, 400, { error: err.message || 'Bad request' });
    }
  });
}

if (require.main === module) {
  const PORT = Number(process.env.PORT || 3456);
  const HOST = process.env.HOST || '127.0.0.1';
  const engine = createMarketEngine({ pythApiKey: process.env.PYTH_API_KEY || undefined });
  const server = createAppServer(engine);

  server.listen(PORT, HOST, async () => {
    console.log(`EventPerps running at http://${HOST}:${PORT}`);
    const syncRes = await engine.oracle.syncFromHermes();
    console.log(
      `Oracle mode: ${syncRes.status.badgeLabel} (${syncRes.ok ? 'Pyth Hermes live' : syncRes.error})`
    );
  });

  // GPT 评审修复 #8：轮询同步后顺带触发到期自动结算（配合模拟时钟跟随墙钟，
  // 到期盘口无需用户点击也会在 15 秒内自动结算；原代码只同步喂价不结算）。
  const pollTimer = setInterval(() => {
    engine.oracle
      .syncFromHermes()
      .then(() => engine.autoSettleExpired())
      .catch(() => {});
  }, 15000);
  if (typeof pollTimer.unref === 'function') pollTimer.unref();
}

module.exports = {
  createAppServer,
};