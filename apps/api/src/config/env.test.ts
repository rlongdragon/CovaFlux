import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { KNOWN_DEFAULT_SECRETS, parseTrustProxy } from "./env.js";

describe("npm run dev:api:local", () => {
  const rootPackage = JSON.parse(readFileSync(new URL("../../../../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
  const script = rootPackage.scripts["dev:api:local"];
  const setting = (name: string) => new RegExp(`(?:^| )${name}=(\\S+)`).exec(script)?.[1];

  it("runs with published default credentials", () => {
    // The reason the two checks below matter.
    expect(KNOWN_DEFAULT_SECRETS.has(setting("JWT_SECRET") ?? "")).toBe(true);
    expect(KNOWN_DEFAULT_SECRETS.has(setting("BOOTSTRAP_ADMIN_PASSWORD") ?? "")).toBe(true);
  });

  it("listens on loopback only", () => {
    expect(setting("HOST")).toBe("127.0.0.1");
  });

  it("allows only local browser origins by default", () => {
    const fallback = /^\$\{CORS_ORIGINS:-(.*)\}$/.exec(setting("CORS_ORIGINS") ?? "")?.[1];
    expect(fallback).toBeDefined();
    const origins = (fallback as string).split(",");
    expect(origins.length).toBeGreaterThan(0);
    for (const origin of origins) {
      expect(["localhost", "127.0.0.1"], origin).toContain(new URL(origin).hostname);
    }
  });
});

describe("parseTrustProxy", () => {
  it("accepts booleans, hop counts and proxy address lists", () => {
    expect(parseTrustProxy("false")).toBe(false);
    expect(parseTrustProxy("0")).toBe(false);
    expect(parseTrustProxy("true")).toBe(true);
    expect(parseTrustProxy(" TRUE ")).toBe(true);
    expect(parseTrustProxy("1")).toBe(1);
    expect(parseTrustProxy("2")).toBe(2);
    expect(parseTrustProxy("10.0.0.5")).toEqual(["10.0.0.5"]);
    expect(parseTrustProxy("172.16.0.0/12, 127.0.0.1,fd00::/8, ::1")).toEqual(["172.16.0.0/12", "127.0.0.1", "fd00::/8", "::1"]);
  });

  it("rejects anything else", () => {
    for (const value of ["", "yes", "-1", "1.5", "10.0.0.0/33", "fd00::/129", "10.0.0.0/8/8", "10.0.0.1,", "caddy", "10.0.0.256"]) {
      expect(parseTrustProxy(value), value).toBeUndefined();
    }
  });
});
