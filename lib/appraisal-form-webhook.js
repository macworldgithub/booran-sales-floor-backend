const { createHash, timingSafeEqual } = require('node:crypto');
const { ObjectId } = require('mongodb');
const { createLead, dealership, string } = require('./records');
const { normalisePhone } = require('./phone');
const { identityMatches, sameIdentity, siteMatch, withMobileLock } = require('./lead-identity');
const { TYPES } = require('./trade-in-opportunities');
const { fail, route } = require('./workflow-route');
const { CATEGORIES, invalid, readFullSubmission } = require('./partner-appraisal-contract');
const { PHOTO_ROUTE, stagePhoto, validateUploadIds, attachPhotos } = require('./partner-appraisal-photos');
const { MIN_TRADE_PHOTOS, scheduleTradeEvidence } = require('./trade-evidence');

const path = '/webhooks/appraisals';
const source = 'website_appraisal';
const actor = { id: 'appraisal-form', name: 'Website appraisal form' };
const digest = value => createHash('sha256').update(value).digest();
const hash = value => digest(JSON.stringify(value)).toString('hex');

function fields(input, allowed, label) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, `${label} must be a JSON object.`);
  if (Object.keys(input).some(key => !allowed.includes(key))) fail(400, `${label} contains an unsupported field.`);
  return input;
}

function integer(value, label, min, max) {
  if (value === undefined) return null;
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(400, `${label} must be a whole number from ${min} to ${max}.`);
  return value;
}

function readSubmission(body, site) {
  fields(body, ['submissionId', 'customer', 'vehicle', 'notes'], 'Submission');
  const submissionId = string(body.submissionId, 'Submission ID', { required: true, max: 120 });
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(submissionId)) fail(400, 'Use letters, numbers, dots, underscores, colons or hyphens in the submission ID.');
  const customer = fields(body.customer, ['name', 'phone', 'email'], 'Customer');
  const vehicle = fields(body.vehicle, ['type', 'make', 'model', 'rego', 'vin', 'year', 'odometer', 'variant', 'colour', 'transmission', 'fuel'], 'Vehicle');
  const type = vehicle.type ?? 'car';
  if (!TYPES.includes(type)) fail(400, 'Choose a supported vehicle type.');
  const phone = string(customer.phone, 'Phone', { max: 30 });
  const cleanedPhone = phone ? normalisePhone(phone) : '';
  const cleanVehicle = {
    vehicle_type: type,
    make: string(vehicle.make, 'Make', { required: true, max: 80 }),
    model: string(vehicle.model, 'Model', { required: true, max: 100 }),
    rego: string(vehicle.rego, 'Registration', { max: 20 }).toUpperCase(),
    vin: string(vehicle.vin, 'VIN or hull ID', { max: 30 }).toUpperCase(),
    year: integer(vehicle.year, 'Year', 1900, new Date().getFullYear() + 2),
    odometer: integer(vehicle.odometer, 'Odometer in kilometres', 0, 9999999),
    variant: string(vehicle.variant, 'Variant', { max: 100 }),
    colour: string(vehicle.colour, 'Colour', { max: 100 }),
    transmission: string(vehicle.transmission, 'Transmission', { max: 100 }),
    fuel: string(vehicle.fuel, 'Fuel', { max: 100 }),
  };
  if (['car', 'motorcycle'].includes(type) && cleanVehicle.vin && !/^[A-HJ-NPR-Z0-9]{17}$/.test(cleanVehicle.vin)) {
    fail(400, 'Enter a valid 17-character VIN.');
  }
  const tradeIn = { make: cleanVehicle.make, model: cleanVehicle.model, rego: cleanVehicle.rego, vin: cleanVehicle.vin,
    ...(cleanVehicle.year !== null ? { year: cleanVehicle.year } : {}) };
  const lead = createLead({
    dealership: site, source: 'Website', owner_name: 'Unassigned', name: customer.name, phone: cleanedPhone,
    email: string(customer.email, 'Email', { max: 254 }).toLowerCase(), tradeIn,
  }, actor);
  if (!lead.customer_email && !lead.customer_phone) fail(400, 'Provide an email or an Australian mobile number.');
  const notes = string(body.notes, 'Condition notes', { max: 5000 });
  const fingerprint = hash([lead.customer_name, lead.customer_phone, lead.customer_email, cleanVehicle, notes]);
  return { submissionId, lead, vehicle: cleanVehicle, notes, fingerprint };
}

function readPartnerSubmission(body, site) {
  const partner = readFullSubmission(body);
  validateUploadIds(site, partner);
  const { customer, vehicle, submissionId } = partner;
  const rego = vehicle.registration || '', vin = vehicle.vin?.toUpperCase() || '';
  const lead = createLead({ dealership: site, source: 'Website', owner_name: 'Unassigned', name: customer.name,
    phone: customer.phone, tradeIn: { make: vehicle.make, model: vehicle.model, year: vehicle.year, rego, vin } }, actor);
  if (customer.email) lead.customer_email = customer.email;
  lead.customer_postcode = customer.postcode;
  return { submissionId, lead, partner, fingerprint: hash(partner), notes: '', vehicle: {
    vehicle_type: CATEGORIES[vehicle.category], make: vehicle.make, model: vehicle.model, year: vehicle.year, rego, vin,
    ...(vehicle.odometer !== undefined && { odometer: vehicle.odometer }),
    variant: vehicle.variant, colour: vehicle.colour, transmission: vehicle.transmission, fuel: vehicle.fuel,
  } };
}

