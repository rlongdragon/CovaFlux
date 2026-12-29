# CovaFlux

[English](README.md) | [中文](README-zhtw.md)

CovaFlux is a lightweight management API and development web console for Headscale.

It supports both a mock Headscale client and a real Headscale REST API client. The development default is the mock client. When `HEADSCALE_CLIENT_MODE=rest` and `HEADSCALE_API_KEY` are configured, user management, pre-auth key creation, node synchronization, and policy application are performed against a real Headscale instance.

## Development

```bash
npm install
npm run prisma:generate
DATABASE_URL=file:$PWD/data/covaflux.dev.db npm -w @covaflux/api exec prisma migrate deploy
npm run dev:api:local
npm run dev:web:local
```

Connect to the Docker-managed local Headscale instance:

```bash
cp deploy/.env.example deploy/.env   # fill in the required values
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.dev.yml up -d headscale
HEADSCALE_CLIENT_MODE=rest \
HEADSCALE_API_KEY=$(docker compose -f deploy/docker-compose.yml exec -u headscale headscale cat /secrets/headscale_api_key) \
npm run dev:api:local
```

Development bootstrap admin (`npm run dev:api:local` only):

```text
username: admin
password: change-me-password
```

`npm run dev:api:local` runs with these published credentials and a published `JWT_SECRET`, so it listens on `127.0.0.1:12145` only and by default accepts browser requests from the development console alone (`http://localhost:12146`, `http://127.0.0.1:12146`). Set `CORS_ORIGINS` to allow a different origin; do not expose this API on a network.

Production (`NODE_ENV=production`) refuses to start with this password, a published `JWT_SECRET`, or `CORS_ORIGINS=*`. An existing admin that still uses a published default password is switched to `BOOTSTRAP_ADMIN_PASSWORD` at startup.

The API refuses to demote or disable the last enabled admin. If a database nevertheless has no enabled admin at startup, the `BOOTSTRAP_ADMIN_USERNAME` account is created, or, when it already exists, made an enabled admin again with `BOOTSTRAP_ADMIN_PASSWORD`.

## Exit Nodes

A node must first advertise `0.0.0.0/0` and/or `::/0` (for example with `tailscale up --advertise-exit-node`). A CovaFlux administrator can then approve or disable those default routes from the web console or through:

```text
POST /nodes/:id/exit-node/approve
POST /nodes/:id/exit-node/disable
```

Disabling exit-node access removes only the default routes and preserves other approved subnet routes. CovaFlux adds `autogroup:internet:*` ACL access only after the exit routes are approved; shared users or groups additionally require `allowExitNode` on the share.

## Docker Compose

```bash
cp deploy/.env.example deploy/.env   # set domains, JWT_SECRET, BOOTSTRAP_ADMIN_PASSWORD
docker compose -f deploy/docker-compose.yml up -d --build
```

Only Caddy is published (80/443). It obtains TLS certificates and serves:

- Web console and API (`/api`): `https://$COVAFLUX_DOMAIN`
- Headscale client login server: `https://$HEADSCALE_DOMAIN` (the Headscale management API, metrics and debug paths are not exposed)

The Headscale runtime creates the API key CovaFlux uses, stores it in the `covaflux-secrets` volume (readable only by the two services), and rotates it after `HEADSCALE_API_KEY_ROTATE_AFTER_DAYS`; the API re-reads the file automatically. All containers run with a read-only root filesystem, `no-new-privileges`, dropped capabilities and memory/PID limits; application processes run as non-root users.

### Reverse proxy and client addresses

`TRUST_PROXY` tells the API which `X-Forwarded-For` entries it may take the client address from. That address keys the login throttle and is written to the audit log.

| Value | Meaning |
| --- | --- |
| `false` (default) | The header is ignored; the client address is the TCP peer. |
| `1`, `2`, ... | Number of reverse proxies in front of the API, each appending the address it saw. The compose file sets `1` for the bundled Caddy. |
| `10.0.0.2,172.18.0.0/16` | Comma-separated proxy IPs/CIDRs; only those peers are trusted. |
| `true` | Every entry is trusted, so the left-most one is used. A client can forge it unless the front proxy overwrites the header. Kept for compatibility. |

A hop count is only correct while the API cannot be reached except through those proxies (the compose stack does not publish the API port). Caddy ignores an `X-Forwarded-For` header sent by a client it does not trust, so with another proxy in front of Caddy every client shows up as that proxy until Caddy is told to trust it (`trusted_proxies`) and `TRUST_PROXY` in `deploy/.env` is raised to match.
