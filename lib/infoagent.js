'use strict';

/**
 * InfoAgent NEVDIS Vehicle Data Client for Booran Sales Floor
 */

let tokenCache = {
  accessToken: null,
  expiresAt: 0,
  configKey: null,
  pending: null,
};
const pendingReports = new Map();

const connectionKey = config => JSON.stringify([config.clientId, config.clientSecret, config.authUrl, config.baseUrl, config.timeoutMs]);

function getConfig() {
  return {
    clientId: process.env.INFOAGENT_CLIENT_ID || '',
    clientSecret: process.env.INFOAGENT_CLIENT_SECRET || '',
    baseUrl: (process.env.INFOAGENT_BASE_URL || 'https://api.dev.infoagent.com.au').replace(/\/+$/, ''),
    authUrl: (process.env.INFOAGENT_AUTH_URL || 'https://api.dev.infoagent.com.au/auth/v1/token/oauth').replace(/\/+$/, ''),
    timeoutMs: parseInt(process.env.INFOAGENT_TIMEOUT_MS || '10000', 10)
  };
}

function isConfigured() {
  const config = getConfig();
  return Boolean(config.clientId && config.clientSecret);
}

/**
 * Retrieves cached or fresh OAuth2 Bearer token
 */
async function getAccessToken(config, configKey) {
  if (!config.clientId || !config.clientSecret) {
    throw new Error('InfoAgent credentials not configured.');
  }

  const now = Date.now();
  if (tokenCache.configKey !== configKey) tokenCache = { accessToken: null, expiresAt: 0, configKey, pending: null };
  const cache = tokenCache;
  if (cache.accessToken && cache.expiresAt > now + 60000) return cache.accessToken;
  if (cache.pending) return cache.pending;
  cache.pending = requestToken(config).then(({ token, expiresIn }) => {
    cache.accessToken = token;
    cache.expiresAt = now + expiresIn * 1000;
    return token;
  }).finally(() => { cache.pending = null; });
  return cache.pending;
}

