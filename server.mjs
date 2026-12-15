import { mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import { openLedger } from './ledger.mjs';
import { channels, products } from './catalog.mjs';
import qrcode from './vendor/qrcode.mjs';
import { createSandboxPayments } from './sandbox-payments.mjs';

const portArg = process.argv.slice(2).find((arg) => arg.startsWith('--port='));
const port = portArg ? Number(portArg.slice(7)) : 3210;
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口无效');
const origin = `http://127.0.0.1:${port}`;
const lan = process.argv.slice(2).find((arg) => arg.startsWith('--lan='))?.slice(6);
if (lan && (!/^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(lan) ||
    !Object.values(networkInterfaces()).flat().some((item) => item?.family === 'IPv4' && item.address === lan))) {
  throw new Error('--lan 需要本机的私有 IPv4 地址');
}
const scanOrigin = lan ? `http://${lan}:${port}` : origin;
const dataDir = new URL('./sandbox-data/', import.meta.url);
mkdirSync(dataDir, { recursive: true });
const ledger = openLedger(new URL('membership.sqlite', dataDir));
const payments = createSandboxPayments(ledger.settle);
const channelName = (id) => channels.find((item) => item.id === id).name;

async function orderSelection(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > 1024) {
      req.resume();
      return null;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return null;
  }
}

function checkoutPage(res, status, title, text, confirm = false) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${title}</title><link rel="stylesheet" href="/style.css"><main>
    <section class="card cashier"><div class="environment">本地沙盒 · 无实际扣款</div>
    <h1>${title}</h1><p>${text}</p>
    ${confirm ? '<form method="post"><button class="primary" type="submit">确认模拟付款</button></form>' : ''}
    </section></main></html>`);
}

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/style.css', ['style.css', 'text/css']],
  ['/app.js', ['app.js', 'text/javascript']],
].map(([url, [file, type]]) => [url, { bytes: readFileSync(new URL(`./public/${file}`, import.meta.url)), type }]));

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function getAccount(req, res) {
  const id = /(?:^|;\s*)sandbox_account=([a-f0-9]{32})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
  if (id && ledger.hasAccount(id)) return id;
  const owner = ledger.newAccount();
  res.setHeader('Set-Cookie', `sandbox_account=${owner}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`);
  return owner;
}

async function handleRequest(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  const requestOrigin = `http://${req.headers.host}`;
  const localOrigin = req.socket.localAddress === '127.0.0.1' ? origin : scanOrigin;
  if (requestOrigin !== localOrigin) return json(res, 403, { error: '请通过本地地址访问' });
  const path = (req.url ?? '').split('?')[0];
  const asset = assets.get(path);
  if (req.method === 'GET' && asset && (requestOrigin === origin || path === '/style.css')) {
    res.writeHead(200, { 'Content-Type': `${asset.type}; charset=utf-8`, 'Cache-Control': 'no-store' });
    return res.end(asset.bytes);
  }
  if (req.method === 'POST' && req.headers.origin !== requestOrigin) return json(res, 403, { error: '请求来源无效' });
  try {
    const checkout = /^\/checkout\/([a-f0-9]{32})\/(\d{10})\/([\w-]{43})$/.exec(path);
    if (checkout && (req.method === 'GET' || req.method === 'POST')) {
      const [, id, expires, token] = checkout;
      if (!payments.permitsCheckout(id, expires, token)) {
        return checkoutPage(res, 410, '二维码已失效', '请在原购买页重新打开二维码。');
      }
      const current = ledger.checkoutOrder(id);
      if (!current || current.status === 'closed') return checkoutPage(res, 409, '订单已关闭', '请在原购买页重新下单。');
      if (current.status === 'paid' || (req.method === 'POST' && payments.simulate(current))) {
        return checkoutPage(res, 200, '模拟支付成功', '请返回购买页查看会员状态，或点击「验证支付」。');
      }
      if (req.method === 'POST') return checkoutPage(res, 409, '支付未完成', '请返回购买页检查订单。');
      return checkoutPage(res, 200, `${channelName(current.channel)} · 模拟收银台`,
        `${current.product_name} · ¥${(current.amount_fen / 100).toFixed(2)} · ${current.days} 天`, true);
    }
    if (requestOrigin !== origin) return json(res, 404, { error: '页面不存在' });
    if (req.method === 'GET' && path === '/api/state') {
      return json(res, 200, ledger.snapshot(getAccount(req, res)));
    }
    const lookup = /^\/api\/orders\/([a-f0-9]{32})\/(verify|checkout)$/.exec(path);
    if (req.method === 'GET' && lookup) {
      const owner = getAccount(req, res);
      const current = ledger.order(lookup[1], owner);
      if (!current) return json(res, 404, { error: '订单不存在' });
      if (lookup[2] === 'verify') return json(res, 200, { status: current.status, state: ledger.snapshot(owner) });
      if (current.status !== 'pending') return json(res, 409, { error: '订单已结束' });
      const link = payments.checkout(current);
      const qr = qrcode(0, 'M');
      qr.addData(scanOrigin + link);
      qr.make();
      return json(res, 200, { link, channel: current.channel, qr: qr.createDataURL(5), phone_scan: Boolean(lan) });
    }
    if (req.method !== 'POST') return json(res, 404, { error: '接口不存在' });
    const owner = getAccount(req, res);
    if (path === '/api/orders') {
      const selected = await orderSelection(req);
      const product = products.find((item) => item.id === selected?.product_id);
      const channel = channels.find((item) => item.id === selected?.channel);
      if (!product || !channel) return json(res, 400, { error: '请选择有效的商品和支付方式' });
      if (!ledger.create(owner, product, channel.id)) {
        return json(res, 409, { error: '已有其他待支付订单，请先完成或取消该订单' });
      }
      return json(res, 200, ledger.snapshot(owner));
    }
    const action = /^\/api\/orders\/([a-f0-9]{32})\/(simulate|fail|cancel)$/.exec(path);
    if (!action) return json(res, 404, { error: '接口不存在' });
    const [, id, operation] = action;
    const current = ledger.order(id, owner);
    if (!current) return json(res, 404, { error: '订单不存在' });
    if (operation === 'simulate') {
      if (!payments.simulate(current)) return json(res, 409, { error: '订单无法入账' });
    } else {
      if (current.status !== 'pending') return json(res, 409, { error: '订单已结束' });
      if (operation === 'cancel' && !ledger.cancel(id, owner)) return json(res, 409, { error: '订单已结束' });
    }
    return json(res, 200, {
      ...ledger.snapshot(owner),
      ...(operation === 'fail' ? { message: '模拟支付失败，订单仍可重试。' } : {}),
    });
  } catch (error) {
    console.error(error);
    return json(res, 500, { error: '沙盒处理失败，请重试' });
  }
}

createServer(handleRequest).listen(port, '127.0.0.1', () => console.log(`会员支付沙盒 ${origin}`));
if (lan) createServer(handleRequest).listen(port, lan, () => console.log(`扫码收银台 ${scanOrigin}`));
