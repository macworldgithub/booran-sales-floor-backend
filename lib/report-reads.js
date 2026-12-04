const key = id => `${id?._bsontype || typeof id}:${String(id)}`;

async function readReportDocuments(collection, ids, projection) {
  const rows = await collection.find({ _id: { $in: ids } }, { projection, batchSize: ids.length }).limit(ids.length).toArray();
  const byId = new Map(rows.map(row => [key(row._id), row]));
  return ids.flatMap(id => byId.has(key(id)) ? [byId.get(key(id))] : []);
}

module.exports = { readReportDocuments };
