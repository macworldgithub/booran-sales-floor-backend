const fs = require('node:fs');
const path = require('node:path');
const { formatToPlus61 } = require('./phone');
const { phoneKey } = require('./phone');
const { ObjectId } = require('mongodb');
const { createHash, randomUUID } = require('node:crypto');
const { upsertImportedLeads, updateUniqueMobile, refreshSourceAlias } = require('./lead-identity');
const { inboundReleaseAt } = require('./inbound-lead-workday');
const { dayKey } = require('./followup-policy');
const firstText = (...values) => values.find(value => typeof value === 'string' && value.trim())?.trim() || '';

const SUPABASE_URL = process.env.FLWUP_SUPABASE_URL || 'https://nzpuhnqobsffhcqejmgv.supabase.co';
const SUPABASE_ANON_KEY = process.env.FLWUP_SUPABASE_ANON_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im56cHVobnFvYnNmZmhjcWVqbWd2Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODQ2ODQ1ODEsImV4cCI6MjEwMDI2MDU4MX0.BzvzYsh8oR3itpaoO3T-dRP7FHpRxedi6QgmSsRXB8k';

const GROUP = '/api/group/a2ca4dd5-9b90-4d14-80a4-92c7a94365f4';
const validDeal = row => typeof row?.id === 'string' && /^[\w:-]{1,120}$/.test(row.id) && Number.isFinite(Date.parse(row.created_at));
const syncActor = { name: 'FLWUP Sync', stableReview: true };
const CHERY_ROOFTOP = { id: '5913033a-1474-448f-b15c-53668ffe3d5e', name: 'Chery South Morang', code: 'BOORAN-CHERY' };
const ROOFTOPS = [
  { id: '4fbf1047-efa1-4330-9936-b268132e14dc', name: 'BYD South Morang', code: 'BOORAN-BYD' },
  CHERY_ROOFTOP,
  { id: '94d1383a-8ceb-4e36-8950-ccac5ef2e69f', name: 'South Morang Hyundai', code: 'BOORAN-HYUNDAI' },
  { id: '4b26f732-f51d-4665-9269-214024aac866', name: 'South Morang Kia', code: 'BOORAN-KIA' },
];

function parseJwt(token) {
  if (!token || typeof token !== 'string') return null;
  const clean = token.trim().replace(/^Bearer\s+/i, '');
  const parts = clean.split('.');
  if (parts.length < 2) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

function isTokenValid(token) {
  const payload = parseJwt(token);
  if (!payload || !payload.exp) return false;
  const nowSec = Math.floor(Date.now() / 1000);
  return payload.exp - nowSec > 120; // At least 2 minutes remaining
}

async function refreshSupabaseToken(refreshToken) {
  if (!refreshToken) throw new Error('No refresh_token available');
  const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
    method: 'POST',
    redirect: 'error', signal: AbortSignal.timeout(20000),
    headers: { apikey: SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: refreshToken.trim() }),
  });
  if (!res.ok) throw new Error(`Refresh failed: HTTP ${res.status}`);
  return res.json();
}

async function loginSupabase(email, password) {
  if (!email || !password) throw new Error('Email and password required for login');
  const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    redirect: 'error', signal: AbortSignal.timeout(20000),
    headers: { apikey: SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: email.trim(), password: password.trim() }),
  });
  if (!res.ok) throw new Error(`Login failed: HTTP ${res.status}`);
  return res.json();
}

function updateEnvFile(updates) {
  const envPath = path.resolve(__dirname, '../.env');
  if (!fs.existsSync(envPath)) return;
  try {
    let content = fs.readFileSync(envPath, 'utf8');
    for (const [key, val] of Object.entries(updates)) {
      const reg = new RegExp(`^${key}=.*$`, 'm');
      if (reg.test(content)) {
        content = content.replace(reg, `${key}=${val}`);
      } else {
        content += `\n${key}=${val}`;
      }
      process.env[key] = val;
    }
    fs.writeFileSync(envPath, content, 'utf8');
  } catch (err) {
    console.warn('Could not update .env file:', err.message);
  }
}

