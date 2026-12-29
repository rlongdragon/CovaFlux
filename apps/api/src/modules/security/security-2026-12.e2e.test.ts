import { execSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { MockHeadscaleClient } from "../../services/headscale/MockHeadscaleClient.js";
import { redactUrlSecrets } from "../../utils/logRedaction.js";
import { policyHostAlias } from "../policy/policy.generator.js";

/**
 * Regression tests for the 2026-12-30 security review.
 */

let app: FastifyInstance;
let tmpDir: string;
let adminAuth: string;
/** Every line the API logged, as written by the logger. */
const logLines: string[] = [];

const ADMIN_PASS = "security-admin-pass";
const PASS = (label: string) => `${label}-pass-12345`;

function bearer(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function login(username: string, password: string) {
  const res = await app.inject({ method: "POST", url: "/auth/login", payload: { username, password } });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().token as string;
}

async function createUser(username: string, role: "admin" | "user" = "user") {
  const res = await app.inject({ method: "POST", url: "/users", headers: bearer(adminAuth), payload: { username, password: PASS(username), role } });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().id as string;
}

/** Registers a node for the owner and returns its database row. */
async function registerNode(ownerId: string, ownerAuth: string, nodeName: string) {
  const key = await app.inject({ method: "POST", url: "/nodes/register-key", headers: bearer(ownerAuth), payload: { nodeName } });
  expect(key.statusCode, key.body).toBe(200);
  const sync = await app.inject({ method: "POST", url: "/nodes/sync", headers: bearer(adminAuth) });
  expect(sync.statusCode, sync.body).toBe(200);
  return app.prisma.node.findFirstOrThrow({ where: { name: nodeName, ownerUserId: ownerId } });
}

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "covaflux-security-2026-12-e2e-"));
  process.env.DATABASE_URL = `file:${join(tmpDir, "test.db")}`;
  process.env.HEADSCALE_CLIENT_MODE = "mock";
  process.env.POLICY_RECONCILE_INTERVAL_MS = "0";
  process.env.JWT_SECRET = "security-test-secret-at-least-32-chars";
  process.env.BOOTSTRAP_ADMIN_USERNAME = "admin";
  process.env.BOOTSTRAP_ADMIN_PASSWORD = ADMIN_PASS;
  process.env.LOGIN_MAX_FAILURES = "5";
  execSync("npx prisma migrate deploy", { cwd: process.cwd(), env: process.env, stdio: "ignore" });

  const { buildApp } = await import("../../app.js");
  app = await buildApp({ logStream: { write: (line: string) => void logLines.push(line) } });
  await app.ready();
  adminAuth = await login("admin", ADMIN_PASS);
}, 60000);

