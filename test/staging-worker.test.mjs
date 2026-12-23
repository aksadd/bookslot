import { test } from "node:test";
import assert from "node:assert/strict";
import api from "../tools/staging-mail.mjs";
for (const [name, method, headers, status] of [
  ["GET cannot invoke the worker", "GET", {}, 405],
  ["anonymous POST fails without DB access", "POST", {}, 401],
  ["malformed tick fails before DB access", "POST", { "x-bookslot-tick": "invalid" }, 401],
]) {
  test(name, async () => {
    const result = await api.fetch(
      new Request("https://example.test/api/mail", { method, headers }),
    );
    assert.equal(result.status, status);
    assert.equal(result.headers.get("cache-control"), "no-store");
    assert.equal(await result.text(), "");
  });
}
import { stagingRecipients } from "../tools/staging-mail.mjs";
test("staging permits one explicit inbox and preserves the synthetic probe", () => {
  assert.deepEqual(stagingRecipients(), ["delivered@resend.dev"]);
  assert.deepEqual(stagingRecipients("one@example.com"), [
    "delivered@resend.dev",
    "one@example.com",
  ]);
  for (const bad of ["production", "*", "one@example.com,two@example.com", "one@example.com\n"])
    assert.throws(() => stagingRecipients(bad));
});
