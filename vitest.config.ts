import { defineConfig } from "vitest/config";

/**
 * One node-environment project. No DOM, no browser, no shim.
 *
 * That's a deliberate boundary rather than a limitation: `state/`, `bridge/`, and
 * `markdown/` are pure logic, and they're where correctness actually lives. The
 * components are thin — they read a slice and render it — and the parts of them
 * that a headless DOM *could* test (layout, hit-testing) are the parts it would
 * test wrongly, since jsdom has no layout engine.
 *
 * Inherits vite.config.ts, so the es2022 + `accessor` + standard-decorators
 * combination Lit needs works here exactly as it does in the app.
 *
 * If a component ever grows logic worth testing, extract that logic into
 * `state/` where it can be tested here — rather than reaching for a browser.
 */
export default defineConfig({
  test: {
    name: "unit",
    environment: "node",
    include: ["src/**/*.test.ts"],
    // Fail rather than silently pass when a glob typo matches nothing.
    passWithNoTests: false,
  },
});
