const { ObjectId } = require('mongodb');
const { serializeDiaryEntry } = require('./records');

const dateRank = value => {
  const timestamp = value instanceof Date ? value.getTime() : Date.parse(value || '');
  return Number.isFinite(timestamp) ? timestamp : Number.MIN_SAFE_INTEGER;
};
const displayText = value => typeof value === 'string' ? value.trim() : '';
const excerpt = text => text.length > 360 ? `${text.slice(0, 359).trimEnd()}…` : text;
const appointmentKey = (site, id) => JSON.stringify([site, String(id)]);

function previewNotes(lead) {
  const entries = Array.isArray(lead.diary_entries) ? lead.diary_entries : [];
  return entries.flatMap((entry, index) => displayText(entry?.note) ? [{ entry, index, date: dateRank(entry.date) }] : [])
    .sort((a, b) => b.date - a.date || b.index - a.index).slice(0, 3)
    .map(({ entry }) => ({ ...serializeDiaryEntry(entry), note: excerpt(displayText(entry.note)) }));
}

async function upcomingAppointments(db, leads) {
  const candidates = leads.filter(lead => ['new_lead', 'following_up', 'returned'].includes(lead.status) &&
    lead.next_action_review?.status !== 'pending' && !(['open', 'awaiting_approval'].includes(lead.next_action?.status ?? 'open') && Number.isFinite(Date.parse(lead.next_action?.due_at))));
  const ids = [...new Set(candidates.flatMap(lead => [String(lead._id), lead.deal_id].filter(Boolean)))];
  if (!ids.length) return new Map();
  const rows = await db.collection('appointments').find({ leadId: { $in: ids }, status: { $in: ['Booked', 'Confirmed'] }, when: { $gte: new Date().toISOString() } },
    { projection: { leadId: 1, dealership: 1, type: 1, when: 1, status: 1 } }).sort({ when: 1, _id: 1 }).toArray();
  const byLead = new Map();
  for (const row of rows) {
    const key = appointmentKey(row.dealership, row.leadId);
    if (!byLead.has(key)) byLead.set(key, { title: row.type || 'Appointment', due_at: row.when, status: row.status });
  }
  return new Map(candidates.map(lead => {
    const primary = byLead.get(appointmentKey(lead.dealership_name, lead._id));
    const alternate = lead.deal_id ? byLead.get(appointmentKey(lead.dealership_name, lead.deal_id)) : undefined;
    return [String(lead._id), !primary || alternate && alternate.due_at < primary.due_at ? alternate : primary];
  }));
}

async function prospectPreviews(db, leadIds) {
  if (!leadIds.length) return new Map();
  const ids = leadIds.flatMap(id => ObjectId.isValid(id) ? [id, new ObjectId(id)] : [id]);
  const leads = await db.collection('leads').find({ _id: { $in: ids }, merged_into: { $exists: false } }, {
    projection: { dealership_name: 1, deal_id: 1, status: 1, notes: 1, diary_entries: 1, next_action: 1, next_action_review: 1, source: 1, created_at: 1, createdAt: 1 },
  }).toArray();
  const appointments = await upcomingAppointments(db, leads);
  return new Map(leads.map(lead => {
    const id = String(lead._id), diary_entries = previewNotes(lead), action = lead.next_action, review = lead.next_action_review;
    return [id, { diary_entries, notes: diary_entries.length ? undefined : excerpt(displayText(lead.notes)), source: lead.source, created_at: lead.created_at || lead.createdAt,
      next_action: action && { title: action.title, due_at: action.due_at, status: action.status },
      next_action_review: review?.status === 'pending' ? { title: review.title, due_at: review.due_at, status: review.status } : undefined,
      next_appointment: appointments.get(id) }];
  }));
}

module.exports = { upcomingAppointments, prospectPreviews };
