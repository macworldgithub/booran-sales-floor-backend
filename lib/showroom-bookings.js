const { createHash } = require('node:crypto');
const { ObjectId } = require('mongodb');

const visitTypes = ['Test Drive', 'Showroom Visit'];
const anonymousNames = ['', 'Showroom Customer', 'Walk-in Customer'];
const checkedFields = ['dealership', 'when', 'type', 'prospectName', 'leadId', 'consultant_id', 'consultantName', 'vehicle', 'duration', 'notes'];
const optionalText = new Set(['leadId', 'consultantName', 'vehicle', 'notes']);

async function saveShowroomBooking(collection, appointment) {
  const namedVisit = visitTypes.includes(appointment.type) && (appointment.leadId || !anonymousNames.includes(appointment.prospectName));
  if (!namedVisit) {
    const { insertedId } = await collection.insertOne(appointment);
    return { row: { ...appointment, _id: insertedId }, created: true };
  }

  const key = Object.fromEntries(checkedFields.map(field => [field, appointment[field]]));
  const sameBooking = {
    ...Object.fromEntries(Object.entries(key).map(([field, value]) => [field, optionalText.has(field) && !value ? { $in: ['', null] } : value])),
    virtualyard: null,
    source: null,
  };
  const active = { ...sameBooking, status: { $ne: 'Cancelled' } };
  // Look up saved bookings first so clients can also retry records created before this guard.
  const existing = await collection.findOne(active);
  if (existing) return { row: existing, created: false };

  // A cancellation permits a fresh booking for the same slot.
  const cancelled = await collection.countDocuments({ ...sameBooking, status: 'Cancelled' });
  const hash = createHash('sha256').update(JSON.stringify(['showroom-booking', key, cancelled])).digest('hex');
  const _id = new ObjectId(hash.slice(0, 24));
  const row = { ...appointment, _id };
  try {
    await collection.insertOne(row);
    return { row, created: true };
  } catch (error) {
    if (error.code !== 11000) throw error;
    // Concurrent requests with the same values contend for the same MongoDB ID.
    const winner = await collection.findOne({ ...active, _id });
    if (!winner) throw Object.assign(new Error('The booking changed. Refresh the calendar and try again.'), { status: 409 });
    return { row: winner, created: false };
  }
}

async function listShowroomBookings(collection, query, skip, limit) {
  const manualNamedVisit = { $and: [
    { $in: ['$type', visitTypes] },
    { $eq: [{ $ifNull: ['$virtualyard', null] }, null] },
    { $eq: [{ $ifNull: ['$source', null] }, null] },
    { $or: [
      { $ne: [{ $ifNull: ['$leadId', ''] }, ''] },
      { $eq: [{ $in: [{ $ifNull: ['$prospectName', ''] }, anonymousNames] }, false] },
    ] },
  ] };
  const exactBookingKey = Object.fromEntries([...checkedFields, 'status'].map(field => [field, { $ifNull: [`$${field}`, optionalText.has(field) ? '' : null] }]));
  const [result] = await collection.aggregate([
    { $match: query },
    { $sort: { createdAt: 1, _id: 1 } },
    { $group: { _id: { $cond: [manualNamedVisit, exactBookingKey, '$_id'] }, booking: { $first: '$$ROOT' } } },
    { $replaceRoot: { newRoot: '$booking' } },
    { $sort: { when: 1, _id: 1 } },
    { $facet: { data: [{ $skip: skip }, { $limit: limit }], count: [{ $count: 'total' }] } },
  ]).toArray();
  return { data: result?.data || [], total: result?.count[0]?.total || 0 };
}

module.exports = { listShowroomBookings, saveShowroomBooking };
