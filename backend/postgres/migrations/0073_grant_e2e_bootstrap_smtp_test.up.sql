-- Grant the isolated E2E runtime role access to its protected SMTP test budget.
-- Migration 0072's applied checksum is preserved; this additive migration
-- keeps the E2E permission change independently auditable and reversible.
GRANT EXECUTE ON FUNCTION rotamoto.platform_admin_record_bootstrap_smtp_test(bytea,uuid) TO rotamoto_e2e_app;
