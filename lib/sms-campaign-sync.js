const { createHash } = require('node:crypto');
const { ObjectId } = require('mongodb');
const { text } = require('./query');
const { formatToPlus61 } = require('./phone');
const { canReceiveLeads, canAccessSite, isManager } = require('./roles');
const { transferAssignedWork } = require('./lead-allocation');
const { upsertImportedLeads, updateUniqueMobile } = require('./lead-identity');
const { phoneKey } = require('./phone');
const { dealership } = require('./records');
const { dayKey, soldLeadCleanupFields } = require('./followup-policy');
const { inboundReleaseAt, inboundHoldQuery } = require('./inbound-lead-workday');
const { route, fail } = require('./workflow-route');

const SITE = 'South Morang Hyundai';
const INTERVAL = 30_000;
const PROSPECT_CHANNEL = 'SMS Campaign South Morang prospects';
const validId = (value) => typeof value === 'string' && /^[\w:-]{1,120}$/.test(value);
const normaliseName = value => text(value).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
// Hyundai's feed contains both display surnames and DealerSocket login IDs.
const OWNER_ALIASES = new Map([
  ['libreri', 'kris liberi'], ['s7xisaacb', 'isaac bugeja'],
  ['s7xgsimo', 'george simogiannis'], ['s7xkhanc', 'khan cetin'],
]);
const referenceId = value => typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : text(value);
// The used-car team works across sites; DealerSocket sometimes appends the
// salesperson's home franchise to their surname. Eligibility and uniqueness
// checks below still decide whether that surname identifies one staff account.
const sourceOwnerName = value => normaliseName(text(value).replace(/\s*\((?:kia|hyundai|chery|byd)\)\s*$/i, ''));
const normaliseStage = value => text(value).replace(/^\d+\s*[-:]\s*/, '').toLowerCase();
const CLOSED_LOST_STAGES = new Set(['lost', 'closed', 'cancelled', 'canceled', 'unworkable', 'duplicate']);
const CLOSED_SOLD_STAGES = new Set([
  'deal', 'sold', 'delivered', 'delivery', 'post delivery', 'post-delivery',
  'delivered follow up', 'post delivery follow up', 'complete', 'completed', 'invoiced', 'won',
]);
const isClosedStage = value => {
  const s = normaliseStage(value);
  return CLOSED_LOST_STAGES.has(s) || CLOSED_SOLD_STAGES.has(s);
};
const stageStatus = value => CLOSED_LOST_STAGES.has(normaliseStage(value)) ? 'lost' :
  CLOSED_SOLD_STAGES.has(normaliseStage(value)) ? 'sold' : !normaliseStage(value) || normaliseStage(value) === 'unqualified' ? 'new_lead' : 'following_up';
const franchiseKey = row => `${referenceId(row.site)}:${text(row.franchise).toLowerCase().replace(/\s+/g, ' ')}`;
const DEALERSHIPS = new Map([
  ['10755:south morang kia', 'South Morang Kia'],
  ['10755:south morang kia used cars', 'South Morang Kia'],
  ['10755:chery south morang', 'Chery South Morang'],
  ['10876:south morang hyundai', SITE],
  ['10876:south morang hyundai used cars', SITE],
  ['10876:south morang hyundai new cars', SITE],
]);

function isNextgateLeadSource(row) {
  const record = row?.dealerSocketSnapshot?.record || {};
  const leadSource = text(record.lead_source || row?.lead_source || row?.leadSource || row?.source || '');
  const leadSourceBasis = text(record.lead_source_basis || row?.lead_source_basis || '');
  const trackingCode = text(record.tracking_code || row?.tracking_code || '');
  const name = text(record.customer_name || row?.name || row?.customer_name || '');
  const pattern = /(?:carsales|carsalesconnect|nextgate|nexgate|autogate)/i;
  return pattern.test(leadSource) || pattern.test(leadSourceBasis) || pattern.test(trackingCode) || /^carsalesconnect\b/i.test(name);
}

function isWebsiteLeadSource(row) {
  const record = row?.dealerSocketSnapshot?.record || {};
  const leadSource = text(record.lead_source || row?.lead_source || row?.leadSource || row?.source || '');
  const leadSourceBasis = text(record.lead_source_basis || row?.lead_source_basis || '');
  const trackingCode = text(record.tracking_code || row?.tracking_code || '');
  const pattern = /(?:southmoranghyundai\.com\.au|booran\.com\.au|southmorangkia\.com\.au|cherysouthmorang\.com\.au|bydsouthmorang\.com\.au|website|web[- ]?lead|dealer[- ]?studio|digital[- ]?dealer)/i;
  return pattern.test(leadSource) || pattern.test(leadSourceBasis) || pattern.test(trackingCode);
}

