import { AuthMailCodec, AuthMailUnavailable } from "./auth-mail.ts";
import { isRecord } from "./request-guard.ts";
/** Server-only injected Secrets. No implicit key generation, credential fallback or provider activation. */
export function configuredAuthMailCodec(
  environment: Record<string, string | undefined>,
  origin: string,
) {
  const encoded = environment["AUTH_MAIL_KEYS_JSON"],
    current = environment["AUTH_MAIL_CURRENT_KEY_ID"],
    tag = environment["AUTH_MAIL_TAG_KEY"];
  if (!encoded && !current && !tag) return null;
  try {
    if (!encoded || encoded.length > 2048 || !current || !tag || !/^[a-f0-9]{64}$/i.test(tag))
      throw new AuthMailUnavailable();
    const values: unknown = JSON.parse(encoded);
    if (
      !isRecord(values) ||
      Object.keys(values).length < 1 ||
      Object.keys(values).length > 5 ||
      Object.entries(values).some(
        ([id, key]) =>
          !/^[A-Za-z0-9_-]{1,64}$/.test(id) ||
          typeof key !== "string" ||
          !/^[a-f0-9]{64}$/i.test(key),
      )
    )
      throw new AuthMailUnavailable();
    return new AuthMailCodec({
      origin,
      currentKeyId: current,
      keys: new Map(
        Object.entries(values).map(([id, key]) => [id, Buffer.from(key as string, "hex")]),
      ),
      tagKey: Buffer.from(tag, "hex"),
    });
  } catch {
    throw new AuthMailUnavailable();
  }
}
