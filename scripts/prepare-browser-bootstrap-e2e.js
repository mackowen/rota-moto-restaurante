'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const readline = require('node:readline/promises');
const { stdin, stdout, stderr } = require('node:process');
const { createPool } = require('../backend/postgres/connection');
const { resolveE2eSecretStore } = require('../backend/runtime/e2e-secret-store-config');
const { createFileSecretProvider } = require('../backend/runtime/file-secret-provider');
const { resolveE2eBootstrapTarget, validateE2eDatabaseIdentity } = require('../backend/identity/e2e-bootstrap-guard');
const { verifyKeystore, isLocalTermuxOperator } = require('./prepare-browser-bootstrap');
const { appendOperatorAudit } = require('../backend/runtime/operator-audit');

const CONFIRMATION = 'PREPARAR PRIMEIRA INSTALACAO E2E';

function resolveE2eOperatorEnvironment(env = process.env, repositoryRoot = path.resolve(__dirname, '..')) {
  const fixed = Object.freeze({
    NODE_ENV: 'test',
    ROTAMOTO_E2E_CAMPAIGN: '0243',
    ROTAMOTO_E2E_RUNTIME_ROLE: 'rotamoto_e2e_app',
    E2E_RUNTIME_DATABASE_URL: 'postgresql://rotamoto_e2e_app@127.0.0.1:5432/rotamoto_e2e',
    ROTAMOTO_E2E_SECRET_STORE_DIRECTORY: path.join(repositoryRoot, '.rotamoto-private/e2e/keystore'),
    ROTAMOTO_E2E_SECRET_MASTER_KEY_FILE: path.join(repositoryRoot, '.rotamoto-private/e2e/keys/master.key')
  });
  for (const [key, value] of Object.entries(fixed)) {
    if (env[key] !== undefined && env[key] !== value) {
      throw safeError('E2E_BOOTSTRAP_TARGET_INVALID', 'O ambiente atual conflita com o destino E2E fixo do operador.');
    }
  }
  return Object.freeze({ ...env, ...fixed });
}

function safeError(code, message, cause) {
  const error = Object.assign(new Error(message), { code });
  if (cause) error.cause = cause;
  return error;
}

function e2eAuditFile(store) {
  return path.join(path.dirname(store.directory), 'audit', 'operator-audit.jsonl');
}

async function ensurePrivateAuditDirectory(file) {
  const directory = path.dirname(file);
  try { await fs.mkdir(directory, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = await fs.lstat(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory() ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid()) || (stat.mode & 0o077)) {
    throw safeError('E2E_BOOTSTRAP_AUDIT_UNAVAILABLE', 'A auditoria E2E não está em diretório privado.');
  }
}

async function issueE2eBrowserBootstrapAuthorization(client, randomBytes = crypto.randomBytes) {
  const identity = await client.query(`SELECT current_database() AS database,current_user,session_user,
    host(inet_server_addr()) AS server_address`);
  validateE2eDatabaseIdentity(identity.rows[0]);
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('rotamoto:e2e:browser-bootstrap-authorization',817231))");
  const state = await client.query('SELECT rotamoto.platform_admin_bootstrap_status() AS state');
  if (state.rows[0]?.state !== 'ready')
    throw safeError('E2E_BOOTSTRAP_NOT_AVAILABLE', 'O primeiro bootstrap E2E não está disponível.');
  const active = await client.query(`SELECT 1 FROM rotamoto.bootstrap_authorizations
    WHERE installation_scope='rotamoto' AND consumed_at IS NULL AND expires_at>now() LIMIT 1`);
  if (active.rowCount) throw safeError('E2E_BOOTSTRAP_AUTHORIZATION_EXISTS', 'Já existe uma autorização E2E ativa. Aguarde a expiração.');

  const capabilityBytes = randomBytes(32);
  const encodedCapability = capabilityBytes.toString('base64url');
  const digest = crypto.createHash('sha256').update(encodedCapability, 'utf8').digest();
  try {
    await client.query(`INSERT INTO rotamoto.bootstrap_authorizations(token_digest,installation_scope,expires_at)
      VALUES($1,'rotamoto',now()+interval '10 minutes')`, [digest]);
    return { capability: Buffer.from(capabilityBytes), digest: Buffer.from(digest) };
  } finally {
    capabilityBytes.fill(0);
    digest.fill(0);
  }
}

