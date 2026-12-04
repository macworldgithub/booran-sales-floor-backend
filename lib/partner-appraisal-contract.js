const { normalisePhone } = require('./phone');

const TRADE_VIEWS = ['front', 'right', 'rear', 'left', 'interior', 'odometer', 'damage', 'tyres'];
const SOURCE = 'south_morang_buyers';
const CATEGORIES = { Cars: 'car', Motorcycles: 'motorcycle', Caravans: 'caravan', Boats: 'boat', Trucks: 'truck', 'Jet skis': 'jet_ski', Other: 'other' };
const CONDITIONS = ['Excellent', 'Good', 'Fair', 'Not running'];
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const CHUNK_SIZE = 2 * 1024 * 1024;
const MAX_PHOTO_SIZE = 4 * CHUNK_SIZE;

function invalid(path, message, code = 'invalid_field', status = 400) {
  throw Object.assign(new Error(message), { status, fieldErrors: [{ path, code, message }] });
}

function object(value, path, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(path, 'Provide a JSON object.');
  if (Object.keys(value).some(key => !allowed.includes(key))) invalid(path, 'This object contains an unsupported field.', 'unsupported_field');
  return value;
}

function text(value, path, max, { optional = false, multiline = false } = {}) {
  if (value === undefined && optional) return undefined;
  const unsafe = multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/;
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || unsafe.test(value)) {
    invalid(path, `Provide text between 1 and ${max} characters.`);
  }
  return value.trim();
}

function pick(value, path, choices) {
  if (!choices.includes(value)) invalid(path, 'Choose a supported value.');
  return value;
}

function number(value, path, min, max, whole = true) {
  if (!Number.isFinite(value) || value < min || value > max || whole && !Number.isSafeInteger(value)) {
    invalid(path, `Provide a ${whole ? 'whole number' : 'JSON number'} from ${min} to ${max}.`);
  }
  return value;
}

function date(value, path) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value) || !Number.isFinite(Date.parse(value))) {
    invalid(path, 'Provide an ISO 8601 UTC timestamp.');
  }
  const canonical = new Date(value).toISOString();
  if (canonical.slice(0, 19) !== value.slice(0, 19)) invalid(path, 'Provide a valid UTC calendar date.');
  return canonical;
}

function identifier(value, path) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(value)) invalid(path, 'Use 1–120 letters, digits, dots, underscores, colons or hyphens, starting with a letter or digit.');
  return value;
}

function photoList(value) {
  if (!Array.isArray(value) || value.length < 3 || value.length > 12) invalid('photos', 'Provide between 3 and 12 uploaded photos.');
  const ids = new Set();
  return value.map((item, index) => {
    const path = `photos.${index}`;
    const photo = object(item, path, ['id', 'uploadId', 'filename', 'contentType', 'byteSize', 'createdAt', 'section']);
    const id = identifier(photo.id, `${path}.id`);
    if (ids.has(id)) invalid(`${path}.id`, 'Each photo ID must be unique.');
    ids.add(id);
    if (typeof photo.uploadId !== 'string' || !/^[a-f0-9]{64}$/.test(photo.uploadId)) invalid(`${path}.uploadId`, 'Use the upload ID returned by the photo endpoint.');
    const filename = text(photo.filename, `${path}.filename`, 180);
    if (/[/\\]/.test(filename) || filename === '.' || filename === '..') invalid(`${path}.filename`, 'Provide a filename without a directory path.');
    return { id, uploadId: photo.uploadId, filename, contentType: pick(photo.contentType, `${path}.contentType`, IMAGE_TYPES),
      byteSize: number(photo.byteSize, `${path}.byteSize`, 1, MAX_PHOTO_SIZE), createdAt: date(photo.createdAt, `${path}.createdAt`),
      ...(photo.section !== undefined && { section: pick(photo.section, `${path}.section`, TRADE_VIEWS) }) };
  });
}

