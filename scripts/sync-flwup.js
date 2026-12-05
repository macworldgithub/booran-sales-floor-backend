#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dotenv = require('dotenv');
dotenv.config({ path: path.resolve(__dirname, '../.env'), quiet: true });

const { MongoClient } = require('mongodb');
const { withLeadState } = require('../lib/lead-state');
const { syncFlwupLeads } = require('../lib/flwup-sync');

function requireCredentials(credentials, account) {
  if (typeof credentials?.email !== 'string' || !credentials.email.trim() ||
      typeof credentials?.password !== 'string' || !credentials.password) {
    throw new Error(`The FLWUP ${account} credentials are incomplete.`);
  }
  return credentials;
}

function loadServiceCredentials() {
  const directory = process.env.CREDENTIALS_DIRECTORY;
  if (!directory) {
    const { FLWUP_EMAIL_NEW_SITE: email, FLWUP_PASSWORD_NEW_SITE: password } = process.env;
    return email || password ? requireCredentials({ email, password }, 'Chery account') : undefined;
  }
  const credentials = JSON.parse(fs.readFileSync(path.join(directory, 'flwup.json'), 'utf8'));
  const group = requireCredentials(credentials, 'group account');
  delete process.env.FLWUP_TOKEN;
  delete process.env.FLWUP_REFRESH_TOKEN;
  process.env.FLWUP_EMAIL = group.email;
  process.env.FLWUP_PASSWORD = group.password;
  return credentials.chery === undefined ? undefined : requireCredentials(credentials.chery, 'Chery account');
}

async function main() {
  const cheryCredentials = loadServiceCredentials();
  const uri = process.env.MONGODB_URI_FLWUP;
  if (!uri) throw new Error('MONGODB_URI_FLWUP is not configured.');
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10000 });
  try {
    await client.connect();
    const db = withLeadState(client.db('flwup_crm'));
    const result = await syncFlwupLeads(db, { persistTokens: false, cheryCredentials });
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
