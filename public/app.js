const get = (id) => document.getElementById(id);
const money = new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY' });
const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Shanghai' });
const labels = { pending: '待支付', paid: '已支付', closed: '已取消' };
const buttons = [...document.querySelectorAll('button')];
let state;
const dialog = get('payment-dialog');
let checkout;

function mountChoices(id, options, field, description) {
  get(id).replaceChildren(...options.map((option, index) => {
    const label = document.createElement('label');
    label.className = 'choice';
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = field;
    input.value = option.id;
    input.checked = index === 0;
    const content = document.createElement('span');
    const title = document.createElement('strong');
    title.textContent = option.name;
    content.append(title);
    if (description) {
      const detail = document.createElement('small');
      detail.textContent = description(option);
      content.append(detail);
    }
    label.append(input, content);
    return label;
  }));
}

function channelName(id) {
  return state.channels.find((channel) => channel.id === id)?.name ?? '';
}

function updatePurchase() {
  const pending = state?.order?.status === 'pending';
  const product = state?.products.find((item) => item.id === new FormData(get('purchase')).get('product_id'));
  get('create').textContent = pending ? '已有待支付订单' : product
    ? `立即下单 · ${money.format(product.amount_fen / 100)}` : '立即下单';
  get('create').disabled = pending || !product;
}

function render() {
  const { products, channels, membership, order } = state;
  if (!get('products').children.length) {
    mountChoices('products', products, 'product_id', (item) => `${money.format(item.amount_fen / 100)} · ${item.days} 天`);
    mountChoices('channels', channels, 'channel');
  }
  get('membership').textContent = membership.active ? '会员生效中' : '免费版';
  get('expiry').textContent = membership.active
    ? `剩余 ${membership.remaining_days} 天 · 到期 ${date.format(membership.expires_at * 1000)}（北京时间）`
    : '开通后可在这里查看有效期。';
  const pending = order?.status === 'pending';
  const paid = order?.status === 'paid';
  updatePurchase();
  get('order-status').textContent = order ? labels[order.status] : '暂无订单';
  get('order-status').dataset.status = order?.status ?? '';
  get('order-details').hidden = !order;
  if (order) get('order-details').textContent = `${order.product_name} · ${channelName(order.channel)} · ${money.format(order.amount_fen / 100)} · 订单 ${order.id}`;
  get('order-actions').hidden = !pending && !paid;
  for (const id of ['pay', 'fail', 'cancel']) get(id).hidden = !pending;
  get('replay').hidden = !paid;
}

async function request(path, method = 'GET', success = '', data) {
  buttons.forEach((button) => { button.disabled = true; });
  get('message').hidden = true;
  get('reload').hidden = true;
  try {
    const res = await fetch(path, {
      method, cache: 'no-store',
      ...(data ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) } : {}),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error);
    state = body;
    get('message').textContent = body.message ?? success;
    get('message').hidden = !get('message').textContent;
    return true;
  } catch (error) {
    get('message').textContent = error.message || '请求失败，请重试。';
    get('message').hidden = false;
    get('reload').hidden = false;
  } finally {
    buttons.forEach((button) => { button.disabled = false; });
    if (state) render();
    else get('create').disabled = true;
  }
}

async function paymentGet(id, operation) {
  const response = await fetch(`/api/orders/${id}/${operation}`, { cache: 'no-store' });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

async function verifyPayment(session, manual = false) {
  if (session !== checkout || session.checking) return;
  session.checking = true;
  get('verify').disabled = true;
  try {
    const result = await paymentGet(session.id, 'verify');
    if (session !== checkout) return;
    state = result.state;
    render();
    if (result.status === 'pending') {
      if (manual) get('payment-status').textContent = '尚未确认付款，请先完成模拟付款。';
      return;
    }
    clearInterval(session.timer);
    get('checkout-link').hidden = true;
    get('payment-qr').hidden = true;
    get('scan-help').textContent = '';
    const paid = result.status === 'paid';
    get('payment-status').textContent = paid ? '支付已验证，会员已生效。' : '订单已取消。';
    get('message').textContent = get('payment-status').textContent;
    get('message').hidden = false;
  } catch (error) {
    if (manual && session === checkout) get('payment-status').textContent = error.message;
  } finally {
    session.checking = false;
    if (session === checkout) get('verify').disabled = false;
  }
}

async function showPayment() {
  const order = state?.order;
  if (order?.status !== 'pending' || dialog.open) return;
  const session = { id: order.id };
  checkout = session;
  get('payment-title').textContent = `${channelName(order.channel)} · 沙盒`;
  get('payment-total').textContent = `${order.product_name} · ${money.format(order.amount_fen / 100)} · ${order.days} 天`;
  get('payment-qr').hidden = true;
  get('checkout-link').hidden = true;
  get('scan-help').textContent = '';
  get('payment-status').textContent = '正在加载二维码…';
  dialog.showModal();
  try {
    const data = await paymentGet(order.id, 'checkout');
    if (session !== checkout) return;
    get('payment-qr').src = data.qr;
    get('payment-qr').hidden = false;
    get('checkout-link').href = data.link;
    get('checkout-link').hidden = false;
    get('scan-help').textContent = data.phone_scan
      ? '用同一网络下的手机扫码打开模拟收银台。'
      : '点击下方链接，在本机打开模拟收银台。';
    get('payment-status').textContent = '等待付款，页面会自动验证。';
    session.timer = setInterval(() => verifyPayment(session), 2000);
    verifyPayment(session);
  } catch (error) {
    if (session === checkout) get('payment-status').textContent = error.message;
  }
}

dialog.addEventListener('close', () => {
  clearInterval(checkout?.timer);
  checkout = undefined;
});
get('payment-close').onclick = () => dialog.close();
get('verify').onclick = () => checkout && verifyPayment(checkout, true);
get('purchase').onchange = updatePurchase;
get('purchase').onsubmit = async (event) => {
  event.preventDefault();
  const selected = Object.fromEntries(new FormData(get('purchase')));
  if (await request('/api/orders', 'POST', '', selected)) showPayment();
};
get('pay').onclick = showPayment;
get('reload').onclick = () => request('/api/state');
for (const [id, operation, message] of [
  ['fail', 'fail', ''],
  ['cancel', 'cancel', '订单已取消。'],
  ['replay', 'simulate', '重复回调已确认，有效期保持原值。'],
]) {
  get(id).onclick = () => request(`/api/orders/${state.order.id}/${operation}`, 'POST', message);
}
request('/api/state');
