const { accountSites, isManager } = require('./roles');
const { isAllLocations, text } = require('./query');
const { fail } = require('./workflow-route');

// Leave a few seconds for delivery before the browser's one-minute cutoff.
const DASHBOARD_MAX_AGE = 55000;
const limits = { snapshot: 2, warm: 3, 'warm-active': 1, 'warm-dp': 1, 'warm-personal': 2 };
const backgroundRefreshes = Object.fromEntries(Object.keys(limits).map(mode => [mode, 0]));
const cooldown = { ...backgroundRefreshes };
const hasDashboardRefreshSlot = mode => backgroundRefreshes[mode] < limits[mode] && Date.now() >= cooldown[mode];
const activeViews = new Map();
const activeAudiences = new Map();

function dashboardViewerScope(user) {
  const role = user.role === 'super_admin' ? 'super_admin' : isManager(user) ? 'management' : user.role;
  const grants = accountSites(user).map(site => site.toLowerCase()).sort();
  return [role, isManager(user) ? null : user.id, grants, user.allocationOnly, user.viewCost];
}

function dashboardScope(user, rooftop, settingsSite) {
  const site = isAllLocations(rooftop) ? '' : text(rooftop).toLowerCase();
  return [...dashboardViewerScope(user), site, settingsSite];
}

function dashboardNamespace(req) {
  return req.app?.locals.dashboardNamespace ?? req.dashboardNamespace ?? 0;
}

function dashboardRequestScope(req, settingsSite) {
  return [dashboardNamespace(req), ...dashboardScope(req.user, req.query.rooftop, settingsSite)];
}

function dashboardViewKey(name, req, settingsSite) {
  return JSON.stringify([name, ...dashboardRequestScope(req, settingsSite)]);
}

function dashboardWasViewed(key, now) {
  return (activeViews.get(key) ?? -Infinity) > now - 180000;
}

function dashboardAudienceKey(req) {
  return JSON.stringify([dashboardNamespace(req), ...dashboardViewerScope(req.user)]);
}

function dashboardAudienceIsActive(key, now) {
  return (activeAudiences.get(key) ?? -Infinity) > now - 120000;
}

function noteDashboardAudience(req, now = Date.now()) {
  store(activeAudiences, dashboardAudienceKey(req), now, 300);
}

function noteDashboardView(name, req, settingsSite) {
  const now = Date.now();
  store(activeViews, dashboardViewKey(name, req, settingsSite), now, 300);
  noteDashboardAudience(req, now);
}

function dashboardMode(req) {
  if (req.query.snapshot === 'true') return 'snapshot';
  return req.query.snapshot === 'refresh' ? 'refresh' : 'summary';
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
  const retries = new Map();
  let generation = 0;
  let clearedAt = 0;

  function compute(key, build, keepDetails, background = false) {
    const version = generation;
    const startedAt = clock();
    const task = { version, startedAt, keepDetails, background };
    task.pending = Promise.resolve().then(() => build(new Date(startedAt))).then(data => {
      if (version >= clearedAt) {
        const entry = { data, startedAt, finishedAt: clock(), version };
        retries.delete(key);
        store(summaries, key, { ...entry, data: project(data) }, summaryLimit);
        if (task.keepDetails) store(details, key, entry, limit);
      }
      return data;
    }).finally(() => inFlight.delete(key));
    inFlight.set(key, task);
    return task;
  }

  function read(key, build, mode = 'live', canRecover = true) {
    const useSnapshot = mode === 'snapshot';
    const summaryRead = useSnapshot || mode === 'summary';
    const entry = summaries.get(key);
    const now = clock();
    const age = entry ? now - entry.startedAt : Infinity;
    if (mode === 'prepared') return Promise.resolve(age < maxAge ? entry.data : undefined);
    const current = entry?.version === generation;
    const running = inFlight.get(key);
    const canRetry = now >= (retries.get(key) ?? 0);

    function precompute(lane) {
      backgroundRefreshes[lane]++;
      return compute(key, build, false, true).pending.catch(error => {
        store(retries, key, clock() + 10000, summaryLimit);
        if (error.name === 'MongoWaitQueueTimeoutError') cooldown[lane] = Date.now() + 5000;
        throw error;
      }).finally(() => { backgroundRefreshes[lane]--; });
    }

    if (mode !== 'snapshot' && Object.hasOwn(limits, mode)) {
      if ((!entry || age >= refreshAfter) && !running && canRetry && hasDashboardRefreshSlot(mode)) {
        return precompute(mode);
      }
      return Promise.resolve();
    }

    if (entry && summaryRead && (useSnapshot || current) && age < maxAge) {
      store(summaries, key, entry, summaryLimit);
      if ((!current || age >= refreshAfter) && canRetry && !running && hasDashboardRefreshSlot('snapshot')) {
        void precompute('snapshot').catch(() => {});
      }
      return Promise.resolve(entry.data);
    }

    const detail = details.get(key);
    if (mode === 'live' && detail?.version === generation && now - detail.finishedAt < liveAge) return Promise.resolve(detail.data);
    if (running && !useSnapshot && running.version !== generation) return running.pending.catch(() => {}).then(() => read(key, build, mode, canRecover));
    const task = running || compute(key, build, true);
    if (mode === 'live') task.keepDetails = true;
    if (mode === 'live') return task.pending;
    return task.pending.then(data => {
      if (clock() - task.startedAt >= maxAge) fail(503, 'The dashboard is still preparing current data. Please retry.');
      return summaryRead ? project(data) : data;
    }, error => {
      if (error.name !== 'MongoWaitQueueTimeoutError') throw error;
      if (canRecover && task.background) return read(key, build, mode, false);
      fail(503, 'The dashboard is waiting for current data. Please retry.');
    });
  }

  return {
    read,
    invalidate() { generation++; },
    clear() { summaries.clear(); details.clear(); retries.clear(); clearedAt = ++generation; },
    get size() { return summaries.size; },
    get freshCount() { return [...summaries.values()].filter(entry => clock() - entry.startedAt < maxAge).length; },
  };
}

module.exports = { createDashboardCache, dashboardScope, dashboardRequestScope, dashboardMode, hasDashboardRefreshSlot,
  dashboardViewKey, dashboardWasViewed, dashboardAudienceKey, dashboardAudienceIsActive, noteDashboardAudience, noteDashboardView };
