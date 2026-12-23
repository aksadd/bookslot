// Run as the table owner after direct purpose group membership has been provisioned.
export async function grantMailDelivery(owner, web, worker) {
  if (![web, worker].every((name) => /^bookslot_[a-z0-9_]{1,48}$/.test(name)) || web === worker)
    throw Error("Invalid purpose identities");
  await owner.query(`
 GRANT USAGE ON SCHEMA public TO "${worker}";
 GRANT EXECUTE ON FUNCTION bookslot_mail_is_worker(),bookslot_mail_is_enqueue() TO "${web}","${worker}";
 GRANT SELECT ON bookslot_mail_health TO "${web}","${worker}";
 GRANT UPDATE(seen) ON bookslot_mail_health TO "${worker}";
 GRANT SELECT,INSERT(event_hash,reference_hash,outcome),UPDATE(processed_at),DELETE ON bookslot_mail_events TO "${worker}";
 CREATE POLICY mail_health_web_read ON bookslot_mail_health FOR SELECT TO "${web}" USING(singleton);
 `);
}
