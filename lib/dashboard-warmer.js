const { publicUser, validUser } = require('./auth');
const { accountSites, canAccessSite, isManager } = require('./roles');
const { LOCATION_GROUPS, DASHBOARD_LOCATION_GROUPS, isAllLocations } = require('./query');
const { dashboardViewKey, dashboardWasViewed, dashboardAudienceKey, dashboardAudienceIsActive,
  hasDashboardRefreshSlot, noteDashboardAudience } = require('./dashboard-cache');
const { route, fail } = require('./workflow-route');
const { load, trafficCache } = require('./daily-traffic');
const { loadReport, cache: dpCache } = require('./dp/report');
const { fetchReport, reportSettingsSite, caches: pulseCache } = require('./crm-report');

const groups = Object.entries(DASHBOARD_LOCATION_GROUPS);
const clusterSites = groups.flatMap(([, sites]) => sites);
const southMorangKeys = ['byd south morang', 'south morang hyundai', 'south morang kia', 'south morang lepas', 'chery south morang'];
const all = 'All Locations';

function dashboardLocations(user, directory) {
  const admin = user.role === 'super_admin';
  const grants = accountSites(user);
  const legacyGroup = grants.some(site => site.toLowerCase() === 'south morang');
  const names = new Map();
  for (const site of [...directory, ...grants, ...clusterSites]) {
    const name = typeof site === 'string' ? site.trim() : '';
    const key = name.toLowerCase();
    if (!isAllLocations(name) && !Object.hasOwn(LOCATION_GROUPS, key) && canAccessSite(user, name) && !names.has(key)) names.set(key, name);
  }
  const onlySouthMorangSites = !admin && !legacyGroup && names.size > 0 && [...names.keys()].every(key => southMorangKeys.includes(key));
  const home = user.site.trim().toLowerCase();
  const visibleGroups = groups.filter(([, sites]) => sites.every(site => names.has(site.toLowerCase())));
  const homeGroup = visibleGroups.find(([group, sites]) => group.toLowerCase() === home || sites.some(site => site.toLowerCase() === home));
  const primary = homeGroup?.[0] ?? visibleGroups[0]?.[0];
  const defaultSite = primary && !admin && (southMorangKeys.includes(home) || home === 'south morang' || onlySouthMorangSites)
    ? primary : onlySouthMorangSites ? names.get(southMorangKeys.find(key => names.has(key))) : all;
  const scopes = new Set([defaultSite, ...visibleGroups.map(([group]) => group), ...names.values(), ...(onlySouthMorangSites ? [] : [all])]);
  return [...scopes];
}

function dashboardJobs(users, directory, dashboardNamespace) {
  const jobs = new Map();
  for (const row of users) {
    if (!validUser(row) || (!isManager(row) && row.role !== 'sales_consultant')) continue;
    const user = publicUser(row);
    const locations = dashboardLocations(user, directory);
    for (const [index, rooftop] of locations.entries()) {
      const req = { user, query: { rooftop }, dashboardNamespace };
      const audienceKey = dashboardAudienceKey(req);
      const reports = isManager(user) ? ['today', 'dp', 'pulse'] : ['today', 'pulse'];
      for (const name of reports) {
        const settings = name === 'dp' ? undefined : reportSettingsSite(req);
        const key = dashboardViewKey(name, req, settings);
        const priority = index === 0 ? 0 : 1;
        const existing = jobs.get(key);
        if (existing) {
          existing.viewers++;
          existing.priority = Math.min(existing.priority, priority);
        } else {
          const mode = name === 'dp' ? 'warm-dp' : isManager(user) ? 'warm' : 'warm-personal';
          jobs.set(key, { key, audienceKey, name, req, priority, mode, viewers: 1 });
        }
      }
    }
  }
  return [...jobs.values()].sort((a, b) => a.priority - b.priority || b.viewers - a.viewers);
}

