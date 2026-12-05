const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createDashboardCache, dashboardScope, dashboardViewKey, dashboardWasViewed,
  dashboardAudienceKey, dashboardAudienceIsActive, noteDashboardView } = require('../lib/dashboard-cache');
const { dashboardJobs } = require('../lib/dashboard-warmer');

test('prepared reads return only existing fresh projections and never start a cold report', async () => {
  let now = 0;
  const cache = createDashboardCache({ refreshAfter: 10000, liveAge: 5000, clock: () => now,
    project: ({ summary }) => summary });
  const unexpected = () => assert.fail('A prepared read must never build a report');
  assert.equal(await cache.read('Kia', unexpected, 'prepared'), undefined);
  await cache.read('Kia', () => ({ summary: { total: 2 }, details: ['customer'] }), 'warm');
  now = 54999;
  assert.deepEqual(await cache.read('Kia', unexpected, 'prepared'), { total: 2 });
  now = 55000;
  assert.equal(await cache.read('Kia', unexpected, 'prepared'), undefined);
});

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

test('identical management scopes can share a summary while grants, home settings, and salesperson records remain isolated', async () => {
  const cache = createDashboardCache({ refreshAfter: 5000, maxAge: 15000, liveAge: 5000 });
  const viewer = { id: 'viewer', role: 'sales_manager', site: 'BYD', allowedSites: ['BYD', 'Hyundai'], viewCost: true };
  const key = (user, site, settings) => JSON.stringify(dashboardScope(user, site, settings));
  const original = key(viewer, 'South Morang', 'byd');
  await cache.read(original, () => 'private group report', 'snapshot');
  assert.equal(key({ ...viewer, id: 'other-manager', role: 'dealer_principal', allowedSites: ['Hyundai', 'BYD'] }, 'South Morang', 'byd'), original);
  for (const scope of [key(viewer, 'South Morang', 'hyundai'),
    key({ ...viewer, allowedSites: ['BYD'] }, 'South Morang', 'byd'), key({ ...viewer, viewCost: false }, 'South Morang', 'byd'), key(viewer, 'BYD', 'byd')]) {
    assert.equal(await cache.read(scope, () => 'separate report', 'snapshot'), 'separate report');
  }
  assert.notEqual(key({ ...viewer, role: 'sales_consultant' }, 'BYD'), key({ ...viewer, role: 'sales_consultant', id: 'another-rep' }, 'BYD'));
  assert.equal(await cache.read(original, () => 'unused', 'snapshot'), 'private group report');
});

test('a background report keeps a recent summary available and rejects results older than a minute', async () => {
  let now = 0;
  const cache = createDashboardCache({ refreshAfter: 22000, liveAge: 5000, clock: () => now,
    project: ({ summary }) => ({ summary }) });
  let finish;
  const warm = cache.read('today', () => new Promise(resolve => { finish = resolve; }), 'warm');
  await Promise.resolve();
  now = 18000;
  finish({ summary: 'prepared', customerRows: ['private drilldown'] });
  await warm;
  now = 54000;
  const refresh = () => new Promise(resolve => { finish = resolve; });
  assert.deepEqual(await cache.read('today', refresh, 'snapshot'), { summary: 'prepared' });
  now = 55000;
  let settled = false;
  const pending = cache.read('today', refresh, 'snapshot').finally(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false);
  now = 109000;
  finish({ summary: 'expired mid-refresh' });
  await assert.rejects(pending, { status: 503 });
});

