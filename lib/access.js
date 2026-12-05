const { locationCondition, isAllLocations } = require('./query');
const { accountSites, canAccessSite } = require('./roles');
const { inboundHoldQuery } = require('./inbound-lead-workday');
const FIELDS = {
  leads: 'dealership_name', customer_messages: 'dealership_name', message_media: 'dealership_name',
  vehicles: 'rooftopName', actionitems: 'rooftopName', rooftops: 'name', appointments: 'dealership',
  deals: 'dealership', deliveries: 'dealership', appraisals: 'dealership', sales_tasks: 'dealership', attendance: 'dealership', sales_alerts: 'dealership', lead_merge_requests: 'dealership',
  integration_sync: 'dealership', lead_email_receipts: 'dealership', appraisal_partners: 'dealership', iappraise_archive: 'dealership', partner_appraisal_photo_chunks: 'dealership',
  get_ready_forms: 'dealership', sublet_vendors: 'dealership', sales_logs: 'dealership',
};
const OWNERS = { leads: 'owner_id', appointments: 'consultant_id', deals: 'owner_id', deliveries: 'owner_id', appraisals: 'owner_id', sales_tasks: 'assignee_id', attendance: 'user_id', sales_alerts: 'owner_id' };

FIELDS.trade_in_opportunities = 'dealership';
FIELDS.service_bookings = 'dealership';
FIELDS.crm_report_snapshots = 'dealership';
FIELDS.businesses = 'dealership';
FIELDS.customer_businesses = 'dealership';
FIELDS.vehicle_quotes = 'dealership';
OWNERS.vehicle_quotes = 'owner_id';
for (const name of ['dp_settings', 'dp_sales_events', 'dp_service_entries', 'dp_inventory_snapshots']) FIELDS[name] = 'dealership';
OWNERS.trade_in_opportunities = 'owner_id';
OWNERS.service_bookings = 'owner_id';

function scopeQuery(user, collection, query = {}) {
  const visible = collection === 'vehicles' ? [{ salesFloorHidden: { $ne: true } }] : [];
  if (user.role === 'super_admin') return visible.length ? { $and: [query, ...visible] } : query;
  if (collection === 'actionitems' && user.role === 'sales_consultant') {
    return { $and: [query, { _id: { $exists: false } }] };
  }
  const field = FIELDS[collection];
  // Unknown/global collections fail closed for a site account.
  const sites = accountSites(user);
  if (!field || !sites.length) return { $and: [query, { _id: { $exists: false } }] };
  if (user.role === 'contractor' && nameIsPrivate(collection)) {
    if (collection === 'deliveries') return { $and: [query, { $or: sites.map(site => ({ [field]: locationCondition(site) })) }, { 'accessories.contractor_id': user.id }] };
    return { $and: [query, { _id: { $exists: false } }] };
  }
  const filters = [query, sites.length === 1 ? { [field]: locationCondition(sites[0]) } : { $or: sites.map(site => ({ [field]: locationCondition(site) })) }, ...visible];
  if (user.role === 'sales_consultant' && OWNERS[collection]) filters.push({ [OWNERS[collection]]: user.id });
  return { $and: filters };
}

function nameIsPrivate(collection) {
  return !['rooftops', 'attendance'].includes(collection);
}

function assertSiteWrite(user, collection, document, partial = false) {
  if (user.role === 'super_admin') return;
  const field = FIELDS[collection];
  if (field && partial && !Object.keys(document).some((key) => key === field || key.startsWith(`${field}.`))) return;
  if (!field || !canAccessSite(user, document[field])) {
    const error = new Error('You do not have access to this location.');
    error.status = 403;
    throw error;
  }
}

/** All reads, aggregates and writes share the same server-owned location boundary. */
function scopedDatabase(db, user, requestedSite) {
  if (!user) throw new Error('An authenticated user is required.');
  return {
    collection(name) {
      const collection = db.collection(name);
      const scoped = (query = {}) => {
        const held = name === 'leads' ? inboundHoldQuery()
          : name === 'lead_merge_requests' ? { available_at: { $gt: new Date() } } : null;
        const authorised = scopeQuery(user, name, held ? { $and: [query, { $nor: [held] }] } : query);
        if (isAllLocations(requestedSite) || !FIELDS[name]) return authorised;
        return { $and: [authorised, { [FIELDS[name]]: locationCondition(requestedSite) }] };
      };
      return {
        find: (query = {}, options) => collection.find(scoped(query), options),
        findOne: (query = {}, options) => collection.findOne(scoped(query), options),
        countDocuments: (query = {}) => collection.countDocuments(scoped(query)),
        updateOne: (query, update, options) => {
          assertSiteWrite(user, name, update.$set || {}, true);
          return collection.updateOne(scoped(query), update, options);
        },
        updateMany: (query, update, options) => {
          assertSiteWrite(user, name, update.$set || {}, true);
          return collection.updateMany(scoped(query), update, options);
        },
        aggregate: (pipeline = []) => collection.aggregate([{ $match: scoped() }, ...pipeline]),
        insertOne: (document) => {
          assertSiteWrite(user, name, document);
          return collection.insertOne(document);
        },
        insertMany: (documents) => {
          for (const doc of documents) assertSiteWrite(user, name, doc);
          return collection.insertMany(documents);
        },
        findOneAndUpdate: (query, update, options) => {
          assertSiteWrite(user, name, update.$set || {}, true);
          return collection.findOneAndUpdate(scoped(query), update, options);
        },
        deleteOne: (query) => collection.deleteOne(scoped(query)),
        deleteMany: (query) => collection.deleteMany(scoped(query)),
      };
    },
  };
}
module.exports = { scopeQuery, assertSiteWrite, scopedDatabase };
