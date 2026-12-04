# South Morang Buyers appraisal webhook v2

Use the [JSON Schema](partner-appraisal-v2.schema.json) for the final submission. Send only completed enquiries whose seller mobile was confirmed by SMS and whose enquiry and completion consents were accepted. Use the actual seller and final vehicle details from the saved form.

## Endpoints

Base URL `https://booran-sales-floor-backend.goodshowroom.com/api/webhooks/appraisals`

Both requests use `Authorization: Bearer <APPRAISAL_WEBHOOK_KEY>` and `Idempotency-Key: <submissionId>`. Keep the key server-side. Use the stable saved enquiry ID for the final submission and every photo request. Final submission uses `POST` with `Content-Type: application/json`. To stage a photo, use `PUT /{submissionId}/photos/{photoId}` with an image content type and raw bytes. Use URL-encoded path components.

### Stage photos

1. Read the 8–12 distinct seller-owned JPEG, PNG or WebP images from the sender's own authorised storage. Each image may be up to 8 MiB. Split it into raw chunks of exactly 2,097,152 bytes except the last chunk. A smaller image is one chunk.
2. Send each chunk to `PUT /{submissionId}/photos/{photoId}?byteSize={totalBytes}&offset={startByte}`. Use `image/jpeg`, `image/png` or `image/webp` as the content type and the same photo ID and total size for all of its chunks. The first offset is zero. Offsets start at multiples of 2,097,152 bytes. Do not compress the request, send base64, or put image URLs in the webhook.
3. A successful HTTP 200 chunk receipt returns `{"success":true,"data":{"uploadId":"<64 lowercase hex characters>","nextOffset":2097152}}`. All chunks for the same photo return the same `uploadId`. Finish all chunks before posting the manifest. Identical chunk retries succeed and return the same offset. A changed chunk at an existing offset returns HTTP 409.
4. In each final `photos` entry, send the original `id`, returned `uploadId`, display `filename`, `contentType`, complete `byteSize`, and `createdAt`. Use the optional `section` field to identify the eight guided views in the schema. The photo records remain private to authorised staff with access to the resulting appraisal. Good Showroom does not fetch third-party URLs or follow redirects. Unattached chunks expire after seven days from their last accepted upload. A committed attachment has no staging expiry.

## Final submission and portal mapping

| Payload | Appraisals & Wholesale |
| --- | --- |
| `customer` | Shows the supplied name, mobile, optional email and four-digit postcode. Links a matching Customer 360 record or creates one at South Morang Hyundai. |
| `vehicle` | Shows the actual category and condition, make, model and year, optional registration and seller description, and actual mileage and price expectation when supplied. Registration and VIN also populate the main appraisal fields. Asking price is recorded separately from offers and approved valuations. |
| `photos` | Shows a private gallery with filename, content type, byte size and the original timestamp. |
| `verification`, `consent`, submission context | Shows the form version, mobile-access confirmation, timestamps and both consent versions. The SMS record evidences mobile access. |

Use all seven categories as written in the schema. Omit optional fields when absent. Explicit `null`, empty strings, numeric strings, unsupported fields and unknown enum values are rejected. Odometer units default to `km` and price currency to `AUD`. Preserve zeros and decimal asking prices. Use UTC timestamps with `Z`. Verification must fall between the SMS and completion timestamps and the two consents must be accepted by completion. Keep consent versions from the sender's saved snapshot.