function isPostDeliveryProspect(row) {
  const record = row?.dealerSocketSnapshot?.record || {};
  const stage = text(row?.status || row?.opportunity_status || record.opportunity_status || '');
  if (stageStatus(stage) === 'sold') return true;
  const oppType = text(record.opportunity_type || row?.opportunity_type || '');
  if (oppType && !/^sales$/i.test(oppType)) return true;
  const leadSource = text(record.lead_source || row?.lead_source || '');
  const trackingCode = text(record.tracking_code || row?.tracking_code || '');
  return /(?:post[- ]?delivery|flwup|csi)/i.test(leadSource) || /(?:post[- ]?delivery|flwup|csi)/i.test(trackingCode);
}

function matchLeadRecord(row, dealership, phone, email, candidates, maxDays = 45, exceptId = null) {
  const name = normaliseName(row?.name || row?.customer_name);
  const pKey = phone ? phoneKey(phone) : null;
  const em = email ? text(email).toLowerCase() : null;
  const contactId = referenceId(row?.contactId || row?.customer_id);

  return candidates?.find(cand => {
    if (exceptId && String(cand._id) === String(exceptId)) return false;
    if (dealership && cand.dealership_name?.toLowerCase() !== dealership.toLowerCase()) return false;
    if (contactId && cand.sms_campaign?.contact_id && String(cand.sms_campaign.contact_id) === String(contactId)) return true;
    if (pKey && phoneKey(cand.customer_phone) && pKey === phoneKey(cand.customer_phone)) return true;
    if (em && cand.customer_email && em === cand.customer_email.toLowerCase()) return true;
    if (name && !name.includes('no last name') && !/^(?:sms connect prospect|carsalesconnect prospect|carsalesconnect|unknown|test|prospect)$/i.test(name) && name.length >= 3) {
      const candName = normaliseName(cand.customer_name);
      if (name === candName) {
        const rowDate = Date.parse(row?.capturedAt || row?.createdAt || row?.list_observed_at || '');
        const candDate = Date.parse(cand.sold_at || cand.lost_at || cand.created_at || cand.createdAt || '');
        if (Number.isFinite(rowDate) && Number.isFinite(candDate)) {
          const diffDays = Math.abs(rowDate - candDate) / (1000 * 60 * 60 * 24);
          if (diffDays <= maxDays) return true;
        } else {
          return true;
        }
      }
    }
    return false;
  }) || null;
}

function findMatchingNextgateLead(row, dealership, phone, email, nextgateLeads) {
  const isDirect = isNextgateLeadSource(row);
  const match = matchLeadRecord(row, dealership, phone, email, nextgateLeads, 90);
  if (match) return match;
  if (isDirect) return true;
  return null;
}

function findMatchingClosedOrEmailLead(row, dealership, phone, email, { closedLeads = [], inboundEmailLeads = [], exceptId = null } = {}) {
  const closedMatch = matchLeadRecord(row, dealership, phone, email, closedLeads, 90, exceptId);
  if (closedMatch) return { kind: 'closed', lead: closedMatch };
  const emailMatch = matchLeadRecord(row, dealership, phone, email, inboundEmailLeads, 45, exceptId);
  if (emailMatch) return { kind: 'inbound_email', lead: emailMatch };
  return null;
}

async function resolveSmsCampaignDatabase(target, connect, env = process.env) {
  const dedicated = env.MONGODB_URI_SMS_CAMPAIGN?.trim();
  const setting = dedicated || env.SMS_CAMPAIGN_DB_NAME?.trim();
  if (!setting) throw new Error('Configure the SMS Campaign database connection.');
  const isUri = /^mongodb(?:\+srv)?:\/\//.test(setting);
  if (dedicated && !isUri) throw new Error('MONGODB_URI_SMS_CAMPAIGN must be a MongoDB connection URI.');
  if (isUri && setting === env.MONGODB_URI_FLWUP?.trim()) throw new Error('Expected a separate SMS Campaign database.');
  const source = isUri
    ? await connect(dedicated ? 'MONGODB_URI_SMS_CAMPAIGN' : 'SMS_CAMPAIGN_DB_NAME')
    : target.client.db(setting);
  if (source.client === target.client && source.databaseName === target.databaseName) {
    throw new Error('Expected a separate SMS Campaign database.');
  }
  return source;
}

