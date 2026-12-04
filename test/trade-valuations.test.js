const assert = require('node:assert/strict');
const test = require('node:test');
const { ObjectId } = require('mongodb');
const { approvedAmount, followUp, installPublicValuations, tokenContext, tokenFor, createValuationService } = require('../lib/trade-valuations');

const day = 86400000;
const start = new Date('2026-12-02T01:30:00Z');
const env = { TRADE_IN_PUBLIC_URL: 'https://showroom.example.test', TRADE_IN_TOKEN_SECRET: 'trade-test-only-secret-at-least-32' };
const lead = { _id: new ObjectId(), dealership_name: 'Example Showroom', customer_name: 'Test Customer', customer_phone: '0412345678' };
const row = { _id: new ObjectId(), lead_id: String(lead._id), dealership: lead.dealership_name, submitted_for_valuation_at: start.toISOString(),
  workflow_status: 'awaiting_offers', valuation_state: 'awaiting_offers', valuation_round: 1, revision: 0 };

test('trade-in valuation links expire and validate each appraisal and request', () => {
  const request = { id: 'a1111111-1111-4111-9111-111111111111', expires_at: new Date(+start + day).toISOString() };
  const token = tokenFor(row._id, request, env);
  assert.deepEqual(tokenContext(token, env, start), { id: row._id, request: request.id });
  assert.throws(() => tokenContext(token.replace('a1111111', 'b1111111'), env, start), { status: 404 });
  assert.throws(() => tokenContext(token, env, new Date(request.expires_at)), { status: 410 });
});

test('only an approved, available trade contributes a customer allowance', () => {
  assert.equal(approvedAmount({ ...row, valuation: { amount_cents: 700000 } }), null);
  assert.equal(approvedAmount({ ...row, valuation_state: 'approved', valuation: { amount_cents: 700000 } }), 700000);
  assert.equal(approvedAmount({ ...row, workflow_status: 'traded', valuation_state: 'approved', valuation: { amount_cents: 700000 } }), null);
  assert.equal(approvedAmount({ workflow_status: 'valued', valuation: { amount_cents: 0 } }), 0);
});

test('follow-ups use separate three-day windows and suppress used or opted-out trades', () => {
  const closed = new Date(+start + 2 * day).toISOString();
  const otherDeal = { status: 'completed', createdAt: start.toISOString(), completed_at: closed, appraisal_id: new ObjectId() };
  assert.deepEqual(followUp(row, lead, []), { kind: 'recheck', due: +start + 3 * day });
  assert.deepEqual(followUp(row, { ...lead, last_engagement_at: closed }, []), {});
  assert.deepEqual(followUp(row, lead, [otherDeal]), { kind: 'closed', due: +start + 5 * day });
  assert.deepEqual(followUp(row, lead, [{ ...otherDeal, appraisal_id: row._id }]), {});
  assert.deepEqual(followUp(row, lead, [{ ...otherDeal, status: 'registered' }]), {});
  assert.deepEqual(followUp(row, { ...lead, status: 'lost', lost_at: closed }, []), { kind: 'closed', due: +start + 5 * day });
  assert.deepEqual(followUp(row, { ...lead, communication_consent: { opted_out: true } }, [otherDeal]), {});
});