async function main() {
  if (stdin.isTTY !== true || stdout.isTTY !== true || !isLocalTermuxOperator(process.platform, process.env) ||
      process.argv.some(argument => argument.startsWith('--confirm-'))) {
    throw safeError('E2E_BOOTSTRAP_TTY_REQUIRED', 'Use o comando oficial no terminal local interativo do Termux; o ambiente E2E e o banco são fixados pelo operador.');
  }
  const operatorEnv = resolveE2eOperatorEnvironment(process.env);
  const repositoryRoot = path.resolve(__dirname, '..');
  const target = resolveE2eBootstrapTarget(operatorEnv);
  const store = resolveE2eSecretStore(operatorEnv, { repositoryRoot });
  if (!store) throw safeError('E2E_SECRET_STORE_CONFIGURATION_INVALID', 'Keystore privado E2E obrigatório.');

  const terminal = readline.createInterface({ input: stdin, output: stdout });
  try {
    if (await terminal.question(`Digite ${CONFIRMATION} para emitir uma autorização de uso único: `) !== CONFIRMATION)
      throw safeError('E2E_BOOTSTRAP_CONFIRMATION_REQUIRED', 'Confirmação local não reconhecida.');
  } finally { terminal.close(); }

  let provider;
  try {
    provider = await createFileSecretProvider(store);
    await verifyKeystore(provider);
  } catch (error) {
    throw safeError('E2E_SECRET_STORE_CONFIGURATION_INVALID', 'O keystore E2E não passou na verificação local.', error);
  }

  const auditFile = e2eAuditFile(store);
  await ensurePrivateAuditDirectory(auditFile);
  const pool = createPool({ connectionString: target.connectionString, options: '-c role=rotamoto_app', max: 1,
    connectionTimeoutMillis: 3000, application_name: 'rotamoto-e2e-browser-bootstrap-operator' });
  let client, issued = null, committed = false;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='3s'");
    issued = await issueE2eBrowserBootstrapAuthorization(client);
    await client.query('COMMIT');
    committed = true;
    try {
      await appendOperatorAudit('identity.bootstrap.browser_authorization_prepared',
        { database: 'rotamoto_e2e', expiresInMinutes: 10 },
        { file: auditFile, actorRef: 'operator:termux-e2e-bootstrap' });
    } catch (error) {
      try {
        await client.query('BEGIN');
        await client.query(`UPDATE rotamoto.bootstrap_authorizations SET consumed_at=now()
          WHERE token_digest=$1 AND consumed_at IS NULL`, [issued.digest]);
        await client.query('COMMIT');
      } catch (cleanupError) {
        await client.query('ROLLBACK').catch(() => {});
        throw safeError('E2E_BOOTSTRAP_CLEANUP_FAILED', 'Não foi possível cancelar a autorização E2E sem auditoria. Aguarde a expiração.', cleanupError);
      }
      throw safeError('E2E_BOOTSTRAP_AUDIT_UNAVAILABLE', 'A auditoria local E2E falhou; a autorização foi consumida.', error);
    }
    stdout.write('\nAutorização de bootstrap E2E\n');
    stdout.write('Destino: rotamoto_e2e · validade: 10 minutos · uso único\n\n');
    stdout.write(`${issued.capability.toString('base64url')}\n\n`);
    stdout.write('Cole o código no campo de autorização da etapa Administrador em http://127.0.0.1:8083/bootstrap.html.\n');
    stdout.write('Esta autorização não acessa nem altera o banco oficial.\n');
  } catch (error) {
    if (!committed) await client?.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client?.release();
    await pool.end();
    issued?.capability.fill(0);
    issued?.digest.fill(0);
  }
}

function classify(error) {
  const known = new Set(['E2E_BOOTSTRAP_TTY_REQUIRED', 'E2E_BOOTSTRAP_CONFIRMATION_REQUIRED',
    'E2E_SECRET_STORE_CONFIGURATION_INVALID', 'E2E_BOOTSTRAP_NOT_AVAILABLE', 'E2E_BOOTSTRAP_AUTHORIZATION_EXISTS',
    'E2E_BOOTSTRAP_AUDIT_UNAVAILABLE', 'E2E_BOOTSTRAP_CLEANUP_FAILED', 'E2E_BOOTSTRAP_TARGET_INVALID',
    'E2E_BOOTSTRAP_IDENTITY_MISMATCH']);
  let current = error;
  for (let depth = 0; current && depth < 6; depth += 1, current = current.cause) if (known.has(current.code)) return current;
  return safeError('E2E_BROWSER_BOOTSTRAP_FAILED', 'A autorização E2E não foi emitida. Consulte o operador local.');
}

if (require.main === module) main().catch(error => {
  const safe = classify(error);
  stderr.write(`${JSON.stringify({ event: 'identity.bootstrap.e2e_browser_authorization_failed', code: safe.code })}\n`);
  stderr.write(`${safe.message}\n`);
  process.exitCode = 1;
});

module.exports = Object.freeze({ CONFIRMATION, e2eAuditFile, issueE2eBrowserBootstrapAuthorization,
  resolveE2eOperatorEnvironment, classify });
