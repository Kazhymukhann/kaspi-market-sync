require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const axios = require('axios');

const TOKEN      = process.env.KASPI_API_TOKEN;
const MERCHANT_ID = process.env.KASPI_MERCHANT_ID;
const BASE_URL   = 'https://kaspi.kz/shop/api/v2';

const client = axios.create({
  baseURL: BASE_URL,
  timeout: 30000,
  headers: {
    'X-Auth-Token':  TOKEN,
    'Content-Type':  'application/vnd.api+json',
    'Accept':        'application/vnd.api+json',
  },
});

// ── helpers ──────────────────────────────────────────────────────────────────

/** Fetch one page of orders. */
async function fetchOrdersPage({ state, status, pageNumber = 0, pageSize = 100, createdAfterMs, createdBeforeMs } = {}) {
  const params = {
    'page[number]': pageNumber,
    'page[size]':   pageSize,
  };
  if (state)           params['filter[orders][state]']                  = state;
  if (status)          params['filter[orders][status]']                 = status;
  if (createdAfterMs)  params['filter[orders][creationDate][$ge]']      = createdAfterMs;
  if (createdBeforeMs) params['filter[orders][creationDate][$le]']      = createdBeforeMs;

  const res = await client.get('/orders', { params });
  return res.data; // { data: [...], meta: { pageCount, totalCount } }
}

/** Fetch ALL pages for given filters (auto-paginate). */
async function fetchAllOrders(filters = {}) {
  const orders = [];
  let page = 0;

  // Kaspi API requires creationDate[$ge], max window = 14 days
  if (!filters.createdAfterMs) {
    filters = { ...filters, createdAfterMs: Date.now() - 14 * 24 * 60 * 60 * 1000 };
  }

  while (true) {
    const body = await fetchOrdersPage({ ...filters, pageNumber: page });
    const items = body.data || [];
    orders.push(...items);

    const pageCount = body.meta?.pageCount ?? 1;
    if (page + 1 >= pageCount || items.length === 0) break;
    page++;

    // be polite to the API (default limit: 100 req/hour)
    await sleep(400);
  }

  return orders;
}

/** Fetch entries (line items) for a single order. Returns array of entry objects. */
async function fetchOrderEntries(orderId) {
  try {
    const res = await client.get(`/orders/${orderId}/entries`);
    return res.data?.data || [];
  } catch {
    return [];
  }
}

/**
 * Fetch product name for a single entry ID.
 * Falls back to entry code if the call fails.
 */
async function fetchProductName(entryId, fallback = '') {
  try {
    const res = await client.get(`/orderentries/${entryId}/product`);
    return res.data?.data?.attributes?.name || fallback;
  } catch {
    return fallback;
  }
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

module.exports = { fetchAllOrders, fetchOrderEntries, fetchProductName, MERCHANT_ID, sleep };
