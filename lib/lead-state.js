// Optional co-location of integration state when a hosted cluster has no
// collection capacity. Logical collections retain separate ID namespaces.
const { ObjectId } = require('mongodb');
const KINDS = new Set(['lead_mobile_keys', 'lead_merge_requests', 'lead_source_links', 'lead_email_receipts', 'integration_sync', 'appraisal_partners', 'iappraise_archive']);
const MAPPED = Symbol('leadStateDatabase');
KINDS.add('trade_in_opportunities');
KINDS.add('service_bookings');
KINDS.add('crm_report_snapshots');
KINDS.add('businesses');
KINDS.add('customer_businesses');
KINDS.add('vehicle_quotes');
for (const name of ['dp_settings', 'dp_sales_events', 'dp_service_entries', 'dp_inventory_snapshots']) KINDS.add(name);
function withLeadState(db, physical = process.env.LEAD_STATE_COLLECTION) {
  if (!physical || db[MAPPED]) return db;
  if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(physical) || KINDS.has(physical)) throw new Error('Choose an existing operational collection for lead state.');
  return new Proxy(db, { get(target, property) {
    if (property === MAPPED) return true;
    if (property !== 'collection') {
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
    return name => {
      if (!KINDS.has(name)) return target.collection(name);
      const collection = target.collection(physical), prefix = `gs:${name}:`;
      const encode = id => `${prefix}${id}`;
      const decode = row => row ? Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'gs_state_kind')
        .map(([key, value]) => [key, key === '_id' ? String(value).slice(prefix.length) : value])) : row;
      const idCondition = value => value && typeof value === 'object' && !(value instanceof Date) && !(value instanceof ObjectId)
        ? Object.fromEntries(Object.entries(value).map(([operator, argument]) => [operator, Array.isArray(argument) ? argument.map(encode) : operator === '$exists' ? argument : encode(argument)])) : encode(value);
      const translate = query => Object.fromEntries(Object.entries(query || {}).map(([key, value]) => [key,
        key === '_id' ? idCondition(value) : ['$and', '$or', '$nor'].includes(key) ? value.map(translate) : value]));
      const scope = query => ({ ...translate(query), gs_state_kind: name });
      const withInsertKind = (update, options) => {
        if (!options?.upsert || Array.isArray(update)) return update;
        const inserted = update?.$setOnInsert;
        if (!inserted && !update?.$set) return update;
        return {
          ...update,
          $setOnInsert: {
            ...(inserted || {}),
            ...(inserted?._id === undefined ? {} : { _id: encode(inserted._id) }),
            gs_state_kind: name,
          },
        };
      };
      const cursor = value => new Proxy(value, { get(current, key) {
        if (key === 'toArray') return async () => (await current.toArray()).map(decode);
        const method = current[key];
        return typeof method === 'function' ? (...args) => { const result = method.apply(current, args); return result === current ? cursor(current) : result; } : method;
      } });
      return {
        insertOne: async (document, options) => {
          const id = document._id ?? new ObjectId();
          const result = await collection.insertOne({ ...document, _id: encode(id), gs_state_kind: name }, options);
          return { ...result, insertedId: id };
        },
        bulkWrite: (operations, options) => collection.bulkWrite(operations.map(operation => {
          if (!operation.updateOne || Array.isArray(operation.updateOne.update)) throw new Error('Co-located state bulk writes require updateOne operations.');
          const { filter, update, ...settings } = operation.updateOne;
          const inserted = update.$setOnInsert;
          return { updateOne: { ...settings, filter: scope(filter), update: {
            ...update,
            ...(inserted ? { $setOnInsert: { ...inserted, ...(inserted._id === undefined ? {} : { _id: encode(inserted._id) }), gs_state_kind: name } } : {}),
          } } };
        }), options),
        find: (query, options) => cursor(collection.find(scope(query), options)),
        findOne: async (query, options) => decode(await collection.findOne(scope(query), options)),
        countDocuments: (query, options) => collection.countDocuments(scope(query), options),
        findOneAndUpdate: async (query, update, options) => decode(await collection.findOneAndUpdate(scope(query), withInsertKind(update, options), options)),
        updateOne: (query, update, options) => collection.updateOne(scope(query), withInsertKind(update, options), options),
        updateMany: (query, update, options) => collection.updateMany(scope(query), update, options),
        deleteOne: (query, options) => collection.deleteOne(scope(query), options),
        deleteMany: (query, options) => collection.deleteMany(scope(query), options),
        indexes: async () => (await collection.indexes()).map(index => ({ ...index, key: Object.fromEntries(Object.entries(index.key).filter(([key]) => key !== 'gs_state_kind')) })),
        createIndexes: specs => collection.createIndexes(specs.map(spec => ({ ...spec,
          key: { gs_state_kind: 1, ...spec.key }, name: `gs_state_${spec.name}` }))),
      };
    };
  } });
}
module.exports = { withLeadState };
