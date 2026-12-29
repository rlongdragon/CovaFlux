import { execSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * TRUST_PROXY=1 (one reverse proxy in front of the API): the client address is
 * the X-Forwarded-For entry the proxy appended, never one the client sent.
 */

let app: FastifyInstance;
let tmpDir: string;

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "covaflux-trust-proxy-e2e-"));
  process.env.DATABASE_URL = `file:${join(tmpDir, "test.db")}`;
  process.env.HEADSCALE_CLIENT_MODE = "mock";
  process.env.POLICY_RECONCILE_INTERVAL_MS = "0";
  process.env.JWT_SECRET = "security-test-secret-at-least-32-chars";
  process.env.BOOTSTRAP_ADMIN_USERNAME = "admin";
  process.env.BOOTSTRAP_ADMIN_PASSWORD = "security-admin-pass";
  process.env.LOGIN_MAX_FAILURES = "5";
  process.env.TRUST_PROXY = "1";
  execSync("npx prisma migrate deploy", { cwd: process.cwd(), env: process.env, stdio: "ignore" });

  const { buildApp } = await import("../../app.js");
  app = await buildApp();
  await app.ready();
}, 60000);

afterAll(async () => {
  await app?.close();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function failedLogin(username: string, forwardedFor: string) {
  return app.inject({
    method: "POST",
    url: "/auth/login",
    headers: { "x-forwarded-for": forwardedFor },
    payload: { username, password: "wrong-password" }
  });
}

describe("TRUST_PROXY=1", () => {
  it("uses the address appended by the proxy, not the client-supplied one", async () => {
    const res = await failedLogin("proxy-probe", "203.0.113.7, 198.51.100.20");
    expect(res.statusCode).toBe(401);
    const row = await app.prisma.auditLog.findFirstOrThrow({ where: { action: "auth.login_failed" }, orderBy: { createdAt: "desc" } });
    expect(JSON.parse(row.metadataJson)).toEqual({ username: "proxy-probe", ip: "198.51.100.20" });
  });

  it("does not let a forged X-Forwarded-For entry reset the login throttle", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 7; i += 1) {
      const res = await failedLogin("proxy-brute", `203.0.113.${i + 1}, 198.51.100.30`);
      statuses.push(res.statusCode);
    }
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429, 429]);
  });
});
