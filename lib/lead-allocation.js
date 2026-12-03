const { randomBytes } = require('node:crypto');
const { ObjectId } = require('mongodb');
const { isManager, canAccessSite, canReceiveLeads } = require('./roles');
const { serializeLead } = require('./records');

const reference = (id) => ObjectId.isValid(id) ? { _id: new ObjectId(id) } : { deal_id: id };
const assignmentAlertKind = 'lead_assignment';
const activeAssignmentAlerts = userId => ({ kind: assignmentAlertKind, owner_id: userId, superseded_at: { $exists: false } });

async function transferAssignmentAlerts(db, lead, ownerId, session, assignment) {
  const dealership = lead.dealership_name, lead_id = String(lead._id);
  const alerts = db.collection('sales_alerts');
  await alerts.updateMany({ dealership, lead_id, kind: { $ne: assignmentAlertKind } }, { $set: { owner_id: ownerId } }, { session });
  const createdAt = (assignment?.at || new Date()).toISOString();
  await alerts.updateMany({ dealership, lead_id, kind: assignmentAlertKind, owner_id: { $ne: ownerId }, superseded_at: { $exists: false } },
    { $set: { superseded_at: createdAt } }, { session });
  if (assignment && ownerId && String(assignment.previousOwnerId || '') !== ownerId) {
    await alerts.insertOne({ _id: randomBytes(32).toString('hex'), kind: assignmentAlertKind, dealership, lead_id,
      owner_id: ownerId, title: lead.status === 'new_lead' ? 'New lead assigned' : 'Opportunity assigned',
      customer: lead.customer_name || 'Customer', assigned_by_name: assignment.actor.name, createdAt }, { session });
  }
}

async function transferAssignedWork(db, lead, ownerId, ownerName, session, assignment) {
  const linked = { dealership: lead.dealership_name, lead_id: String(lead._id) };
  for (const name of ['deals', 'appraisals', 'deliveries', 'trade_in_opportunities', 'service_bookings', 'vehicle_quotes']) {
    await db.collection(name).updateMany(linked, { $set: { owner_id: ownerId } }, { session });
  }
  await transferAssignmentAlerts(db, lead, ownerId, session, assignment);
  await db.collection('sales_tasks').updateMany({ ...linked, status: { $in: ['open', 'awaiting_approval'] } },
    { $set: { assignee_id: ownerId, assignee_name: ownerName } }, { session });
  await db.collection('appointments').updateMany(
    { dealership: lead.dealership_name, leadId: { $in: [String(lead._id), lead.deal_id].filter(Boolean) } },
    { $set: { consultant_id: ownerId, consultantName: ownerName } }, { session },
  );
}

function installAllocation(router, database) {
  const route = (handler) => async (req, res) => {
    if (!isManager(req.user)) return res.status(403).json({ success: false, error: 'Lead allocation requires a manager account.' });
    try {
      const db = await database(req);
      const lead = await db.collection('leads').findOne({ ...reference(req.params.id), merged_into: { $exists: false } });
      if (!lead) return res.status(404).json({ success: false, error: 'Lead not found.' });
      await handler(req, res, db, lead, await database());
    } catch (error) {
      console.error('Lead allocation failed:', error.message);
      res.status(500).json({ success: false, error: 'Unable to complete the allocation request.' });
    }
  };
  const eligible = (user, lead) => canReceiveLeads(user) && canAccessSite(user, lead.dealership_name);

  router.get('/leads/:id/assignees', route(async (req, res, db, lead, rawDb) => {
    const active = await rawDb.collection('users').find({ active: true }).sort({ name: 1, _id: 1 }).toArray();
    res.json({ success: true, data: active.filter(user => eligible(user, lead))
      .map(user => ({ id: String(user._id), name: user.name, email: user.email })) });
  }));

  router.patch('/leads/:id/assignment', route(async (req, res, db, lead, rawDb) => {
    const { assigneeId, expectedOwnerId } = req.body;
    if ((assigneeId !== null && (typeof assigneeId !== 'string' || !ObjectId.isValid(assigneeId))) ||
      (expectedOwnerId !== null && (typeof expectedOwnerId !== 'string' || !ObjectId.isValid(expectedOwnerId)))) {
      return res.status(400).json({ success: false, error: 'Choose an assignee and include the current assignment.' });
    }
    const assignee = assigneeId && await rawDb.collection('users').findOne({ _id: new ObjectId(assigneeId), active: true });
    if (assigneeId && !eligible(assignee, lead)) {
      return res.status(403).json({ success: false, error: 'The selected account does not have access to this dealership.' });
    }
    const nextId = assignee ? String(assignee._id) : null;
    const ownerName = assignee?.name || 'Unassigned';
    const now = new Date();
    const updated = await rawDb.client.withSession(session => session.withTransaction(async () => {
      const result = await db.collection('leads').findOneAndUpdate(
        { _id: lead._id, dealership_name: lead.dealership_name, owner_id: expectedOwnerId, merged_into: { $exists: false }, process_revision: lead.process_revision ?? null },
        {
          $set: { owner_id: nextId, owner_name: ownerName, assigned_at: now, assigned_by: req.user.id, updatedAt: now, last_activity_at: now.toISOString(), last_activity_by: req.user.id },
          $inc: { process_revision: 1 },
          $push: { diary_entries: { kind: 'assignment', author_id: req.user.id, author: req.user.name,
            assignee_id: nextId, assignee_name: ownerName, date: now.toISOString(), note: nextId ? `Assigned to ${ownerName}.` : 'Returned to the unassigned queue.' } },
        },
        { returnDocument: 'after', session },
      );
      if (!result) return null;
      await transferAssignedWork(db, lead, nextId, ownerName, session, { actor: req.user, at: now, previousOwnerId: expectedOwnerId });
      return result;
    }));
    if (!updated) return res.status(409).json({ success: false, error: 'The lead assignment changed. Reload it and try again.' });
    res.json({ success: true, data: serializeLead(updated) });
  }));
}

module.exports = { installAllocation, reference, transferAssignedWork, transferAssignmentAlerts, assignmentAlertKind, activeAssignmentAlerts };
