const { createHash } = require('node:crypto');
const { ObjectId } = require('mongodb');
const { dayKey } = require('./followup-policy');
const { string } = require('./records');
const { isManager } = require('./roles');
const { locationCondition } = require('./query');
const { fail, route, list } = require('./workflow-route');
const { renderVehicleQuote } = require('./vehicle-quote-pdf');
const { generatePulsePdfHtml } = require('./daily-pulse-pdf');
const { videoBranding } = require('./video-branding');
const { approvedAmount } = require('./trade-valuations');

const maxPhoto = 256 * 1024;
const maxPdf = 3500000;
const stockFields = ['year','make','model','variant','colour','transmission','fuel','category','vin','rego','stockNumber'];
const inventoryProjection = { ...Object.fromEntries(stockFields.map(field => [field, 1])), rooftopName: 1, status: 1, advertisedPrice: 1, driveAway: 1, heroPhoto: 1, photos: 1 };
const summaryProjection = { reference: 1, createdAt: 1, dealership: 1, vehicle: 1, balanceCents: 1, photoCounts: 1, lead_id: 1 };
const digest = value => createHash('sha256').update(value).digest('hex');
const canQuote = user => isManager(user) || user.role === 'sales_consultant';
const storedBytes = value => Buffer.isBuffer(value) ? value : Buffer.from(value.value());
const trim = (value, max = 200) => typeof value === 'string' ? value.trim().slice(0, max) : '';
// Use known dealership addresses when the stock feed has no street address.
const directory = {
  'byd south morang': { address: '8 Wealthiland Dr, South Morang VIC 3082', phone: '03 8400 8400' },
  'south morang hyundai': { address: '2A Oleander Dr, Mill Park VIC 3082, Australia' },
};

function record(value, label) {
  if (value == null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) fail(400, `Enter valid ${label} details.`);
  return value;
}

function cents(value = 0) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 100000000) fail(400, 'Enter a valid amount in AUD with up to two decimal places.');
  return value;
}

function photoUploads(value = [], max = 1) {
  if (!Array.isArray(value) || value.length > max) fail(400, `Choose up to ${max} photos.`);
  return value.map(encoded => {
    if (typeof encoded !== 'string' || encoded.length > Math.ceil(maxPhoto / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) fail(400, 'Choose a JPEG photo under 256 KB.');
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.length > maxPhoto || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) fail(400, 'Choose a valid JPEG photo under 256 KB.');
    return bytes;
  });
}

function brandFor(site, source = {}) {
  let config;
  try { config = JSON.parse(process.env.QUOTE_BRANDING_JSON || '{}'); } catch { fail(503, 'Quote branding configuration is invalid.'); }
  const override = config && Object.hasOwn(config, site) ? config[site] : {};
  const video = videoBranding(site) || {};
  const fallback = directory[site.toLowerCase()] || {};
  const contact = { name: site, address: trim(override?.address || source.address || fallback.address || source.location), phone: trim(override?.phone || source.phone || video.phone || fallback.phone),
    email: trim(override?.email || source.email || video.email), website: trim(override?.website || source.websiteUrl || video.contactUrl),
    abn: trim(override?.abn || source.abn, 32), lmct: trim(override?.lmct || source.lmct, 32) };
  const validDays = override?.validDays ?? 7;
  if (!Number.isInteger(validDays) || validDays < 1 || validDays > 90) fail(503, 'Quote validity is misconfigured for this dealership.');
  const terms = override?.terms ?? [];
  if (!Array.isArray(terms) || terms.length > 4 || terms.some(term => typeof term !== 'string' || !term.trim() || term.length > 220)) fail(503, 'Quote terms are misconfigured for this dealership.');
  if (!contact.phone && !contact.email && !contact.website) fail(503, 'Set dealership quote contact details before generating a customer quote.');
  return { contact, validDays, terms };
}

async function inventoryPhoto(stock) {
  const allowed = new Set((process.env.QUOTE_PHOTO_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean));
  const candidates = [stock.heroPhoto, ...(Array.isArray(stock.photos) ? stock.photos : [])].filter(value => typeof value === 'string').slice(0, 4);
  for (const candidate of candidates) {
    try {
      const url = new URL(candidate);
      if (url.protocol !== 'https:' || url.username || url.password || !allowed.has(url.origin)) continue;
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(2500) });
      if (!response.ok || !response.body || Number(response.headers.get('content-length')) > 2 * 1024 * 1024) {
        await response.body?.cancel();
        continue;
      }
      const reader = response.body.getReader(), chunks = [];
      let size = 0;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 2 * 1024 * 1024) { await reader.cancel(); break; }
        chunks.push(value);
      }
      if (size > 2 * 1024 * 1024) continue;
      const bytes = Buffer.concat(chunks);
      if (bytes[0] === 0xff && bytes[1] === 0xd8) return `data:image/jpeg;base64,${bytes.toString('base64')}`;
      if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return `data:image/png;base64,${bytes.toString('base64')}`;
      if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return `data:image/webp;base64,${bytes.toString('base64')}`;
    } catch { /* A missing or unavailable photo uses the quote placeholder. */ }
  }
}

