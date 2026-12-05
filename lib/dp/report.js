const { isManager, canAccessSite } = require('../roles');
const { locationCondition, isAllLocations, LOCATION_GROUPS } = require('../query');
const { fail } = require('../workflow-route');
const { windowFor, defaultSettings, key, sum, number, inRange, dayKey, shiftDay } = require('./common');
const { salesEvents, salesMetrics } = require('./sales');
const { inventoryMetrics } = require('./inventory');
const { serviceMetrics } = require('./service');
const { inventoryTurn } = require('./snapshots');
const { MODULES } = require('./validation');
const { calendarDay } = require('../pulse');
const { readReportDocuments } = require('../report-reads');
const { inboundHoldQuery } = require('../inbound-lead-workday');
const { createDashboardCache, dashboardRequestScope, noteDashboardView } = require('../dashboard-cache');
const cache = createDashboardCache({ refreshAfter: 27000, liveAge: 60000, limit: 6, project: ({ _rows, ...summary }) => summary });
const limits = { leads: 50000, deals: 50000, vehicles: 50000, dp_sales_events: 50000, dp_service_entries: 25000, service_bookings: 50000, dp_inventory_snapshots: 25000, warranty_cases: 25000 };

const FLAG_REASON_LABELS = {
  MISSING_SHOT: 'Missing Required Photo / Angle',
  UNREADABLE_VIN: 'Unreadable VIN Plate / Angle',
  WRONG_ANGLE: 'Wrong Photo Angle',
  NO_SERIAL: 'Missing Serial Number Photo',
  NO_DTC: 'Missing VDS / DTC Scanner Confirmation',
  VIDEO_TOO_SHORT: 'Video Below Minimum Duration',
  POOR_LIGHTING_BLUR: 'Poor Lighting / Blurry Image',
  INCORRECT_MEDIA_TYPE: 'Incorrect Media Format / Audio',
  OTHER: 'Other Discrepancy Noted by Clerk',
};

