import { execSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MockHeadscaleClient } from "../../services/headscale/MockHeadscaleClient.js";
import { policyHostAlias } from "../policy/policy.generator.js";

/**
 * Regression tests for the 2026-12-30 security review.
 */

let app: FastifyInstance;
let tmpDir: string;
let adminAuth: string;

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
  app = await buildApp();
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
