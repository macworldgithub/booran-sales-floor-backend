const { accountSites, isManager } = require('./roles');
const { isAllLocations, text } = require('./query');
const { fail } = require('./workflow-route');

const DASHBOARD_MAX_AGE = 60000;
let backgroundRefreshes = 0;
const backgroundLimit = 4;
const hasDashboardRefreshSlot = (reserved = 0) => backgroundRefreshes < backgroundLimit - reserved;

function dashboardScope(user, rooftop, settingsSite) {
  const role = user.role === 'super_admin' ? 'super_admin' : isManager(user) ? 'management' : user.role;
  const grants = accountSites(user).map(site => site.toLowerCase()).sort();
  const site = isAllLocations(rooftop) ? '' : text(rooftop).toLowerCase();
  return [role, isManager(user) ? null : user.id, grants, user.allocationOnly, user.viewCost, site, settingsSite];
}

function dashboardRequestScope(req, settingsSite) {
  return [req.app?.locals.dashboardNamespace ?? req.dashboardNamespace ?? 0, ...dashboardScope(req.user, req.query.rooftop, settingsSite)];
}

function dashboardMode(req) {
  if (req.query.snapshot === 'true') return 'snapshot';
  return req.query.snapshot === 'refresh' ? 'refresh' : 'live';
}

function store(map, key, entry, limit) {
  map.delete(key);
  if (map.size >= limit) map.delete(map.keys().next().value);
  map.set(key, entry);
}

function createDashboardCache({ refreshAfter, maxAge = DASHBOARD_MAX_AGE, liveAge, limit = 8, summaryLimit = 160,
  project = data => data, clock = () => Date.now() }) {
  const summaries = new Map();
  const details = new Map();
  const inFlight = new Map();
  let generation = 0;
  let clearedAt = 0;

  function compute(key, build, keepDetails) {
    const version = generation;
    const startedAt = clock();
    const task = { version, startedAt, keepDetails };
    task.pending = Promise.resolve().then(() => build(new Date(startedAt))).then(data => {
      if (version >= clearedAt) {
        const entry = { data, startedAt, finishedAt: clock(), version, retryAt: 0 };
        store(summaries, key, { ...entry, data: project(data) }, summaryLimit);
        if (task.keepDetails) store(details, key, entry, limit);
      }
      return data;
    }).finally(() => inFlight.delete(key));
    inFlight.set(key, task);
    return task;
  }

  function read(key, build, mode = 'live') {
    const useSnapshot = mode === 'snapshot';
    const entry = summaries.get(key);
    const now = clock();
    const age = entry ? now - entry.startedAt : Infinity;
    const current = entry?.version === generation;
    const running = inFlight.get(key);

    function precompute() {
      backgroundRefreshes++;
      return compute(key, build, false).pending.catch(error => {
        if (entry) entry.retryAt = clock() + 5000;
        throw error;
      }).finally(() => { backgroundRefreshes--; });
    }

    if (mode === 'warm') {
      if ((!entry || age >= refreshAfter) && !running && (!entry || now >= entry.retryAt) && hasDashboardRefreshSlot(1)) {
        return precompute();
      }
      return Promise.resolve();
    }

    if (entry && useSnapshot && age < maxAge) {
      store(summaries, key, entry, summaryLimit);
      if ((!current || age >= refreshAfter) && now >= entry.retryAt && !running && hasDashboardRefreshSlot()) void precompute().catch(() => {});
      return Promise.resolve(entry.data);
    }

    const detail = details.get(key);
    if (mode === 'live' && detail?.version === generation && now - detail.finishedAt < liveAge) return Promise.resolve(detail.data);
    if (running && !useSnapshot && running.version !== generation) return running.pending.catch(() => {}).then(() => read(key, build, mode));
    const task = running || compute(key, build, true);
    if (mode === 'live') task.keepDetails = true;
    if (mode === 'live') return task.pending;
    return task.pending.then(data => {
      if (clock() - task.startedAt >= maxAge) fail(503, 'The dashboard is still preparing current data. Please retry.');
      return mode === 'snapshot' ? project(data) : data;
    });
  }

  return {
    read,
    invalidate() { generation++; },
    clear() { summaries.clear(); details.clear(); clearedAt = ++generation; },
    get size() { return summaries.size; },
    get freshCount() { return [...summaries.values()].filter(entry => clock() - entry.startedAt < maxAge).length; },
  };
}

module.exports = { createDashboardCache, dashboardScope, dashboardRequestScope, dashboardMode, hasDashboardRefreshSlot };