function readFullSubmission(body) {
  object(body, 'submission', ['submissionId', 'schemaVersion', 'source', 'status', 'createdAt', 'completedAt', 'customer', 'vehicle', 'verification', 'consent', 'photos']);
  const submissionId = identifier(body.submissionId, 'submissionId');
  const schemaVersion = pick(body.schemaVersion, 'schemaVersion', ['2.0']);
  const source = pick(body.source, 'source', [SOURCE]);
  const status = pick(body.status, 'status', ['completed_verified']);
  const createdAt = date(body.createdAt, 'createdAt'), completedAt = date(body.completedAt, 'completedAt');
  if (completedAt < createdAt) invalid('completedAt', 'Completion must be at or after creation.');
  const customer = object(body.customer, 'customer', ['name', 'phone', 'email', 'postcode']);
  const name = text(customer.name, 'customer.name', 120);
  const rawPhone = text(customer.phone, 'customer.phone', 30);
  let phone;
  try { phone = normalisePhone(rawPhone); } catch { invalid('customer.phone', 'Provide a valid Australian mobile number.'); }
  const email = text(customer.email, 'customer.email', 320, { optional: true })?.toLowerCase();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) invalid('customer.email', 'Provide a valid email address.');
  if (typeof customer.postcode !== 'string' || !/^\d{4}$/.test(customer.postcode)) invalid('customer.postcode', 'Provide a four-digit postcode as text.');

  const vehicle = object(body.vehicle, 'vehicle', ['category', 'condition', 'make', 'model', 'year', 'odometer', 'odometerUnit', 'registration', 'description', 'askingPrice', 'currency', 'vin', 'variant', 'colour', 'transmission', 'fuel']);
  const cleanVehicle = {
    category: pick(vehicle.category, 'vehicle.category', Object.keys(CATEGORIES)), condition: pick(vehicle.condition, 'vehicle.condition', CONDITIONS),
    make: text(vehicle.make, 'vehicle.make', 100), model: text(vehicle.model, 'vehicle.model', 100),
    year: number(vehicle.year, 'vehicle.year', 1900, new Date().getFullYear() + 1),
    ...(vehicle.odometer !== undefined && { odometer: number(vehicle.odometer, 'vehicle.odometer', 0, 2147483647) }),
    ...(vehicle.askingPrice !== undefined && { askingPrice: number(vehicle.askingPrice, 'vehicle.askingPrice', 0, 1000000000, false) }),
    odometerUnit: vehicle.odometerUnit === undefined ? 'km' : pick(vehicle.odometerUnit, 'vehicle.odometerUnit', ['km']),
    currency: vehicle.currency === undefined ? 'AUD' : pick(vehicle.currency, 'vehicle.currency', ['AUD']),
  };
  for (const [key, max] of Object.entries({ registration: 30, description: 5000, vin: 30, variant: 100, colour: 100, transmission: 100, fuel: 100 })) {
    if (vehicle[key] !== undefined) cleanVehicle[key] = text(vehicle[key], `vehicle.${key}`, max, { multiline: key === 'description' });
  }
  if (['Cars', 'Motorcycles'].includes(cleanVehicle.category) && cleanVehicle.vin && !/^[A-HJ-NPR-Z0-9]{17}$/i.test(cleanVehicle.vin)) invalid('vehicle.vin', 'Provide a valid 17-character VIN.');

  const verification = object(body.verification, 'verification', ['method', 'smsSentAt', 'verifiedAt']);
  const method = pick(verification.method, 'verification.method', ['sms_link_possession']);
  const smsSentAt = date(verification.smsSentAt, 'verification.smsSentAt'), verifiedAt = date(verification.verifiedAt, 'verification.verifiedAt');
  if (verifiedAt < smsSentAt || verifiedAt > completedAt) invalid('verification.verifiedAt', 'Verification must be between the SMS and completion timestamps.');
  const consent = object(body.consent, 'consent', ['enquiry', 'completion']);
  const cleanConsent = Object.fromEntries(['enquiry', 'completion'].map(kind => {
    const path = `consent.${kind}`;
    const entry = object(consent[kind], path, ['accepted', 'timestamp', 'version']);
    if (entry.accepted !== true) invalid(`${path}.accepted`, 'This consent must be accepted.');
    const timestamp = date(entry.timestamp, `${path}.timestamp`);
    if (timestamp > completedAt) invalid(`${path}.timestamp`, 'Consent must be given by completion.');
    return [kind, { accepted: true, timestamp, version: text(entry.version, `${path}.version`, 120) }];
  }));
  return { submissionId, schemaVersion, source, status, createdAt, completedAt,
    customer: { name, phone, ...(email && { email }), postcode: customer.postcode }, vehicle: cleanVehicle,
    verification: { method, smsSentAt, verifiedAt }, consent: cleanConsent, photos: photoList(body.photos) };
}

module.exports = { TRADE_VIEWS, SOURCE, CATEGORIES, IMAGE_TYPES, CHUNK_SIZE, MAX_PHOTO_SIZE, invalid, identifier, number, readFullSubmission };
