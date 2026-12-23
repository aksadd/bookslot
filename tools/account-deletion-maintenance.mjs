import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { processAccountDeletionBatch } from "../src/server/account-data.ts";
import { runWorkerLoop } from "../src/server/worker-loop.ts";

const continuous = process.argv.length === 3 && process.argv[2] === "--continuous";
if (process.argv.length > 2 && !continuous) {
  console.error("Use --continuous to supervise bounded account-deletion worker batches.");
  process.exitCode = 2;
} else {
  let connectionString;
  try {
    const url = new URL(process.env.BOOKSLOT_JOB_WORKER_URL);
    if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") throw new Error();
    if (!/^bookslot_jobs_[a-f0-9]+$/.test(url.username)) throw new Error();
    connectionString = url.toString();
  } catch {
    console.error("A dedicated account-deletion job-worker connection is required.");
    process.exitCode = 2;
  }
  if (connectionString) {
    const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 5000 });
    let stopping = false;
    const stop = new AbortController();
    const requestStop = () => {
      stopping = true;
      stop.abort();
    };
    process.once("SIGINT", requestStop);
    process.once("SIGTERM", requestStop);
    try {
      const verifyWorkerRole = async () => {
        const role = (
          await pool.query(`
            SELECT r.rolsuper,r.rolbypassrls,r.rolcreatedb,r.rolcreaterole,
              has_column_privilege(current_user,'account_deletion_requests','id','SELECT')
                AND has_column_privilege(current_user,'account_deletion_requests','state','SELECT')
                AND has_column_privilege(current_user,'account_deletion_requests','execute_after','SELECT') AS request_read,
              has_function_privilege(current_user,'bookslot_finalize_account_deletion(uuid,timestamptz)','EXECUTE') AS finalizer_execute
            FROM pg_roles r WHERE r.rolname=current_user
          `)
        ).rows[0];
        const memberships = (
          await pool.query(`
            SELECT g.rolname FROM pg_auth_members m JOIN pg_roles g ON g.oid=m.roleid
            WHERE m.member=(SELECT oid FROM pg_roles WHERE rolname=current_user) ORDER BY g.rolname
          `)
        ).rows.map((row) => row.rolname);
        if (
          !role ||
          role.rolsuper ||
          role.rolbypassrls ||
          role.rolcreatedb ||
          role.rolcreaterole ||
          !role.request_read ||
          !role.finalizer_execute ||
          JSON.stringify(memberships) !== JSON.stringify(["bookslot_job_worker"])
        )
          throw new Error("Restricted account-deletion worker role required");
      };
      await verifyWorkerRole();
      const workerId = randomUUID();
      const batch = async () => {
        const result = await processAccountDeletionBatch(pool, { workerId, batchSize: 10 });
        const counts = { completed: 0, blocked: 0, absent: 0 };
        for (const item of result.results)
          if (Object.hasOwn(counts, item.status)) counts[item.status]++;
        if (result.processed > 0)
          console.log(
            JSON.stringify({
              event: "account.deletion.batch",
              processed: result.processed,
              ...counts,
            }),
          );
        return { ...result, drainMore: counts.completed > 0 };
      };
      if (continuous) {
        const result = await runWorkerLoop(batch, {
          signal: stop.signal,
          pollIntervalMs: 30000,
          initialBackoffMs: 1000,
          maxBackoffMs: 60000,
          shouldContinueImmediately: (result) => result.drainMore,
          onFailure: (error, retryInMs) => {
            const code =
              error &&
              typeof error === "object" &&
              "code" in error &&
              /^[A-Z0-9]{2,10}$/.test(String(error.code))
                ? String(error.code)
                : "WORKER_FAILURE";
            console.error(
              JSON.stringify({ event: "account.deletion.batch.failed", code, retryInMs }),
            );
          },
        });
        console.log(JSON.stringify({ event: "account.deletion.worker.stopped", ...result }));
      } else {
        const result = await batch();
        console.log(
          JSON.stringify({ event: "account.deletion.worker.once", processed: result.processed }),
        );
      }
    } catch (error) {
      const code =
        error &&
        typeof error === "object" &&
        "code" in error &&
        /^[A-Z0-9]{2,10}$/.test(String(error.code))
          ? String(error.code)
          : "WORKER_FAILURE";
      console.error(JSON.stringify({ event: "account.deletion.batch.failed", code }));
      process.exitCode = 1;
    } finally {
      if (!stopping) stop.abort();
      process.removeListener("SIGINT", requestStop);
      process.removeListener("SIGTERM", requestStop);
      await pool.end();
    }
  }
}
