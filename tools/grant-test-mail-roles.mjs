/** Identifiers originate only in the dedicated disposable local test-role workflow. */
export async function grantTestMailRoles(pool, runtime, worker) {
  if (
    !/^bookslot_runtime_[a-f0-9]+$/.test(runtime) ||
    (worker && !/^bookslot_mail_[a-f0-9]+$/.test(worker))
  )
    throw Error("Invalid disposable mail role");
  await pool.query(
    `GRANT INSERT (id,dedupe_tag,recipient_tag,kind,key_id,nonce,auth_tag,ciphertext,created_at,updated_at,expires_at,next_attempt_at),SELECT (id,dedupe_tag,recipient_tag,kind,state),UPDATE (state,updated_at,nonce,auth_tag,ciphertext) ON auth_mail_jobs TO "${runtime}"`,
  );
  await pool.query(`GRANT SELECT,INSERT,UPDATE ON auth_mail_budgets TO "${runtime}"`);
  await pool.query(`GRANT SELECT (recipient_tag) ON auth_mail_suppressions TO "${runtime}"`);
  await pool.query(
    `GRANT INSERT (user_id),SELECT,UPDATE (state,attempts,next_attempt_at,queued_at,last_error_code) ON auth_security_events TO "${runtime}"`,
  );
  if (worker) {
    await pool.query(`GRANT USAGE ON SCHEMA public TO "${worker}"`);
    await pool.query(
      `GRANT SELECT,UPDATE (state,attempts,updated_at,next_attempt_at,lease_token,leased_until,last_error_code,provider_reference_hash,nonce,auth_tag,ciphertext) ON auth_mail_jobs TO "${worker}"`,
    );
    await pool.query(`GRANT SELECT,INSERT ON auth_mail_suppressions TO "${worker}"`);
  }
}
