# CovaFlux API Reference

This document describes the current CovaFlux HTTP API.

## Base URL

Development default:

```text
http://localhost:12145
```

Remote development example:

```text
http://23.146.248.110:12145
```

All request and response bodies are JSON unless noted otherwise.

## Authentication

CovaFlux supports two authentication methods.

### User JWT

Log in with username and password:

```http
POST /auth/login
```

Then send the returned JWT in the `Authorization` header:

```http
Authorization: Bearer <jwt>
```

### System API Token

API tokens are created with `/api-tokens`. Send them with the `Token` auth scheme:

```http
Authorization: Token <api-token>
```

API tokens must include the required scope for each endpoint.

## Roles And Scopes

Admin users can access all scoped endpoints. Non-admin users can access user-facing endpoints through `requireUserOrScope`, subject to ownership checks.

Available API token scopes:

```text
users:read
users:write
nodes:read
nodes:write
groups:read
groups:write
shares:read
shares:write
invites:write
policy:read
policy:write
tokens:write
```

## Common Errors

Validation errors return HTTP `400` with Zod issue details:

```json
{
  "error": "validation_error",
  "issues": []
}
```

A request body that is not valid JSON returns HTTP `400`:

```json
{
  "error": "invalid_json",
  "message": "Request body is not valid JSON."
}
```

Authentication failures return HTTP `401`:

```json
{
  "error": "invalid_credentials"
}
```

Permission failures return HTTP `403`:

```json
{
  "error": "permission_denied"
}
```

Unhandled server errors return HTTP `500`:

```json
{
  "error": "internal_server_error",
  "message": "..."
}
```

## Health

### `GET /health`

Public health check.

Response:

```json
{
  "ok": true
}
```

## Auth

### `POST /auth/login`

Logs in a user and returns a JWT.

Body:

```json
{
  "username": "admin",
  "password": "change-me-password"
}
```

Response:

```json
{
  "token": "<jwt>"
}
```

JWTs expire after `JWT_EXPIRES_IN` (default `12h`). Repeated failures return `429 too_many_attempts` with `Retry-After` (`LOGIN_MAX_FAILURES` per client and username, five times that per client, within `LOGIN_WINDOW_MS`).

### `POST /auth/logout`

Revokes every JWT of the calling user (logout from all sessions).

Auth: required.

Response:

```json
{
  "ok": true
}
```

### `GET /me`

Returns the authenticated actor.

Auth: required.

Response:

```json
{
  "actor": {
    "type": "user",
    "id": "user_id",
    "username": "admin",
    "role": "admin"
  }
}
```

For API tokens, `actor.type` is `api_token`.

### `PATCH /me/password`

Changes the calling user's password and revokes their other sessions.

Auth: logged-in user (not available to API tokens).

Body:

```json
{
  "currentPassword": "current-password",
  "newPassword": "minimum-8-chars"
}
```

Response: `{ "ok": true, "token": "<new JWT>" }`. A wrong `currentPassword` returns `401 invalid_current_password`; after `LOGIN_MAX_FAILURES` wrong attempts for the account within `LOGIN_WINDOW_MS` the endpoint returns `429 too_many_attempts` with `Retry-After`.

## Users

### `GET /users`

Lists users.

Auth: user or `users:read`.

Behavior:

- Admin users receive full user records.
- Non-admin users receive active user IDs and usernames only.

### `POST /users`

Creates a CovaFlux user and creates the matching Headscale user.

Auth: `users:write`.

Body:

```json
{
  "username": "alice",
  "password": "minimum-8-chars",
  "role": "user"
}
```

Rules:

- `username`: 2-64 chars, letters, numbers, `_`, `.`, `-`.
- `password`: minimum 8 chars.
- `role`: `admin` or `user`, defaults to `user`.
- An API token cannot create an `admin` (`403 token_cannot_manage_admins`); that takes a logged-in admin.

Response: created user without password hash.

### `GET /users/:id`

Returns one user.

