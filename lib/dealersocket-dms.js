const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const { ObjectId } = require('mongodb');
const { canReceiveLeads } = require('./roles');
const { route, fail } = require('./workflow-route');

const command = promisify(execFile);
const STALE_MS = 90000;
const outcomes = ['posted', 'queued', 'unconfirmed', 'rejected'];
const positiveId = value => /^[1-9]\d{0,14}$/.test(String(value ?? '')) ? Number(value) : null;

function dealerSocketOpportunity(lead) {
  const links = Array.isArray(lead.source_refs) ? lead.source_refs : [];
  const linked = links.filter(row => row?.source === 'DealerSocket' && row.sms_campaign?.active !== false);
  const primary = lead.source === 'DealerSocket' ? lead : null;
  const opportunities = new Map();
  for (const ref of [primary, ...linked].filter(Boolean)) {
    const match = /^DEALERSOCKET-([1-9]\d{0,14})-([1-9]\d{0,14})$/i.exec(ref.deal_id);
    if (!match) continue;
    const site = Number(match[1]), event = Number(match[2]);
    const storedSite = ref.site_id || ref.sms_campaign?.site_id;
    if (storedSite && positiveId(storedSite) !== site) continue;
    const entity = positiveId(ref.contact_id || ref.sms_campaign?.contact_id);
    const key = `dms-${site}-${event}`;
    const opportunity = opportunities.get(key);
    if (!opportunity) opportunities.set(key, { key, site, event, entity, primary: ref === primary });
    else if (entity && (!opportunity.entity || opportunity.entity === entity)) opportunity.entity = entity;
    else if (entity) opportunity.conflict = true;
  }
  const selected = [...opportunities.values()].find(value => value.primary)
    || (opportunities.size === 1 ? opportunities.values().next().value : null);
  return selected && !selected.conflict ? selected : null;
}

function createDealerSocketDmsService() {
  const root = process.env.DEALERSOCKET_DMS_ROOT;
  const env = process.env.DEALERSOCKET_DMS_ENV;
  const cache = process.env.DEALERSOCKET_DMS_CACHE;
  const interpreter = root && path.join(root, '.venv', 'bin', 'python');
  const bridge = root && path.join(root, 'booran_dealer.py');
  return {
    configured: () => Boolean(root && env && cache && [interpreter, bridge, env, cache].every(existsSync)),
    async run(action, target) {
      const args = [bridge, action, '--env', env, '--cache', cache, '--site', String(target.site), '--event', String(target.event)];
      if (target.entity) args.push('--entity', String(target.entity));
      // Credentials and the cached token are read through the service's private files.
      const { stdout } = await command(interpreter, args, { cwd: root, timeout: 71000, maxBuffer: 32768,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH } });
      return JSON.parse(stdout);
    },
  };
}

function state(record) {
  if (!record) return { status: 'ready' };
  if (record.status === 'submitting' && Date.now() - Date.parse(record.updatedAt) >= STALE_MS) {
    return { status: 'unconfirmed', message: 'The last request was interrupted. Check DealerSocket status before continuing.' };
  }
  return { status: record.status, dmsNumber: record.dmsNumber, message: record.message };
}

async function context(req, database) {
  if (!canReceiveLeads(req.user)) fail(403, 'You do not have access to push DealerSocket deals.');
  if (!ObjectId.isValid(req.params.id)) fail(404, 'Lead not found.');
  const db = await database(req);
  const lead = await db.collection('leads').findOne({ _id: new ObjectId(req.params.id), merged_into: { $exists: false } });
  if (!lead) fail(404, 'Lead not found.');
  const target = dealerSocketOpportunity(lead);
  if (!target) fail(400, 'This lead does not have a single verified DealerSocket opportunity.');
  return { lead, target, writes: db.collection('integration_sync') };
}

function reportedOutcome(value) {
  const number = value?.dmsNumber;
  if (!outcomes.includes(value?.status) || (value.status === 'posted' && !/^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,63}$/.test(number || ''))) {
    return { status: 'unconfirmed', message: 'DealerSocket did not confirm the result. Check its status before continuing.' };
  }
  if (value.status === 'posted') return { status: 'posted', dmsNumber: number };
  return { status: value.status, message: String(value.message || '').slice(0, 400) };
}

function installDealerSocketDms(router, database, service = createDealerSocketDmsService()) {
  const prefix = '/leads/:id/dealersocket-dms';
  router.get(prefix, route(async (req, res) => {
    const { target, writes } = await context(req, database);
    const record = await writes.findOne({ _id: target.key });
    res.json({ success: true, data: { ...state(record), configured: service.configured() } });
  }));

  router.post(prefix, route(async (req, res) => {
    if (req.body.confirm !== true) fail(400, 'Confirm that you want to post this deal to DealerSocket.');
    const { lead, target, writes } = await context(req, database);
    if (!service.configured()) fail(503, 'DealerSocket posting is unavailable.');
    const record = await writes.findOne({ _id: target.key });
    if (record && record.status !== 'rejected') return res.json({ success: true, data: state(record) });

    const attemptId = randomUUID();
    const updatedAt = new Date().toISOString();
    const attempt = { status: 'submitting', attemptId, dealership: lead.dealership_name, leadId: String(lead._id),
      requestedBy: req.user.id, requestedByName: req.user.name, requestedAt: updatedAt, updatedAt };
    if (record) {
      const claim = await writes.updateOne({ _id: target.key, attemptId: record.attemptId, status: 'rejected' },
        { $set: attempt, $unset: { message: '', dmsNumber: '' } });
      if (!claim.matchedCount) return res.json({ success: true, data: state(await writes.findOne({ _id: target.key })) });
    } else {
      try {
        await writes.insertOne({ _id: target.key, kind: 'dealersocket_dms', ...attempt });
      } catch (error) {
        if (error.code !== 11000) throw error;
        const concurrent = await writes.findOne({ _id: target.key });
        if (!concurrent) fail(409, 'This DealerSocket opportunity is already recorded under another dealership.');
        return res.json({ success: true, data: state(concurrent) });
      }
    }

    const result = reportedOutcome(await service.run('push', target).catch(() => null));
    await writes.updateOne({ _id: target.key, attemptId, status: 'submitting' },
      { $set: { ...result, updatedAt: new Date().toISOString() } });
    res.json({ success: true, data: result });
  }));

  router.post(`${prefix}/check`, route(async (req, res) => {
    const { target, writes } = await context(req, database);
    const record = await writes.findOne({ _id: target.key });
    if (!record || !['queued', 'unconfirmed'].includes(state(record).status)) {
      return res.json({ success: true, data: state(record) });
    }
    if (!service.configured()) fail(503, 'DealerSocket status is unavailable.');
    const result = reportedOutcome(await service.run('check', target).catch(() => null));
    if (result.status === 'posted') {
      await writes.updateOne({ _id: target.key, attemptId: record.attemptId, status: record.status },
        { $set: { ...result, updatedAt: new Date().toISOString() }, $unset: { message: '' } });
      return res.json({ success: true, data: state(await writes.findOne({ _id: target.key })) });
    }
    const latest = await writes.findOne({ _id: target.key });
    res.json({ success: true, data: latest?.status === 'posted' ? state(latest) : { ...state(latest), message: result.message } });
  }));
}

module.exports = { installDealerSocketDms, dealerSocketOpportunity };
