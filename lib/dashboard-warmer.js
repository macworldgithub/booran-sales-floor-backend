const { publicUser, validUser } = require('./auth');
const { canAccessSite, isManager } = require('./roles');
const { LOCATION_GROUPS, text } = require('./query');
const { load } = require('./daily-traffic');
const { loadReport } = require('./dp/report');
const { fetchReport } = require('./crm-report');

function createDashboardWarmer({ database, inventory, warranty, email, rooftop }) {
  const account = text(email, 254).toLowerCase();
  const site = text(rooftop);
  if (!account || !site) return null;
  const sites = Object.hasOwn(LOCATION_GROUPS, site.toLowerCase()) ? LOCATION_GROUPS[site.toLowerCase()] : [site];
  let lookingUpViewer = false;

  return async function warmDashboards() {
    if (lookingUpViewer) return;
    lookingUpViewer = true;
    try {
      const db = await database();
      const accountRow = await db.collection('users').findOne({ email: account, active: true }, {
        projection: { _id: 1, name: 1, email: 1, role: 1, site: 1, allowedSites: 1, allocation_only: 1, viewCost: 1 },
      });
      if (!validUser(accountRow) || !isManager(accountRow)) return;
      const user = publicUser(accountRow);
      if (!sites.every(dealership => canAccessSite(user, dealership))) return;

      const today = { user, query: { rooftop: site } };
      const dp = { user, query: { rooftop: site, period: 'mtd' } };
      const pulse = { user, query: { rooftop: site, period: 'today' } };
      const reports = [
        ['Today', load(today, database, 'warm')],
        ['Dealer Principal', loadReport(dp, database, inventory, warranty, 'warm')],
        ['Pulse', fetchReport(pulse, database, 'warm')],
      ];
      for (const [name, promise] of reports) {
        void promise.catch(error => console.warn(`${name} dashboard precompute failed:`, error.name));
      }
    } catch (error) {
      console.warn('Dashboard precompute could not check the account:', error.name);
    } finally {
      lookingUpViewer = false;
    }
  };
}

module.exports = { createDashboardWarmer };