Auth: `users:read`.

### `PATCH /users/:id`

Updates a user.

Auth: `users:write`.

Body:

```json
{
  "password": "new-password",
  "role": "admin",
  "disabled": false
}
```

All fields are optional.

Rules:

- An API token cannot set `role` to `admin`, and cannot change the password, role or disabled state of an existing admin (`403 token_cannot_manage_admins`). Logged-in admins are not restricted.
- The last enabled admin cannot be demoted or disabled (`409 last_admin`).

### `DELETE /users/:id`

Disables a user by setting `disabledAt`.

Auth: `users:write`. An API token cannot disable an admin (`403 token_cannot_manage_admins`), and the last enabled admin cannot be disabled (`409 last_admin`).

Response:

```json
{
  "ok": true,
  "id": "user_id"
}
```

## Nodes

### `GET /nodes`

Lists nodes. The API first reads live Headscale nodes, upserts them into the local database, and then returns the caller-visible local records enriched with runtime state.

Auth: user or `nodes:read`.

Behavior:

- Admin users receive all non-deleted nodes.
- Non-admin users receive owned non-deleted nodes.
- The response is enriched with live Headscale runtime state: `ipAddresses`, `online`, `expired`, and `expiresAt`.
- Newly discovered Headscale nodes are automatically assigned to the matching CovaFlux user by `headscaleUserName`.
- If the node was created from a non-reusable key issued by CovaFlux, the oldest matching pending pre-auth key record for the same Headscale user is marked used and linked to the node.
- If the synchronized node state changes the generated ACL policy, CovaFlux applies the updated policy to Headscale and records a new policy version.

### `GET /nodes/:id`

Returns one node.

Auth: user or `nodes:read`.

Non-admin users can only read their own nodes.

### `POST /nodes/register-key`

Creates a Headscale pre-auth key for node registration.

Auth: user or `nodes:write`.

Body:

```json
{
  "userId": "target_user_id",
  "nodeName": "optional-node-name",
  "reusable": false,
  "ephemeral": false,
  "expiresInHours": 24
}
```

Rules:

- Non-admin users can only create keys for themselves.
- API token callers must provide `userId`.
- `nodeName`: optional, 1-63 chars, letters, numbers, `_`, `.`, `-`.
- `expiresInHours`: positive integer, max 720.

Response:

```json
{
  "id": "local_preauth_key_id",
  "key": "hskey-auth-...",
  "expiresAt": "2026-05-19T00:00:00.000Z"
}
```

CovaFlux stores a pending registration intent for the key. The full key is returned only in this response; only a hash and short metadata are stored locally. When a matching node appears in Headscale during a later `/nodes`, `/nodes/sync`, `/policy/preview`, or `/policy/apply` request, CovaFlux automatically records the node owner and links the oldest unused non-reusable key record for the same Headscale user to the node.

Example Tailscale command:

```bash
sudo tailscale up --reset --login-server=http://<headscale-host> --auth-key=hskey-auth-...
```

### `POST /nodes/sync`

Manually synchronizes nodes from Headscale into the local database. Normal node listing and policy generation already perform this refresh automatically, so this endpoint is mainly for repair/debug workflows.

Auth: user or `nodes:write`.

Behavior:

- Upserts live Headscale nodes.
- Assigns owner by pending registration intent when available, then by matching Headscale username to CovaFlux `headscaleUserName`.
- Marks local nodes missing from Headscale as deleted with `driftStatus: "deleted"`.
- Applies the generated ACL policy to Headscale only when the synchronized node state changes the policy.
- Admin users and API tokens receive every synchronized node. Non-admin users receive only their own nodes (the same set as `GET /nodes`), and `count` is the number of nodes returned.

Response:

```json
{
  "count": 3,
  "staleDeleted": 0,
  "policyApplied": true,
  "nodes": []
}
```

### `POST /nodes/:id/expire`

Expires a Headscale node.

Auth: user or `nodes:write`.

Permission:

