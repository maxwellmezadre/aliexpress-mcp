import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { LoginError } from "../core/errors.js";
import { type Cookie, inSiteDomain, type SameSite } from "./jar.js";

// Nook (com.gstudios.nook) is a WebKit browser: no Keychain, no encryption.
// Each profile keeps its persistent cookies in Apple's Cookies.binarycookies
// under ~/Library/WebKit/com.gstudios.nook/WebsiteDataStore/<profile>/, and
// Nook saves the session-only ones in a plist per profile that it replays at
// launch (~/Library/Application Support/com.gstudios.nook/SessionCookies/).

const NOOK = "com.gstudios.nook";
const MAC_EPOCH_OFFSET_SECONDS = 978_307_200;
const SECURE_FLAG = 0x1;
const HTTP_ONLY_FLAG = 0x4;
/** Used only when the installed Safari's version cannot be read. */
const FALLBACK_SAFARI_VERSION = "26.0";

/**
 * Apple's binarycookies: "cook", the page count and page sizes (big-endian),
 * then pages whose fields are little-endian. Each cookie record holds offsets
 * to NUL-terminated domain, name, path and value, and the expiry as seconds
 * since 2001-01-01.
 */
export function parseBinaryCookies(buf: Buffer): Cookie[] {
  if (buf.length < 8 || buf.toString("latin1", 0, 4) !== "cook") {
    throw new LoginError("Arquivo de cookies do WebKit inválido (não começa com \"cook\").");
  }
  const pageCount = buf.readUInt32BE(4);
  let pageStart = 8 + pageCount * 4;
  const cookies: Cookie[] = [];
  for (let p = 0; p < pageCount; p++) {
    const pageSize = buf.readUInt32BE(8 + p * 4);
    const page = buf.subarray(pageStart, pageStart + pageSize);
    pageStart += pageSize;
    const count = page.readUInt32LE(4);
    for (let i = 0; i < count; i++) {
      const start = page.readUInt32LE(8 + i * 4);
      const record = page.subarray(start, start + page.readUInt32LE(start));
      const text = (field: number): string => {
        const from = record.readUInt32LE(field);
        return record.toString("utf8", from, record.indexOf(0, from));
      };
      const flags = record.readUInt32LE(8);
      cookies.push({
        domain: text(16),
        name: text(20),
        path: text(24) || "/",
        value: text(28),
        expires: Math.floor(record.readDoubleLE(40) + MAC_EPOCH_OFFSET_SECONDS),
        secure: (flags & SECURE_FLAG) !== 0,
        httpOnly: (flags & HTTP_ONLY_FLAG) !== 0,
      });
    }
  }
  return cookies;
}

const SAME_SITE: Record<string, SameSite> = { lax: "Lax", strict: "Strict", none: "None" };
const flag = (value: unknown): boolean => value === true || String(value).toUpperCase() === "TRUE";

/** Nook's session-cookie plist: an array of HTTPCookie property dictionaries. */
export function parseSessionCookiesPlist(file: string): Cookie[] {
  const json = execFileSync("plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" });
  return (JSON.parse(json) as Record<string, unknown>[]).map((entry) => {
    const sameSite = SAME_SITE[String(entry.SameSite ?? "").toLowerCase()];
    return {
      name: String(entry.Name),
      value: String(entry.Value ?? ""),
      domain: String(entry.Domain),
      path: String(entry.Path ?? "/") || "/",
      expires: -1,
      secure: flag(entry.Secure),
      httpOnly: flag(entry.HttpOnly),
      ...(sameSite ? { sameSite } : {}),
    };
  });
}

type CookieFile = { path: string; mtime: number; parse: () => Cookie[] };

function nookCookieFiles(home: string): CookieFile[] {
  const files: CookieFile[] = [];
  const stores = join(home, "Library/WebKit", NOOK, "WebsiteDataStore");
  for (const profile of existsSync(stores) ? readdirSync(stores) : []) {
    const path = join(stores, profile, "Cookies", "Cookies.binarycookies");
    if (existsSync(path)) files.push({ path, mtime: statSync(path).mtimeMs, parse: () => parseBinaryCookies(readFileSync(path)) });
  }
  const sessions = join(home, "Library/Application Support", NOOK, "SessionCookies");
  for (const name of existsSync(sessions) ? readdirSync(sessions) : []) {
    const path = join(sessions, name);
    if (name.endsWith(".plist")) files.push({ path, mtime: statSync(path).mtimeMs, parse: () => parseSessionCookiesPlist(path) });
  }
  return files;
}

/**
 * The live cookies of `host` (and its subdomains) across Nook's profiles.
 * When two files hold the same cookie, the most recently written one wins.
 */
export function readNookCookies(host: string, opts: { home?: string; nowSeconds?: number } = {}): Cookie[] {
  const files = nookCookieFiles(opts.home ?? homedir());
  if (files.length === 0) {
    throw new LoginError("Nenhum cookie do Nook encontrado. O Nook está instalado e já foi aberto alguma vez?");
  }
  const now = opts.nowSeconds ?? Date.now() / 1000;
  const merged = new Map<string, Cookie>();
  for (const file of files.sort((a, b) => a.mtime - b.mtime)) {
    for (const cookie of file.parse()) {
      if (!inSiteDomain(cookie.domain, host) || (cookie.expires !== -1 && cookie.expires <= now)) continue;
      merged.set(`${cookie.domain}\t${cookie.name}\t${cookie.path}`, cookie);
    }
  }
  return [...merged.values()];
}

/** Nook presents itself as the installed Safari, so the jar must too. */
export function nookUserAgent(safariVersion = installedSafariVersion()): string {
  return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/${safariVersion} Safari/605.1.15`;
}

function installedSafariVersion(): string {
  try {
    const plist = "/Applications/Safari.app/Contents/Info.plist";
    const version = execFileSync("plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", plist], {
      encoding: "utf8",
    }).trim();
    return version || FALLBACK_SAFARI_VERSION;
  } catch {
    return FALLBACK_SAFARI_VERSION;
  }
}
