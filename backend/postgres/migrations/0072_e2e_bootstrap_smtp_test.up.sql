-- Permit the isolated E2E runtime role to consume its own bootstrap SMTP test budget.
-- Official SMTP tests remain restricted to the official database/runtime identity.
CREATE OR REPLACE FUNCTION rotamoto.platform_admin_record_bootstrap_smtp_test(
  target_authorization_digest bytea, target_request_id uuid
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,rotamoto
AS $$
DECLARE inserted integer;
BEGIN
  IF NOT (
      (session_user = 'rotamoto_app' AND current_database() = 'rotamoto') OR
      (session_user = 'rotamoto_e2e_app' AND current_database() = 'rotamoto_e2e')
    ) OR octet_length(target_authorization_digest) IS DISTINCT FROM 32 OR target_request_id IS NULL THEN
    RETURN false;
  END IF;
  IF rotamoto.platform_admin_bootstrap_status() <> 'ready' THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(encode(target_authorization_digest,'hex'), 6901));
  PERFORM 1 FROM rotamoto.bootstrap_authorizations
    WHERE token_digest=target_authorization_digest AND installation_scope='rotamoto'
      AND consumed_at IS NULL AND expires_at>now() FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF (SELECT count(*) FROM rotamoto.bootstrap_smtp_test_attempts
      WHERE authorization_digest=target_authorization_digest AND attempted_at>now()-interval '15 minutes') >= 5 THEN
    RETURN false;
  END IF;
  INSERT INTO rotamoto.bootstrap_smtp_test_attempts(authorization_digest,request_id)
    VALUES(target_authorization_digest,target_request_id) ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS inserted = ROW_COUNT;
  RETURN inserted=1;
END $$;
REVOKE ALL ON FUNCTION rotamoto.platform_admin_record_bootstrap_smtp_test(bytea,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rotamoto.platform_admin_record_bootstrap_smtp_test(bytea,uuid) TO rotamoto_app, rotamoto_e2e_app;