async function getValidFlwupToken(forcedToken, { persistTokens = true } = {}) {
  if (forcedToken && typeof forcedToken === 'string' && isTokenValid(forcedToken)) {
    return forcedToken.trim().replace(/^Bearer\s+/i, '');
  }

  const existing = process.env.FLWUP_TOKEN;
  if (existing && isTokenValid(existing)) {
    return existing.trim().replace(/^Bearer\s+/i, '');
  }

  // Attempt refresh token
  const refreshToken = process.env.FLWUP_REFRESH_TOKEN;
  if (refreshToken) {
    try {
      const refreshed = await refreshSupabaseToken(refreshToken);
      if (refreshed.access_token) {
        if (persistTokens) updateEnvFile({
          FLWUP_TOKEN: refreshed.access_token,
          FLWUP_REFRESH_TOKEN: refreshed.refresh_token || refreshToken,
        });
        return refreshed.access_token;
      }
    } catch (e) {
      console.warn('Refresh token failed, trying password login:', e.message);
    }
  }

  // Attempt email & password login
  const email = process.env.FLWUP_EMAIL;
  const password = process.env.FLWUP_PASSWORD;
  if (email && password) {
    const authData = await loginSupabase(email, password);
    if (authData.access_token) {
      if (persistTokens) updateEnvFile({
        FLWUP_TOKEN: authData.access_token,
        FLWUP_REFRESH_TOKEN: authData.refresh_token || '',
      });
      return authData.access_token;
    }
  }

  // If existing is expired but we have no other choice, return it
  if (existing) return existing.trim().replace(/^Bearer\s+/i, '');
  throw new Error('No FLWUP credentials or token configured.');
}

async function fetchFlwup(endpoint, token, rooftopId) {
  const baseUrl = process.env.FLWUP_BASE || 'https://flwup.com.au';
  const response = await fetch(new URL(endpoint, baseUrl), {
    redirect: 'error', signal: AbortSignal.timeout(60000),
    headers: {
      authorization: `Bearer ${token}`,
      ...(rooftopId && { 'x-rooftop-id': rooftopId }),
      'user-agent': 'Mozilla/5.0 (compatible; booran-flwup-sync/1.0)',
      accept: 'application/json',
    },
  });
  if (!response.ok) throw new Error(`FLWUP request returned HTTP ${response.status}.`);
  return response.json();
}

const isManagerDashboard = dashboard => dashboard?.scope === 'manager' &&
  Array.isArray(dashboard.deals) && dashboard.deals.every(validDeal);

const dashboardDealsById = dashboard => new Map(dashboard.deals.map(deal => [deal.id, deal]));

async function verifiedSnapshots(token, requested, now = new Date()) {
  const response = await fetchFlwup(GROUP + '/rooftops', token);
  const directory = Array.isArray(response) ? response : response.rooftops || response.dealerships || response.data || response.items;
  if (!Array.isArray(directory)) throw new Error('FLWUP rooftop directory returned an invalid response.');
  const allowed = new Map(directory.map(row => [row.id || row.dealership_id || row.rooftop_id || row.uuid, row.name || row.dealership_name || row.title]));
  const snapshots = await Promise.all(requested.map(async rooftop => {
    if (allowed.get(rooftop.id) !== rooftop.name) return { rooftop, skipped: 'FLWUP account has no verified access to this dealership.' };
    try {
      const query = new URLSearchParams({
        from: dayKey(new Date(+now - 45 * 86400000)), to: dayKey(now), dealership_id: rooftop.id, limit: '100',
      });
      const [dashboard, reference] = await Promise.all([
        fetchFlwup('/api/dashboard?rooftop_id=' + encodeURIComponent(rooftop.id), token, rooftop.id),
        fetchFlwup(GROUP + '/leads?' + query, token, rooftop.id),
      ]);
      if (!isManagerDashboard(dashboard)) {
        throw new Error('The dashboard returned an invalid lead list.');
      }
      if (!dashboard.deals.length && Array.isArray(reference.data) && !reference.data.length) return { rooftop, deals: [] };
      const deals = dashboardDealsById(dashboard);
      if (!Array.isArray(reference.data) || !reference.data.length ||
          !reference.data.every(row => row.dealership_id === rooftop.id && deals.has(row.deal_id))) {
        throw new Error('Dashboard leads did not match the dealership-tagged FLWUP feed.');
      }
      return { rooftop, deals: [...deals.values()], repeated: dashboard.deals.length - deals.size };
    } catch (error) {
      return { rooftop, error: error.message };
    }
  }));
  return snapshots;
}

