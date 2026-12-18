import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { chromiumVersion } from "../src/session/browser-import.js";

// With no ALIEXPRESS_IMPORT_BROWSER, login imports from the macOS default browser.

const home = mkdtempSync(join(tmpdir(), "aliexpress-home-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

function setDefaultBrowser(bundleId: string): void {
  const dir = join(home, "Library/Preferences/com.apple.LaunchServices");
  mkdirSync(dir, { recursive: true });
  // plutil reads JSON as happily as a plist.
  writeFileSync(
    join(dir, "com.apple.launchservices.secure.plist"),
    JSON.stringify({
      LSHandlers: [
        { LSHandlerContentType: "public.html", LSHandlerRoleAll: "com.apple.safari" },
        { LSHandlerURLScheme: "https", LSHandlerRoleAll: bundleId },
      ],
    }),
  );
}

describe.skipIf(process.platform !== "darwin")("default import browser", () => {
  test("no record at all (Safari) keeps the login without import", () => {
    expect(loadConfig({ HOME: join(home, "empty") }).importBrowser).toBeUndefined();
  });

  test("follows the system default when it is supported", () => {
    setDefaultBrowser("com.ardia.browser");
    expect(loadConfig({ HOME: home }).importBrowser).toBe("ardia");
    setDefaultBrowser("com.google.chrome");
    expect(loadConfig({ HOME: home }).importBrowser).toBe("chrome");
    setDefaultBrowser("org.mozilla.firefox");
    expect(loadConfig({ HOME: home }).importBrowser).toBeUndefined();
  });

  test("the variable wins, and none turns the import off", () => {
    setDefaultBrowser("com.ardia.browser");
    expect(loadConfig({ HOME: home, ALIEXPRESS_IMPORT_BROWSER: "edge" }).importBrowser).toBe("edge");
    expect(loadConfig({ HOME: home, ALIEXPRESS_IMPORT_BROWSER: "none" }).importBrowser).toBeUndefined();
  });
});

test("chromiumVersion falls back to Preferences when there is no Last Version (Ardia)", () => {
  const dir = join(home, "browser");
  const versionFile = join(dir, "Last Version");
  expect(chromiumVersion(versionFile)).toMatch(/^\d+\.0\.0\.0$/);
  mkdirSync(join(dir, "Default"), { recursive: true });
  writeFileSync(join(dir, "Default", "Preferences"), JSON.stringify({ extensions: { last_chrome_version: "159.0.8154.58" } }));
  expect(chromiumVersion(versionFile)).toBe("159.0.8154.58");
  writeFileSync(versionFile, "160.0.1.2\n");
  expect(chromiumVersion(versionFile)).toBe("160.0.1.2");
});
