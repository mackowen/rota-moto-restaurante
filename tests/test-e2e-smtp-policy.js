'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { parseAllowedRecipients, resolveE2eSmtpPolicy } = require('../backend/identity/e2e-smtp-policy');

const target = { nodeEnv: 'test', databaseName: 'rotamoto_e2e', databaseSessionUser: 'rotamoto_e2e_app',
  runtimeRole: 'rotamoto_e2e_app', campaign: '0243', secretProviderAvailable: true };
assert.deepEqual(resolveE2eSmtpPolicy({ ...target }), { enabled: false, allowedRecipients: [] });
assert.deepEqual(resolveE2eSmtpPolicy({ ...target, enabled: 'false', allowedRecipients: 'x@example.test' }),
  { enabled: false, allowedRecipients: [] });
assert.throws(() => resolveE2eSmtpPolicy({ ...target, enabled: 'true' }), { code: 'ROTAMOTO_E2E_SMTP_ALLOWLIST_REQUIRED' });
assert.throws(() => resolveE2eSmtpPolicy({ ...target, enabled: 'true', allowedRecipients: 'x@example.test', databaseName: 'rotamoto' }),
  { code: 'ROTAMOTO_E2E_SMTP_TARGET_INVALID' });
assert.throws(() => resolveE2eSmtpPolicy({ ...target, enabled: 'yes', allowedRecipients: 'x@example.test' }),
  { code: 'ROTAMOTO_E2E_SMTP_FLAG_INVALID' });
assert.deepEqual(resolveE2eSmtpPolicy({ ...target, enabled: 'true', allowedRecipients: 'QA@example.test, qa@example.test' }),
  { enabled: true, allowedRecipients: ['qa@example.test'] });
for (const value of ['qa@example.test,', 'not-an-email', 'qa@example.test\nBcc:evil@example.test'])
  assert.throws(() => parseAllowedRecipients(value), { code: 'ROTAMOTO_E2E_SMTP_ALLOWLIST_INVALID' });
const runScript = fs.readFileSync(require.resolve('../deploy/runit/rotamoto-api-e2e/run'), 'utf8');
assert.match(runScript, /ROTAMOTO_E2E_EXTERNAL_SMTP_ENABLED=false/u, 'service defaults external SMTP to disabled');
assert.match(runScript, /stat -c '%a' "\$SMTP_ENV_FILE"/u, 'private allowlist file must be permission-restricted');
assert.doesNotMatch(runScript, /eval\s/u, 'private configuration is parsed without shell evaluation');
console.log('E2E SMTP explicit activation, target isolation, and authorized-recipient allowlist: PASS');
