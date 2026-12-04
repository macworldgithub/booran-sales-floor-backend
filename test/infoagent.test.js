'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const infoagent = require('../lib/infoagent');

test('infoagent isConfigured checks credentials presence', () => {
  const origId = process.env.INFOAGENT_CLIENT_ID;
  const origSecret = process.env.INFOAGENT_CLIENT_SECRET;

  try {
    delete process.env.INFOAGENT_CLIENT_ID;
    delete process.env.INFOAGENT_CLIENT_SECRET;
    assert.equal(infoagent.isConfigured(), false);

    process.env.INFOAGENT_CLIENT_ID = 'test-id';
    process.env.INFOAGENT_CLIENT_SECRET = 'test-secret';
    assert.equal(infoagent.isConfigured(), true);
  } finally {
    if (origId !== undefined) process.env.INFOAGENT_CLIENT_ID = origId;
    else delete process.env.INFOAGENT_CLIENT_ID;
    if (origSecret !== undefined) process.env.INFOAGENT_CLIENT_SECRET = origSecret;
    else delete process.env.INFOAGENT_CLIENT_SECRET;
  }
});

test('infoagent normalizeResponse parses clean NEVDIS payload correctly', () => {
  const mockPayload = {
    result: {
      responseCode: 'SUCCESS',
      vehicles: [
        {
          identification: {
            plate: 'TEST01',
            state: 'VIC',
            vin: '6T9P01V97PANA4001'
          },
          extendedData: {
            makeDescription: 'FORD',
            modelDescription: 'TEST',
            bodyType: 'SEDAN',
            colour: 'WHITE',
            engineNumber: 'ENG123456'
          },
          vehicleAge: {
            yearOfManufacture: 2023,
            compliancePlate: '03/2023'
          },
          registration: {
            status: 'REGISTERED',
            expiryDate: '2027-03-13'
          },
          stolenInfo: {
            isStolen: false,
            incidents: []
          },
          writtenOffInfo: {
            isWrittenOff: false,
            incidents: []
          }
        }
      ]
    }
  };

  const normalized = infoagent.normalizeResponse(mockPayload, 'TEST01', 'VIC');
  assert.equal(normalized.rego, 'TEST01');
  assert.equal(normalized.state, 'VIC');
  assert.equal(normalized.vin, '6T9P01V97PANA4001');
  assert.equal(normalized.make, 'FORD');
  assert.equal(normalized.model, 'TEST');
  assert.equal(normalized.year, 2023);
  assert.equal(normalized.bodyType, 'SEDAN');
  assert.equal(normalized.colour, 'WHITE');
  assert.equal(normalized.engineNumber, 'ENG123456');
  assert.equal(normalized.registration.status, 'REGISTERED');
  assert.equal(normalized.registration.expiryDate, '2027-03-13');
  assert.equal(normalized.riskFlags.isStolen, false);
  assert.equal(normalized.riskFlags.isWrittenOff, false);
  assert.equal(normalized.wovr_status, 'clear');
  assert.equal(normalized.warnings.length, 0);
  assert.equal(normalized.source, 'InfoAgent NEVDIS');
});

test('infoagent normalizeResponse flags stolen and written-off risks', () => {
  const riskyPayload = {
    result: {
      responseCode: 'SUCCESS',
      vehicles: [
        {
          identification: {
            plate: 'STOLEN1',
            state: 'NSW',
            vin: 'JTEBR3FJX0K101854'
          },
          extendedData: {
            makeDescription: 'TOYOTA',
            modelDescription: 'RAV4'
          },
          vehicleAge: {
            yearOfManufacture: 2020
          },
          registration: {
            status: 'EXPIRED',
            expiryDate: '2022-01-01'
          },
          stolenInfo: {
            isStolen: true,
            incidents: [{ jurisdiction: 'NSW', incidentDate: '2023-05-10' }]
          },
          writtenOffInfo: {
            isWrittenOff: true,
            incidents: [{ writtenOffCode: 'STATUTORY', jurisdiction: 'NSW' }]
          }
        }
      ]
    }
  };

  const normalized = infoagent.normalizeResponse(riskyPayload, 'STOLEN1', 'NSW');
  assert.equal(normalized.riskFlags.isStolen, true);
  assert.equal(normalized.riskFlags.isWrittenOff, true);
  assert.equal(normalized.wovr_status, 'recorded');
  assert.equal(normalized.registration.status, 'EXPIRED');
  assert.ok(normalized.warnings.some(w => w.includes('WRITTEN-OFF ALERT')));
  assert.ok(normalized.warnings.some(w => w.includes('POLICE STOLEN ALERT')));
  assert.ok(normalized.warnings.some(w => w.includes('REGISTRATION ALERT')));
});

test('infoagent normalizeResponse returns null on non-success or empty payloads', () => {
  assert.equal(infoagent.normalizeResponse(null), null);
  assert.equal(infoagent.normalizeResponse({ result: { responseCode: 'VEHICLE_NOT_FOUND' } }), null);
  assert.equal(infoagent.normalizeResponse({ result: { responseCode: 'SUCCESS', vehicles: [] } }), null);
});

test('an omitted write-off product is reported as unavailable', () => {
  const result = infoagent.normalizeResponse({ result: { responseCode: 'SUCCESS', vehicles: [
    { identification: { vin: '6T9P01V97PANA4001' } },
  ] } });
  assert.equal(result.wovr_status, 'unavailable');
});

test('concurrent InfoAgent lookups reuse OAuth and identical report requests, then query fresh results', async t => {
  const variables = { INFOAGENT_CLIENT_ID: 'shared-test-client', INFOAGENT_CLIENT_SECRET: 'fixture',
    INFOAGENT_BASE_URL: 'https://infoagent.example.test', INFOAGENT_AUTH_URL: 'https://infoagent.example.test/oauth' };
  for (const [key, value] of Object.entries(variables)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  let oauthCalls = 0, reportCalls = 0;
  t.mock.method(global, 'fetch', async (url, options) => {
    if (url === variables.INFOAGENT_AUTH_URL) {
      oauthCalls++;
      return Response.json({ access_token: 'fixture-token', expires_in: 3600 });
    }
    assert.equal(url, `${variables.INFOAGENT_BASE_URL}/nevdis/v1/vehicle-report`);
    assert.equal(options.headers.Authorization, 'Bearer fixture-token');
    const request = JSON.parse(options.body);
    assert.ok(request.products.includes('WRITTEN_OFF_INFO'));
    assert.ok(request.products.includes('STOLEN_INFO'));
    reportCalls++;
    return Response.json({ result: { responseCode: 'SUCCESS', vehicles: [{ identification: { vin: request.vin || '6T9P01V97PANA4001' } }] } });
  });
  const [trade, inventory, other] = await Promise.all([
    infoagent.lookupVehicle({ rego: 'test01', includeReport: true }),
    infoagent.lookupVehicle({ rego: 'TEST01' }),
    infoagent.lookupByVin({ vin: 'JTEBR3FJX0K101854' }),
  ]);
  assert.equal(oauthCalls, 1);
  assert.equal(reportCalls, 2);
  assert.equal(trade.vin, inventory.vin);
  assert.equal(trade.vehicle_report.result.responseCode, 'SUCCESS');
  assert.equal(inventory.vehicle_report, undefined);
  assert.equal(other.vin, 'JTEBR3FJX0K101854');
  await infoagent.lookupVehicle({ rego: 'TEST01' });
  assert.equal(reportCalls, 3);
});