function leadOperation({ key, source, channel, name, phone, email, date, stage = '', status, sourceOwner, snapshotAt,
  siteId = '10876', dealership = SITE, contactId, franchise, vehicle }, now) {
  if (!validId(key)) return null;
  const createdAt = new Date(date ?? '');
  if (!Number.isFinite(createdAt.getTime())) return null;
  const dealId = `${source === 'SMS Campaign' ? 'SMS-CAMPAIGN' : `DEALERSOCKET-${siteId}`}-${key}`;
  const id = new ObjectId(createHash('sha256').update(dealId).digest('hex').slice(0, 24));
  return { updateOne: {
    filter: { _id: id },
    update: {
      $set: { sms_campaign: { channel, stage, ...(source === 'DealerSocket' ? {
        assigned_salesperson: sourceOwner, snapshot_at: snapshotAt, synced_at: now.toISOString(),
        active: !isClosedStage(stage),
        site_id: siteId, contact_id: contactId, franchise,
      } : {}) } },
      // Campaign metadata can change while Sales Floor staff own the lead's follow-up and assignment.
      $setOnInsert: {
        deal_id: dealId, dealership_name: dealership, dealer_code: 'BOORAN', source,
        customer_name: name, customer_phone: formatToPlus61(text(phone)), customer_email: text(email, 254),
        ...(vehicle ? { vehicle_model: vehicle } : {}),
        status, owner_name: 'Unassigned', follow_ups_sent: 0, diary_entries: [],
        created_at: createdAt.toISOString(), createdAt, updatedAt: now,
      },
    },
    upsert: true,
  } };
}

async function syncRegistrations(source, target, now) {
  const rows = await source.collection('leads').find({}, {
    projection: { id: 1, firstName: 1, lastName: 1, mobile: 1, email: 1, createdAt: 1 },
  }).sort({ createdAt: -1, _id: -1 }).limit(500).toArray();
  return upsertLeads(target, rows.map(row => leadOperation({
    key: row.id, source: 'SMS Campaign', channel: 'Campaign landing page',
    name: [text(row.firstName), text(row.lastName)].filter(Boolean).join(' '),
    phone: row.mobile, email: row.email, date: row.createdAt, status: 'new_lead',
  }, now)));
}

async function syncOpportunities(source, target, now) {
  const prospects = await source.collection('south_morang_prospects').find({}).toArray();
  if (prospects.length) return syncSouthMorangProspects(source, target, prospects, now);
  if (await target.collection('leads').findOne({ source: 'DealerSocket', 'sms_campaign.channel': PROSPECT_CHANNEL })) {
    throw new Error('The South Morang prospect feed is empty. Keeping the last imported records.');
  }
  const saved = await source.collection('settings').findOne({ key: 'chrome-snapshot' }, { projection: { value: 1 } });
  if (!saved) return 0;
  const snapshot = JSON.parse(saved.value);
  if (snapshot?.scope !== 'south_morang_hyundai' || snapshot.readOnly !== true || !Array.isArray(snapshot.records)) {
    throw new Error('Invalid South Morang Hyundai snapshot');
  }
  const operations = snapshot.records.filter(row => row?.dealership_id === '10876' && row.rooftop === SITE && !isNextgateLeadSource(row) && !isPostDeliveryProspect(row)).map(row => {
    const stage = text(row.opportunity_status);
    const status = stageStatus(stage);
    return leadOperation({
      key: row.opportunity_id, source: 'DealerSocket', channel: 'SMS Campaign snapshot',
      name: text(row.customer_name), phone: row.customer_phone, email: row.customer_email,
      date: row.list_observed_at || snapshot.fetchedAt, stage, status,
      sourceOwner: text(row.assigned_salesperson), snapshotAt: snapshot.fetchedAt,
    }, now);
  });
  return (await syncDealerSocketOperations(target, operations, now)).imported;
}

