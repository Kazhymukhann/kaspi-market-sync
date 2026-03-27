require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const { google } = require('googleapis');

const SHEET_ID     = process.env.GOOGLE_SHEET_ID;
const CLIENT_EMAIL = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
const PRIVATE_KEY  = (process.env.GOOGLE_PRIVATE_KEY || '').replace(/\\n/g, '\n');

// ── Tab definitions ───────────────────────────────────────────────────────────
const TABS = {
  PREORDER:   'Предзаказы',
  DELIVERY:   'На доставке',
  COMPLETED:  'Завершённые',
  RETURNS:    'Возвраты',
  NEW:        'Новые',
};

const HEADERS = [
  'Дата заказа',
  'Номер заказа',
  'Товар',
  'Количество',
  'Сумма',
  'Статус',
  'Покупатель',
  'Адрес доставки',
  'Дата обновления',
];

// ── Auth ──────────────────────────────────────────────────────────────────────
function getSheets() {
  const auth = new google.auth.JWT({
    email: CLIENT_EMAIL,
    key:   PRIVATE_KEY,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  return google.sheets({ version: 'v4', auth });
}

// ── Low-level helpers ─────────────────────────────────────────────────────────

async function getSpreadsheetMeta() {
  const sheets = getSheets();
  const res = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID });
  return res.data;
}

/** Return map of { sheetTitle → sheetId } for existing tabs. */
async function getExistingTabs() {
  const meta = await getSpreadsheetMeta();
  const map = {};
  for (const s of meta.sheets || []) {
    map[s.properties.title] = s.properties.sheetId;
  }
  return map;
}

/** Create a tab if it doesn't exist yet. */
async function ensureTab(title) {
  const sheets  = getSheets();
  const existing = await getExistingTabs();
  if (existing[title] !== undefined) return existing[title];

  const res = await sheets.spreadsheets.batchUpdate({
    spreadsheetId: SHEET_ID,
    requestBody: {
      requests: [{
        addSheet: { properties: { title } },
      }],
    },
  });
  const sheetId = res.data.replies[0].addSheet.properties.sheetId;
  console.log(`  ✓ Created tab "${title}"`);
  return sheetId;
}

/** Ensure header row exists on a tab. */
async function ensureHeaders(tabName) {
  const sheets = getSheets();
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range: `'${tabName}'!A1:I1`,
  });
  if (!res.data.values || res.data.values.length === 0) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: SHEET_ID,
      range: `'${tabName}'!A1`,
      valueInputOption: 'RAW',
      requestBody: { values: [HEADERS] },
    });
    console.log(`  ✓ Added headers to "${tabName}"`);
  }
}

/** Read column B (order numbers) from a tab to detect duplicates. */
async function getExistingOrderCodes(tabName) {
  const sheets = getSheets();
  try {
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: SHEET_ID,
      range: `'${tabName}'!B:B`,
    });
    const rows = res.data.values || [];
    // skip header row (row 0)
    return new Set(rows.slice(1).map(r => r[0]).filter(Boolean));
  } catch {
    return new Set();
  }
}

/** Append rows to a tab. */
async function appendRows(tabName, rows) {
  if (!rows.length) return;
  const sheets = getSheets();
  await sheets.spreadsheets.values.append({
    spreadsheetId: SHEET_ID,
    range: `'${tabName}'!A:I`,
    valueInputOption: 'USER_ENTERED',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: rows },
  });
}

/** Clear all rows BELOW the header, then write fresh rows. */
async function clearAndRefill(tabName, rows) {
  const sheets = getSheets();
  // Clear from row 2 downward
  await sheets.spreadsheets.values.clear({
    spreadsheetId: SHEET_ID,
    range: `'${tabName}'!A2:I`,
  });
  if (rows.length) {
    await sheets.spreadsheets.values.append({
      spreadsheetId: SHEET_ID,
      range: `'${tabName}'!A2`,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: rows },
    });
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * One-time setup: ensure all 5 tabs exist with headers.
 */
async function setupTabs() {
  for (const title of Object.values(TABS)) {
    await ensureTab(title);
    await ensureHeaders(title);
  }
}

/**
 * Append new orders to the given tab, skipping duplicates.
 * Returns count of rows actually added.
 */
async function appendNewOrders(tabName, orderRows) {
  if (!orderRows.length) return 0;
  const existing = await getExistingOrderCodes(tabName);
  const fresh = orderRows.filter(r => !existing.has(r[1])); // col B = order code
  await appendRows(tabName, fresh);
  return fresh.length;
}

/**
 * Overwrite the "Новые" tab completely (no duplicate check needed).
 */
async function refillNewTab(orderRows) {
  await clearAndRefill(TABS.NEW, orderRows);
  return orderRows.length;
}

module.exports = { setupTabs, appendNewOrders, refillNewTab, TABS };
