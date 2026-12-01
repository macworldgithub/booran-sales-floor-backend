const { isDepartmentRole } = require('./roles');
const { escapeRegex } = require('./query');
const { fail, list, route } = require('./workflow-route');

function installDepartmentDeliveries(router, database) {
  router.get('/department/deliveries', route(async (req, res) => {
    const role = req.user.role;
    if (!isDepartmentRole(role)) fail(403, 'This view requires a department account.');
    const db = await database(req);
    const criteria = role === 'fleet' ? { is_fleet: true } : {};
    if (typeof req.query.search === 'string' && req.query.search.trim()) {
      const search = { $regex: escapeRegex(req.query.search), $options: 'i' };
      criteria.$or = ['stock_number', 'deal_number', 'ro_number'].map(field => ({ [field]: search }));
    }
    const deliveries = db.collection('deliveries');
    const projection = { dealership: 1, stock_number: 1, deal_number: 1, status: 1, delivery_date: 1, when: 1, ro_number: 1,
      ...(role === 'admin' || role === 'finance' || role === 'fleet' ? { customer_name: 1 } : {}),
      ...(role === 'finance' ? { finance_approval: 1 } : {}), ...(role === 'fleet' ? { fleet_company: 1 } : {}),
      ...(role === 'aftermarket' ? { ro_items: 1, requested_items: 1 } : {}),
    };
    const response = await list({
      find: query => deliveries.find(query, { projection }),
      countDocuments: query => deliveries.countDocuments(query),
    }, req, criteria, 'when');
    response.data = response.data.map(row => ({
      id: String(row._id), dealership: row.dealership, stockNumber: row.stock_number, dealNumber: row.deal_number,
      status: row.status, deliveryDate: row.delivery_date || (typeof row.when === 'string' ? row.when.slice(0, 10) : undefined), repairOrder: row.ro_number,
      ...(role !== 'aftermarket' ? { customer: row.customer_name } : {}),
      ...(role === 'finance' ? { financeApproval: row.finance_approval } : {}),
      ...(role === 'fleet' ? { fleetCompany: row.fleet_company } : {}),
      ...(role === 'aftermarket' ? { jobs: [row.ro_items, row.requested_items].find(Array.isArray)?.filter(item => typeof item === 'string') || [] } : {}),
    }));
    res.json(response);
  }));
}

module.exports = { installDepartmentDeliveries };
