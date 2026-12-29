import type { FastifyRequest } from "fastify";

/**
 * Invite tokens are bearer secrets carried in the URL path
 * (GET /invites/:token, POST /invites/:token/accept). Anything that writes a
 * request URL to the log must pass it through here first. The segment after
 * /invites/ is always replaced, so the id in DELETE /invites/:id is hidden as
 * well; the audit log still records it.
 */
export function redactUrlSecrets(url: string) {
  return url.replace(/(\/invites\/)[^/?#]+/g, "$1[redacted]");
}

/** Fastify's default `req` log serializer, with the URL redacted. */
export function serializeRequestForLog(request: FastifyRequest) {
  return {
    method: request.method,
    url: redactUrlSecrets(request.url),
    version: request.headers?.["accept-version"] as string | undefined,
    host: request.host,
    remoteAddress: request.ip,
    remotePort: request.socket?.remotePort
  };
}
