const { ObjectId } = require('mongodb');
const { createHash } = require('node:crypto');
const { canonicalLead, siteMatch } = require('./lead-identity');
const { vehicleStockNumber } = require('./records');

// Reviews can outlive a normal CRM merge. Resolve candidate aliases for display
// without writing on GET or treating a different surviving customer as approved.
async function mergeReviewState(scoped, raw, review, session) {
  const leads = scoped.collection('leads'), options = { session }, memo = new Map();
  const sameSite = lead => lead?.dealership_name?.trim().toLowerCase() === review.dealership.trim().toLowerCase();
  const canonical = id => {
    if (!ObjectId.isValid(id)) return Promise.resolve(null);
    const key = String(id);
    if (!memo.has(key)) memo.set(key, canonicalLead(leads, { _id: new ObjectId(key), dealership_name: siteMatch(review.dealership) }, options).then(lead => sameSite(lead) ? lead : null));
    return memo.get(key);
  };
  const incomingId = review.incoming?._id;
  const existing = ObjectId.isValid(incomingId) ? await leads.findOne({ _id: new ObjectId(String(incomingId)), dealership_name: siteMatch(review.dealership) }, options) : null;
  const link = !existing && incomingId ? await raw.collection('lead_source_links').findOne({ _id: String(incomingId), dealership: siteMatch(review.dealership) }, options) : null;
  const alreadyLinked = Boolean(existing?.merged_into || link);
  const incomingPrimary = alreadyLinked ? await canonical(existing?._id || link.lead_id) : null;
  // MongoDB does not support parallel operations on the same transaction session.
  const resolved = [];
  if (session) { for (const id of review.candidate_ids || []) resolved.push(await canonical(id)); }
  else resolved.push(...await Promise.all((review.candidate_ids || []).map(canonical)));
  const candidates = [...new Map([...resolved, incomingPrimary].filter(Boolean).map(lead => [String(lead._id), lead])).values()];
  const incomingIsSaved = Boolean(existing && !alreadyLinked && !candidates.some(candidate => String(candidate._id) === String(incomingId)));
  const snapshot = review.incoming || {};
  const incoming = incomingIsSaved ? existing : {
    ...snapshot,
    ...(review.first_received_at && !snapshot.sales_floor_received_at && { sales_floor_received_at: review.first_received_at }),
  };
  const incomingCanSurvive = !alreadyLinked && sameSite(incoming) && candidates.length > 0;
  // A prospect submission can have the same phone-derived ID as its existing match.
  // In that case the reviewed snapshot needs its own stable ID to survive the merge.
  const incomingSurvivorId = incomingCanSurvive ? (ObjectId.isValid(incomingId) && (!existing || incomingIsSaved)
    ? String(incomingId) : createHash('sha256').update(`merge-review-survivor:${review._id}`).digest('hex').slice(0, 24)) : null;
  const details = lead => [lead._id, lead.process_revision, lead.customer_name, lead.customer_phone, lead.customer_email,
    lead.alternate_phones, lead.alternate_emails, lead.owner_id, lead.owner_name, lead.status, lead.source,
    lead.vehicle_make, lead.vehicle_model, lead.vehicle_year, lead.vehicle_vin, lead.vehicle_variant, lead.vehicle_interest,
    vehicleStockNumber(lead), lead.sales_floor_received_at, lead.notes, lead.diary_entries];
  const reviewVersion = createHash('sha256').update(JSON.stringify([review._id, incomingPrimary?._id, incomingSurvivorId,
    incomingIsSaved, details(incoming), candidates.map(details)])).digest('hex');
  return { candidates, existing, alreadyLinked, incomingPrimary, incoming, incomingSurvivorId, incomingIsSaved, reviewVersion };
}
module.exports = { mergeReviewState };
