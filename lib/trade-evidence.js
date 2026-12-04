const { randomUUID } = require('node:crypto');
const { ObjectId } = require('mongodb');
const { readFile } = require('node:fs/promises');
const infoagent = require('./infoagent');
const { photoContent } = require('./partner-appraisal-photos');
const { analyseTradePhoto } = require('./trade-ai');

const MIN_TRADE_PHOTOS = 8;
const { TRADE_VIEWS } = require('./partner-appraisal-contract');
const imageTypes = ['image/jpeg', 'image/png', 'image/webp'];
const validVin = /^[A-HJ-NPR-Z0-9]{17}$/;
const validPlate = /^[A-Z0-9]{1,12}$/;
const states = ['VIC', 'NSW', 'QLD', 'SA', 'WA', 'TAS', 'NT', 'ACT'];

function tradePhotoRefs(row) {
  const views = (row.inspection || []).flatMap(view => view.photos.map(photo => ({ id: photo.id, section: view.section, name: photo.name, hash: photo.photo_hash, partner: false })));
  const partner = (row.partner_submission?.photos || []).map(photo => ({ id: `partner:${photo.id}`, section: photo.section || 'seller', name: photo.filename, partner: true }));
  return [...new Map([...views, ...partner].map(photo => [photo.hash || photo.id, photo])).values()];
}

function scheduleTradeEvidence(row, at = new Date()) {
  return {
    trade_review: { vehicle: row.vehicle_report ? 'complete' : 'pending', photos: tradePhotoRefs(row).length >= MIN_TRADE_PHOTOS ? 'pending' : 'needs_photos' },
    trade_review_due_at: at,
  };
}

function tradeEvidenceProblem(row) {
  if (!row.trade_review) return '';
  if (tradePhotoRefs(row).length < MIN_TRADE_PHOTOS) return 'Attach at least eight photos before proceeding to valuation.';
  if (!['complete', 'not_applicable'].includes(row.trade_review.vehicle)) return 'Confirm the vehicle identity and save its InfoAgent report before proceeding to valuation.';
  return '';
}

async function captureVehicleReport(row) {
  const vin = String(row.vin || '').trim().toUpperCase();
  const rego = String(row.rego || '').replace(/[ -]/g, '').toUpperCase();
  const region = states.includes(row.registration_state) ? row.registration_state : 'VIC';
  if (!validVin.test(vin) && !validPlate.test(rego)) {
    return { status: row.vehicle_type && !['car', 'motorcycle'].includes(row.vehicle_type) ? 'not_applicable' : 'needs_identifier' };
  }
  if (!infoagent.isConfigured()) return { status: 'retrying' };
  try {
    const data = validVin.test(vin) ? await infoagent.lookupByVin({ vin, includeReport: true })
      : await infoagent.lookupVehicle({ rego, state: region, includeReport: true });
    if (!data?.vehicle_report || !validVin.test(data.vin) || validVin.test(vin) && data.vin !== vin) return { status: 'not_found' };
    return { status: 'complete', fields: { vin: data.vin, vehicle_report: data.vehicle_report,
      vehicle_specifications: data.vehicle_specifications || {}, vehicle_report_checked_at: new Date().toISOString(),
      registration: data.registration, riskFlags: data.riskFlags, wovr_status: data.wovr_status, warnings: data.warnings } };
  } catch (error) {
    return { status: error.status === 404 ? 'not_found' : 'retrying' };
  }
}

async function readTradePhoto(db, row, photo, storage) {
  if (photo.partner) return photoContent(db, row, photo.id.slice('partner:'.length));
  if (!ObjectId.isValid(photo.id)) return null;
  const media = await db.collection('message_media').findOne({ _id: new ObjectId(photo.id), lead_id: row.lead_id,
    dealership_name: row.dealership, visibility: 'private', status: 'ready', purpose: 'inspection' });
  if (!media) return null;
  if (media.inspection_ai) return { finding: media.inspection_ai };
  if (!imageTypes.includes(media.content_type)) return null;
  const bytes = media.storage_backend === 'mongodb' ? await storage.readRange(media, 0, media.size - 1) : await readFile(await storage.download(media));
  return { bytes, contentType: media.content_type };
}

