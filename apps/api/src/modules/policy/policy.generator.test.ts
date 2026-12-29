import { describe, expect, it } from "vitest";
import { generatePolicy, policyHostAlias } from "./policy.generator.js";

describe("generatePolicy", () => {
  it("generates deterministic whole-node ACL rules", async () => {
    const prisma = {
      user: {
        findMany: async () => [
          { id: "u1", username: "alice", disabledAt: null },
          { id: "u2", username: "bob", disabledAt: null }
        ]
      },
      node: {
        findMany: async () => [
          {
            headscaleNodeId: "1",
            name: "alice-node",
            givenName: "alice-node",
            owner: { username: "alice" },
            shares: [
              {
                targetUser: { username: "bob", disabledAt: null },
                targetGroup: null
              }
            ]
          }
        ]
      }
    } as never;

    await expect(generatePolicy(prisma, [{
      id: "1",
      userName: "alice",
      name: "alice-node",
      givenName: "alice-node",
      ipAddresses: ["100.64.0.10", "fd7a:115c:a1e0::10"],
      advertisedRoutes: [],
      approvedRoutes: [],
      isExitNode: false,
      isExitNodeApproved: false,
      online: true,
      expired: false
    }])).resolves.toEqual({
      hosts: {
        "node-1": "100.64.0.10"
      },
      groups: {
        "group:alice": ["alice@"],
        "group:bob": ["bob@"]
      },
      acls: [
        { action: "accept", src: ["alice@"], dst: ["alice@:*", "node-1:*"] },
        { action: "accept", src: ["bob@"], dst: ["bob@:*", "node-1:*"] }
      ]
    });
  });

  it("keeps same-named nodes of different owners apart", async () => {
    const sameNamedNode = (headscaleNodeId: string, owner: string) => ({
      headscaleNodeId,
      name: "laptop",
      givenName: "laptop",
      owner: { username: owner },
      shares: []
    });
    const runtimeNode = (id: string, userName: string, address: string) => ({
      id,
      userName,
      name: "laptop",
      givenName: "laptop",
      ipAddresses: [address],
      advertisedRoutes: [],
      approvedRoutes: [],
      isExitNode: false,
      isExitNodeApproved: false,
      online: true,
      expired: false
    });
    const prisma = {
      user: {
        findMany: async () => [
          { id: "u1", username: "alice", disabledAt: null },
          { id: "u2", username: "bob", disabledAt: null }
        ]
      },
      node: {
        findMany: async () => [sameNamedNode("1", "alice"), sameNamedNode("2", "bob")]
      }
    } as never;

    const policy = await generatePolicy(prisma, [runtimeNode("1", "alice", "100.64.0.10"), runtimeNode("2", "bob", "100.64.0.11")]);

    expect(policy.hosts).toEqual({ "node-1": "100.64.0.10", "node-2": "100.64.0.11" });
    expect(policy.acls).toEqual([
      { action: "accept", src: ["alice@"], dst: ["alice@:*", "node-1:*"] },
      { action: "accept", src: ["bob@"], dst: ["bob@:*", "node-2:*"] }
    ]);
  });

  it("refuses to generate a policy when two nodes map to one alias", async () => {
    expect(policyHostAlias("42")).toBe("node-42");
    expect(policyHostAlias("mocknode_a/b")).toBe("node-mocknode-a-b");

    const node = (headscaleNodeId: string, owner: string) => ({ headscaleNodeId, name: "n", givenName: "n", owner: { username: owner }, shares: [] });
    const prisma = {
      user: { findMany: async () => [] },
      node: { findMany: async () => [node("a_b", "alice"), node("a-b", "bob")] }
    } as never;

    await expect(generatePolicy(prisma, [])).rejects.toThrow(/alias collision/);
  });

  it("emits a self-access ACL for users whose joined node is not yet in the DB", async () => {
    // Simulates the race the issue describes: a node has joined Headscale
    // (present in runtimeNodes) but CovaFlux has not yet recorded it (node table
    // empty). The user must still be able to reach their own new device.
    const prisma = {
      user: {
        findMany: async () => [{ id: "u1", username: "alice", disabledAt: null }]
      },
      node: {
        findMany: async () => []
      }
    } as never;

    const policy = await generatePolicy(prisma, [{
      id: "99",
      userName: "alice",
      name: "alice-colab",
      givenName: "alice-colab",
      ipAddresses: ["100.64.0.21"],
      advertisedRoutes: [],
      approvedRoutes: [],
      isExitNode: false,
      isExitNodeApproved: false,
      online: true,
      expired: false
    }]);

    expect(policy.acls).toContainEqual({
      action: "accept",
      src: ["alice@"],
      dst: ["alice@:*"]
    });
  });
});