async function syncSouthMorangProspects(source, target, prospects, now) {
  const scopedRows = prospects.filter(row => DEALERSHIPS.has(franchiseKey(row)));
  if (!scopedRows.length || scopedRows.some(row => !validId(referenceId(row.id)) || !Number.isFinite(Date.parse(row.capturedAt)))) {
    throw new Error('The South Morang prospect feed has no valid scope or capture date.');
  }
  const rows = scopedRows.filter(row => row.active !== false);
  const ids = [...new Set(rows.map(row => referenceId(row.contactId)).filter(Boolean))];
  const contacts = ids.length ? await source.collection('contacts').find({ dealerSocketContactId: { $in: [...ids,
    ...ids.filter(value => /^\d+$/.test(value) && Number.isSafeInteger(Number(value))).map(Number)] } },
    { projection: { dealerSocketContactId: 1, firstName: 1, lastName: 1, mobile: 1, email: 1, emailAddress: 1,
      mobilePhone: 1, site: 1, siteId: 1 } }).toArray() : [];
  const contactsById = new Map();
  for (const contact of contacts) {
    const key = referenceId(contact.dealerSocketContactId);
    if (!contactsById.has(key)) contactsById.set(key, []);
    contactsById.get(key).push(contact);
  }

  const siteList = [...new Set(DEALERSHIPS.values())];
  const candidateOpIds = rows.map(row => {
    const dealId = `DEALERSOCKET-${referenceId(row.site)}-${referenceId(row.id)}`;
    return new ObjectId(createHash('sha256').update(dealId).digest('hex').slice(0, 24));
  });

  const [existingByOpId, nextgateLeads, closedLeads, inboundEmailLeads, filterRows] = await Promise.all([
    candidateOpIds.length ? target.collection('leads').find(
      { _id: { $in: candidateOpIds } },
      { projection: { _id: 1, deal_id: 1, status: 1, merged_into: 1, booran_edited_fields: 1 } }
    ).toArray() : [],
    target.collection('leads').find(
      {
        dealership_name: { $in: siteList },
        $or: [
          { source: 'Nextgate' },
          { 'nexgate.channel': { $exists: true } },
          { 'nexgate.lead_id': { $exists: true } },
        ],
        merged_into: { $exists: false },
      },
      {
        projection: {
          _id: 1, customer_name: 1, customer_phone: 1, customer_email: 1,
          dealership_name: 1, vehicle_model: 1, created_at: 1, createdAt: 1,
        },
      }
    ).toArray(),
    target.collection('leads').find(
      {
        dealership_name: { $in: siteList },
        status: { $in: ['sold', 'lost'] },
        merged_into: { $exists: false },
      },
      {
        projection: {
          _id: 1, customer_name: 1, customer_phone: 1, customer_email: 1,
          dealership_name: 1, status: 1, sold_at: 1, lost_at: 1, created_at: 1, createdAt: 1,
          'sms_campaign.contact_id': 1,
        },
      }
    ).toArray(),
    target.collection('leads').find(
      {
        dealership_name: { $in: siteList },
        source: 'Inbound Email',
        merged_into: { $exists: false },
      },
      {
        projection: {
          _id: 1, customer_name: 1, customer_phone: 1, customer_email: 1,
          dealership_name: 1, created_at: 1, createdAt: 1,
        },
      }
    ).toArray(),
    target.collection('integration_sync').find({ kind: 'lead_source_filters' }).toArray().catch(() => []),
  ]);

  const existingById = new Map(existingByOpId.map(doc => [String(doc._id), doc]));
  const filterBySite = new Map((filterRows || []).map(row => [String(row.dealership || '').toLowerCase(), row]));

  const linkedDedups = [];
  const excludedIds = [];

  const operations = rows.map(row => {
    const dealership = DEALERSHIPS.get(franchiseKey(row));
    const matching = (contactsById.get(referenceId(row.contactId)) || []).filter(contact => {
      const name = normaliseName(row.name), fullName = normaliseName(`${text(contact.firstName)} ${text(contact.lastName)}`);
      if (contact.site || contact.siteId) if (referenceId(contact.site || contact.siteId) !== referenceId(row.site)) return false;
      return fullName === name || (name.includes('no last name') && name.replace(/\s*no last name\s*/g, '').trim() === normaliseName(contact.firstName));
    });
    const snapRecord = row?.dealerSocketSnapshot?.record || {};
    const phone = text(row.customer_phone || row.mobile || row.mobilePhone || snapRecord.customer_phone || snapRecord.customer_phone_raw) ||
      (matching.length === 1 ? matching[0].mobile || matching[0].mobilePhone : undefined);
    const email = text(row.customer_email || row.email || snapRecord.customer_email || snapRecord.customer_email_raw) ||
      (matching.length === 1 ? matching[0].email || matching[0].emailAddress : undefined);

    const dealId = `DEALERSOCKET-${referenceId(row.site)}-${referenceId(row.id)}`;
    const opId = new ObjectId(createHash('sha256').update(dealId).digest('hex').slice(0, 24));
    const siteFilter = filterBySite.get(String(dealership || '').toLowerCase());
    const skipNextgate = siteFilter?.skipDealerSocketNextgateLeads !== false;
    const skipWebsite = siteFilter?.skipDealerSocketWebsiteLeads === true;

    if (skipNextgate) {
      const nextgateMatch = findMatchingNextgateLead(row, dealership, phone, email, nextgateLeads);
      if (nextgateMatch) {
        excludedIds.push(opId);
        if (typeof nextgateMatch === 'object' && nextgateMatch._id) {
          linkedDedups.push({ row, primaryLead: nextgateMatch, dealId });
        }
        return null;
      }
    }

    if (skipWebsite && isWebsiteLeadSource(row)) {
      excludedIds.push(opId);
      return null;
    }

    const existingDoc = existingById.get(String(opId));
    const alreadyStored = Boolean(existingDoc);
    const closedOrPostDelivery = isPostDeliveryProspect(row) || isClosedStage(row.status);
    if (!alreadyStored && closedOrPostDelivery) {
      excludedIds.push(opId);
      const closedMatch = findMatchingClosedOrEmailLead(row, dealership, phone, email, { closedLeads, exceptId: opId });
      if (closedMatch?.lead?._id) {
        linkedDedups.push({ row, primaryLead: closedMatch.lead, dealId });
      }
      return null;
    }

    if (!alreadyStored || (!existingDoc.merged_into && !['sold', 'lost'].includes(existingDoc.status) && (closedOrPostDelivery || phone || email))) {
      const dedupMatch = findMatchingClosedOrEmailLead(row, dealership, phone, email, {
        closedLeads,
        inboundEmailLeads,
        exceptId: opId,
      });
      if (dedupMatch?.lead?._id) {
        excludedIds.push(opId);
        linkedDedups.push({ row, primaryLead: dedupMatch.lead, dealId });
        return null;
      }
    }

    const stage = text(row.status);
    return leadOperation({
      key: referenceId(row.id), siteId: referenceId(row.site), dealership, source: 'DealerSocket', channel: PROSPECT_CHANNEL,
      name: text(row.name), phone, email,
      vehicle: text(row.vehicle), contactId: referenceId(row.contactId), franchise: text(row.franchise),
      date: row.capturedAt, snapshotAt: new Date(row.capturedAt).toISOString(), stage,
      status: stageStatus(stage),
      sourceOwner: text(row.assignee),
    }, now);
  }).filter(Boolean);

  for (const { row, primaryLead, dealId } of linkedDedups) {
    await target.collection('leads').updateOne(
      { _id: primaryLead._id, 'source_refs.deal_id': { $ne: dealId } },
      {
        $addToSet: {
          source_refs: {
            source: 'DealerSocket',
            deal_id: dealId,
            site_id: referenceId(row.site),
            contact_id: referenceId(row.contactId),
            stage: text(row.status),
            assigned_salesperson: text(row.assignee),
            synced_at: now.toISOString(),
          },
        },
      }
    );
    await target.collection('leads').updateOne(
      { deal_id: dealId, _id: { $ne: primaryLead._id }, merged_into: { $exists: false } },
      { $set: { merged_into: String(primaryLead._id), 'sms_campaign.active': false, status: 'lost', updatedAt: now } }
    );
  }

  const { imported, byId } = await syncDealerSocketOperations(target, operations, now);
  const details = operations.flatMap(operation => {
    const row = operation.updateOne.update.$setOnInsert;
    const existing = byId.get(String(operation.updateOne.filter._id));
    return ['customer_name', 'customer_phone', 'customer_email', 'vehicle_model', 'status'].filter(field => row[field] &&
      existing?.[field] !== row[field] && !existing?.booran_edited_fields?.includes(field) &&
      (field !== 'status' || row.status === 'sold' || existing?.loss_review?.status !== 'pending')).map(field => ({
      updateOne: { filter: { ...operation.updateOne.filter, merged_into: { $exists: false }, booran_edited_fields: { $ne: field },
        ...(field === 'status' && row.status !== 'sold' ? { 'loss_review.status': { $ne: 'pending' } } : {}) },
        update: { $set: { [field]: row[field], ...(field === 'status' && row[field] === 'sold' ? { ...(!existing?.sold_at ? { sold_at: row.created_at } : {}), ...soldLeadCleanupFields(existing, { name: 'DealerSocket sync' }, now, 'Cleared automatically — DealerSocket marked Sold') } : {}) } } },
    }));
  });
  const phoneUpdates = details.filter(operation => Object.hasOwn(operation.updateOne.update.$set, 'customer_phone'));
  for (const operation of phoneUpdates) {
    const lead = byId.get(String(operation.updateOne.filter._id));
    if (!lead || lead.merged_into) continue;
    const phone = operation.updateOne.update.$set.customer_phone;
    if (phoneKey(phone) === phoneKey(lead.customer_phone)) continue;
    await updateUniqueMobile(target, lead, phone, { name: 'DealerSocket import' }, session =>
      target.collection('leads').findOneAndUpdate(operation.updateOne.filter, operation.updateOne.update, { session, returnDocument: 'after' }));
  }
  const otherDetails = details.filter(operation => !Object.hasOwn(operation.updateOne.update.$set, 'customer_phone'));
  for (let offset = 0; offset < otherDetails.length; offset += 250) {
    await target.collection('leads').bulkWrite(otherDetails.slice(offset, offset + 250), { ordered: false });
  }
  const snapshotAt = operations.map(operation => operation.updateOne.update.$set.sms_campaign.snapshot_at).sort().at(-1) ||
    scopedRows.map(row => new Date(row.capturedAt).toISOString()).sort().at(-1);
  await target.collection('leads').updateMany({
    source: 'DealerSocket', dealership_name: { $in: [...new Set(DEALERSHIPS.values())] },
    'sms_campaign.active': { $ne: false },
    _id: { $nin: [...operations.map(operation => operation.updateOne.filter._id), ...excludedIds] },
    $or: [{ 'sms_campaign.snapshot_at': { $lte: snapshotAt } }, { 'sms_campaign.snapshot_at': { $exists: false } }],
  }, { $set: { 'sms_campaign.active': false, 'sms_campaign.retired_at': now.toISOString(), 'sms_campaign.synced_at': now.toISOString() } });
  await Promise.all([...new Set(rows.map(row => DEALERSHIPS.get(franchiseKey(row))))].map(async dealership => {
    const siteOps = operations.filter(operation => operation.updateOne.update.$setOnInsert.dealership_name === dealership);
    const [stats] = await target.collection('leads').aggregate([
      { $match: { _id: { $in: siteOps.map(operation => operation.updateOne.filter._id) }, merged_into: { $exists: false } } },
      { $group: { _id: null, customers: { $sum: 1 }, missingPhone: { $sum: { $cond: [{ $in: [{ $ifNull: ['$customer_phone', ''] }, ['']] }, 1, 0] } },
        missingEmail: { $sum: { $cond: [{ $in: [{ $ifNull: ['$customer_email', ''] }, ['']] }, 1, 0] } },
        unassigned: { $sum: { $cond: [{ $in: [{ $ifNull: ['$owner_id', ''] }, ['']] }, 1, 0] } } } },
    ]).toArray();
    await target.collection('integration_sync').findOneAndUpdate({ _id: `sms_campaign:${dealership}` }, { $set: {
      dealership, kind: 'dealersocket', sourceRecords: siteOps.length,
      sourceActive: siteOps.filter(operation => operation.updateOne.update.$set.sms_campaign.active).length,
      sourceMissingOwner: siteOps.filter(operation => !operation.updateOne.update.$set.sms_campaign.assigned_salesperson).length,
      customers: stats?.customers || 0, missingPhone: stats?.missingPhone || 0, missingEmail: stats?.missingEmail || 0,
      unassigned: stats?.unassigned || 0, snapshotAt, last_success: now, error: null,
    } }, { upsert: true });
  }));
  return imported;
}