function quoteInput(body, stock, lead) {
  const priceCents = Math.round(Number(stock.advertisedPrice) * 100);
  if (!Number.isSafeInteger(priceCents) || priceCents <= 0 || priceCents > 100000000) fail(409, 'This stock unit needs an advertised price before it can be quoted.');
  if (body.expectedPriceCents !== priceCents) fail(409, 'The advertised price changed. Refresh the vehicle before generating the quote.');
  const vehicle = { ...Object.fromEntries(stockFields.map(field => [field, field === 'year' ? (Number(stock.year) || null) : trim(stock[field])])), priceCents, driveAway: stock.driveAway === true };
  // Old stock feeds sometimes copy the stock number into the VIN field.
  if (!/^[A-HJ-NPR-Z0-9]{17}$/i.test(vehicle.vin)) vehicle.vin = '';
  const customerInput = record(body.customer, 'customer') || {};
  const customer = lead ? { name: trim(lead.customer_name), phone: trim(lead.customer_phone), email: trim(lead.customer_email, 254) } : {
    name: string(customerInput.name, 'Customer name'), phone: string(customerInput.phone, 'Phone', { max: 50 }), email: string(customerInput.email, 'Email', { max: 254 }),
  };
  if (!lead && customer.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email)) fail(400, 'Enter a valid customer email.');
  const tradeInput = record(body.trade, 'trade-in');
  const trade = tradeInput && {
    ...Object.fromEntries(['make', 'model', 'colour', 'transmission', 'fuel'].map(field => [field, string(tradeInput[field], `Trade-in ${field}`, { max: 80 })])),
    condition: string(tradeInput.condition, 'Trade-in condition', { max: 160 }),
    rego: string(tradeInput.rego, 'Trade-in registration', { max: 12 }).toUpperCase(), vin: string(tradeInput.vin, 'Trade-in VIN', { max: 17 }).toUpperCase(),
    year: tradeInput.year ?? null, odometer: tradeInput.odometer ?? null, allowanceCents: cents(tradeInput.allowanceCents),
  };
  if (trade && !trade.rego && !trade.vin && (!trade.make || !trade.model)) fail(400, 'Identify the trade-in by registration, VIN, or make and model.');
  if (trade?.rego && !/^[A-Z0-9]{1,12}$/.test(trade.rego)) fail(400, 'Enter a valid trade-in registration.');
  if (trade?.vin && !/^[A-HJ-NPR-Z0-9]{17}$/.test(trade.vin)) fail(400, 'Enter a valid 17-character trade-in VIN.');
  if (trade && trade.year !== null && (!Number.isInteger(trade.year) || trade.year < 1900 || trade.year > new Date().getFullYear() + 2)) fail(400, 'Enter a valid trade-in year.');
  if (trade && trade.odometer !== null && (!Number.isInteger(trade.odometer) || trade.odometer < 0 || trade.odometer > 9999999)) fail(400, 'Enter a valid trade-in odometer reading.');
  const depositInput = record(body.deposit, 'deposit');
  const deposit = depositInput && { cents: cents(depositInput.cents), received: depositInput.received === true,
    reference: string(depositInput.reference, 'Deposit reference', { max: 100 }) };
  if (!Array.isArray(body.inclusions ?? []) || (body.inclusions ?? []).length > 8) fail(400, 'Choose up to eight inclusions.');
  const inclusions = (body.inclusions || []).map(value => {
    const item = record(value, 'inclusion') || {};
    return { description: string(item.description, 'Inclusion', { required: true, max: 120 }), cents: cents(item.cents) };
  });
  const balanceCents = priceCents + inclusions.reduce((sum, item) => sum + item.cents, 0) - (trade?.allowanceCents || 0) - (deposit?.cents || 0);
  if (balanceCents < 0) fail(400, 'Trade-in allowance and deposit cannot exceed the quote total.');
  const photos = { vehicle: photoUploads(body.vehiclePhotos), trade: photoUploads(tradeInput?.photos, 3), deposit: photoUploads(depositInput?.photos, 2) };
  return { vehicle, customer, trade, deposit, inclusions, balanceCents, notes: string(body.notes, 'Customer-facing notes', { max: 850 }), photos };
}

