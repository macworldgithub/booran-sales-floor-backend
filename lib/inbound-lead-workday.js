const { dayKey } = require('./followup-policy');
const { calendarDay } = require('./pulse');

const site = /^South Morang Hyundai$/i;
const internalSource = /^(?:walk[ -]?in(?: showroom)?|manual|service booking|dms(?: \/ deal import)?)$/i;
// Keep the previous Call Connect rule for workdays before the revised SMHY policy.
const firstDay = '2026-12-04';
const evening = (24 * 60 - (18 * 60 + 5)) * 60_000;
const releaseDelay = 60_000;
const receiptFields = ['sales_floor_received_at', 'created_at', 'source_created_at', 'createdAt'];

function inboundReleaseAt(lead) {
  if (!site.test(lead.dealership_name || '') || internalSource.test(lead.source || '')) return null;
  const receipt = receiptFields.map(field => lead[field] ? +new Date(lead[field]) : NaN).find(Number.isFinite);
  if (receipt === undefined) return null;
  const day = dayKey(receipt);
  if (day < firstDay) return null;
  const midnight = Date.parse(calendarDay(day).$lt);
  return receipt >= midnight - evening ? midnight + releaseDelay : null;
}

function eveningReceipts(midnight) {
  const from = new Date(midnight - evening), to = new Date(midnight);
  return { dealership_name: site, $nor: [{ source: internalSource }], $or: receiptFields.map((field, index) => ({
    ...Object.fromEntries(receiptFields.slice(0, index).map(previous => [previous, { $in: [null, ''] }])),
    $or: [{ [field]: { $gte: from, $lt: to } }, { [field]: { $gte: from.toISOString(), $lt: to.toISOString() } }],
  })) };
}

function inboundHoldQuery(now = new Date()) {
  const day = dayKey(now);
  if (day < firstDay) return null;
  const { $gte, $lt } = calendarDay(day), start = Date.parse($gte), end = Date.parse($lt);
  if (day > firstDay && +now < start + releaseDelay) return eveningReceipts(start);
  return +now >= end - evening ? eveningReceipts(end) : null;
}

function inboundCarryoverQuery(midnight) {
  return eveningReceipts(Date.parse(midnight));
}

module.exports = { firstDay, inboundReleaseAt, inboundHoldQuery, inboundCarryoverQuery };
