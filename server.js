const express = require('express');
const cors = require('cors');
const { MongoClient, ObjectId } = require('mongodb');
const { text, escapeRegex, pageQuery, leadQuery, vehicleQuery, actionQuery, isAllLocations } = require('./lib/query');
const { scopedDatabase } = require('./lib/access');
const { withLeadState } = require('./lib/lead-state');
const { installAuth } = require('./lib/auth');
const { installStaffAdmin } = require('./lib/staff-admin');
const { invalid, dealership, serializeLead, LEAD_PROJECTION, createLead, leadUpdate, actionUpdate, appointmentInput, dateBoundary } = require('./lib/records');
const { releaseHold, visibleVehicle, visibleAction } = require('./lib/vehicle-holds');
const { installPublicMedia, installCustomerMessages } = require('./lib/customer-messages');
const mobileMessage = require('./lib/mobilemessage');
const { createMediaStorage } = require('./lib/mongo-media-storage');
const { nexgateService, installNexgate, HOUR } = require('./lib/nexgate-sync');
const { syncSmsCampaign, resolveSmsCampaignDatabase, INTERVAL: SMS_CAMPAIGN_INTERVAL, installLeadSourceSettings } = require('./lib/sms-campaign-sync');
const { installAllocation } = require('./lib/lead-allocation');
const { isManager, canViewCost, canAccessSite, allocationOnly } = require('./lib/roles');
const { createUniqueLead, duplicateError, updateUniqueMobile, canonicalLead } = require('./lib/lead-identity');
const { phoneKey } = require('./lib/phone');
const { installInboundEmailWebhook, pollLeadEmail, mailboxes } = require('./lib/inbound-lead-email');
const { processVideoJobs } = require('./lib/video-jobs');
const { installExternalWebhook, installExternalLeads } = require('./lib/external-leads');
const { installLeadProcess } = require('./lib/lead-process');
const { installLostLeadSms } = require('./lib/lost-lead-sms');
const { installDailyOversight } = require('./lib/daily-oversight');
const { installDailyTraffic } = require('./lib/daily-traffic');
const { installPulse, calendarDay } = require('./lib/pulse');
const { installCrmReport } = require('./lib/crm-report');
const { installSalesWorkflows } = require('./lib/sales-workflows');
const { installDealerSocketDms } = require('./lib/dealersocket-dms');
const { installAppraisalCentre } = require('./lib/appraisal-centre');
const { installAppraisalFormWebhook } = require('./lib/appraisal-form-webhook');
const { createTradeInService, installTradeInManagement, installPublicTradeIn } = require('./lib/trade-in-opportunities');
const { createTradeEvidenceService } = require('./lib/trade-evidence');
const { createValuationService, installPublicValuations } = require('./lib/trade-valuations');
const { installSitePresence } = require('./lib/site-presence');
const { installProspects, businessId } = require('./lib/prospects');
const { installCustomerProfile } = require('./lib/customer-profile');
const { installLeadAlerts, recordAlert, checkAgedLeads } = require('./lib/lead-alerts');
const { upcomingAppointments } = require('./lib/prospect-preview');
const { installSmsNotifications } = require('./lib/sms-notifications');
const { createInventoryInsightsService, decorateVehicleEngagement } = require('./lib/inventory-insights');
const { pollInbound } = require('./lib/inbound-messages');
const { ConnexService } = require('./lib/connex-service');
const { installConnex } = require('./lib/connex-routes');
const { installConnexNotifications, processConnexNotifications } = require('./lib/connex-notifications');
const { allocationOnlyName } = require('./lib/allocation-only');
const { UPLOAD_PATH: virtualyardCsvPath, installVirtualyardCsvImport } = require('./lib/virtualyard-csv-import');


require('dotenv').config();
if (require.main === module && !process.env.VERCEL) require('./lib/nexgate-client').loadLocalNexgateEnvironment();

// Reuse a connected pool and its in-flight promise across serverless requests.
const connections = new Map();
const clients = new Set();
let dashboardNamespace = 0;
async function database(envKey, lane = 'application') {
  const key = `${envKey}:${lane}`;
  if (!connections.has(key)) {
    const uri = process.env[envKey];
    if (!uri) throw new Error(`${envKey} is not configured`);
    const reportPool = lane === 'dashboard' || lane === 'dashboard-personal' || lane === 'dashboard-live';
    const authPool = lane === 'auth';
    const client = new MongoClient(uri, {
      maxPoolSize: authPool ? 24 : reportPool ? 32 : lane === 'connex' ? 4 : ['imports', 'insights'].includes(lane) ? 2 : process.env.VERCEL ? 5 : 20,
      ...(authPool && !process.env.VERCEL ? { minPoolSize: 4, maxConnecting: 8 } : {}),
      maxIdleTimeMS: 60000, waitQueueTimeoutMS: reportPool ? 12000 : authPool ? 8000 : 5000,
      serverSelectionTimeoutMS: 5000, connectTimeoutMS: 10000,
      compressors: ['zlib'], zlibCompressionLevel: 3,
    });
    clients.add(client);
    const pending = client.connect().then(() => envKey === 'MONGODB_URI_FLWUP' ? withLeadState(client.db()) : client.db()).catch(async (error) => {
      connections.delete(key);
      clients.delete(client);
      await client.close().catch(() => {});
      throw error;
    });
    connections.set(key, pending);
  }
  return connections.get(key);
}

function createApp({ database: resolveDatabase = database, sms = mobileMessage, storage: providedStorage, nexgate, connex, quotePdf, dealerSocketDms } = {}) {
const app = express();
app.locals.dashboardNamespace = ++dashboardNamespace;
app.use((req,res,next)=>{
  res.on('finish',()=>{if(res.statusCode<300 && !['GET','HEAD','OPTIONS'].includes(req.method) && !/^\/(?:api\/)?auth(?:\/|$)/.test(req.path)){require('./lib/crm-report').caches.invalidate();require('./lib/daily-traffic').trafficCache.invalidate();require('./lib/dp/report').cache.invalidate();}});
  next();
});
const inventoryInsights = createInventoryInsightsService(resolveDatabase);
app.locals.inventoryInsights = inventoryInsights;
if (require.main === module && !process.env.VERCEL) app.use((req, res, next) => {
  res.on('finish', () => {
    if (res.statusCode < 300 && ['POST', 'PATCH', 'DELETE'].includes(req.method) && /^\/(?:api\/)?(?:leads(?:\/|$)|appointments|inventory\/|integrations\/nexgate|media\/[^/]+\/events)/.test(req.path)) inventoryInsights.schedule();
  }); next();
});
if (process.env.TRUST_LOOPBACK_PROXY === 'true') app.set('trust proxy', 'loopback');
const storage = providedStorage || createMediaStorage(() => resolveDatabase('MONGODB_URI_FLWUP'));
const nextgate = nexgate || nexgateService(() => resolveDatabase('MONGODB_URI_FLWUP'));
app.locals.nextgate = nextgate;
// Keep durable source progress independent of busy dashboard/import request pools.
app.locals.connex = connex || new ConnexService(() => resolveDatabase('MONGODB_URI_FLWUP', 'connex'));

// CORS setup for production (Vercel & Custom Domains)
app.use(
  cors({
    origin: (origin, callback) => {
      const allowed = (process.env.ALLOWED_ORIGINS || '').split(',').map((value) => value.trim()).filter(Boolean);
      callback(null, !origin || allowed.includes(origin) || (!process.env.VERCEL && /^http:\/\/localhost:\d+$/.test(origin)));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
  })
);

app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  res.set('X-Content-Type-Options', 'nosniff');
  next();
});
const usualJson = express.json({ limit: '100kb' });
const quoteJson = express.json({ limit: '2300kb' });
const partnerPhotoUpload = req => req.method === 'PUT' && /^\/(?:api\/)?webhooks\/appraisals\/[^/]+\/photos\/[^/]+\/?$/i.test(req.path);
const tradeDictation = req => req.method === 'PUT' && /^\/(?:api\/)?leads\/[^/]+\/appraisals\/dictation\/?$/i.test(req.path);
app.use((req, res, next) => partnerPhotoUpload(req) || tradeDictation(req) ? next()
  : (req.method === 'POST' && /^\/(?:api\/)?inventory\/vehicles\/[a-f0-9]{24}\/quotes\/?$/i.test(req.path) ? quoteJson : usualJson)(req, res, next));
