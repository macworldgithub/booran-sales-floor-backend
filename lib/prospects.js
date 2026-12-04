const { createHash } = require('node:crypto');
const { ObjectId } = require('mongodb');
const { normalisePhone, phoneKey, formatToPlus61 } = require('./phone');
const { phonePattern } = require('./message-history');
const { canAccessSite, isManager } = require('./roles');
const { createLead, serializeLead, string } = require('./records');
const { reference } = require('./lead-allocation');
const { route, fail } = require('./workflow-route');
const { createUniqueLead, duplicateError, withMobileLock, mergeIntoPrimary, siteMatch, canonicalLead } = require('./lead-identity');
const { leadQuery } = require('./query');
const { mergeReviewState } = require('./merge-review-state');

const identity = (site, value) => createHash('sha256').update(JSON.stringify([site.toLowerCase(), value])).digest('hex').slice(0, 24);
function businessId(site, name) {
  return name ? identity(site, name.toLowerCase().replace(/\s+/g, ' ')) : null;
}

async function resolvedMergeLead(db, review, primaryId, session) {
  if (review.status === 'open') return null;
  if (review.status !== 'merged' || !ObjectId.isValid(review.primary_id)) fail(409, 'This review is no longer open. Refresh the merge queue.');
  const lead = await canonicalLead(db.collection('leads'), { _id: new ObjectId(review.primary_id), dealership_name: siteMatch(review.dealership) }, { session });
  if (lead && String(lead._id) === primaryId && lead.dealership_name.trim().toLowerCase() === review.dealership.trim().toLowerCase()) return lead;
  fail(409, 'This review was resolved to another primary. Refresh the merge queue.');
}

async function customerMergePair(leads, primaryId, duplicateId, session) {
  if (typeof duplicateId !== 'string' || !ObjectId.isValid(duplicateId)) fail(400, 'Choose a duplicate prospect.');
  // Read the retired record first so a confirmed merge returns the latest primary.
  const duplicate = await leads.findOne({ _id: new ObjectId(duplicateId) }, { session });
  if (!duplicate) fail(404, 'Duplicate prospect not found.');
  const primary = await leads.findOne(reference(primaryId), { session });
  if (!primary) fail(404, 'Primary prospect not found.');
  if (duplicate._id.equals(primary._id) || primary.dealership_name.trim().toLowerCase() !== duplicate.dealership_name?.toLowerCase()) {
    fail(404, 'Duplicate prospect not found.');
  }
  if (primary.merged_into) fail(409, 'The selected primary has been merged into another customer. Refresh and review the records.');
  const merged = duplicate.merged_into === String(primary._id);
  if (duplicate.merged_into && !merged) fail(409, 'The secondary was merged into a different customer. Refresh and review the records.');
  return { primary, duplicate, merged };
}