const publicQuote = row => ({ id: String(row._id), reference: row.reference, dealership: row.dealership, createdAt: row.createdAt,
  vehicle: row.vehicle, balanceCents: row.balanceCents, photoCounts: row.photoCounts, linked: Boolean(row.lead_id) });
const renderPdf = html => generatePulsePdfHtml(html, { landscape: false, localOnly: true });

function installVehicleQuotes(router, database, inventory, stockDeals, pdf = renderPdf) {
  const context = async req => {
    if (!canQuote(req.user)) fail(403, 'Vehicle quotes require a sales account.');
    return database(req);
  };
  const currentLead = (db, id, options) => ObjectId.isValid(id) && db.collection('leads').findOne({ _id: new ObjectId(id), merged_into: { $exists: false } }, options);
  const stockId = req => {
    if (!ObjectId.isValid(req.params.id)) fail(404, 'Stock unit unavailable.');
    return new ObjectId(req.params.id);
  };
  const findStock = async (req, db) => {
    const row = await db.collection('vehicles').findOne({ _id: stockId(req), salesFloorHidden: { $ne: true } }, { projection: inventoryProjection });
    if (!row?.rooftopName) fail(404, 'Stock unit unavailable.');
    return row;
  };
  const readList = async (req, res, collection, query) => {
    const result = await list(collection, req, query);
    res.json({ ...result, data: result.data.map(publicQuote) });
  };
  const summaryCollection = collection => ({
    find: query => collection.find(query, { projection: summaryProjection }),
    countDocuments: query => collection.countDocuments(query),
  });

  router.post('/inventory/vehicles/:id/quotes', route(async (req, res) => {
    const db = await context(req), quotes = db.collection('vehicle_quotes');
    const requestId = req.body.requestId;
    if (typeof requestId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(requestId)) fail(400, 'Start a new quote before generating the PDF.');
    const vehicleId = String(stockId(req)), id = digest(`${req.user.id}:${vehicleId}:${requestId}`).slice(0, 32);
    const fingerprint = digest(JSON.stringify(req.body));
    const existing = await quotes.findOne({ _id: id, created_by: req.user.id }, { projection: { ...summaryProjection, fingerprint: 1 } });
    if (existing) {
      if (existing.fingerprint !== fingerprint) fail(409, 'Start a new quote to change the details of an issued quote.');
      if (existing.lead_id && !await currentLead(db, existing.lead_id)) fail(404, 'Quote unavailable.');
      return res.json({ success: true, data: publicQuote(existing) });
    }
    const inventoryDb = await inventory(req), stock = await findStock(req, inventoryDb);
    const deals = await stockDeals(req, vehicleId);
    if (deals.length || !['in stock', 'soft hold', 'demo', 'loaner'].includes(String(stock.status).toLowerCase().replace(/[-_]/g, ' '))) fail(409, 'This stock unit is unavailable for quoting.');
    const selected = req.body.leadId;
    const lead = selected ? await currentLead(db, selected) : null;
    if (selected && (!lead || String(lead.dealership_name).toLowerCase() !== stock.rooftopName.toLowerCase())) fail(404, 'Choose a customer at this vehicle’s dealership.');
    const rooftop = await inventoryDb.collection('rooftops').findOne({ name: locationCondition(stock.rooftopName) }, { projection: { address: 1, location: 1, phone: 1, email: 1, websiteUrl: 1, abn: 1, lmct: 1 } });
    const { contact, validDays, terms } = brandFor(stock.rooftopName, rooftop || {});
    let appraisal, allowance;
    if (req.body.trade !== undefined && req.body.trade !== null) {
      const supplied = record(req.body.trade, 'trade-in');
      if (!lead || typeof supplied.appraisalId !== 'string' || !/^[a-f0-9]{24}$/i.test(supplied.appraisalId)) {
        fail(400, 'Choose an approved trade-in attached to the selected customer.');
      }
      appraisal = await db.collection('appraisals').findOne({ _id: new ObjectId(supplied.appraisalId), lead_id: String(lead._id), dealership: lead.dealership_name });
      allowance = approvedAmount(appraisal);
      if (allowance === null) fail(409, 'Choose an approved trade-in attached to the selected customer.');
    }
    const { photos, ...input } = quoteInput({ ...req.body,
      trade: appraisal ? { ...appraisal, allowanceCents: allowance, photos: req.body.trade.photos } : undefined }, stock, lead);
    const createdAt = new Date().toISOString();
    const row = { _id: id, reference: `Q-${dayKey(createdAt).slice(0, 4)}-${id.slice(0, 12).toUpperCase()}`, createdAt,
      created_by: req.user.id, consultant: req.user.name, dealership: stock.rooftopName, stock_id: vehicleId,
      owner_id: lead ? lead.owner_id ?? null : req.user.id, lead_id: lead ? String(lead._id) : null,
      brand: contact, validDays, terms, fingerprint, ...input, ...(appraisal ? { appraisal_id: appraisal._id } : {}),
      photoCounts: { trade: photos.trade.length, deposit: photos.deposit.length } };
    const dataUrl = bytes => `data:image/jpeg;base64,${bytes.toString('base64')}`;
    const images = { vehicle: photos.vehicle.length ? dataUrl(photos.vehicle[0]) : await inventoryPhoto(stock), trade: photos.trade.map(dataUrl) };
    let document;
    try { document = await pdf(renderVehicleQuote(row, images)); }
    catch { fail(503, 'Quote PDF generation is temporarily unavailable. Please try again.'); }
    if (!Buffer.isBuffer(document) || document.subarray(0, 5).toString() !== '%PDF-') fail(503, 'Quote PDF generation is temporarily unavailable. Please try again.');
    if (document.length > maxPdf) fail(413, 'The quote PDF is too large. Use fewer or smaller photos.');
    const raw = await database();
    try {
      await raw.client.withSession(session => session.withTransaction(async () => {
        if (lead) {
          // Lock the current profile against concurrent reassignment or merge until the quote is saved.
          const current = await db.collection('leads').findOneAndUpdate({ _id: lead._id, owner_id: lead.owner_id ?? null, dealership_name: lead.dealership_name,
            merged_into: { $exists: false } }, { $max: { last_quote_at: createdAt } }, { session });
          if (!current) fail(409, 'The customer changed. Select the current customer and try again.');
        }
        if (appraisal) {
          const current = await db.collection('appraisals').findOneAndUpdate({ _id: appraisal._id, lead_id: String(lead._id), dealership: lead.dealership_name,
            ...(appraisal.revision === undefined ? { revision: { $exists: false } } : { revision: appraisal.revision }) },
          { $max: { last_quote_at: createdAt } }, { session });
          if (!current || approvedAmount(current) !== allowance) fail(409, 'The trade-in approval changed. Refresh before issuing the quote.');
        }
        await quotes.insertOne({ ...row, pdf: document, photos }, { session });
      }));
    } catch (error) {
      if (error.code !== 11000) throw error;
      const saved = await quotes.findOne({ _id: id, created_by: req.user.id }, { projection: { ...summaryProjection, fingerprint: 1 } });
      if (!saved || saved.fingerprint !== fingerprint || (saved.lead_id && !await currentLead(db, saved.lead_id))) fail(409, 'Start a new quote or refresh the current customer.');
      return res.json({ success: true, data: publicQuote(saved) });
    }
    res.status(201).json({ success: true, data: publicQuote(row) });
  }));

  router.get('/leads/:id/quotes', route(async (req, res) => {
    const db = await context(req), lead = await currentLead(db, req.params.id);
    if (!lead) fail(404, 'Customer unavailable.');
    await readList(req, res, summaryCollection(db.collection('vehicle_quotes')), { lead_id: String(lead._id) });
  }));
  router.get('/inventory/vehicles/:id/quotes', route(async (req, res) => {
    const db = await context(req), stock = await findStock(req, await inventory(req));
    const query = { stock_id: String(stock._id), lead_id: null, ...(!isManager(req.user) ? { created_by: req.user.id } : {}) };
    await readList(req, res, summaryCollection(db.collection('vehicle_quotes')), query);
  }));
  const getQuote = async (req, projection) => {
    const db = await context(req);
    if (!/^[a-f0-9]{32}$/.test(req.params.id)) fail(404, 'Quote unavailable.');
    const quote = await db.collection('vehicle_quotes').findOne({ _id: req.params.id }, { projection: { lead_id: 1, reference: 1, ...projection } });
    if (!quote || (quote.lead_id && !await currentLead(db, quote.lead_id))) fail(404, 'Quote unavailable.');
    return quote;
  };
  router.get('/quotes/:id/pdf', route(async (req, res) => {
    const row = await getQuote(req, { pdf: 1 });
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `${req.query.download === 'true' ? 'attachment' : 'inline'}; filename="${row.reference}.pdf"`);
    res.send(storedBytes(row.pdf));
  }));
  router.get('/quotes/:id/photos/:kind/:index', route(async (req, res) => {
    const kind = req.params.kind, index = Number(req.params.index);
    if (!['trade', 'deposit'].includes(kind) || !/^[0-2]$/.test(req.params.index)) fail(404, 'Photo unavailable.');
    const row = await getQuote(req, { photos: 1 });
    if (!row.photos?.[kind]?.[index]) fail(404, 'Photo unavailable.');
    res.type('jpeg').send(storedBytes(row.photos[kind][index]));
  }));
}

module.exports = { installVehicleQuotes, quoteInput };