async function saveSubmission(db, site, input) {
  const receiptId = `appraisal-form:${hash([site.toLowerCase(), input.submissionId])}`;
  const appraisalId = new ObjectId();
  const leads = db.collection('leads'), receipts = db.collection('integration_sync');
  const { lead } = input;
  const createdAt = new Date().toISOString();
  return withMobileLock(db, site, lead.customer_phone, async session => {
    const receipt = await receipts.findOne({ _id: receiptId }, { session });
    if (receipt) {
      if (receipt.fingerprint !== input.fingerprint) invalid('submissionId', 'This submission ID is already used for different form data.', 'submission_conflict', 409);
      return { appraisalId: receipt.appraisal_id, created: false };
    }
    if (input.partner && input.partner.photos.length < MIN_TRADE_PHOTOS) invalid('photos', 'Upload at least eight photos before submitting.');
    const phoneMatches = lead.customer_phone ? await identityMatches(db, { ...lead, customer_email: '' }, session) : [];
    const emailMatches = lead.customer_email ? await identityMatches(db, { ...lead, customer_phone: '' }, session) : [];
    const matches = [...new Map([...phoneMatches, ...emailMatches].map(row => [String(row._id), row])).values()];
    if (matches.length > 1 || matches.length === 1 && !sameIdentity(matches[0], lead)) {
      invalid('customer', 'The customer details conflict with an existing record. Ask the dealership to verify them before resending.', 'customer_conflict', 409);
    }
    if (input.partner) await attachPhotos(db, input.partner, String(appraisalId), session);
    let customer = matches[0];
    if (customer) {
      customer = await leads.findOneAndUpdate({ _id: customer._id, dealership_name: siteMatch(site), merged_into: { $exists: false } },
        { $max: { last_appraisal_form_at: createdAt }, ...(lead.customer_postcode && !customer.customer_postcode && { $set: { customer_postcode: lead.customer_postcode } }) },
        { session, returnDocument: 'after' });
      if (!customer) fail(409, 'The customer changed. Retry the submission.');
    } else {
      customer = { ...lead, _id: new ObjectId(), owner_id: null, last_appraisal_form_at: createdAt, sales_floor_received_at: new Date() };
      await leads.insertOne(customer, { session });
    }
    const appraisal = {
      _id: appraisalId, ...input.vehicle, notes: input.notes, inspection: [], dealership: customer.dealership_name,
      lead_id: String(customer._id), owner_id: customer.owner_id ?? null, source, external_submission_id: input.submissionId,
      status: 'completed', workflow_status: input.partner ? 'ready' : 'draft', revision: 0, offers: [], offer_requests: [], createdAt, created_by: actor.id,
      ...(input.partner && { partner_submission: input.partner }),
    };
    await db.collection('appraisals').insertOne({ ...appraisal, ...scheduleTradeEvidence(appraisal) }, { session });
    await receipts.insertOne({
      _id: receiptId, kind: source, dealership: site, fingerprint: input.fingerprint, appraisal_id: String(appraisalId), createdAt,
    }, { session });
    return { appraisalId: String(appraisalId), created: true };
  }, lead.customer_email);
}

function installAppraisalFormWebhook(router, database, env = process.env) {
  function authenticate(req) {
    const secret = env.APPRAISAL_FORM_WEBHOOK_SECRET || '';
    const site = env.APPRAISAL_FORM_WEBHOOK_DEALERSHIP?.trim();
    if (secret.length < 32 || !site) fail(503, 'The appraisal form webhook is unavailable.');
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization || '')?.[1] || '';
    if (!timingSafeEqual(digest(token), digest(secret))) fail(403, 'Appraisal form authentication failed.');
    return dealership(site);
  }
  function dryRun(req, fields = []) {
    if (Object.keys(req.query).some(key => !['dryRun', ...fields].includes(key)) || req.query.dryRun !== undefined && !['true', 'false'].includes(req.query.dryRun)) {
      invalid('dryRun', 'Use dryRun=true to validate, or dryRun=false to save.');
    }
    return req.query.dryRun === 'true';
  }
  router.put(PHOTO_ROUTE, route(async (req, res) => {
    const site = authenticate(req);
    await stagePhoto(req, res, database, site, dryRun(req, ['byteSize', 'offset']));
  }));
  router.post(path, route(async (req, res) => {
    const site = authenticate(req);
    if (!req.is('application/json')) invalid('Content-Type', 'Use Content-Type: application/json.', 'unsupported_content_type', 415);
    const validateOnly = dryRun(req);
    const extended = Object.hasOwn(req.body, 'schemaVersion');
    const input = extended ? readPartnerSubmission(req.body, site) : readSubmission(req.body, site);
    const idempotencyKey = req.get('Idempotency-Key');
    if ((extended || idempotencyKey !== undefined) && idempotencyKey !== input.submissionId) {
      invalid('Idempotency-Key', 'Use the submission ID as the idempotency key.');
    }
    if (validateOnly) {
      if (input.partner && input.partner.photos.length < MIN_TRADE_PHOTOS) invalid('photos', 'Upload at least eight photos before submitting.');
      return res.json({ success: true, data: { valid: true, dryRun: true } });
    }
    const result = await saveSubmission(await database(), site, input);
    res.status(result.created ? 201 : 200).json({ success: true, data: { ...(extended && { submissionId: input.submissionId }), ...result } });
  }));
}

module.exports = { installAppraisalFormWebhook };
