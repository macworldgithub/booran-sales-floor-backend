const { randomUUID } = require('node:crypto');
const { normalisePhone, formatToPlus61 } = require('./phone');
const { prospectOverdue } = require('./followup-policy');
const { saleReadiness } = require('./sale-readiness');
const { dealerSocketOpportunity } = require('./dealersocket-dms');
const { isAllLocations, LOCATION_GROUPS } = require('./query');

function invalid(message) { throw Object.assign(new Error(message), { status: 400 }); }
function string(value, field, { required = false, max = 200 } = {}) {
  if (value === undefined) { if (required) invalid(`${field} is required.`); return ''; }
  if (typeof value !== 'string' || value.trim().length > max) invalid(`${field} must be text (up to ${max} characters).`);
  const result = value.trim();
  if (required && !result) invalid(`${field} is required.`);
  return result;
}
function oneOf(value, field, choices) {
  if (!choices.includes(value)) invalid(`Invalid ${field}.`);
  return value;
}
function dealership(value) {
  const result = string(value, 'Dealership', { required: true });
  if (isAllLocations(result) || Object.hasOwn(LOCATION_GROUPS, result.toLowerCase())) invalid('Select a specific dealership.');
  return result;
}
const leadStatuses = ['new_lead', 'following_up', 'sold', 'lost', 'returned'];
function email(value) {
  const result = string(value, 'Email', { max: 254 });
  if (result && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(result)) invalid('Enter a valid email address.');
  return result;
}
const safeText = (value, fallback = '') => typeof value === 'string' && value.trim() ? value : fallback;
const dateText = (value) => value instanceof Date ? (Number.isFinite(value.getTime()) ? value.toISOString() : '') : safeText(value);
const vehicleStockNumber = lead => [lead.stock_number, lead.vehicle_stock_number, lead.stockNumber, lead.nexgate?.stock_number]
  .find(value => typeof value === 'string' && value.trim())?.trim();
const serializeDiaryEntry = entry => ({ id: require('./customer-notes').noteId(entry), author: safeText(entry.author, 'Sales Floor'), author_role: entry.author_role,
  kind: entry.kind || 'note', note: entry.note, date: dateText(entry.date), edited_at: entry.edited_at, edited_by_name: entry.edited_by_name });
const draftingEnabled = (lead, now = Date.now()) => lead.booran_opted_out !== true && lead.communication_consent?.opted_out !== true && (lead.booran_ai_enabled === true ||
  Boolean(lead.booran_ai_resume_at && Date.parse(lead.booran_ai_resume_at) <= now));