async function verifiedCherySnapshot({ email, password }) {
  const rooftop = CHERY_ROOFTOP;
  try {
    const { access_token: token } = await loginSupabase(email, password);
    if (!token) throw new Error('The Chery account login did not return an access token.');
    const dashboard = await fetchFlwup('/api/dashboard', token);
    const dealership = dashboard?.profile?.dealership;
    if (dealership?.id !== rooftop.id || dealership.name !== rooftop.name) {
      throw new Error('The Chery account dashboard did not verify the Chery South Morang dealership.');
    }
    if (!isManagerDashboard(dashboard)) throw new Error('The Chery account dashboard returned an invalid lead list.');
    const deals = dashboardDealsById(dashboard);
    return { rooftop, deals: [...deals.values()], repeated: dashboard.deals.length - deals.size };
  } catch (error) {
    return { rooftop, error: error.message };
  }
}

function latestDealActivity(deal) {
  return Math.max(...[deal.updated_at, deal.last_activity_at, deal.sold_at, deal.lost_at, deal.created_at]
    .map(value => Date.parse(value) || 0));
}

function combineCherySnapshots(group, dedicated) {
  const accountResults = [
    { account: 'group', snapshot: group },
    { account: 'dedicated-chery', snapshot: dedicated },
  ].map(({ account, snapshot }) => snapshot.deals
    ? { account, deals: snapshot.deals.length }
    : { account, error: snapshot.error || snapshot.skipped });
  if (!group.deals && !dedicated.deals) {
    return { rooftop: CHERY_ROOFTOP, accountResults, error: 'Neither FLWUP account returned verified Chery leads.' };
  }

  const deals = new Map((group.deals || []).map(deal => [deal.id, deal]));
  let sharedDeals = 0;
  for (const deal of dedicated.deals || []) {
    const groupDeal = deals.get(deal.id);
    if (!groupDeal) {
      deals.set(deal.id, deal);
      continue;
    }
    sharedDeals++;
    deals.set(deal.id, latestDealActivity(groupDeal) > latestDealActivity(deal)
      ? { ...deal, ...groupDeal }
      : { ...groupDeal, ...deal });
  }
  return { rooftop: CHERY_ROOFTOP, accountResults, deals: [...deals.values()], sharedDeals,
    repeated: (group.repeated || 0) + (dedicated.repeated || 0) };
}

async function loadVerifiedSnapshots(requested, options) {
  if (!options.cheryCredentials || !requested.includes(CHERY_ROOFTOP)) {
    const token = await getValidFlwupToken(options.forcedToken, options);
    return verifiedSnapshots(token, requested);
  }
  const groupSnapshots = getValidFlwupToken(options.forcedToken, options)
    .then(token => verifiedSnapshots(token, requested))
    .catch(error => requested.map(rooftop => ({ rooftop, error: error.message })));
  const [group, dedicated] = await Promise.all([groupSnapshots, verifiedCherySnapshot(options.cheryCredentials)]);
  return group.map(snapshot => snapshot.rooftop === CHERY_ROOFTOP ? combineCherySnapshots(snapshot, dedicated) : snapshot);
}

async function conflictingDeals(db, snapshots) {
  const sourceSites = new Map(), conflicts = new Set();
  for (const { rooftop, deals = [] } of snapshots) {
    for (const deal of deals) {
      if (sourceSites.has(deal.id)) conflicts.add(deal.id);
      sourceSites.set(deal.id, rooftop.name);
    }
  }
  const ids = [...sourceSites.keys()];
  const seen = new Set();
  for (let offset = 0; offset < ids.length; offset += 2000) {
    const rows = await db.collection('leads').find({ deal_id: { $in: ids.slice(offset, offset + 2000) }, merged_into: { $exists: false } },
      { projection: { dealership_name: 1, deal_id: 1 } }).toArray();
    for (const row of rows) {
      if (row.dealership_name !== sourceSites.get(row.deal_id) || seen.has(row.deal_id)) conflicts.add(row.deal_id);
      seen.add(row.deal_id);
    }
  }
  return conflicts;
}

