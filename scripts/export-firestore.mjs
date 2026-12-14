/**
 * Read-only Firestore Export Script for BintiGym Cutover
 *
 * Exports `/businesses`, `/businesses/{slug}/{attendance,sales,expenses,staff,shifts}`,
 * and `/members` via Firestore REST API using a Google Service Account JSON key.
 * NEVER modifies or deletes any Firestore documents.
 *
 * Usage:
 *   GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json \
 *   FIREBASE_PROJECT_ID=gen-lang-client-0362200550 \
 *   FIREBASE_DATABASE_ID=ai-studio-bintigymsupabase-3bf2300b-3632-4453-bc03-6382a0e7dadd \
 *   node scripts/export-firestore.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

function loadServiceAccount() {
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    return JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
  }
  const credPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!credPath) {
    throw new Error(
      'Missing GOOGLE_APPLICATION_CREDENTIALS or FIREBASE_SERVICE_ACCOUNT_JSON. Download a Firebase service account key with Cloud Datastore Viewer role.'
    );
  }
  return JSON.parse(fs.readFileSync(path.resolve(credPath), 'utf8'));
}

function loadDefaultFirebaseMetadata() {
  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      return JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    }
  } catch {}
  return {};
}

function base64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

async function getGoogleAccessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64Url(
    JSON.stringify({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/datastore',
      aud: 'https://oauth2.googleapis.com/token',
      exp: now + 3600,
      iat: now,
    })
  );
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  const signature = base64Url(signer.sign(sa.private_key));
  const assertion = `${header}.${payload}.${signature}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });
  const json = await res.json();
  if (!res.ok || !json.access_token) {
    throw new Error(`Failed to get Google OAuth access token: ${JSON.stringify(json)}`);
  }
  return json.access_token;
}

function decodeFirestoreValue(val) {
  if (!val || typeof val !== 'object') return null;
  if ('nullValue' in val) return null;
  if ('stringValue' in val) return val.stringValue;
  if ('booleanValue' in val) return val.booleanValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('timestampValue' in val) return val.timestampValue;
  if ('referenceValue' in val) return val.referenceValue;
  if ('arrayValue' in val) {
    return (val.arrayValue.values || []).map(decodeFirestoreValue);
  }
  if ('mapValue' in val) {
    const out = {};
    const fields = val.mapValue.fields || {};
    for (const [k, v] of Object.entries(fields)) {
      out[k] = decodeFirestoreValue(v);
    }
    return out;
  }
  return null;
}

function decodeDocument(doc) {
  const docId = String(doc.name || '').split('/').pop() || '';
  const data = {};
  const fields = doc.fields || {};
  for (const [k, v] of Object.entries(fields)) {
    data[k] = decodeFirestoreValue(v);
  }
  return {
    id: docId,
    createTime: doc.createTime || null,
    updateTime: doc.updateTime || null,
    ...data,
  };
}

async function listFirestoreCollection(baseDocUrl, collectionPath, token) {
  const docs = [];
  let pageToken = '';
  while (true) {
    const url = new URL(`${baseDocUrl}/${collectionPath}`);
    url.searchParams.set('pageSize', '300');
    if (pageToken) url.searchParams.set('pageToken', pageToken);

    const res = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 404) break;
    const json = await res.json();
    if (!res.ok) {
      throw new Error(`Firestore read failed on ${collectionPath}: ${JSON.stringify(json)}`);
    }
    for (const doc of json.documents || []) {
      docs.push(decodeDocument(doc));
    }
    if (!json.nextPageToken) break;
    pageToken = json.nextPageToken;
  }
  return docs;
}

async function main() {
  const defaults = loadDefaultFirebaseMetadata();
  const projectId = process.env.FIREBASE_PROJECT_ID || defaults.projectId;
  const databaseId = process.env.FIREBASE_DATABASE_ID || defaults.firestoreDatabaseId || '(default)';
  if (!projectId) {
    throw new Error('FIREBASE_PROJECT_ID is required.');
  }

  const sa = loadServiceAccount();
  console.log(`Authenticating read-only Firestore export for ${projectId} / ${databaseId}...`);
  const token = await getGoogleAccessToken(sa);
  const baseDocUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    projectId
  )}/databases/${encodeURIComponent(databaseId)}/documents`;

  const members = await listFirestoreCollection(baseDocUrl, 'members', token);
  const businessesRaw = await listFirestoreCollection(baseDocUrl, 'businesses', token);

  const businesses = [];
  for (const biz of businessesRaw) {
    const slug = biz.id;
    console.log(`Exporting branch "${biz.name || slug}" (${slug})...`);
    const [attendance, sales, expenses, staff, shifts] = await Promise.all([
      listFirestoreCollection(baseDocUrl, `businesses/${slug}/attendance`, token),
      listFirestoreCollection(baseDocUrl, `businesses/${slug}/sales`, token),
      listFirestoreCollection(baseDocUrl, `businesses/${slug}/expenses`, token),
      listFirestoreCollection(baseDocUrl, `businesses/${slug}/staff`, token),
      listFirestoreCollection(baseDocUrl, `businesses/${slug}/shifts`, token),
    ]);
    businesses.push({
      slug,
      ...biz,
      attendance,
      sales,
      expenses,
      staff,
      shifts,
    });
  }

  const exportPayload = {
    exportedAt: new Date().toISOString(),
    source: { projectId, databaseId },
    members,
    businesses,
  };

  const outDir = path.resolve(process.cwd(), 'migration-backup');
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const stampedFile = path.join(outDir, `firestore-export-${stamp}.json`);
  const latestFile = path.join(outDir, 'latest.json');

  fs.writeFileSync(stampedFile, JSON.stringify(exportPayload, null, 2), 'utf8');
  fs.writeFileSync(latestFile, JSON.stringify(exportPayload, null, 2), 'utf8');

  console.log(`Export complete:`);
  console.log(`  Members: ${members.length}`);
  console.log(`  Branches: ${businesses.length}`);
  for (const b of businesses) {
    console.log(
      `   - ${b.name || b.slug}: ${b.sales.length} sales, ${b.expenses.length} expenses, ${b.attendance.length} check-ins, ${b.staff.length} staff, ${b.shifts.length} shifts`
    );
  }
  console.log(`Saved backup to: ${stampedFile}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
