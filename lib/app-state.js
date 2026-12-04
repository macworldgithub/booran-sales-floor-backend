const STATE_COLLECTIONS = ['users', 'sessions', 'login_attempts', 'appointments'];

async function ensureQueryIndexes(db, definitions) {
  const outcomes = await Promise.allSettled(Object.entries(definitions).map(async ([name, keys]) => {
    const collection = db.collection(name);
    let existing;
    try { existing = await collection.indexes(); }
    catch (error) { if (error.code !== 26) throw error; existing = []; }
    const pending = keys.filter(key => !existing.some(index => JSON.stringify(index.key) === JSON.stringify(key)));
    if (pending.length) await collection.createIndexes(pending.map(key => ({
      key, name: Object.entries(key).map(([field, direction]) => `${field}_${direction}`).join('_'),
    })));
  }));
  const failed = outcomes.find(outcome => outcome.status === 'rejected');
  if (failed) throw failed.reason;
}

async function initialiseAppState(db) {
  db = require('./lead-state').withLeadState(db);
  await db.collection('users').createIndex({ email: 1 }, { unique: true });
  await db.collection('sessions').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await db.collection('login_attempts').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await db.collection('appointments').createIndex({ when: 1, _id: 1 });
  await db.collection('appointments').createIndex({ dealership: 1, when: 1, _id: 1 });
  await db.collection('leads').createIndex({ dealership_name: 1, source: 1, created_at: -1, _id: 1 });
  await db.collection('leads').createIndex({ owner_id: 1, created_at: -1, _id: 1 });
  await db.collection('message_media').createIndex({ status: 1, processing_started_at: 1 });
  await db.collection('partner_appraisal_photo_chunks').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await db.collection('leads').createIndex({ dealership_name: 1, 'loss_review.status': 1 });
  await db.collection('leads').createIndex({ owner_id: 1, last_activity_at: 1 });
  await db.collection('sales_tasks').createIndex({ assignee_id: 1, status: 1, due_at: 1 });
  await db.collection('deals').createIndex({ stock_key: 1 }, {
    unique: true, partialFilterExpression: { stock_key: { $exists: true }, status: { $in: ['registered', 'completed'] } },
  });
  await db.collection('deliveries').createIndex({ deal_id: 1 }, { unique: true });
  await db.collection('push_devices').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await db.collection('sales_alerts').createIndex({ dealership: 1, createdAt: -1, _id: 1 });
  await db.collection('sales_alerts').createIndex({ owner_id: 1, kind: 1, createdAt: -1 });
  await ensureQueryIndexes(db, {
    dp_inventory_snapshots: [{ dealership: 1, date: -1 }],
    dp_settings: [{ dealership: 1 }],
    dp_sales_events: [{ dealership: 1, date: -1 }, { dealership: 1, externalId: 1 }],
    dp_service_entries: [{ dealership: 1, date: -1 }, { dealership: 1, department: 1, date: 1 }],
    businesses: [{ dealership: 1, name: 1 }],
    vehicle_quotes: [{ dealership: 1, lead_id: 1, createdAt: -1 }, { dealership: 1, stock_id: 1, createdAt: -1 }],
    customer_businesses: [{ dealership: 1, lead_id: 1 }, { dealership: 1, business_id: 1 }],
    leads: [{ status: 1, created_at: -1, _id: 1 }, { created_at: -1, _id: 1 }, { deal_id: 1 }, { source_created_at: 1 },
      { last_activity_at: 1 }, { createdAt: 1 }, { assigned_at: 1 }, { 'loss_review.status': 1 }, { 'loss_review.reviewed_at': 1 }, { sold_at: 1 }, { 'stage_history.at': 1 },
      { status: 1, 'next_action.status': 1, 'next_action.due_at': 1 },
      { dealership_name: 1, status: 1, owner_id: 1 },
      { dealership_name: 1, last_activity_at: 1 }, { dealership_name: 1, assigned_at: 1 },
      { dealership_name: 1, created_at: -1 }, { dealership_name: 1, createdAt: 1 },
      { dealership_name: 1, 'next_action_review.status': 1 }, { dealership_name: 1, 'consent_review.status': 1 },
      { dealership_name: 1, customer_email: 1 }, { dealership_name: 1, 'diary_entries.date': 1 }, { dealership_name: 1, 'next_action.recorded_at': 1 }, { dealership_name: 1, 'activity_events.date': 1 },
      { dealership_name: 1, 'engagement_assessment.linkedVehicles': 1 }, { owner_id: 1, 'engagement_assessment.linkedVehicles': 1 }],
    sales_tasks: [{ status: 1, due_at: 1 }, { status: 1, createdAt: -1, _id: 1 }, { lead_id: 1, status: 1 }, { dealership: 1, completed_at: 1 }, { dealership: 1, 'completion_events.date': 1 }],
    deals: [{ lead_id: 1, createdAt: -1, _id: 1 }, { status: 1, completed_at: 1, owner_id: 1 }],
    appraisals: [{ lead_id: 1, createdAt: -1, _id: 1 }, { dealership: 1, workflow_status: 1, createdAt: -1, _id: 1 }, { trade_review_due_at: 1, _id: 1 },
      { valuation_sweep_at: 1, _id: 1 }],
    appraisal_partners: [{ dealership: 1, kind: 1, createdAt: -1, _id: 1 }],
    iappraise_archive: [{ dealership: 1, kind: 1, createdAt: -1, _id: 1 }],
    deliveries: [
      { lead_id: 1, createdAt: -1, _id: 1 },
      { createdAt: -1, _id: 1 },
      { deal_id: 1 },
      { stock_number: 1 },
      { dealership: 1, status: 1, delivery_date: 1 },
      { dealership: 1, createdAt: -1, _id: 1 },
      { ro_number: 1 },
      { record_type: 1, dealership: 1 },
    ],
    appointments: [{ leadId: 1, dealership: 1 }, { createdAt: 1 }, { status: 1, when: 1 }],
    customer_messages: [{ lead_id: 1, created_at: -1, _id: 1 }, { dealership_name: 1, phone: 1, created_at: -1 }, { dealership_name: 1, created_at: -1 },
      { dealership_name: 1, direction: 1, created_at: -1, _id: 1 }, { provider_message_id: 1 }, { direction: 1, created_at: 1, _id: 1 }],
    message_media: [{ lead_id: 1, status: 1, created_at: -1, _id: 1 }, { share_token: 1 }, { dealership_name: 1, created_at: -1 }],
    sales_alerts: [{ lead_id: 1 }],
    media_events: [{media_id:1,created_at:1}],
    crm_report_snapshots: [{user_id:1,computedAt:-1}],
    lead_merge_requests: [{ dealership: 1, status: 1, createdAt: -1, _id: 1 }],
    lead_source_links: [{ lead_id: 1 }],
    lead_email_receipts: [{ dealership: 1, received_at: -1 }, { address: 1, status: 1 }],
    integration_sync: [{ kind: 1, dealership: 1, status: 1, available_at: 1 }, { kind: 1, dealership: 1, last_read_at: 1 }, { kind: 1, dealership: 1, lead_id: 1 },
      { kind: 1, dealership: 1, 'snapshot.createdAt': -1, recordId: 1 }],
  });
}

async function initialiseInventoryIndexes(db) {
  await ensureQueryIndexes(db, {
    vehicles: [{ daysInStock: -1, _id: 1 }, { status: 1, daysInStock: -1, _id: 1 },
      { category: 1, daysInStock: -1, _id: 1 }, { agingBucket: 1, daysInStock: -1, _id: 1 }],
    actionitems: [{ status: 1, createdAt: -1, _id: 1 }, { createdAt: -1, _id: 1 }],
    feedlogs: [{ createdAt: -1, _id: 1 }],
  });
}

module.exports = { STATE_COLLECTIONS, initialiseAppState, initialiseInventoryIndexes };