async function syncDealerSocketOperations(target, rows, now) {
  const operations = [...new Map(rows.filter(Boolean).map(operation => [String(operation.updateOne.filter._id), operation])).values()];
  const ids = operations.map(operation => operation.updateOne.filter._id);
  const [existing, users] = await Promise.all([
    target.collection('leads').find({ _id: { $in: ids } }, { batchSize: 1000, projection: {
      _id: 1, deal_id: 1, dealership_name: 1, customer_name: 1, customer_phone: 1, customer_email: 1, vehicle_model: 1,
      status: 1, sms_campaign: 1, owner_id: 1, owner_name: 1, owner_source: 1, assigned_by: 1,
      assigned_at: 1, created_at: 1, createdAt: 1, source_created_at: 1, sales_floor_received_at: 1, source: 1,
      merged_into: 1, process_revision: 1, loss_review: 1, booran_edited_fields: 1,
    } }).toArray(),
    target.collection('users').find({ active: true }, { projection: { name: 1, role: 1, site: 1, allowedSites: 1, allocation_only: 1 } }).toArray(),
  ]);
  const staff = users.filter(user => user.role !== 'super_admin' && canReceiveLeads(user));
  const byId = new Map(existing.map(lead => [String(lead._id), lead]));
  const changed = operations.filter(operation => {
    const stored = byId.get(String(operation.updateOne.filter._id));
    if (stored?.merged_into) return true;
    const incoming = operation.updateOne.update.$set.sms_campaign;
    return !stored || Object.keys(incoming).some(key => key !== 'synced_at' && (stored.sms_campaign?.[key] ?? null) !== (incoming[key] ?? null));
  });
  await upsertLeads(target, changed);
  for (const operation of operations) {
    const id = String(operation.updateOne.filter._id);
    byId.set(id, { ...(byId.get(id) || { ...operation.updateOne.update.$setOnInsert, _id: operation.updateOne.filter._id, sales_floor_received_at: now }),
      sms_campaign: operation.updateOne.update.$set.sms_campaign,
      target_status: operation.updateOne.update.$setOnInsert.status });
  }
  for (let offset = 0; offset < operations.length; offset += 8) {
    const outcomes = await Promise.allSettled(operations.slice(offset, offset + 8).map(async operation => {
      const row = operation.updateOne.update.$setOnInsert;
      const sourceOwner = sourceOwnerName(operation.updateOne.update.$set.sms_campaign.assigned_salesperson);
      const wanted = row.dealership_name === SITE ? OWNER_ALIASES.get(sourceOwner) || sourceOwner : sourceOwner;
      const candidates = staff.filter(user => {
        const name = normaliseName(user.name);
        return wanted && canAccessSite(user, row.dealership_name) &&
          (name === wanted || (!wanted.includes(' ') && name.split(' ').at(-1) === wanted));
      });
      await importAssignment(target, byId.get(String(operation.updateOne.filter._id)), candidates.length === 1 ? candidates[0] : null, now);
    }));
    const failed = outcomes.find(outcome => outcome.status === 'rejected');
    if (failed) throw failed.reason;
  }
  if (ids.length) await target.collection('leads').updateMany({ _id: { $in: ids } },
    { $set: { 'sms_campaign.synced_at': now.toISOString() } });
  return { imported: operations.length, byId };
}