function installPreparedDashboards(router) {
  router.get('/dashboard/summaries', route(async (req, res) => {
    const manager = isManager(req.user);
    if (!manager && req.user.role !== 'sales_consultant') fail(403, 'A sales account is required.');
    let sites;
    try { sites = JSON.parse(req.query.sites || '[]'); } catch { fail(400, 'Choose valid dashboard sites.'); }
    if (!Array.isArray(sites) || sites.length > 12 || sites.some(site => typeof site !== 'string' || !site.trim() || site.length > 120)) {
      fail(400, 'Choose up to 12 dashboard sites.');
    }
    noteDashboardAudience(req);
    const visible = [...new Set(sites)].filter(site => {
      if (site === all) return true;
      if (Object.hasOwn(DASHBOARD_LOCATION_GROUPS, site)) return DASHBOARD_LOCATION_GROUPS[site].every(member => canAccessSite(req.user, member));
      return !Object.hasOwn(LOCATION_GROUPS, site.toLowerCase()) && canAccessSite(req.user, site);
    });
    const data = await Promise.all(visible.map(async rooftop => {
      const scoped = { app: req.app, user: req.user, query: { rooftop } };
      const [today, dp, pulse] = await Promise.all([
        load(scoped, undefined, 'prepared'),
        manager ? loadReport(scoped, undefined, undefined, undefined, 'prepared') : undefined,
        manager ? fetchReport(scoped, undefined, 'prepared') : undefined,
      ]);
      return { rooftop, today, dp, pulse: pulse?.report };
    }));
    res.set('Cache-Control', 'private, no-store');
    res.json({ success: true, data });
  }));
}

function createDashboardWarmer({ database, inventory, reporting, personalReporting, reportingInventory, warranty, dashboardNamespace }) {
  let jobs = [];
  let cursor = 0;
  let catalogUntil = 0;
  let lastLog = 0;
  let checking = false;
  const run = {
    today: (req, db, mode) => load(req, db, mode),
    dp: (req, db, mode) => loadReport(req, db, reportingInventory, warranty, mode),
    pulse: (req, db, mode) => fetchReport(req, db, mode),
  };
  const available = () => ['warm', 'warm-dp', 'warm-personal'].some(hasDashboardRefreshSlot);
  function precompute(job, prioritize = false) {
    const mode = prioritize && job.mode === 'warm' && hasDashboardRefreshSlot('warm-active') ? 'warm-active' : job.mode;
    if (!hasDashboardRefreshSlot(mode)) return;
    const db = mode === 'warm-personal' ? personalReporting : reporting;
    void run[job.name](job.req, db, mode).catch(error => console.warn(`${job.name} dashboard precompute failed:`, error.name));
  }

  return async function warmDashboards() {
    if (checking) return;
    checking = true;
    try {
      const now = Date.now();
      if (now >= catalogUntil) {
        catalogUntil = now + 60000;
        const [crm, stock] = await Promise.all([database(), inventory()]);
        const [users, crmSites, stockSites] = await Promise.all([
          crm.collection('users').find({ active: true }, { projection: { _id: 1, name: 1, email: 1, role: 1, site: 1,
            allowedSites: 1, allocation_only: 1, viewCost: 1 } }).toArray(),
          crm.collection('rooftops').find({}, { projection: { name: 1 } }).limit(500).toArray(),
          stock.collection('rooftops').find({}, { projection: { name: 1 } }).limit(500).toArray(),
        ]);
        const next = dashboardJobs(users, [...crmSites, ...stockSites].map(row => row.name), dashboardNamespace);
        const currentKey = jobs[cursor]?.key;
        cursor = Math.max(0, next.findIndex(job => job.key === currentKey));
        jobs = next;
      }

      const prioritized = new Set();
      for (const job of jobs) {
        if (!dashboardWasViewed(job.key, now)) continue;
        prioritized.add(job.key);
        precompute(job, true);
      }
      for (const job of jobs) {
        if (prioritized.has(job.key) || !dashboardAudienceIsActive(job.audienceKey, now)) continue;
        prioritized.add(job.key);
        precompute(job, true);
      }
      for (let scanned = 0; scanned < jobs.length && available(); scanned++) {
        const job = jobs[cursor];
        cursor = (cursor + 1) % jobs.length;
        if (!prioritized.has(job.key)) precompute(job);
      }
      if (now - lastLog >= 60000) {
        lastLog = now;
        console.log(`Dashboard summaries ready: Today ${trafficCache.freshCount}, Dealer Principal ${dpCache.freshCount}, Pulse ${pulseCache.freshCount}. Default and site scopes queued: ${jobs.length}.`);
      }
    } catch (error) {
      console.warn('Dashboard precompute could not check reporting access:', error.name);
    } finally {
      checking = false;
    }
  };
}

module.exports = { createDashboardWarmer, dashboardJobs, installPreparedDashboards };
