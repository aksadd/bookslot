import { isAccountEmail } from "./account-email.ts";
import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { AuthMail, AuthDelivery } from "./auth.ts";
import { isRecord, onlyKeys } from "./request-guard.ts";
import {
  inTenantTransaction,
  type TransactionPool,
  type TransactionConnection,
} from "./transaction.ts";
import { rows } from "./booking-contract.ts";

export class AuthMailUnavailable extends Error {
  readonly reason: "configuration" | "global-quota" | "recipient-quota" | "suppressed" | "expired";
  constructor(reason: AuthMailUnavailable["reason"] = "configuration") {
    super("Account email delivery unavailable");
    this.reason = reason;
  }
}
export type MailEnvelope = {
  id: string;
  kind: AuthMail["kind"];
  key_id: string;
  nonce: Buffer;
  auth_tag: Buffer;
  ciphertext: Buffer;
};
export class AuthMailCodec {
  readonly #origin: string;
  readonly #currentId: string;
  readonly #keys: ReadonlyMap<string, Buffer>;
  readonly #tagKey: Buffer;
  constructor(configuration: {
    origin: string;
    currentKeyId: string;
    keys: ReadonlyMap<string, Buffer>;
    tagKey: Buffer;
  }) {
    const origin = new URL(configuration.origin);
    if (
      origin.origin !== configuration.origin ||
      (origin.protocol !== "https:" &&
        !["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname))
    )
      throw new AuthMailUnavailable();
    if (
      !/^[A-Za-z0-9_-]{1,64}$/.test(configuration.currentKeyId) ||
      !configuration.keys.has(configuration.currentKeyId) ||
      configuration.tagKey.length !== 32 ||
      [...configuration.keys].some(
        ([id, key]) => !/^[A-Za-z0-9_-]{1,64}$/.test(id) || key.length !== 32,
      )
    )
      throw new AuthMailUnavailable();
    this.#origin = origin.origin;
    this.#currentId = configuration.currentKeyId;
    this.#keys = new Map([...configuration.keys].map(([id, key]) => [id, Buffer.from(key)]));
    this.#tagKey = Buffer.from(configuration.tagKey);
  }
  validate(value: unknown): asserts value is AuthMail {
    if (
      !isRecord(value) ||
      !onlyKeys(value, ["kind", "to", "url", "eventId", "occurredAt"]) ||
      !["verification", "recovery", "password-changed", "invitation"].includes(
        String(value["kind"]),
      ) ||
      typeof value["to"] !== "string" ||
      value["to"].length > 320 ||
      value["to"] !== value["to"].trim().toLowerCase() ||
      !isAccountEmail(value["to"])
    )
      throw new AuthMailUnavailable();
    if (value["kind"] === "password-changed") {
      if (
        value["url"] !== undefined ||
        (value["occurredAt"] !== undefined &&
          (!Number.isSafeInteger(value["occurredAt"]) ||
            Number(value["occurredAt"]) < 0 ||
            !Number.isFinite(new Date(Number(value["occurredAt"])).getTime()))) ||
        typeof value["eventId"] !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          value["eventId"],
        )
      )
        throw new AuthMailUnavailable();
      return;
    }
    if (value["eventId"] !== undefined || value["occurredAt"] !== undefined)
      throw new AuthMailUnavailable();
    if (typeof value["url"] !== "string" || value["url"].length > 8192)
      throw new AuthMailUnavailable();
    try {
      const url = new URL(value["url"]),
        fragment = new URLSearchParams(url.hash.slice(1)),
        name =
          value["kind"] === "verification"
            ? "verify"
            : value["kind"] === "invitation"
              ? "invite"
              : "reset",
        token = fragment.get(name) || "";
      if (
        url.origin !== this.#origin ||
        url.username ||
        url.password ||
        url.pathname !== "/settings" ||
        fragment.size !== 1 ||
        token.length < 16 ||
        token.length > 4096 ||
        !/^[A-Za-z0-9_.-]+$/.test(token) ||
        ((name === "verify" || name === "invite") && !/^[A-Za-z0-9_-]{43}$/.test(token)) ||
        (name !== "invite" && url.search !== "?section=account") ||
        (name === "invite" &&
          (url.searchParams.size !== 2 ||
            url.searchParams.get("section") !== "account" ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
              url.searchParams.get("workspace") || "",
            )))
      )
        throw new AuthMailUnavailable();
    } catch {
      throw new AuthMailUnavailable();
    }
  }
  tag(value: string) {
    return createHmac("sha256", this.#tagKey).update(value).digest("hex");
  }
  seal(message: AuthMail, id = randomUUID()): MailEnvelope {
    this.validate(message);
    const nonce = randomBytes(12),
      cipher = createCipheriv("aes-256-gcm", this.#keys.get(this.#currentId)!, nonce);
    cipher.setAAD(
      Buffer.from(JSON.stringify(["bookslot-auth-mail-v1", id, message.kind, this.#currentId])),
    );
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(message), "utf8"),
      cipher.final(),
    ]);
    return {
      id,
      kind: message.kind,
      key_id: this.#currentId,
      nonce,
      auth_tag: cipher.getAuthTag(),
      ciphertext,
    };
  }
  open(envelope: MailEnvelope): AuthMail {
    try {
      const key = this.#keys.get(envelope.key_id);
      if (
        !key ||
        envelope.nonce.length !== 12 ||
        envelope.auth_tag.length !== 16 ||
        envelope.ciphertext.length > 16384
      )
        throw new AuthMailUnavailable();
      const cipher = createDecipheriv("aes-256-gcm", key, envelope.nonce);
      cipher.setAAD(
        Buffer.from(
          JSON.stringify(["bookslot-auth-mail-v1", envelope.id, envelope.kind, envelope.key_id]),
        ),
      );
      cipher.setAuthTag(envelope.auth_tag);
      const value: unknown = JSON.parse(
        Buffer.concat([cipher.update(envelope.ciphertext), cipher.final()]).toString("utf8"),
      );
      this.validate(value);
      if (value.kind !== envelope.kind) throw new AuthMailUnavailable();
      return value;
    } catch {
      throw new AuthMailUnavailable();
    }
  }
}
export async function inMailTransaction<T>(
  pool: TransactionPool,
  purpose: "enqueue" | "worker",
  work: (connection: TransactionConnection) => Promise<T>,
) {
  return inTenantTransaction(pool, "auth-mail", async (connection) => {
    await connection.query("SELECT set_config('bookslot.mail_role',$1,true)", [purpose]);
    return work(connection);
  });
}
/** This adapter queues only. Its installation never proves provider or inbox readiness. */
export function authMailQueue(
  pool: TransactionPool,
  codec: AuthMailCodec,
  options: { dailyLimit?: number; clock?: () => number } = {},
): AuthDelivery {
  const limit = options.dailyLimit ?? 100,
    clock = options.clock ?? Date.now;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new AuthMailUnavailable();
  return {
    ready: false,
    async enqueue(message) {
      codec.validate(message);
      await inMailTransaction(pool, "enqueue", (connection) =>
        enqueueAuthMailInTransaction(connection, codec, message, {
          now: clock(),
          dailyLimit: limit,
        }),
      );
    },
  };
}
export async function enqueueAuthMailInTransaction(
  connection: TransactionConnection,
  codec: AuthMailCodec,
  message: AuthMail,
  options: { now: number; dailyLimit?: number },
) {
  const limit = options.dailyLimit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000 || !Number.isFinite(options.now))
    throw new AuthMailUnavailable();
  codec.validate(message);
  const now = options.now,
    recipient = codec.tag("recipient:" + message.to),
    dedupe = codec.tag(JSON.stringify([message.kind, message.to, message.url ?? message.eventId]));
  const day = new Date(now);
  day.setUTCHours(0, 0, 0, 0);
  const hour = new Date(now);
  hour.setUTCMinutes(0, 0, 0);

  await connection.query(
    "INSERT INTO auth_mail_budgets (key,bucket,used) VALUES ('global',$1,0) ON CONFLICT DO NOTHING",
    [day],
  );
  await connection.query(
    "SELECT used FROM auth_mail_budgets WHERE key='global' AND bucket=$1 FOR UPDATE",
    [day],
  );
  if (
    (await rows(connection, "SELECT id FROM auth_mail_jobs WHERE dedupe_tag=$1", [dedupe])).length
  )
    return;
  if (
    (
      await rows(
        connection,
        "SELECT recipient_tag FROM auth_mail_suppressions WHERE recipient_tag=$1",
        [recipient],
      )
    ).length
  )
    throw new AuthMailUnavailable("suppressed");
  if (
    !(
      await rows(
        connection,
        "UPDATE auth_mail_budgets SET used=used+1 WHERE key='global' AND bucket=$1 AND used<$2 RETURNING used",
        [day, limit],
      )
    ).length
  )
    throw new AuthMailUnavailable("global-quota");
  if (
    !(
      await rows(
        connection,
        "INSERT INTO auth_mail_budgets (key,bucket,used) VALUES ($1,$2,1) ON CONFLICT(key,bucket) DO UPDATE SET used=auth_mail_budgets.used+1 WHERE auth_mail_budgets.used<5 RETURNING used",
        [(message.kind === "password-changed" ? "security:" : "recipient:") + recipient, hour],
      )
    ).length
  )
    throw new AuthMailUnavailable("recipient-quota");
  const envelope = codec.seal(message),
    expiresAt = new Date(
      message.kind === "password-changed"
        ? Math.min(now + 48 * 3600000, (message.occurredAt ?? now) + 48 * 3600000)
        : now + (message.kind === "recovery" ? 19 * 60000 : 55 * 60000),
    );
  if (expiresAt.getTime() <= now) throw new AuthMailUnavailable("expired");
  // An unsent rotated token must not leave an obsolete verification/recovery mail queued.
  if (message.kind !== "password-changed")
    await connection.query(
      "UPDATE auth_mail_jobs SET state='superseded',updated_at=$3,nonce=NULL,auth_tag=NULL,ciphertext=NULL WHERE recipient_tag=$1 AND kind=$2 AND state IN ('queued','retry','unknown','sending')",
      [recipient, message.kind, new Date(now)],
    );
  await connection.query(
    "INSERT INTO auth_mail_jobs (id,dedupe_tag,recipient_tag,kind,key_id,nonce,auth_tag,ciphertext,created_at,updated_at,expires_at,next_attempt_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10,$9)",
    [
      envelope.id,
      dedupe,
      recipient,
      envelope.kind,
      envelope.key_id,
      envelope.nonce,
      envelope.auth_tag,
      envelope.ciphertext,
      new Date(now),
      expiresAt,
    ],
  );
}
