const { createHmac, randomUUID, timingSafeEqual } = require('node:crypto');
const express = require('express');
const { ObjectId } = require('mongodb');
const { configured } = require('./trade-in-opportunities');
const { normalisePhone } = require('./phone');
const { isManager, canAccessSite } = require('./roles');
const { string } = require('./records');
const { route, fail } = require('./workflow-route');
const { recordAlert } = require('./lead-alerts');
const { tradeEvidenceProblem } = require('./trade-evidence');

const DAY = 86400000;
const MINUTE = 60000;
const terminal = ['archived', 'traded', 'lost'];
const pendingDelivery = new Set(['sending', 'pending', 'scheduled', 'queued', 'unknown', 'sent']);
function pricesAwaitingReview(row) {
  if (terminal.includes(row.workflow_status) || row.workflow_status === 'valued' || row.valuation_state === 'approved') return [];
  const offers = row.offers || [];
  return row.submitted_for_valuation_at ? offers.filter(offer => offer.round === row.valuation_round) : offers;
}
function mobile(value) {
  try { return normalisePhone(value); } catch { return null; }
}
const approvedAmount = row => row && !terminal.includes(row.workflow_status) && !tradeEvidenceProblem(row) &&
  (row.valuation_state === 'approved' || !row.submitted_for_valuation_at && row.workflow_status === 'valued')
  ? row.valuation?.amount_cents ?? row.final_offer?.amount_cents ?? null : null;

async function valuationRound(db, site, round, at = new Date()) {
  const contacts = await db.collection('appraisal_partners').find({
    dealership: site, active: true, valuation_role: { $in: ['valuer', 'manager'] },
  }).limit(100).toArray();
  return contacts.filter(contact => mobile(contact.phone)).map(contact => ({
    id: randomUUID(), partner_id: String(contact._id), name: contact.name, role: contact.valuation_role,
    round, sent_to: mobile(contact.phone), requested_at: at.toISOString(), expires_at: new Date(+at + 7 * DAY).toISOString(),
  }));
}

function tokenFor(id, request, env = process.env) {
  const payload = `${id}.${request.id}.${Date.parse(request.expires_at)}`;
  return `${payload}.${createHmac('sha256', env.TRADE_IN_TOKEN_SECRET).update(`valuation:${payload}`).digest('base64url')}`;
}

function tokenContext(token, env = process.env, at = new Date()) {
  const match = /^([a-f0-9]{24})\.([a-f0-9-]{36})\.(\d{13})\.([\w-]{43})$/.exec(token);
  if (!configured(env) || !match) fail(404, 'This valuation link is unavailable.');
  const [value, id, request, expiry] = match;
  const expected = tokenFor(id, { id: request, expires_at: new Date(+expiry).toISOString() }, env);
  if (!timingSafeEqual(Buffer.from(value), Buffer.from(expected))) fail(404, 'This valuation link is unavailable.');
  if (+expiry <= +at) fail(410, 'This valuation link has expired. Contact the dealership for a new link.');
  return { id: new ObjectId(id), request };
}

async function contactFor(db, row, invite) {
  const partner = await db.collection('appraisal_partners').findOne({
    _id: new ObjectId(invite.partner_id), dealership: row.dealership, active: true, valuation_role: invite.role,
  });
  if (!partner || mobile(partner.phone) !== invite.sent_to) return null;
  if (invite.role === 'manager') {
    if (!partner.email) return null;
    const account = await db.collection('users').findOne({ email: partner.email.toLowerCase(), active: true });
    if (!account || !isManager(account) || !canAccessSite(account, row.dealership)) return null;
  }
  return partner;
}

