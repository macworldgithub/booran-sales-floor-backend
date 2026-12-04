const { createHash } = require('node:crypto');
const { raw } = require('express');
const { SOURCE, IMAGE_TYPES, CHUNK_SIZE, MAX_PHOTO_SIZE, invalid, identifier, number } = require('./partner-appraisal-contract');

const COLLECTION = 'partner_appraisal_photo_chunks';
const PHOTO_ROUTE = '/webhooks/appraisals/:submissionId/photos/:photoId';
const stagedFor = 7 * 24 * 60 * 60 * 1000;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const hash = value => sha256(JSON.stringify(value));
const uploadKey = (site, submissionId, photoId) => hash([site.toLowerCase(), SOURCE, submissionId, photoId]);
const chunkKey = (uploadId, offset) => hash([uploadId, offset]);
const rawChunk = raw({ type: () => true, limit: CHUNK_SIZE, inflate: false });

function imageType(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function readChunk(req, res) {
  return new Promise((resolve, reject) => rawChunk(req, res, error => {
    if (error?.status === 413) return reject(Object.assign(new Error('Photo chunks must be at most 2 MiB.'), { status: 413, fieldErrors: [{ path: 'photo', code: 'chunk_too_large', message: 'Photo chunks must be at most 2 MiB.' }] }));
    if (error?.status === 415) return reject(Object.assign(new Error('Upload uncompressed image bytes.'), { status: 415, fieldErrors: [{ path: 'photo', code: 'unsupported_encoding', message: 'Upload uncompressed image bytes.' }] }));
    if (error) return reject(error);
    resolve(req.body);
  }));
}

function queryInteger(value, path, min, max) {
  if (typeof value !== 'string' || !/^\d{1,8}$/.test(value)) invalid(path, 'Provide an unsigned whole number.');
  return number(Number(value), path, min, max);
}

async function stagePhoto(req, res, database, site, dryRun) {
  const submissionId = identifier(req.params.submissionId, 'submissionId');
  const photoId = identifier(req.params.photoId, 'photoId');
  if (req.get('Idempotency-Key') !== submissionId) invalid('Idempotency-Key', 'Use the submission ID as the idempotency key.');
  const byteSize = queryInteger(req.query.byteSize, 'byteSize', 1, MAX_PHOTO_SIZE);
  const offset = queryInteger(req.query.offset, 'offset', 0, byteSize - 1);
  if (offset % CHUNK_SIZE) invalid('offset', 'Use a multiple of 2 MiB.');
  const contentType = req.is(IMAGE_TYPES);
  if (!contentType) invalid('Content-Type', 'Use image/jpeg, image/png or image/webp.', 'unsupported_image_type', 415);
  const bytes = await readChunk(req, res);
  const length = Math.min(CHUNK_SIZE, byteSize - offset);
  if (!Buffer.isBuffer(bytes) || bytes.length !== length) invalid('photo', 'The chunk size does not match its offset and declared photo length.');
  if (offset === 0 && imageType(bytes) !== contentType) invalid('photo', 'Image bytes do not match the declared content type.', 'image_type_mismatch', 422);
  const uploadId = uploadKey(site, submissionId, photoId);
  const data = { uploadId, nextOffset: offset + length };
  if (dryRun) return res.json({ success: true, data: { ...data, dryRun: true } });

  const collection = (await database()).collection(COLLECTION);
  const _id = chunkKey(uploadId, offset), checksum = sha256(bytes);
  const expiresAt = new Date(Date.now() + stagedFor);
  let existing;
  try {
    existing = await collection.findOneAndUpdate({ _id }, { $setOnInsert: {
      _id, dealership: site, uploadId, offset, byteSize, contentType, checksum, bytes, expiresAt,
    } }, { upsert: true, returnDocument: 'after', projection: { bytes: 0 } });
  } catch (error) {
    if (error.code !== 11000) throw error;
    existing = await collection.findOne({ _id }, { projection: { bytes: 0 } });
  }
  if (!existing) invalid('photo', 'The upload changed. Retry the chunk.', 'upload_retry_required', 503);
  if (existing.checksum !== checksum || existing.byteSize !== byteSize || existing.contentType !== contentType) {
    invalid('photo', 'This photo chunk already exists with different content.', 'photo_conflict', 409);
  }
  if (!existing.appraisalId) await collection.updateOne({ _id, appraisalId: { $exists: false } }, { $max: { expiresAt } });
  res.json({ success: true, data });
}

function offsets(size) {
  return Array.from({ length: Math.ceil(size / CHUNK_SIZE) }, (_, index) => index * CHUNK_SIZE);
}

function validateUploadIds(site, submission) {
  for (const [index, photo] of submission.photos.entries()) {
    if (photo.uploadId !== uploadKey(site, submission.submissionId, photo.id)) {
      invalid(`photos.${index}.uploadId`, 'The upload ID does not belong to this submission and photo.', 'upload_mismatch', 422);
    }
  }
}

async function attachPhotos(db, submission, appraisalId, session) {
  const now = new Date();
  const collection = db.collection(COLLECTION);
  const uploads = submission.photos.map(photo => offsets(photo.byteSize).map(offset => chunkKey(photo.uploadId, offset)));
  const eligible = { _id: { $in: uploads.flat() }, appraisalId: { $exists: false }, expiresAt: { $gt: now } };
  const chunks = await collection.find(eligible, { projection: { bytes: 0 }, session }).toArray();
  const byId = new Map(chunks.map(chunk => [chunk._id, chunk]));
  const fingerprints = new Set();
  for (const [index, upload] of uploads.entries()) {
    const photo = submission.photos[index];
    if (upload.some(id => !byId.has(id))) invalid(`photos.${index}.uploadId`, 'Upload every chunk before submitting the appraisal.', 'upload_incomplete', 422);
    if (upload.some(id => byId.get(id).byteSize !== photo.byteSize || byId.get(id).contentType !== photo.contentType)) {
      invalid(`photos.${index}`, 'Photo size and type must match the uploaded image.', 'upload_mismatch', 422);
    }
    const fingerprint = upload.map(id => byId.get(id).checksum).join(':');
    if (fingerprints.has(fingerprint)) invalid(`photos.${index}`, 'Each photo must show a separate image.', 'duplicate_photo', 422);
    fingerprints.add(fingerprint);
  }
  const result = await collection.updateMany(eligible, { $set: { appraisalId }, $unset: { expiresAt: '' } }, { session });
  if (result.matchedCount !== chunks.length) invalid('photos', 'An upload changed. Verify the chunks and retry.', 'upload_retry_required', 503);
}

async function photoContent(db, row, photoId) {
  const photo = row.partner_submission?.photos.find(item => item.id === photoId);
  if (!photo) invalid('photoId', 'Appraisal photo not found.', 'photo_not_found', 404);
  const ids = offsets(photo.byteSize).map(offset => chunkKey(photo.uploadId, offset));
  const chunks = await db.collection(COLLECTION).find({ _id: { $in: ids }, appraisalId: String(row._id) }, { promoteBuffers: true }).sort({ offset: 1 }).toArray();
  const bytes = Buffer.concat(chunks.map(chunk => Buffer.isBuffer(chunk.bytes) ? chunk.bytes : chunk.bytes.value()));
  if (chunks.length !== ids.length || bytes.length !== photo.byteSize) invalid('photoId', 'Appraisal photo is currently unavailable.', 'photo_unavailable', 503);
  return { bytes, contentType: photo.contentType };
}

module.exports = { COLLECTION, PHOTO_ROUTE, stagePhoto, validateUploadIds, attachPhotos, photoContent };