afterAll(async () => {
  await app?.close();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

describe("POST /nodes/sync", () => {
  it("returns only the caller's own nodes to a member", async () => {
    const memberId = await createUser("sync-member");
    const otherId = await createUser("sync-other");
    const memberAuth = await login("sync-member", PASS("sync-member"));
    const ownNode = await registerNode(memberId, memberAuth, "sync-member-node");
    const otherNode = await registerNode(otherId, await login("sync-other", PASS("sync-other")), "sync-other-node");

    const listed = await app.inject({ method: "GET", url: "/nodes", headers: bearer(memberAuth) });
    const synced = await app.inject({ method: "POST", url: "/nodes/sync", headers: bearer(memberAuth) });
    expect(synced.statusCode, synced.body).toBe(200);
    const syncedIds = (synced.json().nodes as Array<{ id: string }>).map((node) => node.id);
    expect(syncedIds).toEqual([ownNode.id]);
    expect(syncedIds).toEqual((listed.json() as Array<{ id: string }>).map((node) => node.id));
    expect(synced.json().count).toBe(1);
    expect(synced.body).not.toContain(otherNode.id);
    expect(synced.body).not.toContain(otherNode.nodeKey);
  });

  it("still returns every node to admins and nodes:write tokens", async () => {
    const total = await app.prisma.node.count({ where: { deletedAt: null } });
    expect(total).toBeGreaterThan(1);

    const asAdmin = await app.inject({ method: "POST", url: "/nodes/sync", headers: bearer(adminAuth) });
    expect(asAdmin.json().count).toBe(total);
    expect(asAdmin.json().nodes).toHaveLength(total);

    const token = await app.inject({ method: "POST", url: "/api-tokens", headers: bearer(adminAuth), payload: { name: "sync", scopes: ["nodes:write"] } });
    const asToken = await app.inject({ method: "POST", url: "/nodes/sync", headers: { authorization: `Token ${token.json().token}` } });
    expect(asToken.statusCode, asToken.body).toBe(200);
    expect(asToken.json().count).toBe(total);
    expect(asToken.json().nodes).toHaveLength(total);
  });
});

describe("users:write API tokens", () => {
  it("cannot create, promote or modify administrators", async () => {
    const created = await app.inject({ method: "POST", url: "/api-tokens", headers: bearer(adminAuth), payload: { name: "users", scopes: ["users:write"] } });
    expect(created.statusCode, created.body).toBe(200);
    const tokenAuth = { authorization: `Token ${created.json().token}` };
    const denied = { error: "token_cannot_manage_admins", message: expect.any(String) };

    const mintAdmin = await app.inject({ method: "POST", url: "/users", headers: tokenAuth, payload: { username: "token-made-admin", password: PASS("token-made-admin"), role: "admin" } });
    expect(mintAdmin.statusCode).toBe(403);
    expect(mintAdmin.json()).toEqual(denied);
    expect(await app.prisma.user.count({ where: { username: "token-made-admin" } })).toBe(0);

    // Ordinary accounts stay manageable.
    const member = await app.inject({ method: "POST", url: "/users", headers: tokenAuth, payload: { username: "token-made-user", password: PASS("token-made-user") } });
    expect(member.statusCode, member.body).toBe(200);
    const memberId = member.json().id as string;
    const resetMember = await app.inject({ method: "PATCH", url: `/users/${memberId}`, headers: tokenAuth, payload: { password: "member-new-password", disabled: false, role: "user" } });
    expect(resetMember.statusCode, resetMember.body).toBe(200);

    const promote = await app.inject({ method: "PATCH", url: `/users/${memberId}`, headers: tokenAuth, payload: { role: "admin" } });
    expect(promote.statusCode).toBe(403);
    expect(promote.json()).toEqual(denied);
    expect((await app.prisma.user.findUniqueOrThrow({ where: { id: memberId } })).role).toBe("user");

    const adminId = await createUser("token-target-admin", "admin");
    const before = await app.prisma.user.findUniqueOrThrow({ where: { id: adminId } });
    for (const payload of [{ password: "attacker-chosen-password" }, { role: "user" }, { disabled: true }, { disabled: false }]) {
      const res = await app.inject({ method: "PATCH", url: `/users/${adminId}`, headers: tokenAuth, payload });
      expect(res.statusCode, JSON.stringify(payload)).toBe(403);
      expect(res.json()).toEqual(denied);
    }
    const disable = await app.inject({ method: "DELETE", url: `/users/${adminId}`, headers: tokenAuth });
    expect(disable.statusCode).toBe(403);
    expect(disable.json()).toEqual(denied);
    expect(await app.prisma.user.findUniqueOrThrow({ where: { id: adminId } })).toEqual(before);
    await login("token-target-admin", PASS("token-target-admin"));

    const disableMember = await app.inject({ method: "DELETE", url: `/users/${memberId}`, headers: tokenAuth });
    expect(disableMember.statusCode, disableMember.body).toBe(200);
  });

  it("leave human administrators unrestricted", async () => {
    const adminId = await createUser("human-made-admin", "admin");
    const demote = await app.inject({ method: "PATCH", url: `/users/${adminId}`, headers: bearer(adminAuth), payload: { role: "user", password: "human-set-password" } });
    expect(demote.statusCode, demote.body).toBe(200);
    const promote = await app.inject({ method: "PATCH", url: `/users/${adminId}`, headers: bearer(adminAuth), payload: { role: "admin" } });
    expect(promote.statusCode, promote.body).toBe(200);
    const disable = await app.inject({ method: "DELETE", url: `/users/${adminId}`, headers: bearer(adminAuth) });
    expect(disable.statusCode, disable.body).toBe(200);
  });
});

describe("PATCH /me/password throttling", () => {
  const change = (auth: string, currentPassword: string, newPassword = "a-brand-new-password") =>
    app.inject({ method: "PATCH", url: "/me/password", headers: bearer(auth), payload: { currentPassword, newPassword } });

  it("returns 429 after repeated wrong current passwords", async () => {
    const userId = await createUser("pw-guess");
    const auth = await login("pw-guess", PASS("pw-guess"));
    const statuses: number[] = [];
    for (let i = 0; i < 7; i += 1) statuses.push((await change(auth, `wrong-guess-${i}`)).statusCode);
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429, 429]);

    // The right password is refused as well while throttled.
    const blocked = await change(auth, PASS("pw-guess"));
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toEqual({ error: "too_many_attempts" });
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
    await login("pw-guess", PASS("pw-guess"));
    expect(await app.prisma.auditLog.count({ where: { action: "auth.password_change_failed", actorId: userId } })).toBe(5);
    expect(await app.prisma.auditLog.count({ where: { action: "auth.password_change_throttled", actorId: userId } })).toBe(1);
  });

  it("cannot be bypassed with concurrent guesses", async () => {
    await createUser("pw-burst");
    const auth = await login("pw-burst", PASS("pw-burst"));
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => change(auth, `wrong-guess-${i}`)));
    const unauthorized = results.filter((res) => res.statusCode === 401).length;
    expect(unauthorized).toBeLessThanOrEqual(5);
    expect(results.filter((res) => res.statusCode === 429).length).toBe(12 - unauthorized);
  });

  it("forgets earlier failures after a successful change", async () => {
    await createUser("pw-typo");
    const auth = await login("pw-typo", PASS("pw-typo"));
    expect((await change(auth, "wrong-guess-1")).statusCode).toBe(401);
    expect((await change(auth, "wrong-guess-2")).statusCode).toBe(401);
    const changed = await change(auth, PASS("pw-typo"), "pw-typo-second-password");
    expect(changed.statusCode, changed.body).toBe(200);
    const statuses: number[] = [];
    for (let i = 0; i < 5; i += 1) statuses.push((await change(changed.json().token, `wrong-guess-${i}`)).statusCode);
    expect(statuses).toEqual([401, 401, 401, 401, 401]);
  });
});