function installProspects(router, database) {
  router.post('/prospects', route(async (req, res) => {
    if (!isManager(req.user) && req.user.role !== 'sales_consultant') fail(403, 'Prospect creation requires a sales account.');
    const quick = req.body.quick_walk_in === true;
    if (quick && !isManager(req.user)) fail(403, 'Only managers can log an incomplete walk-in.');
    if (quick) string(req.body.notes, 'Walk-in description', { required: true, max: 5000 });
    const lead = createLead({ ...req.body, name: quick ? (req.body.name || 'Walk-in — details pending') : req.body.name,
      source: quick ? 'Walk-in Showroom' : req.body.source,
      owner_name: quick ? 'Unassigned' : req.user.name, status: 'new_lead' }, req.user);
    if (!canAccessSite(req.user, lead.dealership_name)) fail(403, 'This dealership is unavailable.');
    const phone = string(req.body.phone ?? req.body.customer_phone, 'Mobile', { required: !quick });
    lead.customer_phone = phone ? phoneKey(phone) ? formatToPlus61(phone) : normalisePhone(phone) : '';
    lead.owner_id = quick ? null : req.user.id;
    if (quick) lead.quick_walk_in = true;
    lead.business_id = businessId(lead.dealership_name, lead.business_name);
    lead._id = lead.customer_phone ? new ObjectId(identity(lead.dealership_name, lead.customer_phone)) : new ObjectId();
    const db = await database();
    const result = await createUniqueLead(db, lead, req.user);
    if (result.duplicate) throw duplicateError(result, req.user);
    res.status(201).json({ success: true, data: serializeLead(result.lead) });
  }));

  router.get('/leads/:id/related', route(async (req, res) => {
    const db = await database(req);
    const leads = db.collection('leads');
    const lead = await leads.findOne(reference(req.params.id));
    if (!lead) fail(404, 'Customer not found.');
    const scope = { _id: { $ne: lead._id }, dealership_name: siteMatch(lead.dealership_name), merged_into: { $exists: false } };
    const [contacts, duplicates, merged] = await Promise.all([
      lead.business_id ? leads.find({ ...scope, business_id: lead.business_id }).limit(30).toArray() : [],
      isManager(req.user) && (req.query.search || lead.customer_phone) ? leads.find(req.query.search
        ? { $and: [scope, leadQuery({ search: req.query.search })] }
        : { ...scope, customer_phone: { $regex: phonePattern(lead.customer_phone) } }).limit(30).toArray() : [],
      leads.find({ dealership_name: lead.dealership_name, merged_into: String(lead._id) }).limit(30).toArray(),
    ]);
    res.json({ success: true, data: { contacts: contacts.map(serializeLead), duplicates: duplicates.map(serializeLead), merged: merged.map(serializeLead) } });
  }));

  router.get('/leads/:id/merge-status', route(async (req, res) => {
    if (!isManager(req.user)) fail(403, 'Only managers can merge prospects.');
    const db = await database(req);
    const { primary, merged } = await customerMergePair(db.collection('leads'), req.params.id, req.query.duplicateId);
    res.json({ success: true, data: merged ? serializeLead(primary) : null });
  }));

  router.post('/leads/:id/merge', route(async (req, res) => {
    if (!isManager(req.user)) fail(403, 'Only managers can merge prospects.');
    const db = await database(req);
    const leads = db.collection('leads');
    const initial = await customerMergePair(leads, req.params.id, req.body.duplicateId);
    if (initial.merged) return res.json({ success: true, data: serializeLead(initial.primary) });
    const raw = await database();
    const updated = await withMobileLock(raw, initial.primary.dealership_name, initial.primary.customer_phone, async session => {
      const { primary, duplicate, merged } = await customerMergePair(leads, String(initial.primary._id), req.body.duplicateId, session);
      if (merged) return primary;
      if ((!primary.customer_phone || !new RegExp(phonePattern(primary.customer_phone)).test(duplicate.customer_phone || '')) && req.body.confirmSameCustomer !== true) {
        fail(409, 'Review the different contact details and confirm both records are the same customer.');
      }
      return mergeIntoPrimary(raw, primary, duplicate, req.user, session);
    });
    res.json({ success: true, data: serializeLead(updated) });
  }));

  router.get('/merge-requests', route(async (req, res) => {
    if (!isManager(req.user)) fail(403, 'Merge requests require a manager account.');
    const db = await database(req);
    const { list } = require('./workflow-route');
    const result = await list(db.collection('lead_merge_requests'), req, { status: 'open' });
    const raw = await database();
    result.data = await Promise.all(result.data.map(async row => {
      const state = await mergeReviewState(db, raw, row);
      return { id: row._id, dealership: row.dealership, requestedName: row.requested_name,
        updatedAt: row.updatedAt, incoming: serializeLead(state.incoming), alreadyLinked: state.alreadyLinked,
        incomingPrimaryId: state.incomingPrimary ? String(state.incomingPrimary._id) : null,
        incomingSurvivorId: state.incomingSurvivorId, incomingIsSaved: state.incomingIsSaved, reviewVersion: state.reviewVersion,
        candidates: state.candidates.map(serializeLead) };
    }));
    res.json(result);
  }));

  router.get('/merge-requests/:id/status', route(async (req, res) => {
    if (!isManager(req.user)) fail(403, 'Only managers can merge prospects.');
    if (typeof req.query.primaryId !== 'string' || !ObjectId.isValid(req.query.primaryId)) fail(400, 'Choose the primary prospect.');
    const db = await database(req), review = await db.collection('lead_merge_requests').findOne({ _id: req.params.id });
    if (!review) fail(404, 'Merge request not found.');
    const primary = await resolvedMergeLead(db, review, req.query.primaryId);
    res.json({ success: true, data: primary ? serializeLead(primary) : null });
  }));

  router.post('/merge-requests/:id/resolve', route(async (req, res) => {
    if (!isManager(req.user)) fail(403, 'Only managers can merge prospects.');
    const { primaryId, expectedUpdatedAt, reviewVersion } = req.body;
    const keepIncoming = req.body.keepIncoming === true;
    const candidateId = keepIncoming ? req.body.candidateId : primaryId;
    if (req.body.confirmed !== true) fail(400, 'Confirm the surviving primary and transfer of missing details before merging.');
    if (typeof primaryId !== 'string' || !ObjectId.isValid(primaryId) || typeof candidateId !== 'string' || !ObjectId.isValid(candidateId) ||
      !Number.isFinite(Date.parse(expectedUpdatedAt)) || keepIncoming === true && !/^[a-f0-9]{64}$/.test(reviewVersion)) fail(400, 'Choose the primary prospect and current review.');
    const scoped = await database(req), raw = await database();
    const requests = scoped.collection('lead_merge_requests');
    const initial = await requests.findOne({ _id: req.params.id });
    if (!initial) fail(404, 'Merge request not found.');
    const updated = await withMobileLock(raw, initial.dealership, initial.phone, async session => {
      const request = await requests.findOne({ _id: initial._id }, { session });
      if (!request) fail(404, 'Merge request not found.');
      const resolved = await resolvedMergeLead(scoped, request, primaryId, session);
      if (resolved) return resolved;
      if (request.incoming?.dealership_name?.trim().toLowerCase() !== request.dealership.trim().toLowerCase()) fail(409, 'The incoming record is unavailable for this dealership.');
      const state = await mergeReviewState(scoped, raw, request, session);
      if (reviewVersion && reviewVersion !== state.reviewVersion) fail(409, 'The reviewed customer details changed. Refresh and confirm the records again.');
      const candidate = state.candidates.find(lead => String(lead._id) === candidateId);
      const samePhone = phoneKey(request.phone) && [candidate?.customer_phone, ...(candidate?.alternate_phones || [])].some(phone => phoneKey(phone) === phoneKey(request.phone));
      const sameEmail = request.email?.trim() && [candidate?.customer_email, ...(candidate?.alternate_emails || [])].some(email => email?.toLowerCase() === request.email.trim().toLowerCase());
      if (!candidate || !(samePhone || sameEmail)) fail(409, 'The existing match changed. Refresh and choose a matching customer from this review.');
      if (state.alreadyLinked && !state.incomingPrimary) fail(409, 'The incoming customer’s surviving primary is unavailable. Review its merge history before proceeding.');
      if (state.incomingPrimary && (keepIncoming || String(state.incomingPrimary._id) !== primaryId)) fail(409, 'The incoming customer is already linked. Refresh and select its current primary to clear this review.');
      if (keepIncoming && state.incomingSurvivorId !== primaryId) fail(409, 'The incoming record changed. Refresh and confirm the records again.');
      const saveIncoming = keepIncoming && !state.incomingIsSaved;
      if (saveIncoming) {
        const existing = await raw.collection('leads').findOne({ _id: new ObjectId(primaryId) }, { session, projection: { _id: 1 } });
        const alias = await raw.collection('lead_source_links').findOne({ _id: primaryId }, { session });
        if (existing || alias) fail(409, 'The incoming record already exists or is linked. Refresh and review the records.');
      }
      const claimed = await raw.collection('lead_merge_requests').findOneAndUpdate({ _id: request._id, status: 'open',
        updatedAt: new Date(expectedUpdatedAt) }, { $set: { status: 'merged', primary_id: primaryId,
        reviewed_by: req.user.id, reviewed_at: new Date() } }, { session, returnDocument: 'after' });
      if (!claimed) fail(409, 'The merge request changed. Refresh and review it again.');
      let primary = candidate;
      let secondary = { ...state.incoming };
      let retire = state.incomingIsSaved;
      // This snapshot predates the completed merge. Its old approval/follow-up
      // state must not resurrect workflows already resolved on the survivor.
      if (state.alreadyLinked) for (const field of ['loss_review', 'next_action_review', 'consent_review', 'next_action']) delete secondary[field];
      if (keepIncoming) {
        primary = state.incoming;
        if (saveIncoming) {
          const now = new Date();
          primary = { ...primary, _id: new ObjectId(primaryId), dealership_name: candidate.dealership_name,
            sales_floor_received_at: primary.sales_floor_received_at || now, updatedAt: now };
          await raw.collection('leads').insertOne(primary, { session });
        }
        secondary = candidate;
        retire = true;
      }
      const result = await mergeIntoPrimary(raw, primary, secondary, req.user, session, {
        retire, preserveExistingSources: true, reviewSelection: keepIncoming ? 'incoming' : 'existing',
      });
      const audit = result.diary_entries.at(-1).merge_audit;
      await raw.collection('lead_merge_requests').updateOne({ _id: request._id }, { $set: { transfer_summary: audit } }, { session });
      await raw.collection('lead_email_receipts').updateMany({ merge_request_id: request._id }, { $set: { status: 'imported', lead_id: primaryId } }, { session });
      await raw.collection('integration_sync').updateMany({ kind: 'connex_record', dealership: siteMatch(request.dealership), merge_request_id: request._id },
        { $set: { lead_id: primaryId, outcome: 'updated' } }, { session });
      return result;
    }, initial.email);
    res.json({ success: true, data: serializeLead(updated) });
  }));
}

module.exports = { installProspects, businessId };
