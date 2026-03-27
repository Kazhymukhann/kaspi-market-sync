/**
 * sync.js — Kaspi Market → Google Sheets
 *
 * Runs every 5 minutes. Fetches orders from Kaspi Market API and sorts them
 * into separate Google Sheets tabs by status.
 *
 * Usage: node src/sync.js
 */

require('dotenv').config({ path: require('path').join(__dirname, '../.env') });

const { fetchAllOrders, fetchOrderEntries, fetchProductName, sleep } = require('./client');
const { setupTabs, appendNewOrders, refillNewTab, TABS }              = require('./sheets');

const POLL_INTERVAL_MS  = 5 * 60 * 1000;   // 5 minutes
const NEW_WINDOW_MS     = 30 * 60 * 1000;  // "Новые" = last 30 min

// ── Status routing ────────────────────────────────────────────────────────────
//
// Kaspi Market API has two dimensions:
//   state  = delivery phase  (NEW, PICKUP, DELIVERY, KASPI_DELIVERY, ARCHIVE…)
//   status = business status (APPROVED_BY_BANK, COMPLETED, CANCELLED, RETURNED…)
//   preOrder = boolean flag
//
// We map to tabs as follows:

function classifyOrder(attr) {
  // Status takes priority over preOrder flag — Kaspi sets preOrder:true
  // on many order types including completed and cancelled ones.
  if (['CANCELLED', 'RETURNED',
       'RETURN_ACCEPTED_BY_MERCHANT',
       'KASPI_DELIVERY_RETURN_REQUESTED'].includes(attr.status))         return TABS.RETURNS;
  if (attr.status === 'COMPLETED')                                        return TABS.COMPLETED;
  // Only truly pending pre-orders (not yet shipped)
  if (attr.preOrder === true && !['ARCHIVE'].includes(attr.state))       return TABS.PREORDER;
  if (['DELIVERY', 'KASPI_DELIVERY'].includes(attr.state))               return TABS.DELIVERY;
  return TABS.DELIVERY; // default
}

// ── Format helpers ────────────────────────────────────────────────────────────

function fmtDate(ms) {
  if (!ms) return '';
  return new Date(ms).toLocaleString('ru-RU', { timeZone: 'Asia/Almaty' });
}

function fmtCustomer(attr) {
  const c = attr.customer || {};
  const name = [c.firstName, c.lastName].filter(Boolean).join(' ') || c.name || '';
  return name || c.cellPhone || '';
}

/**
 * Build a sheet row from an order + its resolved product string.
 * Row format: [Дата заказа, Номер заказа, Товар, Количество, Сумма, Статус, Покупатель, Адрес, Дата обновления]
 */
function buildRow(order, productStr, qtyStr) {
  const a = order.attributes;
  const updateDate = a.completionDate || a.approvedByBankDate || a.creationDate;
  return [
    fmtDate(a.creationDate),
    a.code || order.id,
    productStr,
    qtyStr,
    a.totalPrice ?? '',
    `${a.status || ''} / ${a.state || ''}`.replace(/^\s*\/\s*|\s*\/\s*$/g, ''),
    fmtCustomer(a),
    a.deliveryAddress?.formattedAddress || '',
    fmtDate(updateDate),
  ];
}

// ── Enrich order with product names ──────────────────────────────────────────

/**
 * Fetch entries for an order and return { productStr, qtyStr }.
 * Makes one /entries call + one /product call per entry.
 * Delays between calls to respect the 100 req/hour rate limit.
 */
async function enrichOrder(orderId) {
  const entries = await fetchOrderEntries(orderId);
  await sleep(300);

  if (!entries.length) return { productStr: '', qtyStr: '' };

  const names = [];
  const qtys  = [];

  for (const entry of entries) {
    const attr = entry.attributes || {};
    const name = await fetchProductName(entry.id, attr.code || entry.id);
    await sleep(300);
    names.push(name);
    qtys.push(String(attr.quantity ?? 1));
  }

  return {
    productStr: names.join('; '),
    qtyStr:     qtys.join('; '),
  };
}

