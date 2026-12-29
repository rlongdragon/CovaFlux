import type { FastifyInstance } from "fastify";
import { createUserSchema, updateUserSchema } from "@covaflux/shared";
import { audit } from "../../utils/audit.js";
import { httpError } from "../../utils/httpError.js";
import { userLock } from "../../utils/lock.js";
import { hashSecret } from "../../utils/secrets.js";

/**
 * A users:write token manages ordinary accounts only. Letting it create an
 * admin, promote a user, or reset, demote or disable an admin would make the
 * scope equivalent to full admin access.
 */
function tokenCannotManageAdmins() {
  return httpError(403, "token_cannot_manage_admins", "API tokens cannot create, promote or modify administrator accounts.");
}

/**
 * Refuses a change that takes `target` out of the set of enabled admins when
 * it is the only one left: nobody could manage the instance afterwards. Must
 * be called while holding userLock, together with the update it guards.
 */
async function assertNotLastAdmin(app: FastifyInstance, target: { id: string; role: string; disabledAt: Date | null }) {
  if (target.role !== "admin" || target.disabledAt) return;
  const otherAdmins = await app.prisma.user.count({ where: { role: "admin", disabledAt: null, id: { not: target.id } } });
  if (otherAdmins === 0) throw httpError(409, "last_admin", "At least one enabled administrator must remain.");
}

export async function usersRoutes(app: FastifyInstance) {
  app.get("/users", async (request) => {
    const actor = await app.requireUserOrScope(request, "users:read");
    if (actor.type === "user" && actor.role !== "admin") {
      return app.prisma.user.findMany({
        where: { disabledAt: null },
        select: { id: true, username: true },
        orderBy: { username: "asc" }
      });
    }

    return app.prisma.user.findMany({
      select: { id: true, username: true, role: true, headscaleUserName: true, disabledAt: true, createdAt: true, updatedAt: true },
      orderBy: { createdAt: "asc" }
    });
  });

  app.post("/users", async (request) => {
    const actor = await app.requireScope(request, "users:write");
    const input = createUserSchema.parse(request.body);
    if (actor.type === "api_token" && input.role === "admin") throw tokenCannotManageAdmins();
    await app.headscale.createUser({ name: input.username });
    const user = await app.prisma.user.create({
      data: {
        username: input.username,
        passwordHash: await hashSecret(input.password),
        role: input.role,
        headscaleUserName: input.username
      },
      select: { id: true, username: true, role: true, headscaleUserName: true, disabledAt: true, createdAt: true }
    });
    await audit(app.prisma, actor, "user.created", "user", user.id, { username: user.username, role: user.role });
    return user;
  });

  app.get("/users/:id", async (request) => {
    await app.requireScope(request, "users:read");
    const { id } = request.params as { id: string };
    return app.prisma.user.findUniqueOrThrow({
      where: { id },
      select: { id: true, username: true, role: true, headscaleUserName: true, disabledAt: true, createdAt: true, updatedAt: true }
    });
  });

  app.patch("/users/:id", async (request) => {
    const actor = await app.requireScope(request, "users:write");
    const { id } = request.params as { id: string };
    const input = updateUserSchema.parse(request.body);
    const passwordHash = input.password ? await hashSecret(input.password) : undefined;
    return userLock.runExclusive(async () => {
      const target = await app.prisma.user.findUniqueOrThrow({ where: { id } });
      if (actor.type === "api_token") {
        const changesAccount = input.password !== undefined || input.role !== undefined || input.disabled !== undefined;
        if (input.role === "admin" || (target.role === "admin" && changesAccount)) throw tokenCannotManageAdmins();
      }
      const staysEnabledAdmin = (input.role ?? target.role) === "admin" && !(input.disabled ?? Boolean(target.disabledAt));
      if (!staysEnabledAdmin) await assertNotLastAdmin(app, target);
      const revokeSessions = input.password !== undefined || input.disabled === true || input.role !== undefined;
      const user = await app.prisma.user.update({
        where: { id },
        data: {
          role: input.role,
          passwordHash,
          disabledAt: input.disabled === undefined ? undefined : input.disabled ? new Date() : null,
          tokenVersion: revokeSessions ? { increment: 1 } : undefined
        },
        select: { id: true, username: true, role: true, disabledAt: true, updatedAt: true }
      });
      // What changed, with old and new values. The password itself is never
      // recorded, only the fact that it was replaced.
      const wasDisabled = Boolean(target.disabledAt);
      const isDisabled = Boolean(user.disabledAt);
      const metadata = {
        changed: [
          ...(user.role !== target.role ? ["role"] : []),
          ...(isDisabled !== wasDisabled ? ["disabled"] : []),
          ...(passwordHash ? ["password"] : [])
        ],
        ...(user.role !== target.role ? { role: { from: target.role, to: user.role } } : {}),
        ...(isDisabled !== wasDisabled ? { disabled: { from: wasDisabled, to: isDisabled } } : {}),
        ...(passwordHash ? { passwordChanged: true } : {})
      };
      await audit(app.prisma, actor, "user.updated", "user", id, metadata);
      return user;
    });
  });

  app.delete("/users/:id", async (request) => {
    const actor = await app.requireScope(request, "users:write");
    const { id } = request.params as { id: string };
    return userLock.runExclusive(async () => {
      const target = await app.prisma.user.findUniqueOrThrow({ where: { id } });
      if (actor.type === "api_token" && target.role === "admin") throw tokenCannotManageAdmins();
      await assertNotLastAdmin(app, target);
      const user = await app.prisma.user.update({ where: { id }, data: { disabledAt: new Date(), tokenVersion: { increment: 1 } } });
      await audit(app.prisma, actor, "user.disabled", "user", id);
      return { ok: true, id: user.id };
    });
  });
}
