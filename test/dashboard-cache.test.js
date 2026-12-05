const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createDashboardCache, dashboardScope } = require('../lib/dashboard-cache');

test('a warm summary returns immediately while one shared refresh runs, and expired reads await it', async () => {
  let now = 0;
  const cache = createDashboardCache({ refreshAfter: 5000, maxAge: 15000, liveAge: 5000, clock: () => now });
  let finish, attempts = 0;
  const refresh = () => {
    attempts++;
    return new Promise(resolve => { finish = resolve; });
  };

  assert.equal(await cache.read('today', () => 'initial', 'snapshot'), 'initial');
  now = 6000;
  assert.equal(await cache.read('today', refresh, 'snapshot'), 'initial');
  assert.equal(await cache.read('today', refresh, 'snapshot'), 'initial');
  assert.equal(attempts, 1);

  now = 15000;
  let settled = false;
  const expired = cache.read('today', refresh, 'snapshot').then(value => { settled = true; return value; });
  await Promise.resolve();
  assert.equal(settled, false);
  finish('new summary');
  assert.equal(await expired, 'new summary');
  assert.equal(await cache.read('today', refresh, 'snapshot'), 'new summary');
});

test('live drilldowns and manual refreshes see mutations while a warm summary can render', async () => {
  let now = 0;
  const cache = createDashboardCache({ refreshAfter: 5000, maxAge: 15000, liveAge: 5000, clock: () => now });
  await cache.read('today', () => ({ unassigned: 1 }));
  cache.invalidate();
  now = 1200;
  assert.deepEqual(await cache.read('today', () => ({ unassigned: 0 }), 'snapshot'), { unassigned: 1 });
  assert.deepEqual(await cache.read('today', () => { throw new Error('Existing refresh should be reused'); }), { unassigned: 0 });
  assert.deepEqual(await cache.read('today', () => ({ unassigned: 2 }), 'refresh'), { unassigned: 2 });
});

test('report summaries are isolated by account, site, and permissions', async () => {
  const cache = createDashboardCache({ refreshAfter: 5000, maxAge: 15000, liveAge: 5000 });
  const viewer = { id: 'viewer', role: 'sales_manager', site: 'BYD', allowedSites: ['BYD', 'Hyundai'], viewCost: true };
  const key = (user, site) => JSON.stringify(dashboardScope(user, site));
  const original = key(viewer, 'South Morang');
  await cache.read(original, () => 'private group report', 'snapshot');
  for (const scope of [key({ ...viewer, id: 'different-viewer' }, 'South Morang'),
    key({ ...viewer, allowedSites: ['BYD'] }, 'South Morang'), key({ ...viewer, viewCost: false }, 'South Morang'), key(viewer, 'BYD')]) {
    assert.equal(await cache.read(scope, () => 'separate report', 'snapshot'), 'separate report');
  }
  assert.equal(await cache.read(original, () => 'unused', 'snapshot'), 'private group report');
});

test('proactive refresh keeps a summary available when a report takes longer than its freshness target', async () => {
  let now = 0;
  const cache = createDashboardCache({ refreshAfter: 5000, maxAge: 15000, staleGrace: 105000, liveAge: 5000, clock: () => now });
  let finish;
  const warm = cache.read('today', () => new Promise(resolve => { finish = resolve; }), 'warm');
  await Promise.resolve();
  now = 18000;
  finish('prepared summary');
  await warm;
  const refresh = () => new Promise(resolve => { finish = resolve; });
  assert.equal(await cache.read('today', refresh, 'snapshot'), 'prepared summary');
  now = 34000;
  assert.equal(await cache.read('today', refresh, 'snapshot'), 'prepared summary');
  finish('refreshed summary');
  assert.equal(await cache.read('today', () => 'wrong summary'), 'refreshed summary');
});
