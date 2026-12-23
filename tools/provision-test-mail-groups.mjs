/** Only call with the generated isolated-cluster administrator connection. */
export async function provisionTestMailGroups(administrator, runtime, worker) {
  if (
    !/^bookslot_runtime_[a-f0-9]+$/.test(runtime) ||
    (worker && !/^bookslot_mail_[a-f0-9]+$/.test(worker))
  )
    throw Error("Invalid disposable purpose-role assignment");
  for (const group of ["bookslot_mail_enqueue", "bookslot_mail_worker"]) {
    const existing = (
      await administrator.query(
        "SELECT oid,rolcanlogin,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole FROM pg_roles WHERE rolname=$1",
        [group],
      )
    ).rows[0];
    if (existing) {
      if (
        existing.rolcanlogin ||
        existing.rolsuper ||
        existing.rolbypassrls ||
        existing.rolcreatedb ||
        existing.rolcreaterole ||
        (await administrator.query("SELECT 1 FROM pg_auth_members WHERE member=$1", [existing.oid]))
          .rows.length
      )
        throw Error("Existing purpose group configuration rejected");
    } else
      await administrator.query(
        `CREATE ROLE "${group}" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`,
      );
  }
  await administrator.query(`GRANT bookslot_mail_enqueue TO "${runtime}"`);
  if (worker) await administrator.query(`GRANT bookslot_mail_worker TO "${worker}"`);
}
