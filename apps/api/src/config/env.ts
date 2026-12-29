import { z } from "zod";
import { readFileSync, statSync } from "node:fs";
import { isIP } from "node:net";

// Values that have ever shipped in this repository (compose files, README,
// dev scripts). They are public, so production must never run with them.
export const KNOWN_DEFAULT_SECRETS = new Set([
  "dev-secret-change-me",
  "dev-secret-change-me-at-least-16",
  "change-this-jwt-secret-before-production",
  "change-me-password"
]);

function isIpOrCidr(value: string) {
  const [address, prefix, ...rest] = value.split("/");
  const family = isIP(address);
  if (family === 0 || rest.length > 0) return false;
  if (prefix === undefined) return true;
  return /^[0-9]{1,3}$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128);
}

/**
 * TRUST_PROXY decides which X-Forwarded-For entries request.ip may come from:
 * - "false": none, request.ip is the socket peer.
 * - a hop count ("1", "2"): that many proxies sit in front of the API, each
 *   appending the address it saw; request.ip is the entry the outermost of
 *   them added.
 * - a comma-separated list of proxy IPs/CIDRs: only those peers are trusted.
 * - "true": every entry is trusted, so request.ip is the left-most one. A
 *   client can forge that unless the front proxy overwrites the header; kept
 *   for compatibility.
 * Returns undefined for anything else.
 */
export function parseTrustProxy(raw: string): boolean | number | string[] | undefined {
  const value = raw.trim().toLowerCase();
  if (value === "false" || value === "0") return false;
  if (value === "true") return true;
  if (/^[0-9]{1,3}$/.test(value)) return Number(value);
  const entries = value.split(",").map((entry) => entry.trim());
  return entries.every(isIpOrCidr) ? entries : undefined;
}

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().default("file:./dev.db"),
  JWT_SECRET: z.string().min(16).default("dev-secret-change-me"),
  // Lifetime of login JWTs (fastify-jwt / fast-jwt duration syntax).
  JWT_EXPIRES_IN: z.string().default("12h"),
  BOOTSTRAP_ADMIN_USERNAME: z.string().default("admin"),
  BOOTSTRAP_ADMIN_PASSWORD: z.string().default("change-me-password"),
  // Comma-separated list of browser origins allowed to call the API. "*" is
  // accepted outside production only. Empty = same-origin only (no CORS).
  CORS_ORIGINS: z.string().default(""),
  // Set when the API sits behind a reverse proxy so request.ip (used by the
  // login rate limiter) is the client address instead of the proxy's. See
  // parseTrustProxy for the accepted values.
  TRUST_PROXY: z.string().default("false").transform((value, ctx) => {
    const parsed = parseTrustProxy(value);
    if (parsed === undefined) {
      ctx.addIssue({ code: "custom", message: "TRUST_PROXY must be false, true, a hop count (e.g. 1) or a comma-separated list of proxy IPs/CIDRs" });
      return z.NEVER;
    }
    return parsed;
  }),
  LOGIN_MAX_FAILURES: z.coerce.number().int().positive().default(10),
  LOGIN_WINDOW_MS: z.coerce.number().int().positive().default(15 * 60 * 1000),
  HEADSCALE_CLIENT_MODE: z.enum(["mock", "rest"]).default("mock"),
  HEADSCALE_BASE_URL: z.string().default("http://headscale:8080"),
  HEADSCALE_API_KEY: z.string().optional(),
  HEADSCALE_API_KEY_FILE: z.string().optional(),
  // Background policy reconcile interval (ms). Set to 0 to disable the loop.
  // Default 30s: covers nodes that join via pre-auth key, since Headscale does
  // not notify CovaFlux when a node registers.
  POLICY_RECONCILE_INTERVAL_MS: z.coerce.number().int().min(0).default(30000)
});

const parsedEnv = envSchema.parse(process.env);

export function validateProductionEnv(config: Pick<z.infer<typeof envSchema>, "NODE_ENV" | "JWT_SECRET" | "BOOTSTRAP_ADMIN_PASSWORD" | "CORS_ORIGINS">) {
  if (config.NODE_ENV !== "production") return;
  const problems: string[] = [];
  if (KNOWN_DEFAULT_SECRETS.has(config.JWT_SECRET) || config.JWT_SECRET.length < 32) {
    problems.push("JWT_SECRET must be a random value of at least 32 characters (e.g. `openssl rand -base64 48`)");
  }
  if (KNOWN_DEFAULT_SECRETS.has(config.BOOTSTRAP_ADMIN_PASSWORD) || config.BOOTSTRAP_ADMIN_PASSWORD.length < 12) {
    problems.push("BOOTSTRAP_ADMIN_PASSWORD must be set to a non-default password of at least 12 characters");
  }
  if (config.CORS_ORIGINS.split(",").map((origin) => origin.trim()).includes("*")) {
    problems.push("CORS_ORIGINS=* is not allowed in production");
  }
  if (problems.length > 0) {
    throw new Error(`Refusing to start with insecure production configuration:\n- ${problems.join("\n- ")}`);
  }
}

validateProductionEnv(parsedEnv);

/**
 * Returns the current Headscale API key. When it comes from a file, the file is
 * re-read whenever its mtime changes so a rotated key is picked up without a
 * restart.
 */
function createHeadscaleApiKeyProvider(): (() => string | undefined) {
  if (parsedEnv.HEADSCALE_API_KEY) {
    const key = parsedEnv.HEADSCALE_API_KEY;
    return () => key;
  }
  const file = parsedEnv.HEADSCALE_API_KEY_FILE;
  if (!file) return () => undefined;

  let cachedMtimeMs = -1;
  let cachedKey: string | undefined;
  return () => {
    let mtimeMs: number;
    try {
      mtimeMs = statSync(file).mtimeMs;
    } catch (error) {
      // Headscale may not have written the key yet on first start.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    if (mtimeMs !== cachedMtimeMs) {
      cachedKey = readFileSync(file, "utf8").trim() || undefined;
      cachedMtimeMs = mtimeMs;
    }
    return cachedKey;
  };
}

const headscaleApiKeyProvider = createHeadscaleApiKeyProvider();

export const env = {
  ...parsedEnv,
  CORS_ORIGINS: parsedEnv.CORS_ORIGINS.split(",").map((origin) => origin.trim()).filter(Boolean),
  headscaleApiKey: headscaleApiKeyProvider
};
