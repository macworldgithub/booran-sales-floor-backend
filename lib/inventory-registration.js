const site = 'BYD South Morang';
const field = 'external.virtualyard.registration';
const plate = /^\s*(?=[a-z0-9]*[a-z])(?=[a-z0-9]*\d)[a-z0-9]{2,10}\s*$/i;

function virtualYardRegistration(vehicle) {
  const source = vehicle.external?.virtualyard;
  if (vehicle.rooftopName !== site || source?.site !== site) return;
  if (typeof source.registration === 'string' && plate.test(source.registration)) {
    return source.registration.trim().toUpperCase();
  }
}

function virtualYardRegistrationSearch(escapedSearch) {
  return {
    rooftopName: site,
    'external.virtualyard.site': site,
    rego: { $in: [null, ''] },
    $and: [{ [field]: plate }, { [field]: { $regex: escapedSearch, $options: 'i' } }],
  };
}

module.exports = { virtualYardRegistration, virtualYardRegistrationSearch };