describe("invite tokens in request logs", () => {
  it("are redacted from every logged URL", async () => {
    expect(redactUrlSecrets("/invites/cfi_secret")).toBe("/invites/[redacted]");
    expect(redactUrlSecrets("/invites/cfi_secret/accept?x=1")).toBe("/invites/[redacted]/accept?x=1");
    expect(redactUrlSecrets("/api/invites/cfi_secret#frag")).toBe("/api/invites/[redacted]#frag");
    expect(redactUrlSecrets("/nodes/abc/invites")).toBe("/nodes/abc/invites");
    expect(redactUrlSecrets("/nodes/sync?invites=1")).toBe("/nodes/sync?invites=1");

    const ownerId = await createUser("log-owner");
    const ownerAuth = await login("log-owner", PASS("log-owner"));
    const node = await registerNode(ownerId, ownerAuth, "log-node");
    await createUser("log-invitee");
    const inviteeAuth = await login("log-invitee", PASS("log-invitee"));
    const invite = await app.inject({ method: "POST", url: `/nodes/${node.id}/invites`, headers: bearer(ownerAuth), payload: { maxUses: 5 } });
    expect(invite.statusCode, invite.body).toBe(200);
    const token = invite.json().token as string;

    logLines.length = 0;
    const preview = await app.inject({ method: "GET", url: `/invites/${token}` });
    expect(preview.statusCode, preview.body).toBe(200);
    // Unmatched routes are logged by the 404 handler as well.
    const wrongMethod = await app.inject({ method: "PUT", url: `/invites/${token}` });
    expect(wrongMethod.statusCode).toBe(404);
    expect(wrongMethod.json()).toEqual({ message: `Route PUT:/invites/${token} not found`, error: "Not Found", statusCode: 404 });
    const wrongPath = await app.inject({ method: "GET", url: `/invites/${token}/nope?x=1` });
    expect(wrongPath.statusCode).toBe(404);
    // A failed policy reapply logs the URL of the request that caused it.
    const applySpy = vi.spyOn(app.headscale as MockHeadscaleClient, "applyPolicy").mockRejectedValueOnce(new Error("headscale down"));
    const accept = await app.inject({ method: "POST", url: `/invites/${token}/accept`, headers: bearer(inviteeAuth) });
    applySpy.mockRestore();
    expect(accept.statusCode, accept.body).toBe(503);

    const logged = logLines.join("");
    expect(logged).not.toContain(token);
    expect(logged).not.toContain(token.slice(4, 20));
    const requests = logLines.map((line) => JSON.parse(line)).filter((entry) => entry.msg === "incoming request").map((entry) => `${entry.req.method} ${entry.req.url}`);
    expect(requests).toEqual([
      "GET /invites/[redacted]",
      "PUT /invites/[redacted]",
      "GET /invites/[redacted]/nope?x=1",
      "POST /invites/[redacted]/accept"
    ]);
    expect(logged).toContain("Route PUT:/invites/[redacted] not found");
    expect(logged).toContain("automatic policy reapply failed");

    // Other URLs are logged unchanged.
    logLines.length = 0;
    await app.inject({ method: "GET", url: "/health?probe=1" });
    expect(JSON.parse(logLines[0]).req).toMatchObject({ method: "GET", url: "/health?probe=1", remoteAddress: "127.0.0.1" });
  });
});

