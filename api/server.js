'use strict';

const TURSO_URL = (process.env.TURSO_DATABASE_URL || '')
  .trim()
  .replace(/^libsql:\/\//, 'https://')
  .replace(/\/$/, '');
const TURSO_TOKEN = (process.env.TURSO_AUTH_TOKEN || '').trim();
const QIOSPAY_API_KEY = (process.env.QIOSPAY_API_KEY || '').trim();
const QIOSPAY_BASE = 'https://my.qiospay.com/v1';

const INITIAL_BONUS = 1000;
const FIXED_TOPUP = 5000;
const COST_PER_PORT_PER_HOUR = 6;

// Helper eksekusi SQL ke Turso via HTTP Pipeline API (tanpa npm install)
async function tursoExec(sql, args = []) {
  const formattedArgs = args.map((val) => {
    if (val === null || val === undefined) return { type: 'null' };
    if (typeof val === 'number') {
      return Number.isInteger(val)
        ? { type: 'integer', value: String(val) }
        : { type: 'float', value: val };
    }
    return { type: 'text', value: String(val) };
  });

  const resp = await fetch(`${TURSO_URL}/v2/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${TURSO_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      requests: [
        { type: 'execute', stmt: { sql, args: formattedArgs } },
        { type: 'close' },
      ],
    }),
  });

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Turso HTTP ${resp.status}: ${text}`);
  }
  const data = await resp.json();
  const res0 = data.results[0];
  if (res0.type === 'error') {
    throw new Error(res0.error.message || 'Turso SQL error');
  }
  const result = res0.response.result;
  const cols = result.cols.map((c) => c.name);
  const rows = result.rows.map((r) => {
    const obj = {};
    cols.forEach((col, i) => {
      const cell = r[i];
      if (!cell || cell.type === 'null') obj[col] = null;
      else if (cell.type === 'integer') obj[col] = Number(cell.value);
      else if (cell.type === 'float') obj[col] = Number(cell.value);
      else obj[col] = cell.value;
    });
    return obj;
  });
  return { rows };
}