- Admin users can expire any node.
- Non-admin users can expire their own nodes only.

Response:

```json
{
  "ok": true
}
```

### `DELETE /nodes/:id`

Deletes a node from Headscale and marks it deleted locally.

Auth: user or `nodes:write`.

Permission:

- Admin users can delete any node.
- Non-admin users can delete their own nodes only.

Response:

```json
{
  "ok": true
}
```

### `PATCH /nodes/:id/owner`

Assigns the CovaFlux owner of a node. Headscale is the ownership authority and cannot move a node to another user, so `ownerUserId` must be the user whose Headscale account registered the node; any other user returns `409 owner_transfer_unsupported` (delete the node and register it again with a key for the new owner). Node sync always sets the owner from Headscale.

Auth: `nodes:write`.

Permission: admin user only.

Body:

```json
{
  "ownerUserId": "user_id"
}
```

Response: updated node.

## Shares

### `GET /shares`

Lists node shares.

Auth: user or `shares:read`.

Behavior:

- Admin users receive all shares.
- Non-admin users receive shares they created, shares targeting them, and shares targeting groups they belong to.

### `POST /nodes/:id/shares/users`

Shares a node with a user and applies the current Headscale policy.

Auth: user or `shares:write`.

Permission:

- Admin users can share any node.
- Non-admin users can share owned nodes only.

Body:

```json
{
  "targetUserId": "user_id",
  "allowExitNode": false,
  "expiresAt": "2026-05-19T00:00:00.000Z"
}
```

`expiresAt` is optional.

Response: created share.

### `POST /nodes/:id/shares/groups`

Shares a node with a group and applies the current Headscale policy.

Auth: user or `shares:write`.

Permission:

- Admin users can share any node.
- Non-admin users can share owned nodes only.

Body:

```json
{
  "targetGroupId": "group_id",
  "allowExitNode": false,
  "expiresAt": "2026-05-19T00:00:00.000Z"
}
```

`expiresAt` is optional.

Response: created share.

### `DELETE /shares/:id`

Revokes a share and applies the current Headscale policy.

Auth: user or `shares:write`.

Permission:

- Admin users can revoke any share.
- Non-admin users can revoke shares they created or shares for nodes they own.

Response:

```json
{
  "ok": true
}
```

## Groups

### `GET /groups`

Lists groups.

Auth: user or `groups:read`.

Behavior:

- Admin users receive all groups.
- Non-admin users receive groups they own.

### `POST /groups`

Creates a group owned by the authenticated user.

Auth: user or `groups:write`.

Body:

```json
{
  "name": "team-a"
}
```

Response: created group.

### `GET /groups/:id`

Returns one group with members.

Auth: user or `groups:read`.

Non-admin users can only read groups they own.

### `POST /groups/:id/members`

Adds a user to a group and applies the current Headscale policy.

Auth: user or `groups:write`.

Permission:

- Admin users can modify any group.
- Non-admin users can modify owned groups only.

Body:

```json
{
  "userId": "user_id"
}
```

Response: created group member.

### `DELETE /groups/:id/members/:userId`

Removes a user from a group and applies the current Headscale policy.

Auth: user or `groups:write`.

Permission:

- Admin users can modify any group.
- Non-admin users can modify owned groups only.

Response:

```json
{
  "ok": true
}
```

## Invites

### `POST /nodes/:id/invites`

Creates an invite link token for a node.

Auth: user or `invites:write`.

Permission:

- Admin users can create invites for any node.
- Non-admin users can create invites for owned nodes only.

Body:

```json
{
  "allowExitNode": false,
  "expiresInHours": 24,
  "maxUses": 1
}
```

Rules:

- `expiresInHours`: positive integer, max 720.
- `maxUses`: positive integer, max 100.

Response includes the raw invite token once:

```json
{
  "id": "invite_id",
  "token": "cfi_..."
}
```

### `GET /invites/:token`

Reads a public invite by raw token.

Auth: none.