app.use((req, res, next) => {
  if (['POST', 'PATCH', 'PUT'].includes(req.method)) {
    if (req.method === 'POST' && req.is('text/csv') && [virtualyardCsvPath, `/api${virtualyardCsvPath}`].includes(req.path)) return next();
    if (req.method === 'PUT' && /^\/(api\/)?leads\/[^/]+\/media\/[^/]+\/content$/.test(req.path)) return next();
    if (req.method === 'PUT' && /^\/(api\/)?public\/trade-ins\/[^/]+\/photos\/[^/]+\/content$/.test(req.path)) return next();
    if (req.method === 'PUT' && /^\/(api\/)?deliveries\/[^/]+\/accessories\/[^/]+\/proof$/.test(req.path)) return next();
    if (partnerPhotoUpload(req) || tradeDictation(req)) return next();
    if (req.body === undefined && !req.headers['content-length'] && !req.headers['transfer-encoding']) req.body = {};
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) return res.status(400).json({ success: false, error: 'The request body must be a JSON object.' });
  }
  next();
});
app.use((req, res, next) => {
  const origin = req.headers.origin;
  const allowed = (process.env.ALLOWED_ORIGINS || '').split(',').map((value) => value.trim());
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && origin && !allowed.includes(origin) && !(!process.env.VERCEL && /^http:\/\/localhost:\d+$/.test(origin))) return res.status(403).json({ success: false, error: 'Request origin is not allowed.' });
  next();
});

const getFlwupDb = async (req) => { const db = await resolveDatabase('MONGODB_URI_FLWUP'); return req ? scopedDatabase(db, req.user, req.query.rooftop) : db; };
const getBooranDb = async (req) => { const db = await resolveDatabase('MONGODB_URI_BOORAN'); return req ? scopedDatabase(db, req.user, req.query.rooftop) : db; };
const getAuthDb = () => resolveDatabase('MONGODB_URI_FLWUP', 'auth');
app.locals.warmAuthentication = () => getAuthDb().then(db => db.command({ ping: 1 }));
const reportingDb = (envKey, lane = 'dashboard') => async req => {
  const db = await resolveDatabase(envKey, lane);
  return req ? scopedDatabase(db, req.user, req.query.rooftop) : db;
};
const liveReportingCrm = reportingDb('MONGODB_URI_FLWUP', 'dashboard-live');
const liveReportingInventory = reportingDb('MONGODB_URI_BOORAN', 'dashboard-live');
const getWarrantyDb = async () => {
  if (process.env.MONGODB_URI_WARRANTY) return resolveDatabase('MONGODB_URI_WARRANTY');
  const flwup = await resolveDatabase('MONGODB_URI_FLWUP');
  return flwup.client ? flwup.client.db('booran_warranty') : flwup;
};
app.locals.warmDashboards = require('./lib/dashboard-warmer').createDashboardWarmer({
  database: getFlwupDb, inventory: getBooranDb, warranty: getWarrantyDb,
  reporting: reportingDb('MONGODB_URI_FLWUP'), reportingInventory: reportingDb('MONGODB_URI_BOORAN'),
  personalReporting: reportingDb('MONGODB_URI_FLWUP', 'dashboard-personal'),
  dashboardNamespace: app.locals.dashboardNamespace,
});
const stockDeals = async (req, key) => {
  if (req.user.role === 'contractor' || Array.isArray(key) && !key.length) return [];
  // Stock availability is dealership-wide, even when the associated customer
  // and deal details are restricted to the consultant who owns them.
  const user = req.user.role === 'sales_consultant' ? { ...req.user, role: 'manager' } : req.user;
  const db = scopedDatabase(await getFlwupDb(), user, req.query.rooftop);
  return db.collection('deals').find({
    stock_key: Array.isArray(key) ? { $in: key } : key ?? { $exists: true }, status: { $in: ['registered', 'completed'] },
  }, { projection: { _id: 0, stock_key: 1, status: 1 } }).toArray();
};

// Router for all API routes (mounted at both /api and / for seamless Vercel compatibility)
const router = express.Router();
router.use((req, res, next) => {
  for (const key of Object.keys(req.query)) {
    if (typeof req.query[key] !== 'string') return res.status(400).json({ success: false, error: 'Query parameters must be single text values.' });
    req.query[key] = text(req.query[key]);
  }
  next();
});

// Root check
router.get('/', (req, res) => {
  res.json({
    name: 'Booran Motors Sales Floor API',
    status: 'online',
    version: '1.0.0',
    documentation: '/api/health',
  });
});

// Health Check
router.get('/health', async (req, res) => {
  const [flwupConnected, booranConnected] = await Promise.all([
    getFlwupDb().then((db) => db.command({ ping: 1 }, { maxTimeMS: 3000 })).then(() => true, () => false),
    getBooranDb().then((db) => db.command({ ping: 1 }, { maxTimeMS: 3000 })).then(() => true, () => false),
  ]);
  res.status(flwupConnected && booranConnected ? 200 : 503).json({
    status: flwupConnected && booranConnected ? 'ok' : 'degraded',
    timestamp: new Date().toISOString(),
    databases: {
      flwup_crm: flwupConnected ? 'connected' : 'error',
      booran_inventory_tracker: booranConnected ? 'connected' : 'error',
    },
  });
});

// ─── AUTH ENDPOINTS ──────────────────────────────────────────────────────────

installPublicMedia(router, () => resolveDatabase('MONGODB_URI_FLWUP'), storage);
installPublicTradeIn(router, () => resolveDatabase('MONGODB_URI_FLWUP'), storage);
installAppraisalFormWebhook(router, getFlwupDb);
installPublicValuations(router, getFlwupDb, storage);
const sweepLeadAlerts = async () => checkAgedLeads(await getFlwupDb());
installNexgate(router, nextgate, sweepLeadAlerts);
installExternalWebhook(router, getFlwupDb);
installInboundEmailWebhook(router, getFlwupDb);
installAuth(router, getAuthDb);
installStaffAdmin(router, getFlwupDb, getBooranDb);
require('./lib/department-deliveries').installDepartmentDeliveries(router, getFlwupDb);
installAllocation(router, getFlwupDb);
installConnex(router, getFlwupDb, app.locals.connex);
installConnexNotifications(router, getFlwupDb, { sms });
installProspects(router, getFlwupDb);
installCustomerProfile(router, getFlwupDb, getBooranDb);
require('./lib/virtualyard-source').installVirtualyardSource(router, getFlwupDb);
installVirtualyardCsvImport(router, getFlwupDb);
installPulse(router, getFlwupDb);
require('./lib/dp/routes').installDpDashboard(router, getFlwupDb, getBooranDb, getWarrantyDb,
  { crm: liveReportingCrm, inventory: liveReportingInventory });
