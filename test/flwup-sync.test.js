const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ROOFTOPS, verifiedSnapshots, loadVerifiedSnapshots, conflictingDeals, syncFlwupLeads } = require('../lib/flwup-sync');

const [byd, chery, hyundai, kia] = ROOFTOPS;
const date = new Date('2026-12-05T09:00:00Z');
const deal = id => ({ id, created_at: date.toISOString() });

test('FLWUP verifies the dashboard against the dealership feed and excludes unavailable rooftops', async t => {
  const calls = [];
  t.mock.method(global, 'fetch', async (url, request) => {
    assert.equal(request.redirect, 'error');
    const site = request.headers['x-rooftop-id'];
    calls.push(site);
    if (url.pathname.endsWith('/rooftops')) {
      return Response.json([byd, chery, kia].map(({ id, name }) => ({ id, name })));
    }
    if (url.pathname === '/api/dashboard') {
      const rows = site === byd.id ? [deal('byd-1'), deal('byd-1')] : [deal('kia-1')];
      return Response.json({ scope: 'manager', deals: rows });
    }
    const id = site === byd.id ? 'byd-1' : site === chery.id ? 'chery-1' : 'kia-1';
    return Response.json({ data: [{ dealership_id: site, deal_id: id }] });
  });

  const [a, b, c, d] = await verifiedSnapshots('token', ROOFTOPS, date);
  assert.deepEqual(a.deals.map(row => row.id), ['byd-1']);
  assert.equal(a.repeated, 1);
  assert.match(b.error, /did not match/);
  assert.equal(b.deals, undefined);
  assert.match(c.skipped, /no verified access/);
  assert.ok(!calls.includes(hyundai.id));
  assert.deepEqual(d.deals.map(row => row.id), ['kia-1']);
});

test('FLWUP fetches Chery once with its dedicated account and keeps group access for other dealerships', async t => {
  const groupToken = `header.${Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + 3600 })).toString('base64url')}.signature`;
  const credentials = { email: 'chery@example.invalid', password: 'test-password' };
  const dedicatedToken = 'dedicated-token';
  const dedicatedRequests = [];
  t.mock.method(global, 'fetch', async (url, request) => {
    const endpoint = new URL(url);
    if (endpoint.pathname === '/auth/v1/token') {
      assert.deepEqual(JSON.parse(request.body), credentials);
      return Response.json({ access_token: dedicatedToken });
    }
    const site = request.headers['x-rooftop-id'];
    if (request.headers.authorization === `Bearer ${dedicatedToken}`) {
      dedicatedRequests.push(endpoint.pathname);
      assert.equal(endpoint.search, '');
      assert.equal(site, undefined);
      return Response.json({ scope: 'manager', profile: { dealership: chery }, deals: [deal('chery-1'), deal('chery-1')] });
    }
    assert.equal(request.headers.authorization, `Bearer ${groupToken}`);
    assert.notEqual(site, chery.id);
    if (endpoint.pathname.endsWith('/rooftops')) return Response.json([byd, chery, kia]);
    const id = site === byd.id ? 'byd-1' : 'kia-1';
    return endpoint.pathname === '/api/dashboard'
      ? Response.json({ scope: 'manager', deals: [deal(id)] })
      : Response.json({ data: [{ dealership_id: site, deal_id: id }] });
  });

  const snapshots = await loadVerifiedSnapshots(ROOFTOPS, { forcedToken: groupToken, cheryCredentials: credentials });
  assert.deepEqual(dedicatedRequests, ['/api/dashboard']);
  assert.equal(snapshots.length, 4);
  assert.deepEqual(snapshots.filter(result => result.rooftop === chery), [
    { rooftop: chery, account: 'dedicated-chery', deals: [deal('chery-1')], repeated: 1 },
  ]);
  assert.deepEqual(snapshots.find(result => result.rooftop === byd).deals, [deal('byd-1')]);
  assert.deepEqual(snapshots.find(result => result.rooftop === kia).deals, [deal('kia-1')]);
  assert.match(snapshots.find(result => result.rooftop === hyundai).skipped, /no verified access/);
});

test('FLWUP rejects a dedicated account whose dashboard identifies another dealership', async t => {
  t.mock.method(global, 'fetch', async (url, request) => {
    if (new URL(url).pathname === '/auth/v1/token') return Response.json({ access_token: 'dedicated-token' });
    assert.equal(request.headers.authorization, 'Bearer dedicated-token');
    return Response.json({ scope: 'manager', profile: { dealership: byd }, deals: [deal('wrong-1')] });
  });
  const [snapshot] = await loadVerifiedSnapshots([chery], { cheryCredentials: { email: 'chery@example.invalid', password: 'test-password' } });
  assert.match(snapshot.error, /did not verify/);
  assert.equal(snapshot.deals, undefined);
});

test('FLWUP skips IDs present in multiple feeds, wrong dealerships or duplicate active CRM records', async () => {
  const rows = [
    { deal_id: 'byd-1', dealership_name: byd.name },
    { deal_id: 'misfiled', dealership_name: kia.name },
    { deal_id: 'duplicated', dealership_name: byd.name },
    { deal_id: 'duplicated', dealership_name: byd.name },
  ];
  const db = { collection: name => {
    assert.equal(name, 'leads');
    return { find: query => {
      assert.deepEqual(query.merged_into, { $exists: false });
      return { toArray: async () => rows.filter(row => query.deal_id.$in.includes(row.deal_id)) };
    } };
  } };
  const blocked = await conflictingDeals(db, [
    { rooftop: byd, deals: ['byd-1', 'misfiled', 'duplicated', 'shared'].map(deal) },
    { rooftop: kia, deals: ['kia-1', 'shared'].map(deal) },
  ]);
  assert.deepEqual([...blocked].sort(), ['duplicated', 'misfiled', 'shared']);
});

test('FLWUP leaves an active sync lease alone', async () => {
  const db = { collection: name => {
    assert.equal(name, 'integration_sync');
    return { findOneAndUpdate: async () => { throw Object.assign(new Error('lease exists'), { code: 11000 }); } };
  } };
  const result = await syncFlwupLeads(db);
  assert.equal(result.busy, true);
});
