import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { channels, products } from './catalog.mjs';

// SQLite schema and membership rules from platform/account/membership.go.
export const newID = () => randomBytes(16).toString('hex');
const now = () => Math.floor(Date.now() / 1000);

export function openLedger(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS account (account_id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS account_membership (
      account_id TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS account_membership_order (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL,
      amount_fen INTEGER NOT NULL CHECK(amount_fen > 0), days INTEGER NOT NULL CHECK(days > 0),
      status TEXT NOT NULL CHECK(status IN ('pending','paid','closed')),
      transaction_id TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, paid_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS account_membership_order_transaction ON account_membership_order(transaction_id) WHERE transaction_id <> '';
    CREATE UNIQUE INDEX IF NOT EXISTS account_membership_order_pending ON account_membership_order(account_id) WHERE status = 'pending';
    CREATE INDEX IF NOT EXISTS account_membership_order_owner ON account_membership_order(account_id, created_at);
    CREATE TABLE IF NOT EXISTS sandbox_checkout (
      order_id TEXT PRIMARY KEY REFERENCES account_membership_order(id),
      product_id TEXT NOT NULL,
      product_name TEXT NOT NULL,
      channel TEXT NOT NULL CHECK(channel IN ('wechat','alipay'))
    );
  `);
  const addAccount = db.prepare('INSERT INTO account(account_id) VALUES (?)');
  const account = db.prepare('SELECT account_id FROM account WHERE account_id = ?');
  const addMembership = db.prepare(`INSERT OR IGNORE INTO account_membership(account_id)
    SELECT account_id FROM account WHERE account_id = ?`);
  const expires = db.prepare('SELECT expires_at FROM account_membership WHERE account_id = ?');
  const withCheckout = `SELECT o.*, COALESCE(c.product_id, 'monthly') AS product_id,
    COALESCE(c.product_name, 'AI 会员月卡') AS product_name, COALESCE(c.channel, 'wechat') AS channel
    FROM account_membership_order o LEFT JOIN sandbox_checkout c ON c.order_id = o.id`;
  const pending = db.prepare(`${withCheckout} WHERE o.account_id = ? AND o.status = 'pending'`);
  const latest = db.prepare(`${withCheckout} WHERE o.account_id = ? ORDER BY o.created_at DESC, o.rowid DESC LIMIT 1`);
  const order = db.prepare(`${withCheckout} WHERE o.id = ? AND o.account_id = ?`);
  const checkoutOrder = db.prepare(`${withCheckout} WHERE o.id = ?`);
  const addOrder = db.prepare(`INSERT INTO account_membership_order(id, account_id, amount_fen, days, status, created_at)
    VALUES (?, ?, ?, ?, 'pending', ?)`);
  const addCheckout = db.prepare('INSERT INTO sandbox_checkout(order_id, product_id, product_name, channel) VALUES (?, ?, ?, ?)');
  const pay = db.prepare(`UPDATE account_membership_order SET status = 'paid', transaction_id = ?, paid_at = ?
    WHERE id = ? AND status = 'pending'`);
  const extend = db.prepare(`UPDATE account_membership SET
    expires_at = CASE WHEN expires_at > ? THEN expires_at ELSE ? END + ? * 86400,
    updated_at = ? WHERE account_id = ?`);
  const close = db.prepare("UPDATE account_membership_order SET status = 'closed' WHERE id = ? AND account_id = ? AND status = 'pending'");

  function atomic(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return {
    hasAccount: (id) => Boolean(account.get(id)),
    newAccount() {
      const id = newID();
      addAccount.run(id);
      return id;
    },
    order: (id, owner) => order.get(id, owner),
    checkoutOrder: (id) => checkoutOrder.get(id),
    snapshot(owner) {
      const expires_at = expires.get(owner)?.expires_at ?? 0;
      const left = expires_at - now();
      const current = latest.get(owner);
      return {
        products,
        channels,
        membership: { expires_at, active: left > 0, remaining_days: Math.max(0, Math.ceil(left / 86400)) },
        order: current ? {
          id: current.id, status: current.status, amount_fen: current.amount_fen,
          days: current.days, created_at: current.created_at, paid_at: current.paid_at,
          product_id: current.product_id, product_name: current.product_name, channel: current.channel,
        } : null,
      };
    },
    create(owner, product, channel) {
      return atomic(() => {
        const open = pending.get(owner);
        if (open) return open.product_id === product.id && open.channel === channel;
        const id = newID();
        addOrder.run(id, owner, product.amount_fen, product.days, now());
        addCheckout.run(id, product.id, product.name, channel);
        return true;
      });
    },
    cancel(id, owner) {
      return close.run(id, owner).changes === 1;
    },
    settle({ id, owner, transaction, amount_fen, channel }) {
      return atomic(() => {
        const current = order.get(id, owner);
        if (!current || current.channel !== channel || !transaction || transaction.length > 64 ||
            current.amount_fen !== amount_fen) return false;
        if (current.status === 'paid') return current.transaction_id === transaction;
        if (current.status !== 'pending') return false;
        const timestamp = now();
        if (pay.run(transaction, timestamp, id).changes !== 1) return false;
        addMembership.run(owner);
        if (extend.run(timestamp, timestamp, current.days, timestamp, owner).changes !== 1) {
          throw new Error('会员账本更新失败');
        }
        return true;
      });
    },
  };
}
