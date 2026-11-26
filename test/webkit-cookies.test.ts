import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/context.js";
import { importFromBrowser } from "../src/session/browser-import.js";
import { nookUserAgent, parseBinaryCookies, readNookCookies } from "../src/session/webkit-cookies.js";
import { memorySession, scriptedFetch, silentLogger } from "./helpers.js";

const root = mkdtempSync(join(tmpdir(), "nook-cookies-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const MAC_EPOCH = 978_307_200;
type Raw = { domain: string; name: string; path?: string; value: string; expires: number; flags?: number };

/** Writes Apple's binarycookies layout: one page, little-endian records with NUL-terminated strings. */
function binaryCookies(cookies: Raw[]): Buffer {
  const records = cookies.map((c) => {
    const strings = [c.domain, c.name, c.path ?? "/", c.value].map((s) => Buffer.from(`${s}\0`, "utf8"));
    const header = Buffer.alloc(56);
    let at = 56;
    const offsets = strings.map((s) => {
      const offset = at;
      at += s.length;
      return offset;
    });
    header.writeUInt32LE(at, 0);
    header.writeUInt32LE(c.flags ?? 0, 8);
    offsets.forEach((offset, i) => header.writeUInt32LE(offset, 16 + i * 4));
    header.writeDoubleLE(c.expires - MAC_EPOCH, 40);
    return Buffer.concat([header, ...strings]);
  });
  const head = Buffer.alloc(8 + records.length * 4 + 4);
  head.writeUInt32BE(0x100, 0);
  head.writeUInt32LE(records.length, 4);
  let at = head.length;
  records.forEach((record, i) => {
    head.writeUInt32LE(at, 8 + i * 4);
    at += record.length;
  });
  const page = Buffer.concat([head, ...records]);
  const file = Buffer.alloc(12);
  file.write("cook", 0, "latin1");
  file.writeUInt32BE(1, 4);
  file.writeUInt32BE(page.length, 8);
  return Buffer.concat([file, page, Buffer.alloc(8)]);
}

function nookHome(name: string, stores: Record<string, { cookies: Raw[]; mtime: number }>, session: object[] = []) {
  const home = join(root, name);
  for (const [profile, store] of Object.entries(stores)) {
    const dir = join(home, "Library/WebKit/com.gstudios.nook/WebsiteDataStore", profile, "Cookies");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "Cookies.binarycookies");
    writeFileSync(file, binaryCookies(store.cookies));
    utimesSync(file, store.mtime, store.mtime);
  }
  if (session.length > 0) {
    const dir = join(home, "Library/Application Support/com.gstudios.nook/SessionCookies");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "PROFILE.plist");
    writeFileSync(file, JSON.stringify(session));
    execFileSync("plutil", ["-convert", "binary1", file]);
  }
  return home;
}

const NOW = 1_800_000_000;
// Synthetic AliExpress cookie: the member id is what proves the session is logged in.
const AEP = "region=BR&b_locale=pt_BR&c_tp=BRL&x_alimid=1234567890";

describe("Nook (WebKit) cookie import", () => {
  test("parses binarycookies records with their flags and expiry", () => {
    const [parsed] = parseBinaryCookies(
      binaryCookies([{ domain: ".aliexpress.com", name: "acs_usuc_t", path: "/", value: "tok", expires: NOW + 60, flags: 0x5 }]),
    );
    expect(parsed).toEqual({
      domain: ".aliexpress.com",
      name: "acs_usuc_t",
      path: "/",
      value: "tok",
      expires: NOW + 60,
      secure: true,
      httpOnly: true,
    });
  });

  // plutil (session plist) exists only on macOS; CI also runs on Linux.
  test.skipIf(process.platform !== "darwin")("merges profiles newest-file-first, keeps session cookies, drops other sites and expired ones", () => {
    const home = nookHome(
      "merge",
      {
        old: { mtime: 1_000, cookies: [{ domain: ".aliexpress.com", name: "acs_usuc_t", value: "old", expires: NOW + 60 }] },
        new: {
          mtime: 2_000,
          cookies: [
            { domain: ".aliexpress.com", name: "acs_usuc_t", value: "new", expires: NOW + 60 },
            { domain: "acs.aliexpress.com", name: "_m_h5_tk", value: "k", expires: NOW + 60 },
            { domain: ".aliexpress.com", name: "gone", value: "x", expires: NOW - 1 },
            { domain: ".example.com", name: "other", value: "x", expires: NOW + 60 },
          ],
        },
      },
      [{ Name: "xman_us_t", Value: "s", Domain: ".aliexpress.com", Path: "/", Secure: "TRUE", HttpOnly: "TRUE", SameSite: "lax" }],
    );
    const cookies = readNookCookies("aliexpress.com", { home, nowSeconds: NOW });
    const byName = Object.fromEntries(cookies.map((c) => [c.name, c]));
    expect(Object.keys(byName).sort()).toEqual(["_m_h5_tk", "acs_usuc_t", "xman_us_t"]);
    expect(byName.acs_usuc_t?.value).toBe("new");
    expect(byName.xman_us_t).toMatchObject({ expires: -1, secure: true, httpOnly: true, sameSite: "Lax" });
  });

  test("fails clearly when Nook has no cookie files", () => {
    expect(() => readNookCookies("aliexpress.com", { home: join(root, "empty") })).toThrow(/Nook/);
  });

  test("login --from-browser nook saves the jar with the Safari user agent, no Keychain", async () => {
    const home = nookHome("login", {
      p: { mtime: 1_000, cookies: [{ domain: ".aliexpress.com", name: "aep_usuc_f", value: AEP, expires: NOW + 60 }] },
    });
    const config = loadConfig({ ALIEXPRESS_CONFIG_DIR: join(root, "cfg") });
    const session = memorySession(null);
    const ctx = createContext(config, { fetch: scriptedFetch([]), session, log: silentLogger(), now: () => NOW * 1000 });
    const keychain = async (): Promise<string> => {
      throw new Error("Keychain must not be read for Nook");
    };
    const result = await importFromBrowser(
      ctx,
      { browser: "nook", report: () => undefined },
      { platform: "darwin", home, readKeychainPassword: keychain },
    );
    expect(result.memberId).toBe("1234567890");
    expect(session.load()?.userAgent).toContain("Safari/605.1.15");
    expect(session.load()?.cookies.map((c) => c.name)).toEqual(["aep_usuc_f"]);
  });

  test("user agent mirrors the installed Safari", () => {
    expect(nookUserAgent("27.2")).toBe(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Safari/605.1.15",
    );
  });
});
