const site = 'BYD South Morang';
const field = 'external.virtualyard.registration';
const plate = /^\s*(?=[a-z0-9]*[a-z])(?=[a-z0-9]*\d)[a-z0-9]{2,10}\s*$/i;
const usableNumber = value => (typeof value === 'number' || typeof value === 'string' && value.trim()) && Number.isFinite(Number(value));

function virtualYardRegistration(vehicle) {
  const source = vehicle.external?.virtualyard;
  if (vehicle.rooftopName !== site || source?.site !== site) return;
  if (typeof source.registration === 'string' && plate.test(source.registration)) {
    return source.registration.trim().toUpperCase();
  }
}

function virtualYardDetails(vehicle) {
  const source = vehicle.external?.virtualyard;
  if (vehicle.rooftopName !== site || source?.site !== site) return vehicle;
  const { title, vin, body, odometer, priceAud, buildDate } = source;
  const details = {};
  const rego = virtualYardRegistration(vehicle);
  if (!String(vehicle.rego || '').trim() && rego) details.rego = rego;
  if (!/^[A-HJ-NPR-Z0-9]{17}$/i.test(vehicle.vin || '') && typeof vin === 'string' && /^[A-HJ-NPR-Z0-9]{17}$/i.test(vin.trim())) details.vin = vin.trim().toUpperCase();
  if (!String(vehicle.body || '').trim() && typeof body === 'string' && body.trim()) details.body = body.trim();
  if ((!usableNumber(vehicle.advertisedPrice) || Number(vehicle.advertisedPrice) <= 0) && usableNumber(priceAud) && Number(priceAud) > 0) details.advertisedPrice = Number(priceAud);
  if (!usableNumber(vehicle.odometer) && usableNumber(odometer) && Number(odometer) >= 0) details.odometer = Number(odometer);
  const text = typeof title === 'string' ? title.trim().slice(0, 200) : '';
  if (text && (!vehicle.make || !vehicle.model)) details.sourceTitle = text;
  const year = Number(/^(\d{4})(?:-|$)/.exec(buildDate)?.[1] || /[/-](\d{4})$/.exec(buildDate)?.[1] || /^(\d{4})\b/.exec(text)?.[1]);
  if (!vehicle.year && year >= 1900 && year <= new Date().getFullYear() + 2) details.year = year;
  return { ...vehicle, ...details };
}

function virtualYardRegistrationSearch(escapedSearch) {
  return {
    rooftopName: site,
    'external.virtualyard.site': site,
    rego: { $in: [null, ''] },
    $and: [{ [field]: plate }, { [field]: { $regex: escapedSearch, $options: 'i' } }],
  };
}

module.exports = { virtualYardDetails, virtualYardRegistration, virtualYardRegistrationSearch };
