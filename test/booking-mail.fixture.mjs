import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { processBookingMail, reconcileBookingMail } from "../tools/booking-mail.mjs";
export async function checkBookingMail(c, pool) {
  const id = randomUUID(),
    email = "delivered@resend.dev",
    owner = "owner@example.test";
  const run = (sql) => c.query(sql, [id]);
  await c.query("BEGIN");
  try {
    await run(
      `insert into organizations(id,slug,name,timezone,preferences) values($1,$1::uuid::text,'Test','UTC','{"reminder":48}')`,
    );
    await run(
      `insert into "user"(id,name,email,"emailVerified") values($1,'Owner','owner@example.test',true)`,
    );
    await run(
      `insert into memberships(organization_id,user_id,role) values($1,$1::uuid::text,'owner')`,
    );
    await run(`insert into staff(organization_id,id,name,configuration) values($1,$1,'Test','{}')`);
    await run(
      `insert into services(organization_id,id,name,duration,configuration) values($1,$1,'Test',30,'{}')`,
    );
    await run(
      `insert into customers(organization_id,id,name,email,email_normalized,sort_name) values($1,$1,'Test','delivered@resend.dev','delivered@resend.dev','test')`,
    );
    await run(
      `insert into appointments(organization_id,id,staff_id,service_id,customer_name,customer_email,starts_at,ends_at,busy_until,local_date,local_time,timezone,status,idempotency_key,request_hash,customer_id) values($1,$1,$1,$1,'Test','delivered@resend.dev',now()+interval '1 day',now()+interval '25 hours',now()+interval '25 hours',current_date+1,localtime,'UTC','Confirmed',$1,repeat('0',64),$1)`,
    );
    await c.query("COMMIT");
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  }
  const sent = [],
    codec = { tag: (v) => createHash("sha256").update(v).digest("hex") };
  let retryKey;
  const step = () =>
    processBookingMail(pool, codec, "mock", [email, owner], async (_, opts) => {
      if (!retryKey) {
        retryKey = opts.headers["Idempotency-Key"];
        throw Error("synthetic timeout");
      }
      if (!sent.length) assert.equal(opts.headers["Idempotency-Key"], retryKey);
      sent.push(JSON.parse(opts.body));
      return Response.json({ id: randomUUID() });
    });
  assert.equal(await step(), "pending");
  await run(
    "update booking_mail_jobs set due_at=now()-interval '1 minute' where appointment_id=$1 and attempts=1",
  );
  assert.equal(await step(), "accepted");
  assert.equal(await step(), "accepted");
  assert.equal(await step(), "idle");
  assert.deepEqual(sent.map((v) => v.to[0]).sort(), [email, owner]);
  await run(
    `insert into bookslot_mail_events(event_hash,reference_hash,outcome) select reference_hash,reference_hash,'delivered' from booking_mail_jobs where appointment_id=$1 and state='accepted'`,
  );
  await reconcileBookingMail(pool);
  assert.equal(
    (await run("select from booking_mail_jobs where appointment_id=$1 and state='delivered'"))
      .rowCount,
    2,
  );
  await run("update appointments set starts_at=starts_at+interval '15 minutes' where id=$1");
  assert.equal(await step(), "accepted");
  assert.equal(await step(), "accepted");
  await run("update appointments set status='Confirmed',version=version+1 where id=$1");
  assert.equal(
    (
      await run(
        "select from booking_mail_jobs where appointment_id=$1 and kind='reminder' and revision=2 and state='pending'",
      )
    ).rowCount,
    1,
  );
  await run("update appointments set status='Cancelled',version=version+1 where id=$1");
  assert.equal(await step(), "accepted");
  assert.equal(await step(), "accepted");
  assert.equal(
    (
      await run(
        "select from booking_mail_jobs where appointment_id=$1 and state='superseded' and kind='reminder'",
      )
    ).rowCount,
    2,
  );
  assert.equal(await step(), "idle");
  await run(
    "insert into bookslot_mail_events(event_hash,reference_hash,outcome) select reference_hash,reference_hash,'bounce' from booking_mail_jobs where appointment_id=$1 and kind='cancelled' and audience='customer'",
  );
  await reconcileBookingMail(pool);
  assert.equal(
    (
      await c.query(
        "select from auth_mail_suppressions where recipient_tag=$1 and reason='bounce'",
        [codec.tag("recipient:" + email)],
      )
    ).rowCount,
    1,
  );
  console.log("booking lifecycle passed");
}
