import cors from "@fastify/cors";
import jwt from "@fastify/jwt";
import Fastify from "fastify";
import { env } from "./config/env.js";
import { registerAuthPlugin } from "./plugins/auth.js";
import { registerDbPlugin } from "./plugins/db.js";
import { registerErrorHandler } from "./plugins/error-handler.js";
import { registerHeadscalePlugin } from "./plugins/headscale.js";
import { registerPolicyAutoApply } from "./plugins/policyAutoApply.js";
import { authRoutes } from "./modules/auth/auth.routes.js";
import { usersRoutes } from "./modules/users/users.routes.js";
import { nodesRoutes } from "./modules/nodes/nodes.routes.js";
import { groupsRoutes } from "./modules/groups/groups.routes.js";
import { sharesRoutes } from "./modules/shares/shares.routes.js";
import { invitesRoutes } from "./modules/invites/invites.routes.js";
import { policyRoutes } from "./modules/policy/policy.routes.js";
import { apiTokensRoutes } from "./modules/api-tokens/api-tokens.routes.js";
import { auditLogsRoutes } from "./modules/audit-logs/audit-logs.routes.js";
import { settingsRoutes } from "./modules/settings/settings.routes.js";
import { bootstrapAdmin } from "./modules/users/users.service.js";
import { reconcilePolicyOnce, startPolicyReconciler } from "./modules/policy/policyReconciler.js";
import { httpError } from "./utils/httpError.js";
import { redactUrlSecrets, serializeRequestForLog } from "./utils/logRedaction.js";
import { verifyAgainstDummy } from "./utils/secrets.js";

/**
 * Fastify does not apply a numeric trustProxy (it treats a bare hop count as
 * "trust nothing"), so a hop count is passed as a trust function instead: the
 * socket peer is hop 0, and the first `hops` addresses are taken to be our own
 * proxies. With 1, request.ip is the right-most X-Forwarded-For entry, i.e.
 * the address the proxy itself saw.
 */
export function fastifyTrustProxy(value: typeof env.TRUST_PROXY) {
  if (typeof value !== "number") return value;
  return (_address: string, hop: number) => hop < value;
}

export interface BuildAppOptions {
  /** Destination for log lines instead of stdout (used by tests). */
  logStream?: { write(line: string): void };
}

export async function buildApp(options: BuildAppOptions = {}) {
  const app = Fastify({
    logger: { stream: options.logStream, serializers: { req: serializeRequestForLog } },
    trustProxy: fastifyTrustProxy(env.TRUST_PROXY),
    bodyLimit: 256 * 1024
  });

  registerErrorHandler(app);
  // Same response as Fastify's default 404, which would log the raw URL.
  app.setNotFoundHandler((request, reply) => {
    request.log.info(`Route ${request.method}:${redactUrlSecrets(request.url)} not found`);
    return reply.status(404).send({ message: `Route ${request.method}:${request.url} not found`, error: "Not Found", statusCode: 404 });
  });
  app.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (_request, body, done) => {
      const text = body.toString();
      if (text.trim().length === 0) {
        done(null, {});
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        // A SyntaxError has no status code and would surface as a 500.
        done(httpError(400, "invalid_json", "Request body is not valid JSON."));
        return;
      }
      done(null, parsed);
    }
  );
  // Auth is a bearer header, never a cookie, so credentials are not needed.
  // Only explicitly listed origins get CORS headers.
  const corsAnyOrigin = env.CORS_ORIGINS.includes("*");
  await app.register(cors, {
    origin: corsAnyOrigin ? "*" : env.CORS_ORIGINS.length > 0 ? env.CORS_ORIGINS : false,
    credentials: false,
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["authorization", "content-type"]
  });
  app.addHook("onSend", async (_request, reply) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("x-frame-options", "DENY");
    reply.header("referrer-policy", "no-referrer");
    reply.header("cache-control", "no-store");
  });
  await app.register(jwt, {
    secret: env.JWT_SECRET,
    sign: { algorithm: "HS256" },
    verify: { algorithms: ["HS256"] }
  });
  await app.register(registerDbPlugin);
  await app.register(registerHeadscalePlugin);
  await app.register(registerAuthPlugin);
  await app.register(registerPolicyAutoApply);

  app.get("/health", async () => ({ ok: true }));

  await app.register(authRoutes);
  await app.register(usersRoutes);
  await app.register(nodesRoutes);
  await app.register(groupsRoutes);
  await app.register(sharesRoutes);
  await app.register(invitesRoutes);
  await app.register(policyRoutes);
  await app.register(settingsRoutes);
  await app.register(apiTokensRoutes);
  await app.register(auditLogsRoutes);

  app.addHook("onReady", async () => {
    await bootstrapAdmin(app.prisma, app.headscale);
    await verifyAgainstDummy("warm-up");
    // Converge Headscale with the database once at startup, even when the
    // periodic loop is disabled: a policy change whose apply failed before a
    // restart must not stay unenforced.
    await reconcilePolicyOnce(app.prisma, app.headscale, app.log);

    if (env.POLICY_RECONCILE_INTERVAL_MS > 0) {
      const reconciler = startPolicyReconciler(app.prisma, app.headscale, {
        intervalMs: env.POLICY_RECONCILE_INTERVAL_MS,
        logger: app.log
      });
      app.addHook("onClose", async () => {
        reconciler.stop();
      });
      app.log.info(
        { intervalMs: env.POLICY_RECONCILE_INTERVAL_MS },
        "policy reconciler started"
      );
    }
  });

  return app;
}