describe("audit log for user changes", () => {
  const lastAudit = async (action: string, resourceId: string) => {
    const row = await app.prisma.auditLog.findFirstOrThrow({ where: { action, resourceId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
    return { metadataJson: row.metadataJson, metadata: JSON.parse(row.metadataJson) };
  };

  it("records the created role and what an update changed, never the password", async () => {
    const userId = await createUser("audited-user");
    expect((await lastAudit("user.created", userId)).metadata).toEqual({ username: "audited-user", role: "user" });
    const adminId = await createUser("audited-admin", "admin");
    expect((await lastAudit("user.created", adminId)).metadata).toEqual({ username: "audited-admin", role: "admin" });

    const patch = (payload: Record<string, unknown>) => app.inject({ method: "PATCH", url: `/users/${userId}`, headers: bearer(adminAuth), payload });

    expect((await patch({ role: "admin", password: "audited-new-password-1" })).statusCode).toBe(200);
    const promoted = await lastAudit("user.updated", userId);
    expect(promoted.metadata).toEqual({ changed: ["role", "password"], role: { from: "user", to: "admin" }, passwordChanged: true });
    expect(promoted.metadataJson).not.toContain("audited-new-password-1");
    expect(promoted.metadataJson).not.toContain("$argon2");

    expect((await patch({ disabled: true, role: "user" })).statusCode).toBe(200);
    expect((await lastAudit("user.updated", userId)).metadata).toEqual({
      changed: ["role", "disabled"],
      role: { from: "admin", to: "user" },
      disabled: { from: false, to: true }
    });

    expect((await patch({ disabled: false })).statusCode).toBe(200);
    expect((await lastAudit("user.updated", userId)).metadata).toEqual({ changed: ["disabled"], disabled: { from: true, to: false } });

    // Fields sent with their current value are not reported as changes.
    expect((await patch({ role: "user", disabled: false })).statusCode).toBe(200);
    expect((await lastAudit("user.updated", userId)).metadata).toEqual({ changed: [] });
  });
});

describe("malformed JSON bodies", () => {
  it("are rejected with 400 instead of a 500", async () => {
    for (const body of ['{"username":', "{not json}", '{"username":"admin","password":"x"}}']) {
      const res = await app.inject({ method: "POST", url: "/auth/login", headers: { "content-type": "application/json" }, payload: body });
      expect(res.statusCode, body).toBe(400);
      expect(res.json()).toEqual({ error: "invalid_json", message: "Request body is not valid JSON." });
    }

    // Empty and well-formed bodies behave as before.
    const empty = await app.inject({ method: "POST", url: "/auth/login", headers: { "content-type": "application/json" }, payload: "" });
    expect(empty.statusCode).toBe(400);
    expect(empty.json().error).toBe("validation_error");
    await login("admin", ADMIN_PASS);
  });
});

describe("policy host aliases", () => {
  it("do not let same-named nodes of different owners share an ACL target", async () => {
    const aliceId = await createUser("alias-alice");
    const bobId = await createUser("alias-bob");
    const aliceNode = await registerNode(aliceId, await login("alias-alice", PASS("alias-alice")), "laptop");
    const bobNode = await registerNode(bobId, await login("alias-bob", PASS("alias-bob")), "laptop");
    const aliceAlias = policyHostAlias(aliceNode.headscaleNodeId);
    const bobAlias = policyHostAlias(bobNode.headscaleNodeId);
    expect(aliceAlias).not.toBe(bobAlias);

    const mock = app.headscale as MockHeadscaleClient;
    const live = await mock.getPolicy();
    const addressOf = async (headscaleNodeId: string) => (await mock.listNodes()).find((node) => node.id === headscaleNodeId)?.ipAddresses[0];
    expect(live.hosts?.[aliceAlias]).toBe(await addressOf(aliceNode.headscaleNodeId));
    expect(live.hosts?.[bobAlias]).toBe(await addressOf(bobNode.headscaleNodeId));
    expect(live.hosts?.[aliceAlias]).not.toBe(live.hosts?.[bobAlias]);

    const dstOf = (username: string) => live.acls.find((acl) => acl.src.includes(`${username}@`))?.dst ?? [];
    expect(dstOf("alias-alice")).toContain(`${aliceAlias}:*`);
    expect(dstOf("alias-alice")).not.toContain(`${bobAlias}:*`);
    expect(dstOf("alias-bob")).toContain(`${bobAlias}:*`);
    expect(dstOf("alias-bob")).not.toContain(`${aliceAlias}:*`);
  });
});

// Keep this block last: it disables administrators and has to repair the
// database before anything else could use adminAuth.
describe("last administrator", () => {
  const enabledAdmins = () => app.prisma.user.findMany({ where: { role: "admin", disabledAt: null }, orderBy: { createdAt: "asc" } });

  it("cannot be demoted or disabled through the API", async () => {
    const bootstrap = await app.prisma.user.findUniqueOrThrow({ where: { username: "admin" } });
    for (const admin of await enabledAdmins()) {
      if (admin.id === bootstrap.id) continue;
      const res = await app.inject({ method: "DELETE", url: `/users/${admin.id}`, headers: bearer(adminAuth) });
      expect(res.statusCode, res.body).toBe(200);
    }
    expect((await enabledAdmins()).map((admin) => admin.username)).toEqual(["admin"]);

    const refused = { error: "last_admin", message: expect.any(String) };
    for (const payload of [{ role: "user" }, { disabled: true }, { role: "user", disabled: true }]) {
      const res = await app.inject({ method: "PATCH", url: `/users/${bootstrap.id}`, headers: bearer(adminAuth), payload });
      expect(res.statusCode, JSON.stringify(payload)).toBe(409);
      expect(res.json()).toEqual(refused);
    }
    const disable = await app.inject({ method: "DELETE", url: `/users/${bootstrap.id}`, headers: bearer(adminAuth) });
    expect(disable.statusCode).toBe(409);
    expect(disable.json()).toEqual(refused);
    expect((await enabledAdmins()).map((admin) => admin.username)).toEqual(["admin"]);
    expect((await app.inject({ method: "GET", url: "/me", headers: bearer(adminAuth) })).statusCode).toBe(200);

    // With a second admin the first one may go.
    const secondId = await createUser("second-admin", "admin");
    const demoteSecond = await app.inject({ method: "PATCH", url: `/users/${secondId}`, headers: bearer(adminAuth), payload: { role: "user" } });
    expect(demoteSecond.statusCode, demoteSecond.body).toBe(200);
  });

  it("survives concurrent requests that each remove a different admin", async () => {
    await createUser("race-admin-a", "admin");
    await createUser("race-admin-b", "admin");
    const admins = await enabledAdmins();
    expect(admins).toHaveLength(3);

    const results = await Promise.all(admins.map((admin) => app.inject({ method: "DELETE", url: `/users/${admin.id}`, headers: bearer(adminAuth) })));
    expect(results.filter((res) => res.statusCode === 200).length).toBeLessThanOrEqual(2);
    expect((await enabledAdmins()).length).toBeGreaterThanOrEqual(1);
  });

  it("is restored at startup instead of crashing on the existing bootstrap username", async () => {
    const { bootstrapAdmin } = await import("../users/users.service.js");
    const { hashSecret } = await import("../../utils/secrets.js");
    const bootstrap = await app.prisma.user.findUniqueOrThrow({ where: { username: "admin" } });

    // A database left without any usable admin (older release, manual edit):
    // the bootstrap account is a disabled member with an unknown password.
    await app.prisma.user.updateMany({ where: { role: "admin" }, data: { disabledAt: new Date() } });
    await app.prisma.user.update({ where: { id: bootstrap.id }, data: { role: "user", disabledAt: new Date(), passwordHash: await hashSecret("some-forgotten-password") } });
    expect(await enabledAdmins()).toHaveLength(0);

    await bootstrapAdmin(app.prisma, app.headscale);

    const restored = await app.prisma.user.findUniqueOrThrow({ where: { id: bootstrap.id } });
    expect(restored.role).toBe("admin");
    expect(restored.disabledAt).toBeNull();
    expect(restored.tokenVersion).toBeGreaterThan(bootstrap.tokenVersion);
    expect((await enabledAdmins()).map((admin) => admin.username)).toEqual(["admin"]);
    expect(await app.prisma.auditLog.count({ where: { action: "user.bootstrap_admin_restored", resourceId: bootstrap.id } })).toBe(1);
    adminAuth = await login("admin", ADMIN_PASS);

    // A disabled admin does not count as "an admin exists" either.
    await app.prisma.user.update({ where: { id: bootstrap.id }, data: { disabledAt: new Date() } });
    await bootstrapAdmin(app.prisma, app.headscale);
    expect((await app.prisma.user.findUniqueOrThrow({ where: { id: bootstrap.id } })).disabledAt).toBeNull();
    adminAuth = await login("admin", ADMIN_PASS);

    // And with a working admin it leaves everything alone.
    const before = await app.prisma.user.findUniqueOrThrow({ where: { id: bootstrap.id } });
    await bootstrapAdmin(app.prisma, app.headscale);
    expect(await app.prisma.user.findUniqueOrThrow({ where: { id: bootstrap.id } })).toEqual(before);
  });
});