const LEAD_PROJECTION = Object.fromEntries([
  '_id', 'deal_id', 'customer_name', 'customer_phone', 'customer_email', 'vehicle_make', 'vehicle_model', 'vehicle_interest',
  'stock_number', 'vehicle_stock_number', 'stockNumber', 'nexgate.stock_number',
  'status', 'dealership_name', 'dealer_code', 'owner_id', 'owner_name', 'assigned_at', 'business_name',
  'business_id', 'merged_into', 'source', 'notes', 'quick_walk_in', 'nexgate.channel', 'nexgate.stage',
  'engagement_assessment.policyVersion', 'engagement_assessment.computedAt', 'engagement_assessment.score', 'engagement_assessment.state', 'engagement_assessment.label', 'engagement_assessment.linkedVehicles',
  'engagement_assessment.signals.key', 'engagement_assessment.signals.score', 'engagement_assessment.signals.reason', 'engagement_assessment.signals.metrics', 'engagement_assessment.signals.evidenceCount',
  'nexgate.comments', 'sms_campaign', 'external', 'latest_ppsr', 'booran_ai_enabled', 'booran_ai_resume_at',
  'booran_ai_resume_hours', 'created_at', 'createdAt', 'sales_floor_received_at', 'first_contact_at', 'minutes_to_first_contact',
  'first_followup_due_at', 'had_contact_opportunity', 'follow_ups_sent', 'test_drive', 'testDrive',
  'trade_in', 'tradeIn', 'diary_entries', 'next_action', 'loss_review', 'last_activity_at',
  'followup_days', 'post_sales_followup', 'source_refs', 'merged_lead_ids', 'inbound_email', 'alternate_phones', 'alternate_emails', 'next_action_review', 'consent_review', 'communication_consent', 'booran_opted_out', 'last_video_viewed_at', 'followup_limit_days', 'sold_at', 'sold_mark', 'delivery_date', 'deal_number', 'lost_at', 'lost_final_sms', 'booran_edited_fields',
].map(field => [field, 1]));
function serializeLead(lead) {
  const name = safeText(lead.customer_name, 'Anonymous Prospect');
  const make = safeText(lead.vehicle_make);
  const model = safeText(lead.vehicle_model);
  const owner = safeText(lead.owner_name, 'Unassigned');
  const site = safeText(lead.dealership_name, 'Unspecified dealership');
  return {
    _id: String(lead._id), id: String(lead._id), deal_id: lead.deal_id,
    name, customer_name: name, initials: name.split(/\s+/).map((part) => part[0]).join('').slice(0, 2).toUpperCase(),
    phone: safeText(lead.customer_phone), customer_phone: safeText(lead.customer_phone),
    email: safeText(lead.customer_email), customer_email: safeText(lead.customer_email),
    vehicle: [make, model].filter(Boolean).join(' ') || safeText(lead.vehicle_interest, 'Unspecified Vehicle'),
    stock_number: vehicleStockNumber(lead),
    make, model, vehicle_make: make, vehicle_model: model,
    status: safeText(lead.status, 'new_lead'), dealership: site, dealership_name: site,
    sale_readiness: saleReadiness(lead),
    dealer_code: lead.dealer_code, owner_name: owner, assignedTo: owner, owner_id: lead.owner_id ?? null,
    assigned_at: lead.assigned_at, business_name: lead.business_name, business_id: lead.business_id, merged_into: lead.merged_into,
    source: safeText(lead.source, 'Manual'), notes: safeText(lead.notes), quick_walk_in: lead.quick_walk_in === true,
    source_channel: lead.nexgate?.channel ?? lead.sms_campaign?.channel ?? (lead.inbound_email ? `${lead.inbound_email.category} vehicle email` : undefined),
    inbound_email: lead.inbound_email,
    external: lead.external,
    source_refs: lead.source_refs,
    ...(dealerSocketOpportunity(lead) ? { dealer_socket_dms: true } : {}),
    engagement: require('./followup-policy').isActiveLead(lead) && lead.sms_campaign?.active !== false && lead.engagement_assessment?.linkedVehicles?.length ? {
      ...lead.engagement_assessment, signals: lead.engagement_assessment.signals.map(({ key, score, reason, metrics, evidenceCount }) => ({ key, score, reason, metrics, evidenceCount })),
    } : null,
    alternate_phones: lead.alternate_phones,
    alternate_emails: lead.alternate_emails,
    source_stage: lead.nexgate?.stage ?? lead.sms_campaign?.stage, source_comments: lead.nexgate?.comments,
    source_owner: lead.sms_campaign?.assigned_salesperson, source_active: lead.sms_campaign?.active,
    latest_ppsr: lead.latest_ppsr,
    ai_enabled: draftingEnabled(lead), ai_resume_hours: lead.booran_ai_resume_hours,
    created_at: lead.created_at || lead.createdAt, sales_floor_received_at: dateText(lead.sales_floor_received_at) || undefined,
    first_contact_at: lead.first_contact_at,
    minutes_to_first_contact: lead.minutes_to_first_contact, first_followup_due_at: lead.first_followup_due_at,
    had_contact_opportunity: lead.had_contact_opportunity, follow_ups_sent: lead.follow_ups_sent || 0,
    priority: lead.status === 'new_lead' || Number(lead.minutes_to_first_contact) > 60,
    testDrive: Object.hasOwn(lead, 'test_drive') ? lead.test_drive : lead.testDrive,
    tradeIn: Object.hasOwn(lead, 'trade_in') ? lead.trade_in : lead.tradeIn,
    diary_entries: Array.isArray(lead.diary_entries) ? lead.diary_entries.filter((entry) => entry && typeof entry.note === 'string').map(serializeDiaryEntry) : [],
    next_action: lead.next_action, next_action_review: lead.next_action_review, loss_review: lead.loss_review, consent_review: lead.consent_review, communication_consent: lead.communication_consent,
    opted_out: lead.booran_opted_out === true || lead.communication_consent?.opted_out === true, last_video_viewed_at: lead.last_video_viewed_at,
    last_activity_at: lead.last_activity_at, followup_days: lead.followup_days || [],
    overdue: prospectOverdue(lead),
    post_sales_followup: lead.post_sales_followup,
    sold_at: dateText(lead.sold_at) || undefined,
    sold_mark: lead.sold_mark || undefined,
    delivery_date: dateText(lead.delivery_date) || undefined,
    deal_number: safeText(lead.deal_number) || undefined,
    lost_at: dateText(lead.lost_at) || undefined,
    lost_final_sms: lead.lost_final_sms || undefined,
  };
}
function createLead(body, user) {
  const now = new Date();
  const notes = string(body.notes, 'Notes', { max: 5000 });
  const rawPhone = body.phone ?? body.customer_phone;
  let formattedPhone = '';
  if (rawPhone && typeof rawPhone === 'string' && rawPhone.trim()) {
    try {
      formattedPhone = normalisePhone(rawPhone);
    } catch {
      formattedPhone = formatToPlus61(rawPhone);
    }
  }
  return {
    deal_id: `BOORAN-${randomUUID()}`, dealership_name: dealership(body.dealership_name || body.dealership), dealer_code: 'BOORAN',
    owner_name: string(body.owner_name, 'Consultant') || user.name,
    source: string(body.source, 'Source') || 'Walk-in Showroom',
    customer_name: string(body.name ?? body.customer_name, 'Customer name', { required: true }),
    customer_phone: formattedPhone, customer_email: email(body.email ?? body.customer_email),
    business_name: string(body.business_name, 'Business name'),
    vehicle_make: string(body.vehicle_make ?? body.make, 'Make'), vehicle_model: string(body.vehicle_model ?? body.model ?? body.vehicle, 'Model'),
    status: oneOf(body.status ?? 'new_lead', 'lead status', leadStatuses),
    activity_events: [{ date: now.toISOString(), author_id: user.id, author: user.name, kind: 'customer_update' }],
    had_contact_opportunity: true, follow_ups_sent: 0, created_at: now.toISOString(), createdAt: now, updatedAt: now,
    diary_entries: notes ? [{ author: user.name, date: now.toISOString(), note: notes }] : [],
    ...(body.tradeIn ? { trade_in: nested(body.tradeIn, 'trade in', { make: 'string', model: 'string', year: 'number', rego: 'string', vin: 'string', estimatedValue: 'number' }) } : {}),
  };
}
function nested(value, field, schema) {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(`Invalid ${field}.`);
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (!schema[key]) invalid(`Invalid ${field} field.`);
    if (schema[key] === 'nullableDate') {
      if (item !== null && (typeof item !== 'string' || !Number.isFinite(Date.parse(item)))) invalid(`Invalid ${field} ${key}.`);
      result[key] = item;
    } else if (schema[key] === 'string') result[key] = string(item, `${field} ${key}`);
    else if (typeof item !== schema[key] || (typeof item === 'number' && (!Number.isFinite(item) || item < 0))) invalid(`Invalid ${field} ${key}.`);
    else result[key] = item;
  }
  return result;
}
function saleDateIso(value, label = 'Sale date') {
  if (value === null || value === '') return null;
  const input = string(value, label, { required: true });
  if (/^\d{4}-\d{2}-\d{2}$/.test(input)) {
    const day = new Date(`${input}T00:00:00Z`);
    if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== input) invalid(`Invalid ${label.toLowerCase()}.`);
    // Midday in Melbourne (UTC+10/+11) maps unambiguously to the chosen Melbourne calendar day.
    return `${input}T02:00:00.000Z`;
  }
  return dateBoundary(input);
}