async function syncFlwupLeads(db, options = {}) {
  const lease = randomUUID();
  const state = db.collection('integration_sync');
  const startTime = Date.now();
  const lock = { _id: 'flwup:sync-lease' };
  try {
    await state.findOneAndUpdate({ ...lock, $or: [{ leaseUntil: { $lte: new Date(startTime) } }, { leaseUntil: { $exists: false } }] },
      { $set: { lease, leaseUntil: new Date(startTime + 55 * 60_000) } }, { upsert: true });
  } catch (error) {
    if (error.code === 11000) return { success: true, busy: true, rooftopResults: [] };
    throw error;
  }
  try {
    return await syncVerifiedFlwupLeads(db, options, startTime);
  } finally {
    await state.updateOne({ ...lock, lease }, { $unset: { lease: '', leaseUntil: '' } });
  }
}

async function syncVerifiedFlwupLeads(db, options, startTime) {
  const rooftopsToSync = options.rooftopId ? ROOFTOPS.filter(site => site.id === options.rooftopId) : ROOFTOPS;
  if (!rooftopsToSync.length) throw new Error('Unknown FLWUP dealership.');
  const snapshots = await loadVerifiedSnapshots(rooftopsToSync, options);
  const conflicts = await conflictingDeals(db, snapshots);

  let totalDeals = 0;
  let totalUpserted = 0;
  let totalModified = 0;
  const rooftopResults = [];

  let totalReviews = 0;
  let totalSkippedConflicts = 0;
  for (const { rooftop, deals: snapshot, repeated = 0, accountResults, sharedDeals, skipped, error } of snapshots) {
    const resultSite = { rooftop: rooftop.name, ...(accountResults && { accountResults }), ...(sharedDeals !== undefined && { sharedDeals }) };
    if (skipped || error) {
      rooftopResults.push({ ...resultSite, ...(skipped ? { skipped } : { error }) });
      continue;
    }
    const deals = snapshot.filter(deal => !conflicts.has(deal.id));
    const skippedConflicts = snapshot.length - deals.length;
    totalSkippedConflicts += skippedConflicts;
    let rooftopUpserted = 0;
    let rooftopReviews = 0;
    const updatedIds = new Set();
    try {
      if (accountResults) {
        const feeds = accountResults.map(result => `${result.account}: ${result.error || `${result.deals} verified deals`}`);
        console.log(`FLWUP ${rooftop.name}: ${feeds.join(', ')}. ${sharedDeals} shared deal IDs.`);
      }
      console.log(`FLWUP ${rooftop.name}: ${deals.length} verified deals.`);
      totalDeals += deals.length;

      const batchSize = 500;

      for (let i = 0; i < deals.length; i += batchSize) {
        const batch = deals.slice(i, i + batchSize);
        const existingRows = await db.collection('leads').find({ dealership_name: rooftop.name,
          deal_id: { $in: batch.map(deal => deal.id) } }, { projection: { _id: 1, deal_id: 1, dealership_name: 1,
          customer_phone: 1, status: 1, source: 1, created_at: 1, createdAt: 1, source_created_at: 1, sales_floor_received_at: 1,
          booran_edited_fields: 1, merged_into: 1 } }).toArray();
        const byDeal = new Map();
        for (const row of existingRows) if (!row.merged_into || !byDeal.has(row.deal_id)) byDeal.set(row.deal_id, row);
        const closedMatches = await db.collection('leads').find({
          dealership_name: rooftop.name,
          merged_into: { $exists: false },
          status: { $in: ['sold', 'lost'] },
        }, { projection: { _id: 1, customer_phone: 1, customer_email: 1, customer_name: 1, status: 1 } }).toArray();
        const closedPhones = new Set(closedMatches.map(l => phoneKey(l.customer_phone)).filter(Boolean));
        const closedEmails = new Set(closedMatches.map(l => String(l.customer_email || '').trim().toLowerCase()).filter(Boolean));
        const ops = [], newOperations = [];
        for (const deal of batch) {
          const rawPhone = firstText(deal.customer_phone, deal.mobile, deal.phone, deal.customer?.mobile, deal.customer?.phone);
          const formattedPhone = formatToPlus61(rawPhone);
          const formattedEmail = firstText(deal.customer_email, deal.email, deal.customer?.email).toLowerCase();
          const mappedStatus = ['new_lead', 'following_up', 'sold', 'lost', 'returned'].includes(deal.status)
            ? deal.status
            : 'following_up';
          const isClosedOrDelivered = mappedStatus === 'sold' || mappedStatus === 'lost' || Boolean(deal.sold_at);

          const setDoc = {
            dealership_id: rooftop.id,
            dealership_name: rooftop.name,
            dealer_code: rooftop.code,
            owner_name: deal.rep?.full_name || 'Unassigned',
            source: 'FLWUP Dashboard',
            customer_name: firstText(deal.customer_name) || 'Anonymous Prospect',
            customer_phone: formattedPhone,
            customer_email: formattedEmail,
            vehicle_make: firstText(deal.vehicle_make) || 'Unknown',
            vehicle_model: firstText(deal.vehicle_model),
            vehicle_year: deal.vehicle_year || null,
            status: mappedStatus,
            created_at: deal.created_at,
            sold_at: deal.sold_at || null,
            score: typeof deal.score === 'number' ? deal.score : undefined,
            tier: deal.tier || undefined,
            score_reasons: Array.isArray(deal.score_reasons) ? deal.score_reasons : undefined,
            channels: deal.channels || undefined,
            last_activity_at: deal.last_activity_at || undefined,
            had_contact_opportunity: true,
            updatedAt: new Date(startTime),
          };

          // Remove undefined values
          Object.keys(setDoc).forEach((k) => setDoc[k] === undefined && delete setDoc[k]);
          const existing = byDeal.get(deal.id);
          const incoming = { ...setDoc, deal_id: deal.id,
            _id: existing?._id || new ObjectId(createHash('sha256').update(`flwup:${rooftop.id}:${deal.id}`).digest('hex').slice(0, 24)),
            ai_status: 'active', createdAt: new Date(), diary_entries: [{ date: new Date().toISOString(),
              author: 'FLWUP Sync', note: `Synced from FLWUP Dashboard (${rooftop.name})` }] };
          if (!existing) {
            // Do not create brand-new leads in Good Showroom from already-sold/delivered/lost FLWUP records
            // or from post-delivery FLWUP activity on a customer already marked sold/lost.
            const matchesClosed = (formattedPhone && closedPhones.has(phoneKey(formattedPhone))) ||
              (formattedEmail && closedEmails.has(formattedEmail));
            if (isClosedOrDelivered || matchesClosed) continue;
            newOperations.push({ updateOne: { filter: { _id: incoming._id }, update: { $setOnInsert: incoming }, upsert: true } });
            continue;
          }
          if (existing.merged_into) {
            const primary = await refreshSourceAlias(db, existing.merged_into, incoming);
            if (primary) updatedIds.add(String(primary._id));
            continue;
          }
          if (['sold', 'lost'].includes(existing.status)) continue;
          if (formattedPhone && phoneKey(formattedPhone) !== phoneKey(existing.customer_phone) && !existing.booran_edited_fields?.includes('customer_phone')) {
            const result = await updateUniqueMobile(db, existing, formattedPhone, syncActor, session => db.collection('leads').findOneAndUpdate({
              _id: existing._id, dealership_name: rooftop.name, merged_into: { $exists: false },
              status: { $nin: ['sold', 'lost'] }, booran_edited_fields: { $ne: 'customer_phone' },
            }, { $set: { customer_phone: formattedPhone } }, { session, returnDocument: 'after' }));
            if (result.lead) updatedIds.add(String(result.lead._id));
            if (result.duplicate && result.reviewChanged !== false) rooftopReviews++;
          }
          delete setDoc.customer_phone;
          if (inboundReleaseAt(existing)) delete setDoc.owner_name;
          const userFields = ['customer_name', 'customer_phone', 'customer_email', 'vehicle_make', 'vehicle_model', 'status', 'owner_name'];
          const fields = Object.fromEntries(Object.entries(setDoc).map(([key, value]) => {
            if (!userFields.includes(key)) return [key, { $literal: value }];
            const edited = { $in: [key, { $ifNull: ['$booran_edited_fields', []] }] };
            const preserve = key === 'owner_name' ? { $or: [edited, { $ne: [{ $ifNull: ['$assigned_at', null] }, null] },
              { $ne: [{ $ifNull: ['$owner_id', null] }, null] }] } :
              key === 'customer_email' && !value ? true : edited;
            return [key, { $cond: [preserve, `$${key}`, { $literal: value }] }];
          }));

          const set = {
            ...fields,
            ai_status: { $ifNull: ['$ai_status', 'active'] },
            diary_entries: { $ifNull: ['$diary_entries', { $literal: incoming.diary_entries }] },
            createdAt: { $ifNull: ['$createdAt', '$$NOW'] },
          };
          const changed = Object.entries(set).filter(([field]) => field !== 'updatedAt')
            .map(([field, expression]) => ({ $ne: [{ $ifNull: [`$${field}`, null] }, { $ifNull: [expression, null] }] }));
          ops.push({ updateOne: {
            filter: { _id: existing._id, dealership_name: rooftop.name, merged_into: { $exists: false },
              status: { $nin: ['sold', 'lost'] }, $expr: { $or: changed } },
            update: [{ $set: set }],
          } });
        }

        if (newOperations.length) {
          const result = await upsertImportedLeads(db, newOperations, { actor: syncActor });
          rooftopUpserted += result.upsertedCount;
          rooftopReviews += result.mergeReviews;
          for (const id of result.updatedIds) updatedIds.add(id);
        }
        if (ops.length) {
          const leads = db.collection('leads');
          const result = await leads.bulkWrite(ops, { ordered: false });
          if (result.modifiedCount) {
            const updated = await leads.find({ _id: { $in: ops.map(op => op.updateOne.filter._id) }, updatedAt: new Date(startTime) },
              { projection: { _id: 1 } }).toArray();
            for (const row of updated) updatedIds.add(String(row._id));
          }
        }
      }

      rooftopResults.push({ ...resultSite, deals: deals.length, inserted: rooftopUpserted,
        updated: updatedIds.size, mergeReviews: rooftopReviews, skippedConflicts, repeated });
      console.log(`FLWUP ${rooftop.name}: ${rooftopUpserted} new, ${updatedIds.size} updated, ${rooftopReviews} merge reviews.`);
    } catch (error) {
      rooftopResults.push({ ...resultSite, deals: deals.length, inserted: rooftopUpserted,
        updated: updatedIds.size, mergeReviews: rooftopReviews, skippedConflicts, repeated, error: error.message });
    }
    totalUpserted += rooftopUpserted;
    totalModified += updatedIds.size;
    totalReviews += rooftopReviews;
  }

  const durationMs = Date.now() - startTime;
  const totalInDb = await db.collection('leads').countDocuments();

  // Record in feedlogs
  const hasErrors = rooftopResults.some(result => result.error || result.accountResults?.some(account => account.error));
  const success = !hasErrors && rooftopResults.some(result => !result.skipped);
  const logDoc = {
    feedType: 'FLWUP_LEADS_SYNC',
    scheduledWindow: 'FLWUP Dashboard API',
    status: success ? 'SUCCESS' : 'ERROR',
    totalPentanaRows: totalDeals,
    totalWebsiteRows: totalDeals,
    reconciledCount: totalDeals,
    quarantinedCount: totalSkippedConflicts,
    newArrivalsCount: totalUpserted,
    soldExitsCount: 0,
    priceChangesCount: totalModified,
    durationMs,
    notes: `FLWUP: ${totalDeals} deals checked, ${totalUpserted} new, ${totalModified} updated, ${totalReviews} merge reviews, ${totalSkippedConflicts} conflicts skipped.`,
    rooftopResults,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  try {
    await db.collection('feedlogs').insertOne(logDoc);
  } catch (logErr) {
    console.warn('Could not write feedlog:', logErr.message);
  }

  return {
    success,
    rooftopsProcessed: rooftopResults.filter(result => !result.skipped && !result.error).length,
    dealsProcessed: totalDeals,
    inserted: totalUpserted,
    updated: totalModified,
    mergeReviews: totalReviews,
    skippedConflicts: totalSkippedConflicts,
    totalInDb,
    durationMs,
    rooftopResults,
  };
}

module.exports = {
  syncFlwupLeads,
  getValidFlwupToken,
  verifiedSnapshots,
  loadVerifiedSnapshots,
  conflictingDeals,
  ROOFTOPS,
};