function installPublicValuations(router, database, storage, env = process.env) {
  const path = '/public/valuations/:token';
  const noCache = res => res.set({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' });
  async function context(req) {
    const token = tokenContext(req.params.token, env);
    const db = await database();
    const row = await db.collection('appraisals').findOne({ _id: token.id });
    const invite = row?.valuation_requests?.find(item => item.id === token.request && item.role === 'valuer' && item.round === row.valuation_round);
    if (!invite || row.valuation_state !== 'awaiting_offers' || terminal.includes(row.workflow_status) || tradeEvidenceProblem(row) || !await contactFor(db, row, invite)) {
      fail(410, 'This valuation link is no longer open.');
    }
    return { db, row, invite };
  }
  router.get(path, route(async (req, res) => {
    noCache(res);
    const { row, invite } = await context(req);
    const { dealership, rego, vin, year, make, model, variant, colour, transmission, fuel, odometer, registration, riskFlags, wovr_status, ppsr, ai_summary, notes, inspection, vehicle_specifications } = row;
    const assessments = new Map((row.trade_photo_findings || []).map(assessment => [assessment.id, { ...assessment, origin: 'ai' }]));
    for (const assessment of row.trade_photo_reviews || []) assessments.set(assessment.id, { ...assessment, origin: 'staff' });
    res.json({ success: true, data: {
      dealership, rego, vin, year, make, model, variant, colour, transmission, fuel, odometer, registration, riskFlags, wovr_status,
      ppsr: ppsr && { status: ppsr.status, checkedAt: ppsr.checkedAt },
      ai_summary, notes, vehicle_specifications, inspection: inspection?.map(({ section, condition, notes, photos }) => ({
        section, condition, notes, photos: photos.map(({ id }) => {
          const assessment = assessments.get(id);
          return assessment ? { id, assessment: { condition: assessment.condition, notes: assessment.notes, origin: assessment.origin } } : { id };
        }),
      })), submitted: (row.offers || []).some(offer => offer.id === invite.id),
    } });
  }));
  router.get(`${path}/photos/:id`, route(async (req, res) => {
    noCache(res);
    const { db, row } = await context(req);
    if (!/^[a-f0-9]{24}$/i.test(req.params.id) || !row.inspection?.some(section => section.photos.some(photo => photo.id === req.params.id))) fail(404, 'Photo unavailable.');
    const photo = await db.collection('message_media').findOne({
      _id: new ObjectId(req.params.id), lead_id: row.lead_id, dealership_name: row.dealership,
      status: 'ready', visibility: 'private', purpose: 'inspection', content_type: { $in: ['image/jpeg', 'image/png', 'image/webp'] },
    });
    if (!photo) fail(404, 'Photo unavailable.');
    const bytes = photo.storage_backend === 'mongodb' ? await storage.readRange(photo, 0, photo.size - 1)
      : await require('node:fs/promises').readFile(await storage.download(photo));
    res.set('X-Content-Type-Options', 'nosniff').type(photo.content_type).send(Buffer.from(bytes));
  }));
  const json = express.json({ limit: '8kb' });
  router.post(path, json, route(async (req, res) => {
    noCache(res);
    const { db, row, invite } = await context(req);
    const amount = req.body?.amountCents;
    if (!Number.isSafeInteger(amount) || amount < 0 || amount > 1000000000) fail(400, 'Enter a valid valuation in Australian dollars.');
    const notes = string(req.body.notes, 'Valuation notes', { max: 2000 });
    const existing = row.offers?.find(offer => offer.id === invite.id);
    if (existing && existing.amount_cents === amount && existing.notes === notes) return res.json({ success: true });
    if (existing) fail(409, 'You have already submitted a valuation for this round.');
    const at = new Date().toISOString();
    const changed = await db.collection('appraisals').findOneAndUpdate({
      _id: row._id, valuation_state: 'awaiting_offers', valuation_round: invite.round,
      workflow_status: { $nin: terminal }, 'offers.id': { $ne: invite.id },
    }, {
      $push: {
        offers: { id: invite.id, partner_id: invite.partner_id, name: invite.name, amount_cents: amount, notes, round: invite.round, createdAt: at },
        audit: { id: randomUUID(), action: 'valuation_submitted', actor: invite.name, actor_id: invite.partner_id, amount_cents: amount, at },
      },
      $inc: { revision: 1 }, $set: { updatedAt: at, valuation_sweep_at: at },
    }, { returnDocument: 'after' });
    if (!changed) fail(409, 'This valuation changed. Reload the link to see its current status.');
    res.status(201).json({ success: true });
  }));
}

function followUp(row, lead, deals) {
  if (!lead || lead.merged_into || lead.booran_opted_out || lead.communication_consent?.opted_out ||
    ['traded', 'archived'].includes(row.workflow_status)) return {};
  const started = Date.parse(row.submitted_for_valuation_at);
  const related = deals.filter(deal => Date.parse(deal.createdAt) >= started || String(deal.appraisal_id) === String(row._id) ||
    Date.parse(deal.closed_at || deal.completed_at) >= started);
  if (related.some(deal => deal.status === 'completed' && String(deal.appraisal_id) === String(row._id))) return {};
  if (deals.some(deal => deal.status === 'registered')) return {};
  const closure = Math.max(...related.filter(deal => ['completed', 'cancelled'].includes(deal.status)).map(deal => Date.parse(deal.closed_at || deal.completed_at)).filter(value => value >= started),
    ...(['lost', 'sold'].includes(lead.status) ? [lead.loss_review?.reviewed_at, lead.lost_at, lead.sold_at, lead.sold_marked_at].map(Date.parse).filter(value => value >= started) : []));
  if (Number.isFinite(closure)) return { kind: 'closed', due: closure + 3 * DAY };
  if (['lost', 'sold'].includes(lead.status) || related.length) return {};
  const progressed = Date.parse(lead.last_engagement_at) > started || Date.parse(lead.next_action?.completed_at) > started;
  return progressed ? {} : { kind: 'recheck', due: started + 3 * DAY };
}

function createValuationService(database, { sms, env = process.env, clock = () => new Date() }) {
  let running = false;
  async function sendOnce(db, row, key, phone, body, now, allowed, auditCustomer = false, knownState) {
    const collection = db.collection('integration_sync');
    const id = `trade-valuation:${row._id}:${key}`;
    const messages = db.collection('customer_messages');
    let previous = await collection.findOne({ _id: id });
    if (!previous && pendingDelivery.has(knownState)) {
      const legacy = { _id: id, kind: 'trade_valuation_sms', dealership: row.dealership, state: knownState, requested_at: now.toISOString() };
      try { await collection.insertOne(legacy); previous = legacy; }
      catch (error) { if (error.code === 11000) return knownState; throw error; }
    }
    const retry = previous?.state === 'retrying' && Date.parse(previous.retry_at) <= +now;
    async function save(result) {
      const state = result.status;
      const providerId = result.provider_message_id || previous?.provider_message_id;
      const fields = { state, finished_at: clock().toISOString(), ...(providerId ? { provider_message_id: providerId } : {}),
        ...(result.retry_at ? { retry_at: result.retry_at } : {}) };
      await collection.updateOne({ _id: id }, { $set: fields });
      if (auditCustomer) await messages.updateOne({ _id: id }, { $set: { status: state, ...(providerId ? { provider_message_id: providerId } : {}) } });
      return state;
    }
    if (previous && !retry) {
      if (!pendingDelivery.has(previous.state) || !sms.lookupMessage || !phone || !sms.configured(row.dealership)) return previous.state;
      if (+now - Date.parse(previous.last_checked_at || previous.requested_at) < 5 * MINUTE) return previous.state;
      const checkedAt = now.toISOString();
      await collection.updateOne({ _id: id }, { $set: { last_checked_at: checkedAt } });
      try {
        const result = await sms.lookupMessage({ messageId: previous.provider_message_id, customRef: id, phone });
        if (result) return await save(result);
      } catch { /* Reconcile on a later sweep without sending a duplicate. */ }
      if (+now - Date.parse(previous.requested_at) >= 2 * DAY && previous.state !== 'sent') return save({ status: 'unconfirmed' });
      return previous.state;
    }
    if (!phone || !sms.configured(row.dealership)) return auditCustomer ? undefined : 'sender_unavailable';
    if (!await allowed()) return auditCustomer ? undefined : 'recipient_unavailable';
    const attempts = (previous?.attempts || 0) + 1;
    if (retry) {
      const claim = await collection.updateOne({ _id: id, state: 'retrying', retry_at: previous.retry_at }, { $set: { state: 'sending', attempts } });
      if (!claim.modifiedCount) return 'sending';
    } else {
      try { await collection.insertOne({ _id: id, dealership: row.dealership, kind: 'trade_valuation_sms', state: 'sending', attempts, requested_at: now.toISOString() }); }
      catch (error) { if (error.code === 11000) return 'sending'; throw error; }
      if (auditCustomer) await messages.insertOne({
        _id: id, lead_id: row.lead_id, dealership_name: row.dealership, direction: 'outbound', phone, body, status: 'sending',
        created_at: now.toISOString(), author: 'Trade-in follow-up', attachments: [], provider: 'mobilemessage',
      });
    }
    let result;
    try {
      result = await sms.sendSms({ phone, body, requestId: id, dealership: row.dealership });
    } catch { return save({ status: 'unknown' }); }
    if (result?.provider_http_status === 429 && attempts < 3) return save({ status: 'retrying', retry_at: new Date(+now + attempts * 5 * MINUTE).toISOString() });
    return save(result?.status ? result : { status: 'unknown' });
  }
  async function processDue() {
    const db = await database(), at = clock(), now = at.toISOString();
    const rows = await db.collection('appraisals').find({ valuation_sweep_at: { $lte: now } })
      .sort({ valuation_sweep_at: 1, _id: 1 }).limit(25).toArray();
    for (const row of rows) {
      // Preserve a sooner wake-up written by a concurrent approval or offer.
      await db.collection('appraisals').updateOne({ _id: row._id, revision: row.revision, valuation_sweep_at: row.valuation_sweep_at },
        { $set: { valuation_sweep_at: new Date(+at + 10 * MINUTE).toISOString() } });
      try {
        const leadKey = { _id: new ObjectId(row.lead_id), dealership_name: row.dealership, merged_into: { $exists: false } };
        const lead = await db.collection('leads').findOne(leadKey);
        if (!lead) {
          await db.collection('appraisals').updateOne({ _id: row._id, revision: row.revision }, { $unset: { valuation_sweep_at: '' } });
          continue;
        }
        if (row.valuation_state === 'approved') {
          await recordAlert(db, { ...lead, owner_id: row.created_by }, `trade-approval:${row._id}:${row.valuation?.valued_at}`, '', 'trade_valuation_approved', String(row._id));
        }
        const canDispatch = row.valuation_state === 'awaiting_offers' && !terminal.includes(row.workflow_status) && !tradeEvidenceProblem(row);
        if (configured(env)) {
          const root = new URL(env.TRADE_IN_PUBLIC_URL).origin;
          for (const invite of row.valuation_requests || []) {
            const tracked = pendingDelivery.has(invite.delivery_status);
            const active = canDispatch && invite.round === row.valuation_round && Date.parse(invite.expires_at) > +at;
            if (!tracked && (!active || (invite.role === 'manager' && !pricesAwaitingReview(row).length))) continue;
            if (invite.delivery_status && !tracked && !['retrying', 'sender_unavailable', 'recipient_unavailable'].includes(invite.delivery_status)) continue;
            const link = invite.role === 'manager' ? `${root}/?tab=appraisals&appraisal=${row._id}&review=price` : `${root}/valuation/${tokenFor(row._id, invite, env)}`;
            const text = invite.role === 'manager' ? 'A trade-in valuation is ready for manager review' : 'Please review this trade-in and submit your valuation';
            const delivery = await sendOnce(db, row, invite.id, invite.sent_to, `${row.dealership}: ${text}. ${link}`, at,
              async () => active && await contactFor(db, row, invite) && await db.collection('appraisals').findOne({
                _id: row._id, valuation_state: 'awaiting_offers', valuation_round: invite.round, workflow_status: { $nin: terminal },
              }, { projection: { _id: 1 } }), false, invite.delivery_status);
            if (delivery && delivery !== invite.delivery_status) await db.collection('appraisals').updateOne({ _id: row._id, 'valuation_requests.id': invite.id },
              { $set: { 'valuation_requests.$.delivery_status': delivery, 'valuation_requests.$.last_attempt_at': now } });
          }
        }
        const dealQuery = { lead_id: row.lead_id, dealership: row.dealership };
        const deals = await db.collection('deals').find(dealQuery).sort({ createdAt: -1 }).limit(200).toArray();
        const reminder = followUp(row, lead, deals);
        let delivery;
        if (reminder.kind && reminder.due <= +at) {
          const first = String(lead.customer_name || '').trim().split(/\s+/)[0] || 'there';
          const name = [row.make, row.model].filter(Boolean).join(' ') || 'vehicle';
          const message = reminder.kind === 'recheck'
            ? `Hi ${first}, would you like us to re-evaluate your ${name} trade-in?`
            : `Hi ${first}, we're still interested in buying your ${name} if you'd like to talk about selling it.`;
          const phone = mobile(lead.customer_phone);
          delivery = await sendOnce(db, row, reminder.kind, phone, `${message} From ${row.dealership}. Reply STOP to opt out.`, at, async () => {
            const [customer, latestDeals, current] = await Promise.all([
              db.collection('leads').findOne(leadKey), db.collection('deals').find(dealQuery).sort({ createdAt: -1 }).limit(200).toArray(),
              db.collection('appraisals').findOne({ _id: row._id }),
            ]);
            const latest = current ? followUp(current, customer, latestDeals) : {};
            return latest.kind === reminder.kind && latest.due <= +at && mobile(customer?.customer_phone) === phone;
          }, true);
        }
        // Wake when the lead/deal changes, or recheck daily once both SMS rules are settled.
        const next = reminder.due > +at ? Math.min(reminder.due, +at + 30 * MINUTE) : +at + 30 * MINUTE;
        const awaiting = row.valuation_requests?.some(invite => pendingDelivery.has(invite.delivery_status) ||
          canDispatch && invite.round === row.valuation_round && Date.parse(invite.expires_at) > +at);
        if (!awaiting || ['traded', 'archived'].includes(row.workflow_status)) await db.collection('appraisals').updateOne({ _id: row._id, revision: row.revision,
          valuation_sweep_at: new Date(+at + 10 * MINUTE).toISOString() },
        ['traded', 'archived'].includes(row.workflow_status) || reminder.kind === 'closed' && delivery && !pendingDelivery.has(delivery) && delivery !== 'retrying'
          ? { $unset: { valuation_sweep_at: '' } } : { $set: { valuation_sweep_at: new Date(next).toISOString() } });
      } catch (error) {
        console.warn('Trade valuation processing unavailable.', error.code || error.name);
      }
    }
  }
  async function sweep() {
    if (running) return;
    running = true;
    try { await processDue(); } finally { running = false; }
  }
  return { sweep };
}

module.exports = { approvedAmount, valuationRound, pricesAwaitingReview, installPublicValuations, createValuationService, tokenFor, tokenContext, followUp, mobile };