let schemaReady = false;
async function ensureSchema() {
  if (schemaReady) return;
  await tursoExec(`
    CREATE TABLE IF NOT EXISTS users (
      device_id TEXT PRIMARY KEY,
      balance INTEGER NOT NULL DEFAULT 1000,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  await tursoExec(`
    CREATE TABLE IF NOT EXISTS invoices (
      invoice_id TEXT PRIMARY KEY,
      ref_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      amount INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      pay_url TEXT,
      created_at TEXT NOT NULL
    )
  `);
  schemaReady = true;
}

async function getOrCreateUser(deviceId) {
  await ensureSchema();
  const existing = await tursoExec(
    'SELECT device_id, balance FROM users WHERE device_id = ?',
    [deviceId]
  );
  if (existing.rows.length > 0) return existing.rows[0];

  const now = new Date().toISOString();
  await tursoExec(
    'INSERT OR IGNORE INTO users (device_id, balance, created_at, updated_at) VALUES (?, ?, ?, ?)',
    [deviceId, INITIAL_BONUS, now, now]
  );
  const after = await tursoExec(
    'SELECT device_id, balance FROM users WHERE device_id = ?',
    [deviceId]
  );
  return after.rows[0];
}

function sendJson(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        resolve({});
      }
    });
    req.on('error', reject);
  });
}

module.exports = async (req, res) => {
  const url = new URL(req.url, `https://${req.headers.host || 'localhost'}`);

  try {
    if (req.method === 'GET' && url.pathname === '/') {
      return sendJson(res, 200, { ok: true, service: 'Olympus Node Billing (Turso)' });
    }

    // 1. CEK SALDO (Auto-bonus Rp1.000 khusus device baru)
    if (req.method === 'GET' && url.pathname === '/api/balance') {
      const deviceId = (url.searchParams.get('device_id') || '').trim();
      if (!deviceId) return sendJson(res, 400, { error: 'device_id wajib diisi' });
      const user = await getOrCreateUser(deviceId);
      return sendJson(res, 200, { device_id: user.device_id, balance: user.balance });
    }

    // 2. BUAT INVOICE TOP UP FIXED Rp5.000
    if (req.method === 'POST' && url.pathname === '/api/topup') {
      const body = await readBody(req);
      const deviceId = String(body.device_id || '').trim();
      if (!deviceId) return sendJson(res, 400, { error: 'device_id wajib diisi' });

      await getOrCreateUser(deviceId);
      const refId = `INV-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

      const qpResp = await fetch(`${QIOSPAY_BASE}/invoices`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${QIOSPAY_API_KEY}`,
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          ref_id: refId,
          amount: FIXED_TOPUP,
          description: 'Top Up Olympus Node',
        }),
      });
      const qpJson = await qpResp.json();
      if (!qpResp.ok) {
        return sendJson(res, qpResp.status, {
          error: qpJson?.error?.message || `QiosPay HTTP ${qpResp.status}`,
        });
      }

      const data = qpJson.data || {};
      const invoiceId = data.id || refId;
      const payUrl = data.pay_url || data.checkout_url || '';

      await tursoExec(
        `INSERT OR REPLACE INTO invoices (invoice_id, ref_id, device_id, amount, status, pay_url, created_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
        [invoiceId, refId, deviceId, FIXED_TOPUP, payUrl, new Date().toISOString()]
      );

      return sendJson(res, 200, {
        invoice_id: invoiceId,
        ref_id: refId,
        amount: FIXED_TOPUP,
        pay_url: payUrl,
      });
    }

    // 3. CEK INVOICE PENDING & TAMBAH SALDO KE TURSO
    if (req.method === 'POST' && url.pathname === '/api/check-invoices') {
      const body = await readBody(req);
      const deviceId = String(body.device_id || '').trim();
      if (!deviceId) return sendJson(res, 400, { error: 'device_id wajib diisi' });

      await getOrCreateUser(deviceId);
      const pending = await tursoExec(
        "SELECT invoice_id, amount FROM invoices WHERE device_id = ? AND status = 'pending'",
        [deviceId]
      );

      let totalAdded = 0;
      for (const inv of pending.rows) {
        const qpResp = await fetch(`${QIOSPAY_BASE}/invoices/${inv.invoice_id}`, {
          headers: {
            Authorization: `Bearer ${QIOSPAY_API_KEY}`,
            Accept: 'application/json',
          },
        });
        if (!qpResp.ok) continue;
        const qpJson = await qpResp.json();
        if (qpJson?.data?.status === 'paid') {
          await tursoExec(
            "UPDATE invoices SET status = 'paid' WHERE invoice_id = ? AND status != 'paid'",
            [inv.invoice_id]
          );
          await tursoExec(
            'UPDATE users SET balance = balance + ?, updated_at = ? WHERE device_id = ?',
            [inv.amount, new Date().toISOString(), deviceId]
          );
          totalAdded += inv.amount;
        }
      }

      const updatedUser = await getOrCreateUser(deviceId);
      return sendJson(res, 200, {
        added: totalAdded,
        balance: updatedUser.balance,
      });
    }

    // 4. POTONG SALDO PER JAM (Rp6/jam per port aktif)
    if (req.method === 'POST' && url.pathname === '/api/charge') {
      const body = await readBody(req);
      const deviceId = String(body.device_id || '').trim();
      const activePorts = Math.max(0, Number(body.active_ports || 0));
      if (!deviceId) return sendJson(res, 400, { error: 'device_id wajib diisi' });

      const user = await getOrCreateUser(deviceId);
      const cost = activePorts * COST_PER_PORT_PER_HOUR;

      if (cost === 0) {
        return sendJson(res, 200, { ok: true, charged: 0, balance: user.balance, should_stop: false });
      }
      if (user.balance < cost) {
        return sendJson(res, 200, {
          ok: false,
          charged: 0,
          balance: user.balance,
          should_stop: true,
        });
      }

      const newBalance = user.balance - cost;
      await tursoExec(
        'UPDATE users SET balance = ?, updated_at = ? WHERE device_id = ?',
        [newBalance, new Date().toISOString(), deviceId]
      );

      return sendJson(res, 200, {
        ok: true,
        charged: cost,
        balance: newBalance,
        should_stop: newBalance < COST_PER_PORT_PER_HOUR,
      });
    }

    return sendJson(res, 404, { error: 'Endpoint tidak ditemukan' });
  } catch (err) {
    return sendJson(res, 500, { error: err.message });
  }
};