test('warm-up plans cover the dealership directory, coalesce manager grants, and respect account roles', () => {
  const byd = 'BYD South Morang', hyundai = 'South Morang Hyundai', other = 'Booran Cheltenham';
  const kia = 'South Morang Kia', chery = 'Chery South Morang', lepas = 'South Morang Lepas';
  const user = (_id, role, site, allowedSites) => ({ _id, name: _id, role, site, allowedSites, email: `${_id}@example.invalid` });
  const jobs = dashboardJobs([user('manager', 'manager', byd, [byd, hyundai]), user('principal', 'dealer_principal', hyundai, [hyundai, byd]),
    user('director', 'super_admin', 'All Locations', ['*']), user('sales', 'sales_consultant', byd, [byd]),
    user('finance', 'finance', other, [other]), user('group', 'manager', hyundai, [hyundai, byd, kia, chery]),
    user('kia', 'manager', kia, [kia]), user('chery', 'manager', chery, [chery, lepas]),
    user('lepas', 'manager', lepas, [lepas, chery])], [byd, hyundai, kia, chery, lepas, other]);
  for (const name of ['today', 'dp', 'pulse']) {
    assert.equal(jobs.filter(job => job.name === name && job.req.query.rooftop === 'South Morang Cluster' && job.req.user.allowedSites.length === 2).length, 1);
    assert.ok(jobs.some(job => job.name === name && job.req.query.rooftop === other && job.req.user.role === 'super_admin'));
  }
  assert.deepEqual(jobs.filter(job => job.req.user.id === 'sales').map(job => [job.name, job.req.query.rooftop]), [['today', byd], ['pulse', byd]]);
  const locations = id => [...new Set(jobs.filter(job => job.req.user.id === id).map(job => job.req.query.rooftop))];
  assert.deepEqual(locations('group'), ['South Morang Cluster', byd, hyundai, kia, chery]);
  assert.deepEqual(locations('kia'), [kia]);
  assert.deepEqual(locations('chery'), ['South Morang Lepas / Chery Cluster', chery, lepas]);
  assert.equal(jobs.filter(job => job.req.user.id === 'chery' && job.req.query.rooftop === 'South Morang Lepas / Chery Cluster' && job.viewers === 2).length, 3);
  assert.ok(jobs.every(job => job.req.user.role === 'super_admin' || job.req.query.rooftop !== other));
  assert.ok(jobs.every(job => job.req.user.role !== 'finance'));
});

test('viewing one dealership prioritizes other reports within the same access scope', () => {
  const byd = 'BYD South Morang', hyundai = 'South Morang Hyundai';
  const manager = { _id: 'manager', name: 'Manager', email: 'manager@example.invalid', role: 'manager',
    site: byd, allowedSites: [byd, hyundai] };
  const jobs = dashboardJobs([manager], [byd, hyundai], 123);
  const viewed = jobs.find(job => job.name === 'today' && job.req.query.rooftop === byd);
  const sibling = jobs.find(job => job.name === 'pulse' && job.req.query.rooftop === hyundai);
  noteDashboardView(viewed.name, viewed.req, 'BYD South Morang');
  const now = Date.now();
  assert.equal(dashboardWasViewed(dashboardViewKey(viewed.name, viewed.req, 'BYD South Morang'), now), true);
  assert.equal(dashboardWasViewed(sibling.key, now), false);
  assert.equal(dashboardAudienceIsActive(sibling.audienceKey, now), true);
  assert.equal(dashboardAudienceIsActive(sibling.audienceKey, now + 120000), false);
  assert.notEqual(dashboardAudienceKey({ ...sibling.req, dashboardNamespace: 124 }), sibling.audienceKey);
  assert.notEqual(dashboardAudienceKey({ ...sibling.req, user: { ...viewed.req.user, allowedSites: [byd] } }), sibling.audienceKey);

  const sales = { ...viewed.req.user, role: 'sales_consultant' };
  assert.notEqual(dashboardAudienceKey({ ...viewed.req, user: sales }),
    dashboardAudienceKey({ ...viewed.req, user: { ...sales, id: 'another-rep' } }));
});

test('precompute backs off a failed cold scope while live requests can still fetch it', async () => {
  let now = 0;
  const cache = createDashboardCache({ refreshAfter: 20000, liveAge: 5000, clock: () => now });
  await assert.rejects(cache.read('cold', () => { throw new Error('unavailable'); }, 'warm-personal'), /unavailable/);
  now = 2000;
  assert.equal(await cache.read('cold', () => 'unnecessary retry', 'warm-personal'), undefined);
  assert.equal(await cache.read('cold', () => 'fresh summary', 'snapshot'), 'fresh summary');
});

test('a waiting summary recovers in the live pool when a background connection cannot be checked out', async () => {
  const cache = createDashboardCache({ refreshAfter: 20000, liveAge: 5000 });
  let rejectWarm;
  const warm = cache.read('cold', () => new Promise((_, reject) => { rejectWarm = reject; }), 'warm-dp');
  const failure = assert.rejects(warm, /database queue/);
  const requested = cache.read('cold', () => 'fresh live summary', 'snapshot');
  await Promise.resolve();
  rejectWarm(Object.assign(Error('database queue'), { name: 'MongoWaitQueueTimeoutError' }));
  await failure;
  assert.equal(await requested, 'fresh live summary');
});