Returns only what the invitee needs: invite `id`, `node` (`id` and display `name`), `createdBy` (`id`, `username`), `allowExitNode` and `expiresAt`.

Returns `404` if the invite is missing, revoked, expired, fully used, or its node was deleted.

### `POST /invites/:token/accept`

Accepts an invite as the authenticated user, creates a node share, increments invite usage, and applies policy.

Auth: user or `shares:write`.

Response: created share.

### `DELETE /invites/:id`

Revokes an invite.

Auth: user or `invites:write`.

Permission:

- Admin users can revoke any invite.
- Non-admin users can revoke invites they created.

Response:

```json
{
  "ok": true
}
```

## Policy

### `GET /policy/preview`

Refreshes live Headscale nodes, then generates the current policy preview without applying it.

Auth: `policy:read`.

The generated policy includes:

- `hosts`: one alias per node, `node-<Headscale node id>`, mapped to its live Tailscale IP. Node names are not unique across users, so they are not used as aliases.
- `groups`: one per active CovaFlux user.
- `acls`: node owner access and active share-based access.

### `POST /policy/apply`

Refreshes live Headscale nodes, generates and applies the current policy to Headscale, then records a policy version.

Auth: `policy:write`.

Response: created `PolicyVersion`.

### `GET /policy/versions`

Lists policy versions, newest first.

Auth: `policy:read`.

### `GET /policy/versions/:id`

Returns one policy version.

Auth: `policy:read`.

### `POST /policy/versions/:id/rollback`

Applies a previous policy version and records a new policy version with `rollbackFromVersionId`.

Auth: `policy:write`.

Response: created rollback `PolicyVersion`.

## API Tokens

### `GET /api-tokens`

Lists API tokens.

Auth: `tokens:write`.

Behavior:

- Admin users receive all tokens.
- Non-admin users receive their own tokens.
- Raw token secrets are never returned after creation.

### `POST /api-tokens`

Creates a system API token.

Auth: `tokens:write`.

Body:

```json
{
  "name": "discord-bot",
  "scopes": ["nodes:read", "nodes:write"],
  "expiresAt": "2026-05-19T00:00:00.000Z"
}
```

`expiresAt` is optional and defaults to 90 days; it must be in the future and at most 365 days away. A token can only create tokens with a subset of its own scopes that expire no later than itself. Tokens stop working once their owner is disabled or no longer an admin.

Response includes the raw token once:

```json
{
  "id": "token_id",
  "name": "discord-bot",
  "token": "cft_..."
}
```

### `DELETE /api-tokens/:id`

Revokes an API token by setting `revokedAt`.

Auth: `tokens:write`.

Permission:

- Admin users can revoke any token.
- API tokens can list and revoke tokens of the same owner.

Response:

```json
{
  "ok": true
}
```

## Audit Logs

### `GET /audit-logs`

Returns the latest 200 audit logs, newest first.

Auth: `policy:read`.

Response: array of audit log records.

`user.created` records the username and role. `user.updated` records which of `role`, `disabled` and `password` changed, with the old and new role and disabled state; a password change is recorded as `passwordChanged: true`, never the password.

## Operational Notes

### Headscale Policy Application

Policy updates do not require restarting Headscale when `policy.mode` is `database`. CovaFlux applies policies through the Headscale REST API.

Requests that change policy inputs apply the new policy before responding. If Headscale rejects or cannot be reached, the change stays saved but the response is `503 policy_apply_failed`, and the background reconciler (and every startup) keeps retrying until Headscale matches.

### Tailscale Client Registration

Use the TLS Headscale login server published by Caddy:

```bash
sudo tailscale up --reset --login-server=https://<HEADSCALE_DOMAIN> --auth-key=hskey-auth-...
```

Do not use the localhost-only development port `12147` as the client login server.

### Node Visibility And ACL Testing

Tailscale ACLs are best validated with TCP/UDP service access tests, not only ICMP ping. ICMP behavior can be less strict as a directional ACL test.