function mapWarrantySite(caseDoc) {
  const s = String(caseDoc.siteName || caseDoc.siteId || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (s.includes('hyundai')) return 'South Morang Hyundai';
  if (s.includes('kia')) return 'South Morang Kia';
  if (s.includes('byd')) return 'BYD South Morang';
  if (s.includes('chery')) return 'Chery South Morang';
  if (s.includes('lepas')) return 'South Morang Lepas';
  return caseDoc.siteName || 'South Morang';
}

function matchesDealership(caseDoc, targetSite) {
  if (!targetSite || targetSite === 'All Locations') return true;
  const mapped = mapWarrantySite(caseDoc);
  if (mapped.toLowerCase() === targetSite.toLowerCase()) return true;
  const mClean = mapped.toLowerCase().replace(/[^a-z0-9]/g, '');
  const tClean = targetSite.toLowerCase().replace(/[^a-z0-9]/g, '');
  return mClean === tClean || (mClean.includes('southmorang') && tClean.includes('southmorang') && (
    (mClean.includes('hyundai') && tClean.includes('hyundai')) ||
    (mClean.includes('kia') && tClean.includes('kia')) ||
    (mClean.includes('byd') && tClean.includes('byd')) ||
    (mClean.includes('chery') && tClean.includes('chery'))
  ));
}

async function bounded(db, collection, query, projection, batchSize = 2000) {
  const options = { projection };
  if (batchSize) options.batchSize = batchSize;
  const rows = await db.collection(collection).find(query, options).limit((limits[collection] || 25000) + 1).toArray();
  if (rows.length > (limits[collection] || 25000)) fail(413, 'This report exceeds the reporting limit. Select a smaller site or reporting period.');
  return rows;
}
async function boundedBatches(db, name, query, projection, group) {
  if (!group) return bounded(db, name, query, projection);
  const ids = (await bounded(db, name, query, { _id: 1 }, 10000)).map(row => row._id);
  const batchSize = 1000, parallelBatches = 6, collection = db.collection(name), result = [];
  for (let start = 0; start < ids.length; start += batchSize * parallelBatches) {
    const reads = [];
    for (let offset = start; offset < Math.min(start + batchSize * parallelBatches, ids.length); offset += batchSize) {
      reads.push(readReportDocuments(collection, ids.slice(offset, offset + batchSize), projection));
    }
    for (const rows of await Promise.all(reads)) result.push(...rows);
  }
  return result;
}
const visible = data => { const { _rows, ...publicData } = data; return publicData; };

async function buildReport(req, crm, inventory, warranty, now = new Date()) {
  if (!isManager(req.user)) fail(403, 'Dealer Principal reporting requires a management account.');
  const range = windowFor(req.query, now);
  const salesEarliest = [range.previousFrom, range.velocityFrom].sort()[0];
  const serviceEarliest = range.serviceFrom;
  const unfilteredReq = { ...req, query: { ...req.query, rooftop: 'All Locations' } };
  const databases = Promise.all([crm(req), inventory(req), crm(unfilteredReq), inventory(unfilteredReq)]);
  const warrantyConnection = warranty
    ? Promise.resolve(typeof warranty === 'function' ? warranty(req).catch(() => null) : warranty)
    : databases.then(([, , allCrm]) => allCrm?.client ? allCrm.client.db('booran_warranty') : null);

  const warrantyPromise = warrantyConnection.then(warrantyDb => warrantyDb ? bounded(warrantyDb, 'warranty_cases', {
    $or: [
      { siteId: { $regex: /south_morang/i } },
      { siteName: { $regex: /south morang/i } },
    ],
  }, {
    _id: 1, id: 1, caseNumber: 1, roNumber: 1, repairOrderNumber: 1, claimNumber: 1,
    siteId: 1, siteName: 1, status: 1, make: 1, model: 1, year: 1, vin: 1,
    technicianName: 1, concernTitle: 1, faultCategory: 1, flagHistory: 1,
    createdAt: 1, submittedAt: 1, closedAt: 1, updatedAt: 1
  }) : []).catch(() => []);

  const [db, stockDb, allCrm, allStock] = await databases;
  const group = isAllLocations(req.query.rooftop) || Object.hasOwn(LOCATION_GROUPS, key(req.query.rooftop));
  const [leads, deals, vehicles, feedSales, serviceRows, bookings, settings, crmSites, stockSites, snapshots, rawWarrantyCases] = await Promise.all([
    boundedBatches(db, 'leads', { merged_into: { $exists: false }, $or: [
      { created_at: { $gte: salesEarliest } }, { created_at: { $gte: new Date(salesEarliest) } },
      { source_created_at: { $gte: salesEarliest } }, { createdAt: { $gte: new Date(salesEarliest) } },
      { 'stage_history.at': { $gte: salesEarliest } }, { sold_at: { $gte: salesEarliest } }, { 'loss_review.reviewed_at': { $gte: salesEarliest } },
    ] }, { _id: 1, deal_id: 1, dealership_name: 1, created_at: 1, createdAt: 1, source_created_at: 1,
      status: 1, 'stage_history.to': 1, 'stage_history.at': 1, sold_at: 1, 'loss_review.status': 1, 'loss_review.reviewed_at': 1, owner_id: 1, owner_name: 1, vehicle_make: 1, vehicle_model: 1, vehicle_vin: 1, vehicle_type: 1, stock_number: 1, 'sms_campaign.active': 1, source_active: 1 }, group),
    bounded(db, 'deals', { $or: [{ status: 'completed', completed_at: { $gte: salesEarliest } }, { status: 'registered' }] }, { _id: 1, lead_id: 1, dealership: 1, status: 1, completed_at: 1, owner_id: 1, owner_name: 1, stock_key: 1, stockNumber: 1, vin: 1, make: 1, model: 1, category: 1, gross_cents: 1, sale_price_cents: 1 }),
    boundedBatches(stockDb, 'vehicles', { salesFloorHidden: { $ne: true } }, { _id: 1, rooftopName: 1, status: 1, stockNumber: 1, vin: 1, make: 1, model: 1, category: 1, dateInStock: 1, daysInStock: 1, vehicleCost: 1, totalStockCost: 1, advertisedPrice: 1, availableOnlineAt: 1, stockExitedAt: 1 }, group),
    bounded(db, 'dp_sales_events', { date: { $gte: salesEarliest } }),
    bounded(db, 'dp_service_entries', { date: { $gte: dayKey(serviceEarliest), $lte: range.last } }),
    bounded(db, 'service_bookings', { starts_at: { $gte: range.from } }, { _id: 1, dealership: 1, status: 1, starts_at: 1 }),
    db.collection('dp_settings').find({}).limit(500).toArray(),
    allCrm.collection('rooftops').find({}, { projection: { name: 1 } }).limit(500).toArray(),
    allStock.collection('rooftops').find({}, { projection: { name: 1 } }).limit(500).toArray(),
    bounded(db, 'dp_inventory_snapshots', { date: { $gte: dayKey(range.velocityFrom), $lte: range.today } }),
    warrantyPromise,
  ]);
  const availableSites = [...new Map([...crmSites, ...stockSites].map(row => row.name).filter(name => typeof name === 'string' && !Object.hasOwn(LOCATION_GROUPS, key(name)) && canAccessSite(req.user, name)).map(name => [key(name), name.trim()])).values()].sort();
  const dataSites = [...leads.map(row => row.dealership_name), ...deals.map(row => row.dealership), ...vehicles.map(row => row.rooftopName), ...serviceRows.map(row => row.dealership), ...feedSales.map(row => row.dealership)];
  for (const name of dataSites) if (name && canAccessSite(req.user, name) && !availableSites.some(site => key(site) === key(name))) availableSites.push(name);
  availableSites.sort();
  const condition = !isAllLocations(req.query.rooftop) && locationCondition(req.query.rooftop);
  const matcher = condition && new RegExp(condition.$regex, condition.$options);
  const sites = availableSites.filter(site => !matcher || matcher.test(site));
  if (condition && !sites.length) fail(403, 'This dealership is unavailable in your reporting scope.');
  const siteKeys = new Set(sites.map(key));
  const filter = (rows, field) => rows.filter(row => siteKeys.has(key(row[field])));
  const input = { leads: filter(leads, 'dealership_name'), deals: filter(deals, 'dealership'), vehicles: filter(vehicles, 'rooftopName'), feedSales: filter(feedSales, 'dealership') };
  const completedStocks = new Set(input.deals.filter(row => row.status === 'completed').map(row => String(row.stock_key)));
  input.vehicles = input.vehicles.map(row => completedStocks.has(String(row._id)) ? { ...row, status: 'Sold' } : row);
  const events = salesEvents(input, now), settingsBySite = new Map(settings.map(row => [key(row.dealership), { ...defaultSettings(), ...row }]));
  const siteSettings = site => settingsBySite.get(key(site)) || defaultSettings();
  const groupSettings = { ...defaultSettings(), ...(['monthlyUnitsTarget', 'annualUnitsTarget', 'grossTargetCents'].reduce((result, field) => {
    const values = sites.map(site => siteSettings(site)[field]); result[field] = values.length && values.every(value => number(value) !== null) ? sum(values) : null; return result;
  }, {})) };
  const config = sites.length === 1 ? siteSettings(sites[0]) : groupSettings;
  const sales = salesMetrics(events, input.leads, config, range);
  const stock = inventoryMetrics(input.vehicles, events, input.leads, config, range, now);
  const velocityEnd = calendarDay(range.today).$lt;
  Object.assign(stock, inventoryTurn(snapshots, sites, range.today, sum(events.filter(row => inRange(row.at, range.velocityFrom, velocityEnd)).map(row => row.units))));

  // Filter warranty cases for South Morang within current reporting period / selected scope
  const siteWarrantyCases = (rawWarrantyCases || []).filter(c => sites.some(site => matchesDealership(c, site)));
  const service = serviceMetrics(filter(serviceRows, 'dealership'), filter(bookings, 'dealership'), config.serviceTargets, range, siteWarrantyCases);

  const benchmarks = sites.map(site => {
    const localEvents = events.filter(row => key(row.dealership) === key(site)), localLeads = input.leads.filter(row => key(row.dealership_name) === key(site));
    const localSales = salesMetrics(localEvents, localLeads, siteSettings(site), range);
    const localStock = inventoryMetrics(input.vehicles.filter(row => key(row.rooftopName) === key(site)), localEvents, localLeads, siteSettings(site), range, now);
    Object.assign(localStock, inventoryTurn(snapshots, [site], range.today, sum(localEvents.filter(row => inRange(row.at, range.velocityFrom, velocityEnd)).map(row => row.units))));
    const localWarrantyCases = (rawWarrantyCases || []).filter(c => matchesDealership(c, site));
    const localService = serviceMetrics(serviceRows.filter(row => key(row.dealership) === key(site)), bookings.filter(row => key(row.dealership) === key(site)), siteSettings(site).serviceTargets, range, localWarrantyCases);
    return { site, units: localSales.units, target: localSales.target, attainment: localSales.attainment, grossCents: localSales.grossCents, financialCoverage: localSales.financialCoverage,
      conversion: localSales.conversion, stockUnits: localStock.units, stockValueCents: localStock.valueCents, daysSupply: localStock.daysSupply, turnProxy: localStock.annualizedTurnProxy, inventoryTurn: localStock.annualizedTurn,
      csi: localService.csi, serviceRevenueCents: localService.revenueCents, signal: localSales.signal,
      warrantySubmitted: localService.warrantySubmitted,
      warrantyFlagged: localService.warrantyFlagged,
      warrantyActiveFlags: localService.warrantyActiveFlags,
      warrantyTotal: localService.warrantyTotal,
    };
  });
  const alerts = [];
  if (sales.signal === 'red' || sales.signal === 'amber') alerts.push({ id: 'sales-pace', module: 'sales', tone: sales.signal, title: 'Sales behind target pace', detail: `${sales.units} sold against ${sales.paceTarget} expected by this date.` });
  if (sales.conversion !== null && sales.conversion < config.conversionTarget) alerts.push({ id: 'conversion', module: 'sales', tone: 'amber', title: 'Conversion below target', detail: `${sales.conversion}% against ${config.conversionTarget}% target. Review the enquiry cohort.` });
  if (config.grossTargetCents > 0 && sales.financialCoverage === 100 && sales.grossCents < config.grossTargetCents) alerts.push({ id: 'gross-target', module: 'sales', tone: 'amber', title: 'Gross profit below period target', detail: 'Recorded gross profit is below the configured reporting-period target.' });
  if (stock.aging.length) alerts.push({ id: 'aged-stock', module: 'inventory', tone: 'red', title: 'Aging stock needs review', detail: `${stock._rows.filter(row => row.days > config.agingWarningDays).length} units exceed ${config.agingWarningDays} days.` });
  if (stock.hotModels.length) alerts.push({ id: 'hot-models', module: 'inventory', tone: 'green', title: 'Demand and supply opportunities', detail: `${stock.hotModels.length} models have high enquiry demand or low supply against sales velocity.` });
  if (service.health === 'red') alerts.push({ id: 'service-targets', module: 'service', tone: 'red', title: 'Service KPIs need attention', detail: 'One or more recorded service KPIs are below their configured target.' });
  if (service.warrantyActiveFlags > 0) {
    alerts.push({
      id: 'warranty-flags',
      module: 'service',
      tone: 'amber',
      title: 'Warranty cases flagged',
      detail: `${service.warrantyActiveFlags} active warranty evidence flag(s) requiring review across South Morang sites.`,
    });
  }

  const metricValues = { units: sales.units, grossCents: sales.grossCents, averageGrossCents: sales.averageGrossCents, conversion: sales.conversion, closeRatio: sales.closeRatio,
    stockUnits: stock.units, stockValueCents: stock.valueCents, daysSupply: stock.daysSupply, csi: service.csi, technicianEfficiency: service.technicianEfficiency, retention: service.retention, serviceRevenueCents: service.revenueCents };
  const customKpis = config.customKpis.map(kpi => ({ ...kpi, value: metricValues[kpi.metric] ?? null, signal: metricValues[kpi.metric] == null ? 'unknown' : (kpi.direction === 'above' ? metricValues[kpi.metric] >= kpi.target : metricValues[kpi.metric] <= kpi.target) ? 'green' : 'red' }));

  const warrantyRows = siteWarrantyCases.map(c => {
    const site = mapWarrantySite(c);
    const flags = (c.flagHistory || []).map(f => ({
      reasonCode: f.reasonCode,
      reasonLabel: FLAG_REASON_LABELS[f.reasonCode] || f.reasonCode || 'Discrepancy',
      instruction: f.instruction || '',
      flaggedAt: f.flaggedAt,
      flaggedBy: f.flaggedBy || '',
      resolvedAt: f.resolvedAt || null,
    }));
    return {
      id: String(c._id),
      caseNumber: c.id || c.caseNumber || (c.roNumber ? `RO-${c.roNumber}` : String(c._id).slice(-8)),
      roNumber: c.roNumber || c.repairOrderNumber || '',
      claimNumber: c.claimNumber || '',
      site,
      siteId: c.siteId,
      dealership: site,
      date: dayKey(c.createdAt || new Date()),
      createdAt: c.createdAt ? new Date(c.createdAt).toISOString() : new Date().toISOString(),
      submittedAt: c.submittedAt ? new Date(c.submittedAt).toISOString() : null,
      status: c.status || 'Draft',
      make: c.make || '',
      model: c.model || '',
      year: c.year || '',
      vin: c.vin || '',
      technicianName: c.technicianName || '',
      concernTitle: c.concernTitle || '',
      faultCategory: c.faultCategory || '',
      flagCount: flags.length,
      activeFlags: flags.filter(f => !f.resolvedAt).length,
      flagHistory: flags,
    };
  });

  return { computedAt: now.toISOString(), timezone: range.timezone, range, availableSites, sites, settings: config, settingsRevision: config.revision || 0,
    modules: MODULES, sales: visible(sales), inventory: visible(stock), service: visible(service), benchmarks, alerts, customKpis,
    sources: [
      { name: 'Sales Floor CRM', state: 'connected', detail: 'Live CRM outcomes and completed deals' },
      { name: 'Sales Floor inventory', state: 'connected', detail: 'Current stock and the existing stock feed' },
      { name: 'Sales Floor service & warranty', state: (service.records || service.warrantyTotal) ? 'connected' : 'awaiting-data', detail: service.warrantyTotal ? `Live Booran Warranty feed (${service.warrantyTotal} South Morang cases, ${service.warrantySubmitted} submitted, ${service.warrantyActiveFlags} active flags)` : 'Enter service measurements to populate CSI, revenue and efficiency.' },
      { name: 'DMS sales feed', state: process.env.DP_DMS_FEED_URL ? 'configured' : 'optional', detail: 'Optional additional sales source; existing Sales Floor data is used immediately.' }
    ],
    definitions: { sales: 'Completed deals, DMS sales and directly marked Sold CRM outcomes are reconciled by site, date and vehicle/customer reference. Unknown gross remains unavailable; financial coverage is shown.',
      conversion: 'Sold enquiries / enquiries first received in this reporting period. Close ratio is unique won customer/opportunity outcomes / (won outcomes + approved losses).',
      inventory: 'Inventory is current, independent of the sales reporting period. Days supply uses the latest 30 Melbourne calendar days. Annualized unit turnover uses 30 daily observed stock balances; unavailable until all 30 exist. Current-stock velocity is a separate proxy.',
      service: 'CSI, efficiency, repairs and retention use weighted totals and sample counts from Sales Floor service entries. Warranty cases and active flags are ingested live from the Booran Warranty evidence backend for South Morang sites. Missing observations are unavailable, not zero.',
      comparisons: 'Sales variance compares an equally long immediately preceding period. Site comparisons include only sites authorised for the signed-in manager.' },
    _rows: { sales: sales._rows, inventory: stock._rows, service: service._rows, warranty: warrantyRows } };
}

async function loadReport(req, crm, inventory, warranty, mode = 'live') {
  if (!isManager(req.user)) fail(403, 'Dealer Principal reporting requires a management account.');
  const now = new Date();
  const { mode: period, first, last, today } = windowFor(req.query, now);
  if (['summary', 'snapshot', 'refresh'].includes(mode) && period === 'mtd') noteDashboardView('dp', req);
  const id = JSON.stringify([...dashboardRequestScope(req), period, first, last, today, Boolean(inboundHoldQuery(now))]);
  return cache.read(id, startedAt => buildReport(req, crm, inventory, warranty, startedAt), mode);
}

module.exports = { buildReport, loadReport, cache, mapWarrantySite, matchesDealership };