async function requestToken(config) {
  const basicAuth = Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64');
  const response = await fetch(config.authUrl, {
    method: 'POST',
    headers: {
      'Authorization': `Basic ${basicAuth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept': 'application/json'
    },
    body: 'grant_type=client_credentials',
    signal: AbortSignal.timeout(config.timeoutMs)
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => '');
    throw new Error(`InfoAgent auth failed: HTTP ${response.status} ${response.statusText} - ${errorText}`);
  }

  const data = await response.json();
  const token = data.access_token || data.token;
  if (!token) {
    throw new Error('InfoAgent token endpoint returned no access_token.');
  }

  return { token, expiresIn: data.expires_in || 3600 };
}

/**
 * Normalizes live InfoAgent NEVDIS response
 */
function normalizeResponse(raw, requestedPlate, requestedState, includeReport = false) {
  if (!raw || !raw.result || raw.result.responseCode !== 'SUCCESS') {
    return null;
  }

  const vehicle = raw.result.vehicles?.[0];
  if (!vehicle) return null;

  const ident = vehicle.identification || {};
  const ext = { ...vehicle, ...vehicle.extendedData };
  const age = vehicle.vehicleAge || {};
  const rego = vehicle.registration || {};
  const stolen = vehicle.stolenInfo || {};
  const wovr = vehicle.writtenOffInfo || {};

  const stolenIncidents = Array.isArray(stolen.incidents) ? stolen.incidents : [];
  const wovrIncidents = Array.isArray(wovr.incidents) ? wovr.incidents : [];

  const isStolen = stolenIncidents.length > 0 || Boolean(stolen.isStolen);
  const isWrittenOff = wovrIncidents.length > 0 || wovr.isWrittenOff === true;

  const warnings = [];
  if (isWrittenOff) {
    const code = wovrIncidents[0]?.writtenOffCode || 'RECORDED_ON_WOVR';
    warnings.push(`WRITTEN-OFF ALERT: Vehicle recorded on WOVR register (${code})`);
  }
  if (isStolen) {
    const jur = stolenIncidents[0]?.jurisdiction || ident.state || 'AU';
    warnings.push(`POLICE STOLEN ALERT: Vehicle reported stolen in jurisdiction ${jur}`);
  }

  const regoStatus = String(rego.status || '').toUpperCase() || 'UNKNOWN';
  if (regoStatus.includes('EXPIRED') || regoStatus.includes('UNREGISTERED')) {
    warnings.push(`REGISTRATION ALERT: Vehicle registration is ${regoStatus}`);
  }

  const year = [age.yearOfManufacture, ext.year].find(Number.isSafeInteger) ?? null;
  const make = String(ext.makeDescription || ext.make || ext.makeCode || '').trim();
  const model = String(ext.modelDescription || ext.model || ext.modelCode || '').trim();
  const compliancePlate = age.compliancePlate ?? ext.compliancePlate ?? null;
  const specifications = {
    year, compliancePlate, make, model, subModel: ext.subModel ?? ext.variantDescription,
    series: ext.series, colour: ext.colour, bodyType: ext.bodyType, vehicleType: ext.vehicleType, engineNumber: ext.engineNumber,
    engineConfiguration: ext.engineConfiguration, ccRating: ext.ccRating ?? ext.engineCapacityCc,
    numberOfCylinders: ext.numberOfCylinders ?? ext.cylinders, fuelType: ext.fuelDescription ?? ext.fuelType,
    transmissionType: ext.transmissionType ?? ext.transmissionDescription ?? ext.transmission, driveType: ext.driveType,
  };

  return {
    rego: (ident.plate || requestedPlate || '').toUpperCase(),
    state: (ident.state || requestedState || 'VIC').toUpperCase(),
    vin: (ident.vin || '').toUpperCase(),
    make,
    model,
    year,
    compliancePlate,
    bodyType: ext.bodyType || '',
    vehicleType: ext.vehicleType || '',
    colour: ext.colour || '',
    variant: ext.variantDescription || ext.variant || ext.series || '',
    transmission: ext.transmissionDescription || ext.transmission || '',
    fuel: ext.fuelDescription || ext.fuelType || '',
    odometer: [ext.odometer, ext.odometerReading, raw.odometer?.reading].find(value => Number.isSafeInteger(value) && value >= 0 && value <= 9999999),
    engineNumber: ext.engineNumber || '',
    registration: {
      status: regoStatus,
      expiryDate: rego.expiryDate || null
    },
    riskFlags: {
      isStolen,
      isWrittenOff,
      stolenIncidents,
      writtenOffIncidents: wovrIncidents
    },
    wovr_status: isWrittenOff ? 'recorded'
      : typeof wovr.isWrittenOff === 'boolean' || Array.isArray(wovr.incidents) ? 'clear' : 'unavailable',
    warnings,
    source: 'InfoAgent NEVDIS',
    ...(includeReport ? { vehicle_report: raw,
      vehicle_specifications: Object.fromEntries(Object.entries(specifications).filter(([, value]) =>
        (typeof value === 'number' || typeof value === 'string') && value !== '')) } : {}),
  };
}

async function requestReport(config, configKey, vehicle) {
  const token = await getAccessToken(config, configKey);
  const response = await fetch(`${config.baseUrl}/nevdis/v1/vehicle-report`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    },
    body: JSON.stringify({
      ...vehicle,
      products: [
        'VEHICLE_AGE',
        'EXTENDED_DATA',
        'HIGH_PERFORMANCE_INFO',
        'REGISTRATION',
        'STOLEN_INFO',
        'WRITTEN_OFF_INFO'
      ]
    }),
    signal: AbortSignal.timeout(config.timeoutMs)
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => '');
    throw Object.assign(new Error(`InfoAgent lookup failed: HTTP ${response.status} - ${errorText}`), { status: response.status });
  }

  return response.json();
}

function vehicleReport(vehicle) {
  const config = getConfig();
  const configKey = connectionKey(config);
  const key = JSON.stringify([configKey, vehicle]);
  if (!pendingReports.has(key)) {
    pendingReports.set(key, requestReport(config, configKey, vehicle).finally(() => { pendingReports.delete(key); }));
  }
  return pendingReports.get(key);
}

async function lookupVehicle({ rego, state = 'VIC', includeReport = false }) {
  const raw = await vehicleReport({ plate: String(rego).trim().toUpperCase(), state: String(state).trim().toUpperCase() });
  return normalizeResponse(raw, rego, state, includeReport);
}

async function lookupByVin({ vin, includeReport = false }) {
  const raw = await vehicleReport({ vin: String(vin).trim().toUpperCase() });
  return normalizeResponse(raw, undefined, undefined, includeReport);
}

module.exports = {
  isConfigured,
  lookupVehicle,
  lookupByVin,
  normalizeResponse,
  getConfig
};