installCrmReport(router, getFlwupDb, liveReportingCrm);
installLeadProcess(router, getFlwupDb, sms);
installLostLeadSms(router, getFlwupDb, sms);
installLeadSourceSettings(router, getFlwupDb);
require('./lib/crm-updates').installCrmUpdates(router, getFlwupDb);
require('./lib/video-library').installVideoLibrary(router, getFlwupDb);
installDailyOversight(router, getFlwupDb);
installDailyTraffic(router, liveReportingCrm);
require('./lib/dashboard-warmer').installPreparedDashboards(router);
installExternalLeads(router, getFlwupDb);
installSalesWorkflows(router, getFlwupDb, getBooranDb, storage);
installDealerSocketDms(router, getFlwupDb, dealerSocketDms);
require('./lib/vehicle-quotes').installVehicleQuotes(router, getFlwupDb, getBooranDb, stockDeals, quotePdf);
installAppraisalCentre(router, getFlwupDb);
app.locals.tradeIns = createTradeInService(getFlwupDb, { sms });
app.locals.tradeEvidence = createTradeEvidenceService(getFlwupDb, storage);
app.locals.tradeValuations = createValuationService(getFlwupDb, { sms });
installTradeInManagement(router, getFlwupDb, app.locals.tradeIns);
installSitePresence(router, getFlwupDb, storage);
installLeadAlerts(router, getFlwupDb);
const onSmsReply = async (lead, id, message) => recordAlert(await getFlwupDb(), lead, id, message);
installCustomerMessages(router, getFlwupDb, sms, storage, onSmsReply);
installSmsNotifications(router, getFlwupDb, sms);
let checkingSmsReplies = false;
app.locals.checkSmsReplies = async () => {
  if (checkingSmsReplies) return { busy: true };
  checkingSmsReplies = true;
  try { const result = await pollInbound({ db: await getFlwupDb(), sms, onInbound: onSmsReply }); if (result.imported) inventoryInsights.schedule(); return result; }
  finally { checkingSmsReplies = false; }
};

router.get('/messaging/status', require('./lib/workflow-route').route(async (req, res) => {
  if (!isManager(req.user) || !canAccessSite(req.user, req.query.dealership)) return res.status(403).json({ success: false, error: 'Messaging checks require manager access to this dealership.' });
  res.json({ success: true, data: await sms.accountStatus(req.query.dealership) });
}));
router.get('/integrations/lead-status', require('./lib/workflow-route').route(async (req, res) => {
  if (!isManager(req.user)) return res.status(403).json({ success: false, error: 'Integration status requires a manager account.' });
  const db = await getFlwupDb(req);
  const fields = ['kind', 'dealership', 'address', 'sourceRecords', 'sourceActive', 'sourceMissingOwner', 'customers', 'missingPhone', 'missingEmail', 'last_success', 'snapshotAt', 'status', 'testDrives', 'error'];
  const states = (await db.collection('integration_sync').find({ kind: { $in: ['dealersocket', 'inbound_email', 'virtualyard'] } },
    { projection: Object.fromEntries(fields.map(field => [field, 1])) }).toArray())
    .map(row => Object.fromEntries(fields.filter(field => row[field] !== undefined).map(field => [field, row[field]])));
  const email = canAccessSite(req.user, 'South Morang Hyundai') ? await Promise.all(mailboxes().map(async inbox => {
    const receipts = db.collection('lead_email_receipts');
    const [imported, pendingMerges, needsReview] = await Promise.all(['imported', 'merge_review', 'needs_review'].map(status =>
      receipts.countDocuments({ address: inbox.address, status })));
    return { address: inbox.address, category: inbox.category, configured: Boolean(inbox.pass), imported, pendingMerges, needsReview };
  })) : [];
  res.json({ success: true, data: { states, email } });
}));