function createTradeEvidenceService(database, storage) {
  let running = false;
  async function processOne(db) {
    const collection = db.collection('appraisals'), now = new Date(), claim = randomUUID();
    const row = await collection.findOneAndUpdate({ trade_review_due_at: { $lte: now }, workflow_status: { $nin: ['lost', 'archived', 'traded'] } },
      { $set: { trade_review_due_at: new Date(+now + 15 * 60_000), trade_review_claim: claim } },
      { sort: { trade_review_due_at: 1, _id: 1 }, returnDocument: 'after' });
    if (!row) return false;
    const review = row.trade_review, fields = {};
    if (['pending', 'retrying'].includes(review.vehicle)) {
      const result = await captureVehicleReport(row);
      review.vehicle = result.status;
      Object.assign(fields, result.fields);
    }
    const photos = tradePhotoRefs(row);
    const findings = new Map((row.trade_photo_findings || []).map(finding => [finding.id, finding]));
    if (photos.length < MIN_TRADE_PHOTOS) review.photos = 'needs_photos';
    else if (photos.every(photo => findings.has(photo.id))) review.photos = 'complete';
    else if (!process.env.OPENAI_API_KEY) review.photos = 'waiting_for_ai';
    else {
      const remaining = photos.filter(photo => !findings.has(photo.id));
      const batch = await Promise.allSettled(remaining.slice(0, 3).map(async photo => {
        const data = await readTradePhoto(db, row, photo, storage);
        const result = data?.finding || (data ? await analyseTradePhoto(data.bytes, data.contentType) : { condition: 'unchecked', notes: 'Photo unavailable or format unsupported. Review it manually.' });
        return { id: photo.id, condition: ['clear', 'damage'].includes(result.condition) ? result.condition : 'unchecked', notes: String(result.notes || '').slice(0, 2000) };
      }));
      for (const entry of batch) if (entry.status === 'fulfilled') findings.set(entry.value.id, entry.value);
      review.photos = photos.every(photo => findings.has(photo.id)) ? 'complete' : batch.some(entry => entry.status === 'rejected') ? 'retrying' : 'pending';
    }
    if (findings.size) {
      fields.trade_photo_findings = photos.flatMap(photo => findings.has(photo.id) ? [findings.get(photo.id)] : []);
      fields.ai_summary = photos.map(photo => findings.get(photo.id)?.notes && `${photo.section}: ${findings.get(photo.id).notes}`).filter(Boolean).join('\n').slice(0, 5000);
    }
    const retry = review.vehicle === 'retrying' || ['waiting_for_ai', 'retrying'].includes(review.photos);
    const due = review.photos === 'pending' ? new Date() : retry ? new Date(+now + 5 * 60_000) : null;
    const ready = !tradeEvidenceProblem({ ...row, trade_review: review });
    await collection.updateOne({ _id: row._id, trade_review_claim: claim }, {
      $set: { ...fields, trade_review: review, ...(due && { trade_review_due_at: due }) },
      $unset: { trade_review_claim: '', ...(!due && { trade_review_due_at: '' }) },
      ...(ready && row.submitted_for_valuation_at && row.valuation_state === 'awaiting_offers' && { $min: { valuation_sweep_at: now.toISOString() } }),
    });
    return true;
  }
  return { async sweep() {
    if (running) return;
    running = true;
    try {
      const db = await database();
      for (let i = 0; i < 3; i++) if (!await processOne(db)) break;
    } finally { running = false; }
  } };
}

module.exports = { MIN_TRADE_PHOTOS, TRADE_VIEWS, tradePhotoRefs, scheduleTradeEvidence, tradeEvidenceProblem, captureVehicleReport, createTradeEvidenceService };