test('public valuation exposes vehicle photos only and records one attribution per recipient', async () => {
  const partner = { _id: new ObjectId(), phone: '0412345678' };
  const request = { id: 'a1111111-1111-4111-9111-111111111111', partner_id: String(partner._id), name: 'Fixture Valuer',
    round: 1, role: 'valuer', sent_to: '+61412345678', expires_at: new Date(Date.now() + day).toISOString() };
  const picture = String(new ObjectId()), licence = String(new ObjectId());
  const appraisal = { ...row, licence: [{ id: licence }], notes: 'Worn tyres',
    inspection: [{ section: 'front', photos: [{ id: picture, name: 'private-filename.jpg' }] }],
    valuation_requests: [request], offers: [], audit: [], customer_phone: lead.customer_phone };
  const handlers = {};
  const router = { get: (path, handler) => { handlers['GET ' + path] = handler; }, post: (path, _, handler) => { handlers['POST ' + path] = handler; } };
  const db = { collection: name => ({
    findOne: async () => name === 'appraisals' ? appraisal : name === 'appraisal_partners' ? partner : null,
    findOneAndUpdate: async (_, update) => {
      appraisal.offers.push(update.$push.offers); appraisal.audit.push(update.$push.audit);
      return appraisal;
    },
  }) };
  installPublicValuations(router, async () => db, {}, env);
  const base = '/public/valuations/:token';
  const token = tokenFor(row._id, request, env);
  const run = async (method, body, suffix = '', params = {}) => {
    const result = { statusCode: 200, set() { return this; }, status(code) { this.statusCode = code; return this; }, json(data) { this.data = data; } };
    await handlers[method + ' ' + base + suffix]({ params: { token, ...params }, body }, result);
    return result;
  };
  const view = await run('GET');
  assert.deepEqual(view.data.data.inspection[0].photos, [{ id: picture }]);
  assert.equal(view.data.data.customer_phone, undefined);
  assert.equal(view.data.data.licence, undefined);
  assert.equal((await run('GET', null, '/photos/:id', { id: licence })).statusCode, 404);
  const offer = { amountCents: 250000, notes: 'Fixture offer' };
  assert.equal((await run('POST', offer)).statusCode, 201);
  assert.equal((await run('POST', offer)).statusCode, 200);
  assert.equal((await run('POST', { ...offer, amountCents: 260000 })).statusCode, 409);
  assert.equal(appraisal.audit[0].actor, 'Fixture Valuer');
  assert.equal(appraisal.offers[0].amount_cents, 250000);
  appraisal.valuation_round = 2;
  assert.equal((await run('GET')).statusCode, 410);
});

test('the scheduler sends customer SMS once at the due time and records it on the customer', async () => {
  const appraisal = { ...row, valuation_sweep_at: start.toISOString() }, sync = new Map(), messages = new Map(), smsCalls = [];
  let date = new Date(+start + 3 * day - 60000), lookups = 0;
  const cursor = items => ({ limit() { return this; }, sort() { return this; }, toArray: async () => items });
  const store = map => ({
    findOne: async ({ _id }) => map.get(_id),
    insertOne: async item => { map.set(item._id, item); },
    updateOne: async ({ _id }, { $set }) => { Object.assign(map.get(_id), $set); },
  });
  const collections = {
    appraisals: { find: () => cursor([appraisal]), findOne: async () => appraisal, updateOne: async (_, { $set }) => Object.assign(appraisal, $set) },
    leads: { findOne: async () => lead },
    deals: { find: () => cursor([]) },
    integration_sync: store(sync),
    customer_messages: store(messages),
  };
  const engine = createValuationService(async () => ({ collection: name => collections[name] }), { env, clock: () => date,
    sms: {
      configured: () => true,
      sendSms: async SMS => { smsCalls.push(SMS); return { status: 'queued', provider_message_id: 'fixture' }; },
      lookupMessage: async ({ messageId }) => { assert.equal(messageId, 'fixture'); lookups++; return { status: 'delivered', provider_message_id: messageId }; },
    } });
  await engine.sweep();
  assert.equal(smsCalls.length, 0);
  date = new Date(+date + 60000);
  await engine.sweep();
  await engine.sweep();
  assert.equal(smsCalls.length, 1);
  assert.equal(messages.get(smsCalls[0].requestId).provider_message_id, 'fixture');
  assert.match(messages.get(smsCalls[0].requestId).body, /re-evaluate/);
  assert.equal(lookups, 0);
  date = new Date(+date + 30 * 60000);
  await engine.sweep();
  await engine.sweep();
  assert.equal(lookups, 1);
  assert.equal(smsCalls.length, 1);
  assert.equal(messages.get(smsCalls[0].requestId).status, 'delivered');
});