// ── Main sync cycle ───────────────────────────────────────────────────────────

async function syncOnce() {
  const ts = new Date().toLocaleString('ru-RU', { timeZone: 'Asia/Almaty' });
  console.log(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
  console.log(`[${ts}] Запуск синхронизации...`);

  // 1. Fetch all orders (all states, paginated)
  let allOrders = [];
  try {
    allOrders = await fetchAllOrders();
    console.log(`  Получено заказов с API: ${allOrders.length}`);
  } catch (err) {
    const status = err.response?.status;
    const body   = JSON.stringify(err.response?.data || {});
    console.error(`  ✗ Ошибка Kaspi API (${status}): ${body}`);
    if (status === 401 || status === 403) {
      console.error('  → Проверьте KASPI_API_TOKEN и KASPI_MERCHANT_ID в .env');
    }
    return;
  }

  if (!allOrders.length) {
    console.log('  Нет заказов для обработки.');
    return;
  }

  // 2. Enrich each order with product names and classify into tabs
  const buckets = {
    [TABS.PREORDER]:  [],
    [TABS.DELIVERY]:  [],
    [TABS.COMPLETED]: [],
    [TABS.RETURNS]:   [],
    [TABS.NEW]:       [],
  };

  const newWindowStart = Date.now() - NEW_WINDOW_MS;

  console.log(`  Обогащение данными о товарах (${allOrders.length} заказов)...`);

  for (let i = 0; i < allOrders.length; i++) {
    const order = allOrders[i];
    const attr  = order.attributes || {};

    // Product names
    const { productStr, qtyStr } = await enrichOrder(order.id);
    const row = buildRow(order, productStr, qtyStr);

    // Route to status tab
    const tab = classifyOrder(attr);
    buckets[tab].push(row);

    // Route to "Новые" if recent
    if ((attr.creationDate || 0) >= newWindowStart) {
      buckets[TABS.NEW].push(row);
    }

    if ((i + 1) % 10 === 0) {
      console.log(`  ... обработано ${i + 1}/${allOrders.length}`);
    }
  }

  // 3. Write to Google Sheets
  console.log('  Запись в Google Sheets...');
  const stats = {};

  for (const [tab, rows] of Object.entries(buckets)) {
    if (tab === TABS.NEW) continue; // handled separately
    const added = await appendNewOrders(tab, rows);
    stats[tab]  = { total: rows.length, added };
    if (rows.length > 0) {
      console.log(`  "${tab}": всего ${rows.length}, добавлено новых: ${added}`);
    }
  }

  // Overwrite "Новые" tab completely
  const newCount = await refillNewTab(buckets[TABS.NEW]);
  console.log(`  "${TABS.NEW}": ${newCount} заказов за последние 30 мин`);

  console.log('  ✓ Синхронизация завершена.');
}

// ── Entry point ───────────────────────────────────────────────────────────────

async function main() {
  console.log('╔══════════════════════════════════════════╗');
  console.log('║  Kaspi Market → Google Sheets синк       ║');
  console.log(`║  Интервал: каждые ${POLL_INTERVAL_MS / 60000} мин                  ║`);
  console.log('╚══════════════════════════════════════════╝');

  // Ensure all 5 tabs exist before first sync
  console.log('\nПроверка вкладок Google Sheets...');
  try {
    await setupTabs();
    console.log('  ✓ Все вкладки готовы');
  } catch (err) {
    console.error('  ✗ Ошибка Google Sheets:', err.message);
    if (err.message?.includes('API has not been used')) {
      console.error('  → Включите Google Sheets API: https://console.developers.google.com/apis/api/sheets.googleapis.com/overview?project=750440770757');
    } else if (err.message?.includes('not found') || err.code === 404) {
      console.error('  → Проверьте GOOGLE_SHEET_ID и доступ сервис-аккаунта к таблице');
    }
    process.exit(1);
  }

  // First run immediately, then on interval
  await syncOnce();
  setInterval(syncOnce, POLL_INTERVAL_MS);
}

main().catch(err => {
  console.error('Критическая ошибка:', err.message);
  process.exit(1);
});
