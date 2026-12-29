import { Prisma } from "@prisma/client";
import type { PrismaClient } from "@prisma/client";
import type { HeadscaleNode, HeadscalePolicy } from "../../services/headscale/HeadscaleClient.js";

/**
 * Host alias of a node in the generated policy. Node names are not unique
 * (two users can each own a "laptop"), so the alias is derived from the
 * Headscale node id instead. Headscale ids are decimal; any other character
 * is replaced so the alias stays a plain host name (no "@", ":" or "/").
 */
export function policyHostAlias(headscaleNodeId: string) {
  return `node-${headscaleNodeId.replace(/[^A-Za-z0-9-]/g, "-")}`;
}

export async function generatePolicy(prisma: PrismaClient, runtimeNodes: HeadscaleNode[] = []): Promise<HeadscalePolicy> {
  const now = new Date();
  const users = await prisma.user.findMany({ where: { disabledAt: null }, orderBy: { username: "asc" } });
  const activeUsernames = new Set(users.map((user) => user.username));
  const nodes = await prisma.node.findMany({
    where: { deletedAt: null },
    include: {
      owner: true,
      shares: {
        where: {
          revokedAt: null,
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }]
        },
        include: {
          targetUser: true,
          targetGroup: { include: { members: { include: { user: true } } } }
        }
      }
    },
    orderBy: { name: "asc" }
  });

  const groups: Record<string, string[]> = {};
  for (const user of users) {
    groups[`group:${user.username}`] = [`${user.username}@`];
  }

  const runtimeById = new Map(runtimeNodes.map((node) => [node.id, node]));
  const hosts: Record<string, string> = {};
  const aclMap = new Map<string, Set<string>>();
  const addAcl = (src: string, dst: string) => {
    if (!aclMap.has(src)) aclMap.set(src, new Set());
    aclMap.get(src)?.add(dst);
  };

  // One alias per node: a shared alias would point the ACLs of both nodes at
  // whichever address was written last, so refuse to generate such a policy.
  const nodeIdByAlias = new Map<string, string>();

  for (const node of nodes) {
    const policyHost = policyHostAlias(node.headscaleNodeId);
    const aliasHolder = nodeIdByAlias.get(policyHost);
    if (aliasHolder !== undefined) {
      throw new Error(`Policy host alias collision: Headscale nodes "${aliasHolder}" and "${node.headscaleNodeId}" both map to "${policyHost}"`);
    }
    nodeIdByAlias.set(policyHost, node.headscaleNodeId);

    const runtime = runtimeById.get(node.headscaleNodeId);
    // An expired node must not stay addressable through hosts/ACL entries.
    if (runtime?.expired) continue;
    const isExitNode = runtime?.isExitNode ?? node.isExitNode;
    const isExitNodeApproved = runtime?.isExitNodeApproved ?? false;
    const hostAddress = runtime?.ipAddresses.find((address) => address.includes(".")) ?? runtime?.ipAddresses[0];
    if (!hostAddress) continue;

    hosts[policyHost] = hostAddress;
    const dst = `${policyHost}:*`;
    if (node.owner && activeUsernames.has(node.owner.username)) {
      addAcl(`${node.owner.username}@`, dst);
      if (isExitNode && isExitNodeApproved) addAcl(`${node.owner.username}@`, "autogroup:internet:*");
    }

    for (const share of node.shares) {
      if (share.targetUser && !share.targetUser.disabledAt) {
        addAcl(`${share.targetUser.username}@`, dst);
        if (isExitNode && isExitNodeApproved && share.allowExitNode) addAcl(`${share.targetUser.username}@`, "autogroup:internet:*");
      }
      if (share.targetGroup) {
        for (const member of share.targetGroup.members) {
          if (!member.user.disabledAt) {
            addAcl(`${member.user.username}@`, dst);
            if (isExitNode && isExitNodeApproved && share.allowExitNode) addAcl(`${member.user.username}@`, "autogroup:internet:*");
          }
        }
      }
    }
  }

  // Baseline self-access: allow every active user's devices to reach their own
  // devices. Headscale expands "user@" against live node ownership, so this
  // covers a freshly-joined node immediately — before CovaFlux has synced it
  // into its own database. Without this, a new userspace-networking node drops
  // inbound TCP ("no rules matched") until an unrelated action reapplies policy.
  for (const user of users) {
    addAcl(`${user.username}@`, `${user.username}@:*`);
  }

  const acls = [...aclMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([src, dstSet]) => ({
      action: "accept" as const,
      src: [src],
      dst: [...dstSet].sort()
    }));

  const derpMap = await readDerpMapSetting(prisma);

  return {
    hosts,
    groups,
    ...(derpMap ? { derpMap } : {}),
    acls
  };
}

async function readDerpMapSetting(prisma: PrismaClient): Promise<Record<string, unknown> | null> {
  if (!prisma.systemSetting) return null;

  try {
    const derpSetting = await prisma.systemSetting.findUnique({ where: { key: "derpMap" } });
    const parsedDerpSetting = derpSetting && typeof derpSetting.valueJson === "string"
      ? JSON.parse(derpSetting.valueJson) as { derpMap?: Record<string, unknown> | null }
      : null;
    return parsedDerpSetting?.derpMap ?? null;
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2021") return null;
    throw error;
  }
}