async function importAssignment(db, lead, assignee, now) {
  if (!lead || lead.merged_into || lead.sms_campaign?.active === false || lead.loss_review?.status === 'pending' || lead.assigned_by ||
    inboundReleaseAt(lead) ||
    ['sold', 'lost'].includes(lead.status) || ['sold', 'lost'].includes(lead.target_status) || isClosedStage(lead.sms_campaign?.stage) ||
    (lead.owner_id && lead.owner_source !== 'dealersocket')) return;
  const ownerId = assignee ? String(assignee._id) : null;
  if ((lead.owner_id || null) === ownerId) return;
  const ownerName = assignee?.name || 'Unassigned';
  const createdVal = lead.created_at || lead.createdAt;
  const createdToday = !createdVal || dayKey(createdVal) === dayKey(now);
  const assignedAt = !ownerId ? null : createdToday ? now : (lead.assigned_at || (lead.createdAt instanceof Date ? lead.createdAt : new Date(createdVal)));
  await db.client.withSession(session => session.withTransaction(async () => {
    const held = inboundHoldQuery();
    const changed = await db.collection('leads').findOneAndUpdate({
      _id: lead._id, owner_id: lead.owner_id ?? null, assigned_by: { $exists: false },
      process_revision: lead.process_revision ?? null,
      ...(held && { $nor: [held] }),
    }, {
      $set: { owner_id: ownerId, owner_name: ownerName, owner_source: 'dealersocket', assigned_at: assignedAt,
        ...(createdToday ? { followup_days: [], next_action: null } : {}), updatedAt: now },
      $inc: { process_revision: 1 },
      $push: { diary_entries: { author: 'DealerSocket import', date: now.toISOString(),
        note: assignee ? `DealerSocket assignment imported for ${ownerName}.` : 'DealerSocket assignment needs manager allocation.' } },
    }, { returnDocument: 'after', session });
    if (changed) await transferAssignedWork(db, lead, ownerId, ownerName, session);
  }));
}

