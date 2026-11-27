'use strict';

const EMAIL = /^[^\s@<>(),;:\\"\[\]]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/u;
const MAX_RECIPIENTS = 50;

function configurationError(code, message) {
  return Object.assign(new Error(message), { code });
}

function parseAllowedRecipients(value) {
  if (typeof value !== 'string' || !value.trim()) return [];
  const entries = value.split(',').map(item => item.trim().toLowerCase());
  if (entries.length > MAX_RECIPIENTS || entries.some(item => !item || item.length > 254 || !EMAIL.test(item)))
    throw configurationError('ROTAMOTO_E2E_SMTP_ALLOWLIST_INVALID', 'A lista privada de destinatários SMTP E2E é inválida.');
  return [...new Set(entries)];
}

function resolveE2eSmtpPolicy({ enabled, nodeEnv, databaseName, databaseSessionUser, runtimeRole, campaign, secretProviderAvailable, allowedRecipients }) {
  if (enabled === undefined || enabled === 'false') return Object.freeze({ enabled: false, allowedRecipients: Object.freeze([]) });
  if (enabled !== 'true')
    throw configurationError('ROTAMOTO_E2E_SMTP_FLAG_INVALID', 'A ativação SMTP E2E deve ser exatamente true ou false.');
  if (nodeEnv !== 'test' || databaseName !== 'rotamoto_e2e' || databaseSessionUser !== 'rotamoto_e2e_app' ||
      runtimeRole !== 'rotamoto_e2e_app' || campaign !== '0243' || secretProviderAvailable !== true)
    throw configurationError('ROTAMOTO_E2E_SMTP_TARGET_INVALID', 'SMTP externo só pode ser ativado no runtime E2E isolado da campanha 0243.');
  const recipients = parseAllowedRecipients(allowedRecipients);
  if (!recipients.length)
    throw configurationError('ROTAMOTO_E2E_SMTP_ALLOWLIST_REQUIRED', 'SMTP E2E exige ao menos um destinatário autorizado na configuração privada.');
  return Object.freeze({ enabled: true, allowedRecipients: Object.freeze(recipients) });
}

module.exports = { parseAllowedRecipients, resolveE2eSmtpPolicy };
