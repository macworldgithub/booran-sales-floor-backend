# Good Showroom appraisal form webhook

For verified South Morang Buyers submissions with photos, use the [v2 integration contract](partner-appraisal-v2.md). The original format below remains available to existing form senders.

Send a request from your form provider or application server each time a customer submits the appraisal form. The submission appears under **Appraisals & Wholesale → Appraisals** at **South Morang Hyundai**, with status **Ready**. Staff can search by the form submission ID. Good Showroom links an unambiguous existing customer or creates an unassigned Customer 360 record. Staff review the appraisal before valuation.

## Endpoint and authentication

- **Method** `POST`
- **URL** `https://booran-sales-floor-backend.goodshowroom.com/api/webhooks/appraisals`
- **Content-Type** `application/json`
- **Authorization** `Bearer YOUR_APPRAISAL_WEBHOOK_KEY`

Good Showroom supplies the key separately. Store the key in your form provider’s private webhook settings or your backend’s environment variables. The form should submit to your server or form provider first so the key stays out of the browser.

## Test request

Use `?dryRun=true` to verify your key and field mappings. A successful dry run returns HTTP 200 with `"dryRun": true` and creates zero records. For real submissions, use the endpoint URL above without that query parameter.

```sh
curl --request POST \
  'https://booran-sales-floor-backend.goodshowroom.com/api/webhooks/appraisals?dryRun=true' \
  --header "Authorization: Bearer $APPRAISAL_WEBHOOK_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
    "submissionId": "appraisal-form-00001",
    "customer": {
      "name": "Sample Customer",
      "email": "sample.customer@example.com"
    },
    "vehicle": {
      "type": "car",
      "make": "Toyota",
      "model": "Kluger",
      "rego": "TEST01",
      "year": 2019,
      "odometer": 82500
    },
    "notes": "Small scratch on rear bumper."
  }'
```

### Field mappings

| Field | Format |
| --- | --- |
| `submissionId` | Required. Use your form system’s unique submission ID. Up to 120 characters using letters, digits, dots, underscores, colons or hyphens. Start with a letter or digit. |
| `customer.name` | Required. Up to 200 characters. |
| `customer.email`, `customer.phone` | At least one is required. Use an Australian mobile number for phone and include email when available. |
| `vehicle.make`, `vehicle.model` | Required. Make up to 80 characters and model up to 100. |
| `vehicle.type` | Optional. Defaults to `car`. Also accepts `caravan`, `trailer`, `boat`, `jet_ski`, `motorcycle` and `other`. |
| `vehicle.rego`, `vehicle.vin` | Optional. Registration up to 20 characters. Cars and motorcycles use a 17-character VIN. Other types can supply an identifier up to 30 characters. |
| `vehicle.year`, `vehicle.odometer` | Optional whole numbers. Send the odometer in kilometres without commas or units. |
| `vehicle.variant`, `vehicle.colour`, `vehicle.transmission`, `vehicle.fuel` | Optional. Up to 100 characters each. |
| `notes` | Optional condition notes up to 5,000 characters. |

Omit empty optional fields. Send the JSON fields listed above. This endpoint accepts form details only.

## Responses and retries

| HTTP status | Meaning |
| --- | --- |
| `201` | Appraisal saved. Store the returned `data.appraisalId` for your records. |
| `200` | An identical submission had already been saved, or a dry run validated successfully. |
| `400`, `415` | Correct the JSON or field mapping before retrying. |
| `403` | Check the bearer key. |
| `409` | The submission ID already belongs to different data, or the contact information needs dealership review. Check the response’s `error` message. |
| `429`, `5xx` | Retry after a delay. |

### Example HTTP 201 response

```json
{"success":true,"data":{"appraisalId":"6747a0000000000000000001","created":true}}
```

After a timeout or temporary error, resend the **same submission ID and payload**. An identical retry returns the original appraisal ID. Use a new submission ID for each genuinely new form submission.
