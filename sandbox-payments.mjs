import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export function createSandboxPayments(settle) {
  const key = randomBytes(32);
  const sign = (payload) => createHmac('sha256', key).update(payload).digest();
  const checkoutToken = (id, expires) => sign(`checkout:${id}:${expires}`).toString('base64url');

  function handleReceipt(payload, signature) {
    if (signature.length !== 32 || !timingSafeEqual(sign(payload), signature)) return false;
    const event = JSON.parse(payload);
    return event.status === 'success' && event.currency === 'CNY' && settle(event);
  }

  return {
    checkout(order) {
      const expires = Math.floor(Date.now() / 1000) + 600;
      return `/checkout/${order.id}/${expires}/${checkoutToken(order.id, expires)}`;
    },
    permitsCheckout(id, expires, token) {
      return Number(expires) > Date.now() / 1000 &&
        timingSafeEqual(Buffer.from(checkoutToken(id, expires)), Buffer.from(token));
    },
    simulate(order) {
      const payload = JSON.stringify({
        channel: order.channel, status: 'success', id: order.id, owner: order.account_id,
        transaction: `sandbox-${order.id}`, amount_fen: order.amount_fen, currency: 'CNY',
      });
      return handleReceipt(payload, sign(payload));
    },
  };
}
