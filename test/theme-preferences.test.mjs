import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { themeBootstrap } from "../src/lib/theme.ts";

test("pre-paint theme bootstrap prefers the active-account cookie and keeps storage fallback safe", () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "https://bookslot.example/settings",
    runScripts: "outside-only",
  });
  const { window } = dom;
  let systemDark = false;
  window.matchMedia = (query) => ({
    matches: query === "(prefers-color-scheme: dark)" && systemDark,
  });
  window.localStorage.setItem("bookslot-theme", "light");
  window.document.cookie = "bookslot-theme=dark; Path=/; SameSite=Lax; Secure";
  window.eval(themeBootstrap);
  assert.equal(window.document.documentElement.classList.contains("dark"), true);

  window.document.documentElement.classList.remove("dark");
  window.document.cookie = "bookslot-theme=system; Path=/; SameSite=Lax; Secure";
  window.eval(themeBootstrap);
  assert.equal(window.document.documentElement.classList.contains("dark"), false);

  window.document.cookie = "bookslot-theme=; Path=/; Max-Age=0; SameSite=Lax; Secure";
  window.localStorage.setItem("bookslot-theme", "system");
  systemDark = true;
  window.eval(themeBootstrap);
  assert.equal(window.document.documentElement.classList.contains("dark"), true);

  Object.defineProperty(window, "localStorage", {
    configurable: true,
    get() {
      throw new Error("blocked storage");
    },
  });
  window.document.cookie = "bookslot-theme=light; Path=/; SameSite=Lax; Secure";
  window.eval(themeBootstrap);
  assert.equal(window.document.documentElement.classList.contains("dark"), false);
  dom.window.close();
});