router.get('/leads', async (req, res) => {
  try {
    const db = await getFlwupDb(req);
    const { page, limit, skip, sort: sortOptions } = pageQuery(req.query, 'leads', 'created_at');

    const query = leadQuery(req.query);

    const leadPage = db.collection('leads').find(query, { projection: LEAD_PROJECTION }).sort(sortOptions).skip(skip).limit(limit).toArray();
    const [leads, total, appointments] = await Promise.all([
      leadPage,
      db.collection('leads').countDocuments(query),
      req.query.notesPreview === 'true' ? leadPage.then(rows => upcomingAppointments(db, rows)) : null,
    ]);

    const formattedLeads = leads.map(lead => {
      const formatted = serializeLead(lead);
      const appointment = appointments?.get(String(lead._id));
      return appointment ? { ...formatted, next_appointment: appointment } : formatted;
    });

    res.json({
      success: true,
      data: formattedLeads,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    console.error('Error fetching leads:', err);
    res.status([400, 403, 404, 409].includes(err.status) ? err.status : 500).json({ success: false, error: [400, 403, 404, 409].includes(err.status) ? err.message : 'The request could not be completed. Please retry.', ...(err.status === 409 && err.details ? err.details : {}) });
  }
});

router.get('/leads/:id', async (req, res) => {
  try {
    const db = await getFlwupDb(req);
    const { id } = req.params;
    let query;
    try {
      query = { _id: new ObjectId(id) };
    } catch {
      query = { deal_id: id };
    }

    const lead = await canonicalLead(db.collection('leads'), query, { projection: LEAD_PROJECTION });
    if (!lead) {
      return res.status(404).json({ success: false, message: 'Lead not found' });
    }

    res.json({ success: true, data: serializeLead(await require('./lib/crm-updates').decorateActivity(await getFlwupDb(), lead)) });
  } catch (err) {
    res.status([400, 403, 404, 409].includes(err.status) ? err.status : 500).json({ success: false, error: [400, 403, 404, 409].includes(err.status) ? err.message : 'The request could not be completed. Please retry.', ...(err.status === 409 && err.details ? err.details : {}) });
  }
});

router.get('/leads/:id/engagement', require('./lib/workflow-route').route(async (req, res) => {
  const db = await getFlwupDb(req);
  const lead = ObjectId.isValid(req.params.id) && await db.collection('leads').findOne({ _id: new ObjectId(req.params.id), merged_into: { $exists: false } });
  if (!lead) return res.status(404).json({ success: false, error: 'Customer not found.' });
  const active = require('./lib/followup-policy').isActiveLead(lead) && lead.sms_campaign?.active !== false;
  res.json({ success: true, data: { assessment: active ? lead.engagement_assessment || null : null, history: lead.engagement_history || [] } });
}));

router.post('/leads', async (req, res) => {
  try {
    if (req.body.status === 'lost') invalid('Submit a loss reason for manager review instead of closing this lead.');
    const newLead = createLead(req.body, req.user);
    if (allocationOnly(req.user) && newLead.owner_name === req.user.name) newLead.owner_name = 'Unassigned';
    if (await allocationOnlyName(await getFlwupDb(), newLead.owner_name, newLead.dealership_name)) newLead.owner_name = 'Unassigned';
    newLead.business_id = businessId(newLead.dealership_name, newLead.business_name);
    if (!isManager(req.user) && req.user.role !== 'sales_consultant') return res.sendStatus(403);
    if (req.user.role === 'sales_consultant' || newLead.owner_name === req.user.name) {
      newLead.owner_id = req.user.id;
      newLead.owner_name = req.user.name;
    }
    if (!canAccessSite(req.user, newLead.dealership_name)) return res.status(403).json({ success: false, error: 'This dealership is unavailable.' });
    if (newLead.status === 'sold') {
      const { requireSaleReady, soldMark } = require('./lib/sale-readiness');
      await requireSaleReady(newLead, await getFlwupDb());
      newLead.sold_at = newLead.created_at;
      newLead.sold_mark = soldMark(req.user, newLead.created_at);
      newLead.stage_history = [{ from: null, to: 'sold', at: newLead.sold_at, by: req.user.id, sold_mark: newLead.sold_mark }];
    }
    const result = await createUniqueLead(await getFlwupDb(), newLead, req.user);
    if (result.duplicate) throw duplicateError(result, req.user);
    res.status(201).json({ success: true, data: serializeLead(result.lead) });
  } catch (err) {
    res.status([400, 403, 404, 409].includes(err.status) ? err.status : 500).json({ success: false, error: [400, 403, 404, 409].includes(err.status) ? err.message : 'The request could not be completed. Please retry.', ...(err.status === 409 && err.details ? err.details : {}) });
  }
});

router.patch('/leads/:id', async (req, res) => {
  try {
    const db = await getFlwupDb(req);
    const { id } = req.params;
    let query;
    try {
      query = { _id: new ObjectId(id) };
    } catch {
      query = { deal_id: id };
    }

    if (req.body.status === 'lost') invalid('Submit a loss reason for manager review instead of closing this lead.');
    const existingLead = await db.collection('leads').findOne(query);
    if (!existingLead) return res.status(404).json({ success: false, error: 'Lead not found.' });
    if (existingLead.merged_into) return res.status(409).json({ success: false, error: 'This prospect was merged. Open the primary customer to make changes.' });
    query = { ...query, merged_into: { $exists: false } };
    if (existingLead.loss_review?.status === 'pending' && req.body.status && req.body.status !== existingLead.status && req.body.status !== 'sold') invalid('Resolve the pending loss review before changing the lead stage.');
    const updateDoc = leadUpdate(req.body, req.user);
    const managerNoteChanged = Boolean(req.body.newNote || (Object.hasOwn(updateDoc.$set, 'notes') && updateDoc.$set.notes !== existingLead.notes));
    updateDoc.$set.last_activity_at = new Date().toISOString();
    updateDoc.$set.last_activity_by = req.user.id;
    updateDoc.$push = { ...updateDoc.$push, activity_events: { date: updateDoc.$set.last_activity_at,
      author_id: req.user.id, author: req.user.name, kind: 'customer_update' } };
    const { soldLeadCleanupFields, completeSoldLeadWork } = require('./lib/followup-policy');
    if (req.body.status && req.body.status !== existingLead.status) {
      if (req.body.status === 'sold') {
        const { requireSaleReady, saleSnapshot, soldMark } = require('./lib/sale-readiness');
        const checkedDetails = saleSnapshot(existingLead);
        await requireSaleReady({ ...existingLead, ...updateDoc.$set }, await getFlwupDb());
        query = { ...query, ...checkedDetails };
        updateDoc.$set.sold_at = updateDoc.$set.sold_at || updateDoc.$set.last_activity_at;
        updateDoc.$set.sold_mark = soldMark(req.user, updateDoc.$set.last_activity_at);
        Object.assign(updateDoc.$set, soldLeadCleanupFields(existingLead, req.user, updateDoc.$set.last_activity_at, 'Cleared automatically — deal marked Sold'));
        if (existingLead.loss_review?.status === 'pending') {
          const clearedNote = { author_role: req.user.role, kind: 'loss_review', author: req.user.name, author_id: req.user.id, date: updateDoc.$set.last_activity_at, note: 'Loss review cleared automatically — deal marked Sold.' };
          updateDoc.$push.diary_entries = updateDoc.$push.diary_entries ? { $each: [updateDoc.$push.diary_entries, clearedNote] } : clearedNote;
        }
        query = { ...query, status: existingLead.status, ...(existingLead.loss_review?.status === 'pending' ? { 'loss_review.status': 'pending' } : { 'loss_review.status': { $ne: 'pending' } }) };
      } else {
        query = { ...query, status: existingLead.status, 'loss_review.status': { $ne: 'pending' } };
        if (existingLead.status === 'sold') updateDoc.$unset = { sold_mark: '' };
      }
      updateDoc.$inc = { process_revision: 1 };
      updateDoc.$push.stage_history = { from: existingLead.status, to: req.body.status, at: req.body.status === 'sold' ? updateDoc.$set.sold_at : updateDoc.$set.last_activity_at, by: req.user.id };
      if (updateDoc.$set.sold_mark) updateDoc.$push.stage_history.sold_mark = updateDoc.$set.sold_mark;
    } else if (Object.hasOwn(updateDoc.$set, 'sold_at') || Object.hasOwn(updateDoc.$set, 'delivery_date') || Object.hasOwn(updateDoc.$set, 'deal_number')) {
      if (!isManager(req.user)) return res.status(403).json({ success: false, error: 'Only managers can update sale or delivery dates.' });
      if (existingLead.status !== 'sold') invalid('Sale and delivery dates can only be updated on sold leads.');
      if (Object.hasOwn(updateDoc.$set, 'sold_at') && updateDoc.$set.sold_at && Array.isArray(existingLead.stage_history)) {
        updateDoc.$set.stage_history = existingLead.stage_history.map(event => event.to === 'sold' ? { ...event, at: updateDoc.$set.sold_at } : event);
      }
      const parts = [
        Object.hasOwn(updateDoc.$set, 'sold_at') ? `Sold date updated to ${String(updateDoc.$set.sold_at).slice(0, 10)}` : '',
        Object.hasOwn(updateDoc.$set, 'delivery_date') ? `Delivery date updated to ${String(updateDoc.$set.delivery_date || 'cleared').slice(0, 10)}` : '',
        Object.hasOwn(updateDoc.$set, 'deal_number') && updateDoc.$set.deal_number ? `Deal # ${updateDoc.$set.deal_number}` : '',
      ].filter(Boolean);
      if (parts.length && !('newNote' in req.body)) {
        updateDoc.$push.diary_entries = { kind: 'note', author_role: req.user.role, author: req.user.name, author_id: req.user.id, date: updateDoc.$set.last_activity_at, note: parts.join(' · ') };
      }
    }
    if (Object.hasOwn(updateDoc.$set, 'business_name')) {
      const lead = await db.collection('leads').findOne(query);
      if (!lead) return res.status(404).json({ success: false, error: 'Lead not found.' });
      updateDoc.$set.business_id = businessId(lead.dealership_name, updateDoc.$set.business_name);
    }
    if (Object.hasOwn(updateDoc.$set, 'owner_name') || Object.hasOwn(updateDoc.$set, 'dealership_name')) {
      if (!isManager(req.user)) return res.status(403).json({ success: false, error: 'Only managers can change allocation.' });
      if (await allocationOnlyName(await getFlwupDb(), updateDoc.$set.owner_name, updateDoc.$set.dealership_name || existingLead.dealership_name)) invalid('Choose a salesperson; allocating managers do not receive leads.');
      const existing = await db.collection('leads').findOne(query);
      if (existing && (existing.source === 'Nextgate' || existing.owner_id)) {
        return res.status(409).json({ success: false, error: 'Use lead allocation to change the assignee of this lead.' });
      }
      query = { ...query, owner_id: { $exists: false }, source: { $ne: 'Nextgate' } };
    }

    let result;
    const nextPhone = updateDoc.$set.customer_phone ?? existingLead.customer_phone;
    const nextSite = updateDoc.$set.dealership_name || existingLead.dealership_name;
    if (phoneKey(nextPhone) && (phoneKey(nextPhone) !== phoneKey(existingLead.customer_phone) || nextSite !== existingLead.dealership_name)) {
      const outcome = await updateUniqueMobile(await getFlwupDb(), { ...existingLead, dealership_name: nextSite }, nextPhone, req.user,
        session => db.collection('leads').findOneAndUpdate(query, updateDoc, { returnDocument: 'after', session }));
      if (outcome.duplicate) throw duplicateError(outcome, req.user);
      result = outcome.lead;
    } else result = await db.collection('leads').findOneAndUpdate(query, updateDoc, { returnDocument: 'after' });
    if (!result) return res.status(req.body.status === 'sold' ? 409 : 404).json({ success: false, error: req.body.status === 'sold' ? 'Customer details or assignment changed. Refresh before marking Sold.' : 'Lead not found.' });
    if (req.body.status === 'sold' && req.body.status !== existingLead.status) {
      await completeSoldLeadWork(db, result, 'Marked Sold', updateDoc.$set.last_activity_at);
    }
    if (isManager(req.user) && result.owner_id && result.owner_id !== req.user.id &&
      managerNoteChanged) {
      await require('./lib/crm-updates').notify(await getFlwupDb(), result, 'manager_note', updateDoc.$set.last_activity_at);
    }
    res.json({ success: true, data: serializeLead(result) });
  } catch (err) {
    res.status([400, 403, 404, 409].includes(err.status) ? err.status : 500).json({ success: false, error: [400, 403, 404, 409].includes(err.status) ? err.message : 'The request could not be completed. Please retry.', ...(err.status === 409 && err.details ? err.details : {}) });
  }
});

router.get('/crm/stats', async (req, res) => {
  try {
    const db = await getFlwupDb(req);
    const [stats] = await db.collection('leads').aggregate([
      { $match: { merged_into: { $exists: false } } },
      { $facet: {
        statuses: [{ $group: { _id: '$status', count: { $sum: 1 } } }],
        rooftops: [{ $group: { _id: '$dealership_name', count: { $sum: 1 } } }],
      } },
    ]).toArray();
    const statusBreakdown = stats?.statuses || [];
    const rooftopBreakdown = stats?.rooftops || [];
    const total = statusBreakdown.reduce((sum, row) => sum + row.count, 0);

    const statusCounts = Object.create(null);
    statusBreakdown.forEach((s) => {
      statusCounts[s._id || 'unknown'] = s.count;
    });

    res.json({
      success: true,
      data: {
        totalLeads: total,
        statusCounts,
        newLeads: statusCounts.new_lead || 0,
        followingUp: statusCounts.following_up || 0,
        sold: statusCounts.sold || 0,
        lost: statusCounts.lost || 0,
        dealerships: rooftopBreakdown.map((r) => ({ name: r._id || 'Unspecified', count: r.count })),
        conversionRate: total > 0 ? ((statusCounts.sold || 0) / total * 100).toFixed(1) + '%' : '0%',
      },
    });
  } catch (err) {
    res.status([400, 403, 404, 409].includes(err.status) ? err.status : 500).json({ success: false, error: [400, 403, 404, 409].includes(err.status) ? err.message : 'The request could not be completed. Please retry.', ...(err.status === 409 && err.details ? err.details : {}) });
  }
});

router.get('/crm/rooftops', async (req, res) => {
  try {
    const db = await getFlwupDb(req);
    const rooftops = await db.collection('rooftops').find().toArray();
    res.json({ success: true, data: rooftops });
  } catch (err) {
    res.status([400, 403, 404, 409].includes(err.status) ? err.status : 500).json({ success: false, error: [400, 403, 404, 409].includes(err.status) ? err.message : 'The request could not be completed. Please retry.', ...(err.status === 409 && err.details ? err.details : {}) });
  }
});

router.get('/crm/organization', async (req, res) => {
  if (req.user.role !== 'super_admin') return res.status(403).json({ success: false, error: 'Super admin access is required.' });
  try {
    const db = await getFlwupDb(req);
    const org = await db.collection('organizations').findOne();
    res.json({ success: true, data: org });
  } catch (err) {
    res.status([400, 403, 404, 409].includes(err.status) ? err.status : 500).json({ success: false, error: [400, 403, 404, 409].includes(err.status) ? err.message : 'The request could not be completed. Please retry.', ...(err.status === 409 && err.details ? err.details : {}) });
  }
});

router.get('/staff', async (req, res) => {
  try {
    const db = await getFlwupDb(req);
    const ownersAgg = await db.collection('leads').aggregate([
      { $match: { owner_name: { $type: 'string', $nin: [null, ''] } } },
      {
        $group: {
          _id: { name: '$owner_name', dealership: '$dealership_name' },
          dealership: { $first: '$dealership_name' },
          totalLeads: { $sum: 1 },
          soldCount: {
            $sum: { $cond: [{ $eq: ['$status', 'sold'] }, 1, 0] },
          },
          followingUpCount: {
            $sum: { $cond: [{ $eq: ['$status', 'following_up'] }, 1, 0] },
          },
        },
      },
      { $sort: { totalLeads: -1 } },
    ]).toArray();

    const staffMembers = ownersAgg.map((s, idx) => ({
      _id: `${s._id.name}:${s._id.dealership || ''}`,
      name: s._id.name,
      role: 'Sales Consultant',
      position: 'Senior Automotive Consultant',
      site: s.dealership || 'Booran Motors',
      active: true,
      totalLeads: s.totalLeads,
      soldCount: s.soldCount,
      followingUpCount: s.followingUpCount,
      conversionRate: s.totalLeads > 0 ? ((s.soldCount / s.totalLeads) * 100).toFixed(1) + '%' : '0%',
      loadCapacity: Math.min(100, Math.round((s.followingUpCount / 25) * 100)),
      initials: String(s._id.name || 'Unassigned')
        .split(' ')
        .map((p) => p[0])
        .join('')
        .slice(0, 2)
        .toUpperCase(),
    }));

    res.json({
      success: true,
      data: staffMembers,
      total: staffMembers.length,
      availableSites: Array.from(new Set(staffMembers.map((member) => member.site))),
    });
  } catch (err) {
    res.status([400, 403, 404, 409].includes(err.status) ? err.status : 500).json({ success: false, error: [400, 403, 404, 409].includes(err.status) ? err.message : 'The request could not be completed. Please retry.', ...(err.status === 409 && err.details ? err.details : {}) });
  }
});

// ─── INVENTORY & CAPITAL TRACKER ENDPOINTS (BOORAN_INVENTORY_TRACKER) ────────

const inventoryListProjection = Object.fromEntries([
  'stockNumber', 'rego', 'vin', 'make', 'model', 'year', 'variant', 'colour', 'body', 'transmission', 'fuel', 'odometer',
  'category', 'status', 'advertisedPrice', 'vehicleCost', 'totalStockCost', 'potentialGross', 'dateInStock', 'daysInStock',
  'stockExitedAt', 'availableOnlineAt', 'firstOnlineAt', 'dateAvailableOnline', 'agingBucket',
  'rooftopId', 'rooftopName', 'branchCode', 'frontlineReady', 'isLiveOnWebsite', 'isPriceReviewRequired',
  'heroPhoto', 'photos', 'listingUrl', 'salesperson', 'softHold', 'dealPending', 'insightUpdatedAt',
  'holdingCostBreakdown.leads',
  'holdingCostBreakdown.stockExitedAt', 'holdingCostBreakdown.leadDataCheckedAt',
  ...['site', 'registration', 'title', 'vin', 'body', 'odometer', 'priceAud', 'buildDate'].map(key => `external.virtualyard.${key}`),
].map(key => [key, 1]));

router.get('/inventory/vehicles', async (req, res) => {
  try {
    const options = { ...req.query };
    if (!canViewCost(req.user) && options.sortBy === 'totalStockCost') delete options.sortBy;
    const { page, limit, skip, sort: sortOptions } = pageQuery(options, 'vehicles', 'daysInStock');

    const status = options.status ?? (isAllLocations(options.rooftop) ? 'In Stock' : 'all');
    const filterByDeal = ['In Stock', 'IN-STOCK', 'Deal Pending', 'Sold'].includes(status);
    const [db, dealRows] = await Promise.all([getBooranDb(req), filterByDeal ? stockDeals(req) : []]);
    const deals = new Map(dealRows.filter(row => ObjectId.isValid(row.stock_key)).map(row => [new ObjectId(row.stock_key), row.status]));
    const query = vehicleQuery({ ...options, status }, new Date(), deals);

    const vehiclePage = db.collection('vehicles').find(query, { projection: inventoryListProjection }).sort(sortOptions).skip(skip).limit(limit).toArray();
    const [[pageDeals, decorated], total] = await Promise.all([
      vehiclePage.then(vehicles => Promise.all([
        filterByDeal ? dealRows : stockDeals(req, vehicles.map(vehicle => String(vehicle._id))),
        vehicles.length ? getFlwupDb(req).then(crm => decorateVehicleEngagement(vehicles, crm)) : [],
      ])),
      db.collection('vehicles').countDocuments(query),
    ]);
    const statusByStock = new Map(pageDeals.map(row => [row.stock_key, row.status]));

    res.json({
      success: true,
      data: decorated.map(vehicle => visibleVehicle(vehicle, req.user, statusByStock.get(String(vehicle._id)))),
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    console.error('Error fetching inventory vehicles:', err);
    res.status([400, 403, 404, 409].includes(err.status) ? err.status : 500).json({ success: false, error: [400, 403, 404, 409].includes(err.status) ? err.message : 'The request could not be completed. Please retry.', ...(err.status === 409 && err.details ? err.details : {}) });
  }
});

router.get('/inventory/vehicles/:id', async (req, res) => {
  try {
    const db = await getBooranDb(req);
    const { id } = req.params;
    let query;
    try {
      query = { _id: new ObjectId(id) };
    } catch {
      query = { stockNumber: id };
    }

    const vehicle = await db.collection('vehicles').findOne(query);
    if (!vehicle) {
      return res.status(404).json({ success: false, message: 'Vehicle not found' });
    }

    const [deal] = await stockDeals(req, String(vehicle._id));
    const [decorated] = await decorateVehicleEngagement([vehicle], await getFlwupDb(req));
    res.json({ success: true, data: visibleVehicle(decorated, req.user, deal?.status) });
  } catch (err) {
    res.status([400, 403, 404, 409].includes(err.status) ? err.status : 500).json({ success: false, error: [400, 403, 404, 409].includes(err.status) ? err.message : 'The request could not be completed. Please retry.', ...(err.status === 409 && err.details ? err.details : {}) });
  }
});

router.get('/inventory/vehicles/:id/prospects', require('./lib/workflow-route').route(async (req, res) => {
  if (req.user.role === 'contractor') return res.status(403).json({ success: false, error: 'A sales account is required.' });
  const inventory = await getBooranDb(req);
  const vehicle = ObjectId.isValid(req.params.id) && await inventory.collection('vehicles').findOne({ _id: new ObjectId(req.params.id) });
  if (!vehicle) return res.status(404).json({ success: false, error: 'Vehicle not found.' });
  const db = await getFlwupDb(req), query = { merged_into: { $exists: false }, status: { $in: ['new_lead', 'following_up', 'returned'] },
    'sms_campaign.active': { $ne: false }, 'engagement_assessment.linkedVehicles': String(vehicle._id) };
  const { page, limit, skip } = pageQuery(req.query, 'leads', 'customer_name');
  const [leads, total] = await Promise.all([db.collection('leads').find(query, { projection: LEAD_PROJECTION }).sort({ customer_name: 1, _id: 1 }).skip(skip).limit(limit).toArray(), db.collection('leads').countDocuments(query)]);
  res.json({ success: true, data: leads.map(serializeLead), pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } });
}));

router.post('/inventory/vehicles/:id/soft-hold', (req, res) => {
  res.status(410).json({ success: false, error: 'New vehicle holds have been retired.' });
});

router.post('/inventory/vehicles/:id/release-hold', async (req, res) => {
  try {
    if (!isManager(req.user)) return res.sendStatus(403);
    const db = await getBooranDb(req);
    const { id } = req.params;
    let query;
    try {
      query = { _id: new ObjectId(id) };
    } catch {
      query = { stockNumber: id };
    }

    const result = await releaseHold(db.collection('vehicles'), query, req.body);
    res.json({ success: true, message: 'Vehicle hold released', data: result });
  } catch (err) {
    res.status([400, 403, 404, 409].includes(err.status) ? err.status : 500).json({ success: false, error: [400, 403, 404, 409].includes(err.status) ? err.message : 'The request could not be completed. Please retry.', ...(err.status === 409 && err.details ? err.details : {}) });
  }
});

// ACTION ITEMS (Capital Trap / Price Reviews / Wholesale)
router.get('/inventory/action-items', async (req, res) => {
  try {
    const db = await getBooranDb(req);
    const { page, limit, skip, sort: sortOptions } = pageQuery(req.query, 'actions', 'createdAt');

    const query = actionQuery(req.query);

    const [items, total] = await Promise.all([
      db.collection('actionitems').find(query).sort(sortOptions).skip(skip).limit(limit).toArray(),
      db.collection('actionitems').countDocuments(query),
    ]);

    res.json({
      success: true,
      data: items.map(item => visibleAction(item, req.user)),
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    res.status([400, 403, 404, 409].includes(err.status) ? err.status : 500).json({ success: false, error: [400, 403, 404, 409].includes(err.status) ? err.message : 'The request could not be completed. Please retry.', ...(err.status === 409 && err.details ? err.details : {}) });
  }
});

router.patch('/inventory/action-items/:id', async (req, res) => {
  try {
    if (!isManager(req.user)) return res.status(403).json({ success: false, error: 'Only managers can resolve inventory actions.' });
    const db = await getBooranDb(req);
    const { id } = req.params;
    if (!ObjectId.isValid(id)) invalid('Invalid action item ID.');
    const query = { _id: new ObjectId(id) };
    const updateDoc = actionUpdate(req.body, req.user);
    updateDoc.$set.auto_resolved = false;

    const result = await db.collection('actionitems').findOneAndUpdate(query, updateDoc, { returnDocument: 'after' });
    if (!result) return res.status(404).json({ success: false, error: 'Record not found.' });
    res.json({ success: true, message: 'Action item updated', data: result });
  } catch (err) {
    res.status([400, 403, 404, 409].includes(err.status) ? err.status : 500).json({ success: false, error: [400, 403, 404, 409].includes(err.status) ? err.message : 'The request could not be completed. Please retry.', ...(err.status === 409 && err.details ? err.details : {}) });
  }
});

router.get('/inventory/rooftops', async (req, res) => {
  try {
    const db = await getBooranDb(req);
    const rooftops = await db.collection('rooftops').find().toArray();
    res.json({ success: true, data: rooftops });
  } catch (err) {
    res.status([400, 403, 404, 409].includes(err.status) ? err.status : 500).json({ success: false, error: [400, 403, 404, 409].includes(err.status) ? err.message : 'The request could not be completed. Please retry.', ...(err.status === 409 && err.details ? err.details : {}) });
  }
});

router.get('/inventory/feed-logs', async (req, res) => {
  if (req.user.role !== 'super_admin') return res.status(403).json({ success: false, error: 'Super admin access is required.' });
  try {
    const db = await getBooranDb(req);
    const { page, limit, skip, sort } = pageQuery(req.query, 'logs', 'createdAt');
    const query = {};
    if (req.query.status && req.query.status !== 'all') query.status = req.query.status;
    if (req.query.search) query.$or = ['feedType', 'notes'].map((field) => ({ [field]: { $regex: escapeRegex(req.query.search), $options: 'i' } }));
    const [data, total] = await Promise.all([db.collection('feedlogs').find(query).sort(sort).skip(skip).limit(limit).toArray(), db.collection('feedlogs').countDocuments(query)]);
    res.json({ success: true, data, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Unable to load feed logs.' });
  }
});

router.post('/inventory/sync-csv', async (req, res) => {
  if (req.user.role !== 'super_admin') return res.status(403).json({ success: false, error: 'Super admin access is required.' });
  try {
    const { syncCsvData } = require('./scripts/ingest-csv');
    const result = await syncCsvData();
    res.json({ success: true, message: 'CSV data synchronized successfully.', data: result });
  } catch (error) {
    console.error('CSV sync error:', error);
    res.status(500).json({ success: false, error: 'Failed to synchronize CSV data.' });
  }
});

router.post('/leads/sync-flwup', async (req, res) => {
  if (req.user.role !== 'super_admin') return res.status(403).json({ success: false, error: 'Super admin access is required.' });
  try {
    const db = await getFlwupDb();
    const { syncFlwupLeads } = require('./lib/flwup-sync');
    const result = await syncFlwupLeads(db, {
      forcedToken: req.body?.token,
      rooftopId: req.body?.rooftop_id,
    });
    const message = result.busy ? 'FLWUP sync is already running.'
      : result.success ? 'FLWUP leads synchronized.' : 'One or more FLWUP feeds could not be synchronized.';
    res.status(result.success ? 200 : 502).json({ success: result.success, message, data: result });
  } catch (error) {
    console.error('FLWUP sync error:', error);
    res.status(500).json({ success: false, error: error.message || 'Failed to synchronize FLWUP leads.' });
  }
});

router.get('/inventory/stats', async (req, res) => {
  try {
    const db = await getBooranDb(req);
    const [vehicleStats, actionTypeAgg] = await Promise.all([
      db.collection('vehicles').aggregate([{ $facet: {
        aging: [{ $group: { _id: '$agingBucket', count: { $sum: 1 } } }],
        categories: [{ $group: { _id: '$category', count: { $sum: 1 } } }],
        totals: [{ $group: { _id: null, totalVehicles: { $sum: 1 },
          totalStockCost: { $sum: '$totalStockCost' }, totalHoldingCost: { $sum: '$accumulatedHoldingCost' },
          avgDaysInStock: { $avg: '$daysInStock' } } }],
      } }]).toArray(),
      db.collection('actionitems').aggregate([
        { $match: { status: 'open' } }, { $group: { _id: '$actionType', count: { $sum: 1 } } },
      ]).toArray(),
    ]);
    const agingBucketsAgg = vehicleStats[0]?.aging || [];
    const categoriesAgg = vehicleStats[0]?.categories || [];
    const totals = vehicleStats[0]?.totals?.[0] || { totalVehicles: 0, totalStockCost: 0, totalHoldingCost: 0, avgDaysInStock: 0 };
    const totalVehicles = totals.totalVehicles;
    const totalActionItems = actionTypeAgg.reduce((sum, row) => sum + row.count, 0);

    const agingBuckets = Object.create(null);
    agingBucketsAgg.forEach((b) => {
      agingBuckets[b._id || 'unknown'] = b.count;
    });
    agingBuckets['31-60'] = (agingBuckets['31-60'] || 0) + (agingBuckets['31-45'] || 0) + (agingBuckets['46-60'] || 0);

    const categories = Object.create(null);
    categoriesAgg.forEach((c) => {
      categories[c._id || 'unknown'] = c.count;
    });

    const actionTypes = Object.create(null);
    actionTypeAgg.forEach((a) => {
      actionTypes[a._id || 'unknown'] = a.count;
    });

    res.json({
      success: true,
      data: {
        totalVehicles,
        agingBuckets,
        categories,
        over90DaysCount: agingBuckets['90+'] || 0,
        openActionItems: totalActionItems,
        actionTypes,
        ...(canViewCost(req.user) ? { totalStockCost: totals.totalStockCost || 0, totalHoldingCost: totals.totalHoldingCost || 0 } : {}),
        avgDaysInStock: Math.round(totals.avgDaysInStock || 0),
      },
    });
  } catch (err) {
    res.status([400, 403, 404, 409].includes(err.status) ? err.status : 500).json({ success: false, error: [400, 403, 404, 409].includes(err.status) ? err.message : 'The request could not be completed. Please retry.', ...(err.status === 409 && err.details ? err.details : {}) });
  }
});

// ─── APPOINTMENTS & SHOWROOM TIMELINE ────────────────────────────────────────

const { listShowroomBookings, saveShowroomBooking } = require('./lib/showroom-bookings');
router.get('/appointments', async (req, res) => {
  try {
    const db = await getFlwupDb(req);
    const { page, limit, skip } = pageQuery(req.query, 'appointments', 'when');
    const query = {};
    if (req.query.date && !req.query.from && !req.query.to) {
      query.when = calendarDay(req.query.date);
    }
    if (req.query.from || req.query.to) {
      query.when = {};
      for (const [key, operator] of [['from', '$gte'], ['to', '$lt']]) {
        if (!req.query[key]) continue;
        query.when[operator] = dateBoundary(req.query[key]);
      }
    }
    if (query.when?.$gte && query.when?.$lt && query.when.$gte >= query.when.$lt) invalid('The end date must follow the start date.');
    if (req.query.type && req.query.type !== 'all') query.type = req.query.type;
    if (req.query.consultant && isManager(req.user)) query.consultantName = req.query.consultant;
    if (req.query.consultantId && isManager(req.user)) query.consultant_id = req.query.consultantId;
    const { data, total } = await listShowroomBookings(db.collection('appointments'), query, skip, limit);
    res.json({ success: true, data, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } });
  } catch (error) {
    res.status(error.status === 400 ? 400 : 500).json({ success: false, error: error.status === 400 ? error.message : 'Unable to load appointments.' });
  }
});
router.post('/appointments', async (req, res) => {
  try {
    if (req.user.role === 'contractor') return res.sendStatus(403);
    const input = appointmentInput(req.body);
    const db = await getFlwupDb(req);
    let linkedLead = null;
    if (req.body.leadId) {
      const leadId = text(req.body.leadId);
      linkedLead = await db.collection('leads').findOne(ObjectId.isValid(leadId) ? { _id: new ObjectId(leadId) } : { deal_id: leadId });
      if (!linkedLead) return res.status(404).json({ success: false, error: 'Lead not found in your authorised locations.' });
    }
    const site = dealership(req.body.dealership || linkedLead?.dealership_name);
    if (linkedLead && site.toLowerCase() !== linkedLead.dealership_name.toLowerCase()) invalid('The appointment must use the linked lead dealership.');
    const appointment = { ...input, leadId: linkedLead ? String(linkedLead._id) : input.leadId, dealership: site, consultant_id: linkedLead?.owner_id || req.user.id };
    if (req.user.role === 'sales_consultant') appointment.consultantName = req.user.name;
    const { row, created } = await saveShowroomBooking(db.collection('appointments'), appointment);
    res.status(created ? 201 : 200).json({ success: true, data: { ...row, _id: String(row._id) } });
  } catch (error) {
    res.status([400, 403, 409].includes(error.status) ? error.status : 500).json({ success: false, error: [400, 403, 409].includes(error.status) ? error.message : 'Unable to save appointment. Please retry.' });
  }
});

router.get('/unified/summary', async (req, res) => {
  try {
    const [fDb, bDb] = await Promise.all([getFlwupDb(req), getBooranDb(req)]);

    const [leadCounts, vehicleCounts, actionItemsCount, activeRooftops] = await Promise.all([
      fDb.collection('leads').aggregate([
        { $match: { 'sms_campaign.active': { $ne: false }, merged_into: { $exists: false } } }, { $group: { _id: '$status', count: { $sum: 1 } } },
      ]).toArray(),
      bDb.collection('vehicles').aggregate([{ $group: { _id: null, total: { $sum: 1 },
        aging90: { $sum: { $cond: [{ $eq: ['$agingBucket', '90+'] }, 1, 0] } } } }]).toArray(),
      bDb.collection('actionitems').countDocuments({ status: 'open' }),
      bDb.collection('rooftops').countDocuments(),
    ]);

    res.json({
      success: true,
      data: {
        crm: {
          totalLeads: leadCounts.reduce((sum, row) => sum + row.count, 0),
          followingUp: leadCounts.find(row => row._id === 'following_up')?.count || 0,
          newLeads: leadCounts.find(row => row._id === 'new_lead')?.count || 0,
        },
        inventory: {
          totalVehicles: vehicleCounts[0]?.total || 0,
          agingOver90Days: vehicleCounts[0]?.aging90 || 0,
          openActionItems: actionItemsCount,
        },
        system: {
          rooftopGroup: req.user.role === 'super_admin' ? 'Booran Motors VIC' : req.user.site,
          activeRooftops,
          lastSync: new Date().toISOString(),
        },
      },
    });
  } catch (err) {
    res.status([400, 403, 404, 409].includes(err.status) ? err.status : 500).json({ success: false, error: [400, 403, 404, 409].includes(err.status) ? err.message : 'The request could not be completed. Please retry.', ...(err.status === 409 && err.details ? err.details : {}) });
  }
});

router.get('/unified/search', async (req, res) => {
  try {
    const q = req.query.q;
    if (!q || !q.trim()) {
      return res.json({ success: true, data: { leads: [], vehicles: [], actionItems: [] } });
    }

    const regex = new RegExp(escapeRegex(q), 'i');
    const [fDb, bDb] = await Promise.all([getFlwupDb(req), req.user.role === 'sales_consultant' ? null : getBooranDb(req)]);

    const [leads, vehicles, actionItems] = await Promise.all([
      fDb.collection('leads').find(leadQuery({ search: q }), { projection: LEAD_PROJECTION }).limit(10).toArray(),
      bDb ? bDb.collection('vehicles').find({
        $or: [
          { stockNumber: regex },
          { vin: regex },
          { make: regex },
          { model: regex },
          { variant: regex },
          { rego: regex },
        ],
      }).limit(10).toArray().then(rows => decorateVehicleEngagement(rows, fDb)) : [],
      bDb ? bDb.collection('actionitems').find({
        $or: [
          { vehicleTitle: regex },
          { stockNumber: regex },
          { vin: regex },
          { reason: regex },
        ],
      }).limit(10).toArray() : [],
    ]);

    res.json({
      success: true,
      data: {
        leads: leads.map(serializeLead),
        vehicles: vehicles.map(vehicle => visibleVehicle(vehicle, req.user)),
        actionItems: actionItems.map(item => visibleAction(item, req.user)),
      },
    });
  } catch (err) {
    res.status([400, 403, 404, 409].includes(err.status) ? err.status : 500).json({ success: false, error: [400, 403, 404, 409].includes(err.status) ? err.message : 'The request could not be completed. Please retry.', ...(err.status === 409 && err.details ? err.details : {}) });
  }
});

// Mount router at both /api and / for seamless Vercel / serverless compatibility
app.use('/api', router);
app.use('/', router);
app.use((req, res) => res.status(404).json({ success: false, error: 'Endpoint not found.' }));
app.use((error, req, res, next) => {
  console.error('API request failed:', error.message);
  const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 500 ? error.status : error instanceof SyntaxError ? 400 : 500;
  const message = { 400: 'Invalid request.', 413: 'Request is too large.', 415: 'The request content type or encoding is not supported.' };
  res.status(status).json({ success: false, error: message[status] || 'The request could not be completed.' });
});

return app;
}

const app = createApp();
// Start server if run directly (local development)
if (!process.env.VERCEL) {
  if (require.main === module) {
    const port = Number(process.env.PORT || 5001);
    const host = process.env.BIND_HOST || (process.env.NODE_ENV === 'production' ? '127.0.0.1' : '0.0.0.0');
    const timers = [];
    const interval = (work, delay) => timers.push(setInterval(work, delay).unref());
    const server = app.listen(port, host, () => {
      console.log(`Booran Sales Floor API listening on ${host}:${port}`);
      if (process.env.NODE_ENV === 'production') {
        void app.locals.warmAuthentication().catch(() => console.warn('Authentication database preconnect unavailable.'));
        void app.locals.warmDashboards();
        interval(app.locals.warmDashboards, 1000);
      }
      const checkTradeIns = () => app.locals.tradeIns.sweep().catch(() => console.warn('Trade-in automation check unavailable.'));
      void checkTradeIns(); interval(checkTradeIns, 60000);
      const checkTradeEvidence = () => app.locals.tradeEvidence.sweep().catch(() => console.warn('Trade evidence check unavailable.'));
      void checkTradeEvidence(); interval(checkTradeEvidence, 60000);
      const checkValuations = () => app.locals.tradeValuations.sweep().catch(() => console.warn('Trade valuation check unavailable.'));
      void checkValuations(); interval(checkValuations, 60000);
      const refreshInventoryInsights = () => app.locals.inventoryInsights.refresh().catch(() => console.warn('Inventory cost and engagement refresh unavailable.'));
      void refreshInventoryInsights(); interval(refreshInventoryInsights, 15 * 60 * 1000);
      let dpSnapshotRunning = false;
      const snapshotDpInventory = async () => {
        if (dpSnapshotRunning) return; dpSnapshotRunning = true;
        try {
          const [crm, inventory] = await Promise.all([getFlwupDb(), getBooranDb()]);
          await require('./lib/dp/snapshots').captureInventorySnapshot(crm, inventory);
          require('./lib/dp/report').cache.invalidate();
        } catch { console.warn('Dealer Principal stock history capture unavailable.'); }
        finally { dpSnapshotRunning = false; }
      };
      void snapshotDpInventory(); interval(snapshotDpInventory, HOUR);

      if (app.locals.nextgate.configured) {
        const reconcile = () => app.locals.nextgate.sync().then(result => {
          if (!result.success) console.warn('Nextgate sync completed with seller failures.');
        }).catch(() => console.warn('Nextgate sync unavailable.'));
        reconcile();
        interval(reconcile, HOUR);
        const fastInterval = Number(process.env.NEXGATE_LIVE_POLL_MS) || 20000;
        if (Number.isInteger(fastInterval) && fastInterval >= 10000 && fastInterval < HOUR) {
          const poll = () => app.locals.nextgate.pollLatest().catch(() => console.warn('Nextgate live poll unavailable.'));
          interval(poll, fastInterval);
        }
      }
      if (process.env.MONGODB_URI_SMS_CAMPAIGN?.trim() || process.env.SMS_CAMPAIGN_DB_NAME?.trim()) {
        let campaignSyncRunning = false;
        const syncCampaign = async () => {
          if (campaignSyncRunning) return;
          campaignSyncRunning = true;
          try {
            const target = await database('MONGODB_URI_FLWUP', 'imports');
            const source = await resolveSmsCampaignDatabase(target, database);
            const result = await syncSmsCampaign(target, source);
            for (const [source, outcome] of Object.entries(result)) {
              if (outcome.status === 'rejected') console.warn(`SMS Campaign ${source} sync failed.`);
            }
          } catch {
            console.warn('SMS Campaign lead sync unavailable.');
          } finally {
            campaignSyncRunning = false;
          }
        };
        void syncCampaign();
        interval(syncCampaign, SMS_CAMPAIGN_INTERVAL);
      }
      interval(() => database('MONGODB_URI_FLWUP').then(db => processVideoJobs(db, createMediaStorage(async () => db))).catch(() => console.warn('Video queue unavailable.')), 5000);
      if (mobileMessage.configured()) {
        const checkSmsReplies = () => app.locals.checkSmsReplies().catch(() => console.warn('Incoming SMS check is temporarily unavailable.'));
        void checkSmsReplies(); interval(checkSmsReplies, 30000);
      }
      const checkLeadEmail = () => database('MONGODB_URI_FLWUP').then(db => pollLeadEmail(db)).catch(() => console.warn('Inbound lead email is temporarily unavailable.'));
      if (app.locals.connex.configured) {
        const checkConnex = () => app.locals.connex.run().catch(() => console.warn('Connex worker is temporarily unavailable.'));
        void checkConnex(); interval(checkConnex, 15000);
        interval(() => database('MONGODB_URI_FLWUP').then(db => processConnexNotifications(db)).catch(() => console.warn('Connex notification check unavailable.')), 60000);
      }
      if (mailboxes().some(inbox => inbox.pass)) { void checkLeadEmail(); interval(checkLeadEmail, 20000); }
      const checkAlerts = () => database('MONGODB_URI_FLWUP').then(checkAgedLeads).catch(() => console.warn('Aged lead alert sweep failed.'));
      interval(checkAlerts, HOUR);

      if (process.env.AUTO_SYNC_CSV !== 'false') {
        const { syncCsvData, startCsvWatcher } = require('./scripts/ingest-csv');
        syncCsvData()
          .then((res) => console.log(`📦 Auto-sync CSV complete: ${res.inserted || 0} inserted, ${res.updated || 0} updated.`))
          .catch((err) => console.warn('⚠️ Auto-sync CSV skipped/failed:', err.message));

        if (process.env.WATCH_CSV !== 'false') {
          startCsvWatcher();
        }
      }
    });
    server.headersTimeout = 15000;
    server.requestTimeout = 60000;
    server.keepAliveTimeout = 65000;
    let stopping = false;
    const shutdown = () => {
      if (stopping) return;
      stopping = true;
      timers.forEach(clearInterval);
      const deadline = setTimeout(() => process.exit(1), 30000).unref();
      server.close(async () => {
        await app.locals.connex.stop?.().catch(() => {});
        await Promise.allSettled([...clients].map(client => client.close()));
        clearTimeout(deadline);
        process.exit(0);
      });
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }
}

// Export for Vercel Serverless Function
module.exports = app;
module.exports.createApp = createApp;