```json
{
  "schemaVersion": "2.0",
  "source": "south_morang_buyers",
  "status": "completed_verified",
  "submissionId": "fixture-appraisal-v2",
  "createdAt": "2026-12-03T00:00:00Z",
  "completedAt": "2026-12-03T00:08:00Z",
  "customer": {"name": "Example Seller", "phone": "+61491570006", "postcode": "0800"},
  "vehicle": {
    "category": "Trucks", "condition": "Fair", "make": "Example", "model": "Utility", "year": 2022,
    "registration": "EXAMPLE", "description": "Small bumper scratch.\nService records attached to the vehicle.",
    "odometer": 0, "odometerUnit": "km", "askingPrice": 14850.50, "currency": "AUD"
  },
  "verification": {"method": "sms_link_possession", "smsSentAt": "2026-12-03T00:01:00Z", "verifiedAt": "2026-12-03T00:02:00Z"},
  "consent": {
    "enquiry": {"accepted": true, "timestamp": "2026-12-03T00:00:00Z", "version": "seller-enquiry-2026-11-v1"},
    "completion": {"accepted": true, "timestamp": "2026-12-03T00:08:00Z", "version": "seller-completion-2026-11-v1"}
  },
  "photos": [
    {"id": "front", "uploadId": "c4d98c9556e048a3149656c9a8689e3d3a0adf1ac1b527c5f878fa839225839a", "filename": "front.jpg", "contentType": "image/jpeg", "byteSize": 20000, "createdAt": "2026-12-03T00:04:00Z", "section": "front"},
    {"id": "right", "uploadId": "5f7da9ab22c0657a1c9bd50012fe4f493d27ba30a11345a6d17b36e4ab0a8f92", "filename": "right.jpg", "contentType": "image/jpeg", "byteSize": 21000, "createdAt": "2026-12-03T00:04:00Z", "section": "right"},
    {"id": "rear", "uploadId": "360f3937d01e27f9cf75b106b6b0b78a12e0a50a8dc0693ace712b7ccc2207cb", "filename": "rear.jpg", "contentType": "image/jpeg", "byteSize": 22000, "createdAt": "2026-12-03T00:04:00Z", "section": "rear"},
    {"id": "left", "uploadId": "feb27eec9c4c0ca709082fc4323c8bc01da5524bcb29da636a420a6a8dc9c9d9", "filename": "left.jpg", "contentType": "image/jpeg", "byteSize": 23000, "createdAt": "2026-12-03T00:04:00Z", "section": "left"},
    {"id": "interior", "uploadId": "871f5ce9503aeb9e7de4cdd52bdd068e6fc08e31bc023d0e32f22db6b5306b81", "filename": "interior.jpg", "contentType": "image/jpeg", "byteSize": 24000, "createdAt": "2026-12-03T00:04:00Z", "section": "interior"},
    {"id": "odometer", "uploadId": "ffb6a49cfb54cdecc33ff22fd29d5b73de0f863c3dc31bd9327c4b2f656c2ed5", "filename": "odometer.jpg", "contentType": "image/jpeg", "byteSize": 25000, "createdAt": "2026-12-03T00:04:00Z", "section": "odometer"},
    {"id": "damage", "uploadId": "85d97fe73d3b55241644f4b1aedb597c3d91d27b3ade6188ba244b6cbee15e85", "filename": "damage.jpg", "contentType": "image/jpeg", "byteSize": 26000, "createdAt": "2026-12-03T00:04:00Z", "section": "damage"},
    {"id": "tyres", "uploadId": "7ec3a62d451aaaa4914ab0f79ad0c56e21843a2589815576c1d2aef800276c28", "filename": "tyres.jpg", "contentType": "image/jpeg", "byteSize": 27000, "createdAt": "2026-12-03T00:04:00Z", "section": "tyres"}
  ]
}
```

The example upload IDs belong to the synthetic IDs and South Morang Hyundai. Use it only for dry-run validation. For a live request, use the IDs from the upload step and the actual size and metadata for each image.

## Testing, receipts and retries

Add `dryRun=true` to either request. A dry-run PUT validates the given chunk and returns an upload ID without saving bytes. A dry-run POST validates the entire manifest and returns `{"success":true,"data":{"valid":true,"dryRun":true}}`. It does not require staged chunks or write anything. Use an isolated database for testing final persistence and access to the private gallery.

Omit `dryRun` or send `dryRun=false` to save. The final success receipt is returned only once all listed chunks, the appraisal, the customer link, and the receipt are committed. There is no asynchronous attachment state after final success. HTTP 201 is the first acceptance and HTTP 200 is an identical repeat. Both include the same appraisal ID.

```json
{"success":true,"data":{"submissionId":"fixture-appraisal-v2","appraisalId":"6747a0000000000000000001","created":true}}
```

```json
{"success":true,"data":{"submissionId":"fixture-appraisal-v2","appraisalId":"6747a0000000000000000001","created":false}}
```

```json
{"success":false,"error":"This consent must be accepted.","errors":[{"path":"consent.completion.accepted","code":"invalid_field","message":"This consent must be accepted."}]}
```

- Treat HTTP 400, 401, 403, 409, 413, 415 or 422 as requiring correction. `upload_incomplete` means at least one chunk is missing or expired. `submission_conflict` means that ID was already accepted with different data, including if it was previously accepted through the original core contract.
- On HTTP 429, 5xx or transport uncertainty, retry the identical operation and stable key. Sender policy uses a 10-second request timeout, refuses redirects, and backs off from one minute to at most one hour, with at most eight attempts. A saved submission requires HTTP 2xx, explicit `success: true`, the expected submission ID and an appraisal ID. A dry-run receipt is not a delivery receipt.
- Freeze the final submission and photo IDs in the sender's outbound snapshot. Old queued core submissions can continue through the original webhook. Full historical enrichment requires a separately scoped backfill with the sender's complete saved data.
