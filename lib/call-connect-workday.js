const { dayKey } = require('./followup-policy');
const { calendarDay } = require('./pulse');

const dealership = /^South Morang Hyundai$/i;
const source = /^Next?gate$/i;
const channel = /^Call\s+connect$/i;
const eveningLengthMs = (24 * 60 - (18 * 60 + 15)) * 60_000;

function callConnectRolloverAt(lead, createdAt) {
  if (!Number.isFinite(createdAt) || !dealership.test(lead.dealership_name || '') ||
    !source.test(lead.source || '') || !channel.test(lead.nexgate?.channel || '')) return null;
  const nextMidnight = Date.parse(calendarDay(dayKey(createdAt)).$lt);
  return createdAt >= nextMidnight - eveningLengthMs ? nextMidnight : null;
}

function callConnectCarryoverQuery(midnight) {
  const cutoff = new Date(Date.parse(midnight) - eveningLengthMs);
  const isoRange = { $gte: cutoff.toISOString(), $lt: midnight };
  const dateRange = { $gte: cutoff, $lt: new Date(midnight) };
  return { dealership_name: dealership, source, 'nexgate.channel': channel,
    $or: ['created_at', 'source_created_at', 'createdAt'].flatMap(field => [{ [field]: isoRange }, { [field]: dateRange }]),
  };
}

module.exports = { callConnectRolloverAt, callConnectCarryoverQuery };
