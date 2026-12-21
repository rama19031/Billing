'use strict';

const TURSO_URL = (process.env.TURSO_DATABASE_URL || '')
  .trim()
  .replace(/^libsql:\/\//, 'https://')
  .replace(/\/$/, '');
const TURSO_TOKEN = (process.env.TURSO_AUTH_TOKEN || '').trim();
const QIOSPAY_API_KEY = (process.env.QIOSPAY_API_KEY || '').trim();
const ADMIN_KEY = (process.env.ADMIN_KEY || '').trim();
const QIOSPAY_BASE = 'https://my.qiospay.com/v1';

const INITIAL_BONUS = 1000;
const FIXED_TOPUP = 5000;
const COST_PER_PORT_PER_HOUR = 6;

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
      else if (cell.type === 'integer' || cell.type === 'float') obj[col] = Number(cell.value);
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

function isAdminAuthorized(req) {
  if (!ADMIN_KEY) return false;
  const authHeader = String(req.headers['x-admin-key'] || '').trim();
  return authHeader === ADMIN_KEY;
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

const ADMIN_HTML = `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Olympus Node • Admin Billing</title>
  <style>
    * { box-sizing: border-box; font-family: system-ui, -apple-system, sans-serif; }
    body { margin: 0; background: #0B1020; color: #E2E8F0; padding: 16px; }
    .container { max-width: 720px; margin: 0 auto; }
    .card { background: #13182B; border: 1px solid #2E274D; border-radius: 14px; padding: 16px; margin-bottom: 14px; }
    h1 { margin: 0 0 6px; font-size: 20px; color: #FFFFFF; }
    .sub { color: #94A3B8; font-size: 13px; margin-bottom: 12px; }
    input { width: 100%; padding: 10px 12px; border-radius: 10px; border: 1px solid #334155; background: #060913; color: #FFFFFF; font-size: 14px; }
    button { background: #7C3AED; color: #FFFFFF; border: none; padding: 10px 14px; border-radius: 10px; font-weight: 600; cursor: pointer; font-size: 13px; }
    button:hover { background: #6D28D9; }
    button.sec { background: #1E293B; border: 1px solid #334155; }
    .row { display: flex; gap: 8px; align-items: center; }
    .user-item { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; padding: 12px; background: #0B1020; border: 1px solid #1E293B; border-radius: 10px; margin-bottom: 8px; }
    .did { font-family: monospace; font-size: 12.5px; color: #A78BFA; word-break: break-all; }
    .bal { font-size: 16px; font-weight: 700; color: #34D399; }
    .time { font-size: 11px; color: #64748B; }
    .edit-box { display: flex; gap: 6px; align-items: center; }
    .edit-box input { width: 110px; padding: 7px 10px; font-size: 13px; }
    .msg { font-size: 13px; margin-top: 8px; color: #38BDF8; }
    .err { color: #F87171; }
    .hidden { display: none; }
  </style>
</head>
<body>
  <div class="container">
    <div class="card" id="loginCard">
      <h1>Olympus Node Admin</h1>
      <div class="sub">Masukkan ADMIN_KEY untuk melihat & mengedit saldo ANDROID_ID.</div>
      <div class="row">
        <input type="password" id="adminKeyInput" placeholder="Masukkan ADMIN_KEY..." />
        <button onclick="login()">Masuk</button>
      </div>
      <div class="msg err" id="loginMsg"></div>
    </div>

    <div id="panel" class="hidden">
      <div class="card">
        <div class="row" style="justify-content: space-between;">
          <div>
            <h1>Kelola Saldo User</h1>
            <div class="sub" id="summaryText">Memuat data...</div>
          </div>
          <div class="row">
            <button class="sec" onclick="loadUsers()">↻ Refresh</button>
            <button class="sec" onclick="logout()">Keluar</button>
          </div>
        </div>
        <input type="text" id="searchInput" placeholder="Cari ANDROID_ID..." oninput="renderUsers()" />
        <div class="msg" id="statusMsg"></div>
      </div>

      <div id="userList"></div>
    </div>
  </div>

  <script>
    let allUsers = [];
    let adminKey = localStorage.getItem('olympus_admin_key') || '';

    function showMsg(text, isErr = false) {
      const el = document.getElementById('statusMsg');
      el.textContent = text;
      el.className = isErr ? 'msg err' : 'msg';
    }

    async function login() {
      const val = document.getElementById('adminKeyInput').value.trim();
      if (!val) return;
      adminKey = val;
      const ok = await loadUsers();
      if (ok) {
        localStorage.setItem('olympus_admin_key', adminKey);
        document.getElementById('loginCard').classList.add('hidden');
        document.getElementById('panel').classList.remove('hidden');
      } else {
        document.getElementById('loginMsg').textContent = 'ADMIN_KEY salah atau belum diatur di Vercel.';
      }
    }

    function logout() {
      localStorage.removeItem('olympus_admin_key');
      adminKey = '';
      document.getElementById('panel').classList.add('hidden');
      document.getElementById('loginCard').classList.remove('hidden');
      document.getElementById('loginMsg').textContent = '';
    }

    async function loadUsers() {
      const resp = await fetch('/api/admin/users', {
        headers: { 'x-admin-key': adminKey }
      });
      if (!resp.ok) return false;
      const data = await resp.json();
      allUsers = data.users || [];
      document.getElementById('summaryText').textContent = 'Total perangkat terdaftar: ' + allUsers.length;
      renderUsers();
      return true;
    }

    function renderUsers() {
      const q = document.getElementById('searchInput').value.trim().toLowerCase();
      const filtered = allUsers.filter(u => u.device_id.toLowerCase().includes(q));
      const container = document.getElementById('userList');
      if (filtered.length === 0) {
        container.innerHTML = '<div class="card"><div class="sub">Tidak ada data ANDROID_ID ditemukan.</div></div>';
        return;
      }
      container.innerHTML = filtered.map(u => {
        const dt = u.updated_at ? new Date(u.updated_at).toLocaleString('id-ID') : '-';
        return \`
          <div class="user-item">
            <div>
              <div class="did">\${u.device_id}</div>
              <div class="bal">Rp\${u.balance.toLocaleString('id-ID')}</div>
              <div class="time">Update: \${dt}</div>
            </div>
            <div class="edit-box">
              <input type="number" id="bal-\${u.device_id}" value="\${u.balance}" min="0" />
              <button onclick="saveBalance('\${u.device_id}')">Simpan</button>
            </div>
          </div>
        \`;
      }).join('');
    }

    async function saveBalance(deviceId) {
      const input = document.getElementById('bal-' + deviceId);
      const newBalance = Number(input.value);
      if (!Number.isFinite(newBalance) || newBalance < 0) {
        showMsg('Nominal saldo tidak valid!', true);
        return;
      }
      showMsg('Menyimpan saldo...');
      const resp = await fetch('/api/admin/update-balance', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-admin-key': adminKey
        },
        body: JSON.stringify({ device_id: deviceId, balance: Math.floor(newBalance) })
      });
      const data = await resp.json();
      if (!resp.ok) {
        showMsg(data.error || 'Gagal menyimpan saldo', true);
        return;
      }
      showMsg('Saldo ' + deviceId + ' berhasil diubah ke Rp' + data.balance.toLocaleString('id-ID'));
      loadUsers();
    }

    if (adminKey) {
      document.getElementById('adminKeyInput').value = adminKey;
      login();
    }
  </script>
</body>
</html>`;

module.exports = async (req, res) => {
  const url = new URL(req.url, `https://${req.headers.host || 'localhost'}`);

  try {
    if (req.method === 'GET' && url.pathname === '/') {
      return sendJson(res, 200, { ok: true, service: 'Olympus Node Billing (Turso)' });
    }

    // HALAMAN WEB ADMIN PANEL
    if (req.method === 'GET' && url.pathname === '/admin') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.end(ADMIN_HTML);
    }

    // API ADMIN: AMBIL SEMUA USER & SALDO
    if (req.method === 'GET' && url.pathname === '/api/admin/users') {
      if (!isAdminAuthorized(req)) return sendJson(res, 401, { error: 'Unauthorized' });
      await ensureSchema();
      const result = await tursoExec(
        'SELECT device_id, balance, created_at, updated_at FROM users ORDER BY updated_at DESC'
      );
      return sendJson(res, 200, { users: result.rows });
    }

    // API ADMIN: UPDATE SALDO USER
    if (req.method === 'POST' && url.pathname === '/api/admin/update-balance') {
      if (!isAdminAuthorized(req)) return sendJson(res, 401, { error: 'Unauthorized' });
      const body = await readBody(req);
      const deviceId = String(body.device_id || '').trim();
      const balance = Math.max(0, Math.floor(Number(body.balance)));
      if (!deviceId || !Number.isFinite(balance)) {
        return sendJson(res, 400, { error: 'device_id dan balance valid wajib diisi' });
      }
      await getOrCreateUser(deviceId);
      await tursoExec(
        'UPDATE users SET balance = ?, updated_at = ? WHERE device_id = ?',
        [balance, new Date().toISOString(), deviceId]
      );
      return sendJson(res, 200, { ok: true, device_id: deviceId, balance });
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
