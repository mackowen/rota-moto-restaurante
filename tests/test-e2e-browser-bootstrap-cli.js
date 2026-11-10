'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { issueE2eBrowserBootstrapAuthorization, resolveE2eOperatorEnvironment, CONFIRMATION } = require('../scripts/prepare-browser-bootstrap-e2e');

const packageJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
const command = packageJson.scripts['bootstrap:prepare-browser:e2e'];
assert.equal(command, 'node scripts/prepare-browser-bootstrap-e2e.js', 'package command stays concise; fixed E2E config lives in the guarded CLI');
assert.equal(CONFIRMATION, 'PREPARAR PRIMEIRA INSTALACAO E2E');
const operatorEnv = resolveE2eOperatorEnvironment({}, '/repo/rota-moto-restaurante');
assert.equal(operatorEnv.E2E_RUNTIME_DATABASE_URL, 'postgresql://rotamoto_e2e_app@127.0.0.1:5432/rotamoto_e2e');
assert.equal(operatorEnv.ROTAMOTO_E2E_SECRET_STORE_DIRECTORY, '/repo/rota-moto-restaurante/.rotamoto-private/e2e/keystore');
assert.throws(() => resolveE2eOperatorEnvironment({ E2E_RUNTIME_DATABASE_URL: 'postgresql://rotamoto_app@127.0.0.1:5432/rotamoto' }), { code: 'E2E_BOOTSTRAP_TARGET_INVALID' });

async function main() {
  const commands = [];
  const deterministicBytes = Buffer.alloc(32, 0x42);
  const client = { async query(sql, values) {
    commands.push({ sql, values: values?.map(value => Buffer.isBuffer(value) ? Buffer.from(value) : value) });
    if (sql.includes('current_database()')) return { rows: [{ database: 'rotamoto_e2e', current_user: 'rotamoto_app', session_user: 'rotamoto_e2e_app', server_address: '127.0.0.1' }] };
    if (sql.includes('platform_admin_bootstrap_status')) return { rows: [{ state: 'ready' }] };
    if (sql.includes('SELECT 1 FROM rotamoto.bootstrap_authorizations')) return { rowCount: 0, rows: [] };
    if (sql.includes('INSERT INTO rotamoto.bootstrap_authorizations')) return { rowCount: 1, rows: [] };
    return { rows: [] };
  } };
  const issued = await issueE2eBrowserBootstrapAuthorization(client, () => Buffer.from(deterministicBytes));
  assert.equal(issued.capability.length, 32);
  const expectedDigest = createHash('sha256').update(deterministicBytes.toString('base64url'), 'utf8').digest();
  const insertion = commands.find(item => item.sql.includes('INSERT INTO rotamoto.bootstrap_authorizations'));
  assert.ok(insertion, 'authorization digest is written only after exact E2E identity/readiness checks');
  assert.deepEqual(insertion.values[0], expectedDigest);
  assert.match(insertion.sql, /VALUES\s*\(\$1,'rotamoto'/u);
  issued.capability.fill(0);
  issued.digest.fill(0);

  const unavailable = { async query(sql) {
    if (sql.includes('current_database()')) return { rows: [{ database: 'rotamoto_e2e', current_user: 'rotamoto_app', session_user: 'rotamoto_e2e_app', server_address: '127.0.0.1' }] };
    if (sql.includes('platform_admin_bootstrap_status')) return { rows: [{ state: 'complete' }] };
    if (sql.includes('SELECT 1 FROM rotamoto.bootstrap_authorizations')) return { rowCount: 0, rows: [] };
    return { rows: [] };
  } };
  await assert.rejects(issueE2eBrowserBootstrapAuthorization(unavailable), { code: 'E2E_BOOTSTRAP_NOT_AVAILABLE' });
  process.stdout.write('E2E browser-bootstrap target, confirmation and one-time capability guards: PASS\n');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
