let backgroundRefreshes = 0;
const backgroundLimit = 2;

// Permission and ownership must be part of every report scope, even for prefetches.
function dashboardScope(user, rooftop) {
  return [user.id, user.role, user.site, user.allowedSites, user.allocationOnly, user.viewCost, rooftop];
}

function dashboardMode(req) {
  if (req.query.snapshot === 'true') return 'snapshot';
  return req.query.snapshot === 'refresh' ? 'refresh' : 'live';
}

function createDashboardCache({ refreshAfter, maxAge, liveAge, staleGrace = 0, limit = 12, clock = () => Date.now() }) {
  const entries = new Map();
  const inFlight = new Map();
  let generation = 0;
  let clearedAt = 0;

  function compute(key, build) {
    const version = generation;
    const startedAt = clock();
    const pending = Promise.resolve().then(() => build(new Date(startedAt))).then(data => {
      if (version >= clearedAt) {
        entries.delete(key);
        if (entries.size >= limit) entries.delete(entries.keys().next().value);
        entries.set(key, { data, startedAt, finishedAt: clock(), version, retryAt: 0 });
      }
      return data;
    }).finally(() => inFlight.delete(key));
    inFlight.set(key, { pending, version });
    return pending;
  }

  function read(key, build, mode = 'live') {
    const useSnapshot = mode === 'snapshot';
    const entry = entries.get(key);
    const now = clock();
    const age = entry ? now - entry.startedAt : Infinity;
    const current = entry?.version === generation;
    const running = inFlight.get(key);

    if (mode === 'warm') {
      if ((!entry || !current || age >= refreshAfter) && !running &&
          (!entry || now >= entry.retryAt) && backgroundRefreshes < backgroundLimit) {
        backgroundRefreshes++;
        return compute(key, build).catch(error => {
          if (entry) entry.retryAt = clock() + 5000;
          throw error;
        }).finally(() => { backgroundRefreshes--; });
      }
      return Promise.resolve();
    }

    if (entry && useSnapshot && age < maxAge + staleGrace) {
      entries.delete(key);
      entries.set(key, entry);
      if ((!current || age >= refreshAfter) && now >= entry.retryAt && !running && backgroundRefreshes < backgroundLimit) {
        backgroundRefreshes++;
        compute(key, build).catch(() => { entry.retryAt = clock() + 5000; })
          .finally(() => { backgroundRefreshes--; });
      }
      return Promise.resolve(entry.data);
    }
    if (entry && mode === 'live' && current && now - entry.finishedAt < liveAge) return Promise.resolve(entry.data);
    if (!running) return compute(key, build);
    if (useSnapshot || running.version === generation) return running.pending;
    return running.pending.catch(() => {}).then(() => read(key, build, mode));
  }

  return {
    read,
    invalidate() { generation++; },
    clear() { entries.clear(); clearedAt = ++generation; },
    get size() { return entries.size; },
  };
}

module.exports = { createDashboardCache, dashboardScope, dashboardMode };
