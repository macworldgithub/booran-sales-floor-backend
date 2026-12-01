const { isAllLocations, locationCondition } = require('./query');

const MANAGERS = ['super_admin', 'dealer_principal', 'general_manager', 'sales_manager', 'manager'];
const departmentRoles = ['admin', 'finance', 'aftermarket', 'fleet'];
const ROLES = [...MANAGERS, 'sales_consultant', 'contractor', ...departmentRoles];
const isManager = (user) => MANAGERS.includes(user?.role);
const isDepartmentRole = role => departmentRoles.includes(role);
// Managers may receive their own leads under the 16 November scope. Legacy
// allocation_only flags remain readable without blocking manager self-assignment.
const allocationOnly = user => !isManager(user) && (user?.allocation_only === true || user?.allocationOnly === true);
const canReceiveLeads = user => isManager(user) || (user?.role === 'sales_consultant' && !allocationOnly(user));
const canViewCost = user => isManager(user) || user?.role === 'finance' || (!isDepartmentRole(user?.role) && user?.viewCost === true);

function departmentCanRead(role, method, path) {
  if (!['GET', 'HEAD'].includes(method)) return false;
  if (['/auth/me', '/crm/rooftops', '/inventory/rooftops', '/department/deliveries'].includes(path)) return true;
  if (role === 'admin' && path === '/appointments') return true;
  return ['admin', 'finance', 'fleet'].includes(role) && /^\/inventory\/vehicles(?:\/[^/]+)?$/.test(path);
}

function accountSites(user) {
  const sites = user?.allowedSites ?? [user?.site];
  return Array.isArray(sites) ? [...new Set(sites.filter(site => typeof site === 'string' && !isAllLocations(site) && site !== '*'))] : [];
}

function canAccessSite(user, site) {
  return user?.role === 'super_admin' || (typeof site === 'string' && accountSites(user).some(allowed => {
    const { $regex, $options } = locationCondition(allowed);
    return new RegExp($regex, $options).test(site);
  }));
}

module.exports = { ROLES, isManager, isDepartmentRole, departmentCanRead, allocationOnly, canReceiveLeads, canViewCost, accountSites, canAccessSite };
