import { test } from "node:test";
import assert from "node:assert/strict";
import { workspaceReturnPath, workspaceSignInHref } from "../src/lib/bookslot/session-return.ts";
const id = "11111111-1111-4111-8111-111111111111";
test("session return preserves typed private workspace navigation and excludes redirect/capability/contact inputs", () => {
  const target = `/calendar?workspace=${id}&date=2026-12-21&view=Week`;
  assert.equal(workspaceReturnPath(target), target);
  assert.equal(
    new URL(workspaceSignInHref(target), "https://bookslot.invalid").searchParams.get("returnTo"),
    target,
  );
  for (const value of [
    `https://evil.example/?workspace=${id}`,
    `//evil.example/?workspace=${id}`,
    `/\\evil.example/?workspace=${id}`,
    `/%2f%2fevil.example?workspace=${id}`,
    `/calendar?workspace=${id}#token=secret`,
    `/manage?workspace=${id}`,
    `/settings?workspace=${id}&section=account`,
    `/calendar?workspace=${id}&email=private@example.test`,
    `/calendar?workspace=${id}&workspace=${id}`,
    `/calendar?workspace=${id}&date=2026-02-30`,
    `/calendar?workspace=${id}&staff=private-name`,
    `/calendar?workspace=bad`,
    `/calendar?workspace=${id}&next=https://evil.example`,
    null,
  ]) {
    assert.equal(workspaceReturnPath(value), null, String(value));
    assert.equal(workspaceSignInHref(value), "/settings?section=account");
  }
});
