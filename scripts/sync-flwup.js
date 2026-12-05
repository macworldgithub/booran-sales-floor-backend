#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dotenv = require('dotenv');
dotenv.config({ path: path.resolve(__dirname, '../.env'), quiet: true });

const { MongoClient } = require('mongodb');
const { withLeadState } = require('../lib/lead-state');
const { syncFlwupLeads } = require('../lib/flwup-sync');

function loadServiceCredentials() {
  if (!process.env.CREDENTIALS_DIRECTORY) return;
  const credentials = JSON.parse(fs.readFileSync(path.join(process.env.CREDENTIALS_DIRECTORY, 'flwup.json'), 'utf8'));
  if (typeof credentials.email !== 'string' || !credentials.email || typeof credentials.password !== 'string' || !credentials.password) {
    throw new Error('The FLWUP service credentials are incomplete.');
  }
  delete process.env.FLWUP_TOKEN;
  delete process.env.FLWUP_REFRESH_TOKEN;
  process.env.FLWUP_EMAIL = credentials.email;
  process.env.FLWUP_PASSWORD = credentials.password;
}

async function main() {
  loadServiceCredentials();
  const uri = process.env.MONGODB_URI_FLWUP;
  if (!uri) throw new Error('MONGODB_URI_FLWUP is not configured.');
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10000 });
  try {
    await client.connect();
    const db = withLeadState(client.db('flwup_crm'));
    const result = await syncFlwupLeads(db, { persistTokens: false });
    console.log(JSON.stringify(result));
    if (!result.success) process.exitCode = 1;
  } finally {
    await client.close();
  }
}

main().catch(error => {
  const safeMessage = error.message.replace(/mongodb(?:\+srv)?:\/\/[^\s]+/g, '[connection redacted]');
  console.error('FLWUP sync failed:', safeMessage);
  process.exitCode = 1;
});