function leadUpdate(body, user) {
  const fields = {};
  for (const key of ['owner_name', 'customer_name', 'customer_phone', 'business_name', 'vehicle_make', 'vehicle_model', 'notes']) {
    if (key in body) fields[key] = string(body[key], key, { required: key === 'customer_name', max: key === 'notes' ? 5000 : 200 });
  }
  if (fields.customer_phone) fields.customer_phone = normalisePhone(fields.customer_phone);
  if ('status' in body) fields.status = oneOf(body.status, 'lead status', leadStatuses);
  if ('assignedTo' in body) fields.owner_name = string(body.assignedTo, 'Consultant', { required: true });
  if ('dealership_name' in body) fields.dealership_name = dealership(body.dealership_name);
  if ('customer_email' in body) fields.customer_email = email(body.customer_email);
  if ('sold_at' in body) fields.sold_at = saleDateIso(body.sold_at, 'Sale date');
  if ('delivery_date' in body) fields.delivery_date = saleDateIso(body.delivery_date, 'Delivery date');
  if ('deal_number' in body) fields.deal_number = string(body.deal_number, 'Deal number', { max: 80 });
  if ('testDrive' in body) fields.test_drive = nested(body.testDrive, 'test drive', { testDriveDate: 'nullableDate', location: 'string', status: 'string', confirmed: 'boolean' });
  if ('tradeIn' in body) fields.trade_in = nested(body.tradeIn, 'trade in', { make: 'string', model: 'string', year: 'number', rego: 'string', vin: 'string', estimatedValue: 'number' });
  const note = 'newNote' in body ? string(body.newNote, 'Note', { required: true, max: 5000 }) : '';
  if (!Object.keys(fields).length && !note) invalid('No supported changes were provided.');
  const update = { $set: { ...fields, updatedAt: new Date() } };
  const edited = Object.keys(fields).filter(key => ['customer_name', 'customer_phone', 'customer_email', 'vehicle_make', 'vehicle_model', 'status', 'owner_name', 'sold_at', 'delivery_date', 'deal_number'].includes(key));
  if (edited.length) update.$addToSet = { booran_edited_fields: { $each: edited } };
  if (note) update.$push = { diary_entries: { kind: 'note', author_role: user.role, author: user.name, author_id: user.id, date: new Date().toISOString(), note } };
  return update;
}
function actionUpdate(body, user) {
  const status = oneOf(body.status, 'action status', ['open', 'in_progress', 'resolved']);
  const fields = { status, resolvedNotes: string(body.resolvedNotes, 'Resolution notes', { max: 5000 }), updatedAt: new Date() };
  if (status === 'resolved') return { $set: { ...fields, resolvedAt: new Date().toISOString(), resolvedBy: user.name } };
  return { $set: fields, $unset: { resolvedAt: '', resolvedBy: '' } };
}
function dateBoundary(value) {
  const input = string(value, 'Appointment date', { required: true });
  const match = /^(\d{4}-\d{2}-\d{2})(?:T([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/.exec(input);
  const date = new Date(input);
  const day = match && new Date(`${match[1]}T00:00:00Z`);
  if (!match || !Number.isFinite(date.getTime()) || !Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== match[1] || !/^\d{4}-/.test(date.toISOString())) invalid('Invalid appointment date range.');
  return date.toISOString();
}
function appointmentInput(body) {
  const when = string(body.when, 'Appointment time', { required: true });
  const date = new Date(when);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(when) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== when.slice(0, 19)) invalid('Enter a valid appointment time.');
  const duration = body.duration ?? 45;
  if (!Number.isInteger(duration) || duration < 5 || duration > 480) invalid('Duration must be 5 to 480 minutes.');
  return {
    leadId: string(body.leadId, 'Lead ID'), prospectName: string(body.prospectName, 'Customer name', { required: true }),
    consultantName: string(body.consultantName, 'Consultant'), vehicle: string(body.vehicle, 'Vehicle'),
    type: oneOf(body.type ?? 'Test Drive', 'appointment type', ['Test Drive', 'Showroom Visit', 'Delivery Handover', 'Callback', 'Walk-in', 'Lunch']),
    when: date.toISOString(), duration, notes: string(body.notes, 'Notes', { max: 2000 }), status: 'Booked', createdAt: new Date().toISOString(),
  };
}
module.exports = { invalid, string, dealership, serializeLead, serializeDiaryEntry, vehicleStockNumber, LEAD_PROJECTION, createLead, leadUpdate, actionUpdate, appointmentInput, dateBoundary, saleDateIso, draftingEnabled };