async function upsertLeads(target, operations) {
  const unique = new Map(operations.filter(Boolean).map(op => [String(op.updateOne.filter._id), op]));
  const batch = [...unique.values()];
  for (let offset = 0; offset < batch.length; offset += 250) {
    await upsertImportedLeads(target, batch.slice(offset, offset + 250));
  }
  return batch.length;
}

function isDealerSocketSyncEnabled(options = {}) {
  if (options.syncDealerSocket !== undefined) return Boolean(options.syncDealerSocket);
  if (process.env.DEALERSOCKET_SYNC_ENABLED !== undefined) {
    return process.env.DEALERSOCKET_SYNC_ENABLED === 'true';
  }
  return true;
}

async function syncSmsCampaign(target, source, now = new Date(), options = {}) {
  const pullDealerSocket = isDealerSocketSyncEnabled(options);
  const [registrations, opportunities] = await Promise.allSettled([
    syncRegistrations(source, target, now),
    pullDealerSocket ? syncOpportunities(source, target, now) : Promise.resolve(0),
  ]);
  return { registrations, opportunities };
}

function installLeadSourceSettings(router, database) {
  const settingsKey = site => `lead-source-filters:${String(site || '').trim().toLowerCase()}`;
  router.get('/crm/lead-source-settings', route(async (req, res) => {
    if (!isManager(req.user)) fail(403, 'Manager access is required.');
    const site = dealership(req.query.rooftop);
    if (!canAccessSite(req.user, site)) fail(403, 'This dealership is unavailable.');
    const row = await (await database()).collection('integration_sync').findOne({ _id: settingsKey(site) });
    res.json({
      success: true,
      data: {
        dealership: site,
        skipDealerSocketNextgateLeads: row?.skipDealerSocketNextgateLeads !== false,
        skipDealerSocketWebsiteLeads: row?.skipDealerSocketWebsiteLeads === true,
        updatedAt: row?.updatedAt || null,
        updatedByName: row?.updated_by_name || null,
      },
    });
  }));

  router.put('/crm/lead-source-settings', route(async (req, res) => {
    if (!isManager(req.user)) fail(403, 'Manager access is required.');
    const site = dealership(req.body.dealership);
    if (!canAccessSite(req.user, site)) fail(403, 'This dealership is unavailable.');
    if (typeof req.body.skipDealerSocketNextgateLeads !== 'boolean' || typeof req.body.skipDealerSocketWebsiteLeads !== 'boolean') {
      fail(400, 'Choose valid lead source filter settings.');
    }
    const now = new Date().toISOString();
    await (await database()).collection('integration_sync').findOneAndUpdate(
      { _id: settingsKey(site) },
      {
        $set: {
          kind: 'lead_source_filters',
          dealership: site,
          skipDealerSocketNextgateLeads: req.body.skipDealerSocketNextgateLeads,
          skipDealerSocketWebsiteLeads: req.body.skipDealerSocketWebsiteLeads,
          updated_by: req.user.id,
          updated_by_name: req.user.name,
          updatedAt: now,
        },
      },
      { upsert: true }
    );
    res.json({
      success: true,
      data: {
        dealership: site,
        skipDealerSocketNextgateLeads: req.body.skipDealerSocketNextgateLeads,
        skipDealerSocketWebsiteLeads: req.body.skipDealerSocketWebsiteLeads,
        updatedAt: now,
        updatedByName: req.user.name,
      },
    });
  }));
}

module.exports = {
  INTERVAL,
  syncSmsCampaign,
  resolveSmsCampaignDatabase,
  isDealerSocketSyncEnabled,
  isNextgateLeadSource,
  isWebsiteLeadSource,
  isPostDeliveryProspect,
  stageStatus,
  isClosedStage,
  findMatchingNextgateLead,
  findMatchingClosedOrEmailLead,
  installLeadSourceSettings,
};
