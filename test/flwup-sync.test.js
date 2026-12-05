const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ROOFTOPS, verifiedSnapshots, conflictingDeals, syncFlwupLeads } = require('../lib/flwup-sync');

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
