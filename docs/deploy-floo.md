# Deploy on Floo

[Floo](https://getfloo.com) is a platform where an agent builds and runs production web apps, with hosting, Postgres, sign-in, scheduled jobs, file storage, secrets, and logs managed through its MCP server and API. This guide runs the hosted AgentRecall server (the multi-tenant MCP server in [hosted-server.md](hosted-server.md)) on Floo instead of on a self-managed Ubuntu box, so there is no VM, Docker host, or Caddy instance to operate.

Two things about AgentRecall decide the shape of this deployment, and both differ from a typical database-backed app:

- **Storage is files, not Postgres.** The hosted server keeps one folder per user plus its token store under `AR_SERVER_DATA` (`/data` in `Dockerfile.server`). Supabase/pgvector is a local-install mirror only and is switched off inside hosted tenants, so do not provision a Floo Postgres database for this server; there is no `DATABASE_URL` to set. What the server needs from Floo is **persistent storage mounted at `/data`** that survives redeploys and restarts.
- **The bearer token travels in a header**, so the server must only ever be reachable over HTTPS, exactly as in the Compose + Caddy kit. Floo terminates TLS for deployed apps; never expose the container port directly.

## What to deploy

Deploy this repository as a Floo app built from `Dockerfile.server` (not the stdio `Dockerfile`, which is for MCP registries). That image already sets `AR_SERVER_DATA=/data`, `AR_SERVER_HOST=0.0.0.0`, and `PORT=8787`, runs as the unprivileged `node` user, declares `/data` as a volume, and health-checks `GET /healthz`. The server reads `PORT` from the environment, so if Floo assigns a different port, let its value win rather than pinning 8787.

An agent connected to Floo's MCP server (`https://api.getfloo.com/mcp`, Streamable HTTP, OAuth or an `Authorization: Bearer` header with your Floo API key) can create the app, attach the storage and secrets below, and deploy it. See the [Floo MCP guide](https://getfloo.com/docs/guides/mcp).

## Configuration

Set these as Floo environment variables / secrets on the app. Everything else keeps the defaults from `Dockerfile.server`.

| Variable | Value | Notes |
|---|---|---|
| `AR_SERVER_DATA` | `/data` | Must point at the persistent storage mount. Without persistence, every redeploy deletes all users' memory and the token store. |
| `AR_SERVER_QUOTA_MB` | `100` (default) | Per-user storage quota; `0` turns it off. Size the persistent storage for quota x users, plus headroom. |
| `AR_SERVER_RATE_PER_MIN` | `120` (default) | Per-user request limit; `0` turns it off. |
| `AR_TRUST_PROXY` | `1` | Floo is the one proxy hop in front of the app, the same role Caddy plays in the Compose kit. Only set this while the app port is not reachable except through Floo, since the server then trusts `X-Forwarded-For` for per-IP rate limits. |
| `AR_PUBLIC_URL` | `https://<your-app-domain>` | Only for OAuth sign-in (below). Must be the public https origin, no path. |

Optional, only if you turn on OAuth sign-in with GitHub or Google (see [Connect with OAuth](hosted-server.md#connect-with-oauth)): `AR_OAUTH_GITHUB_CLIENT_ID` / `AR_OAUTH_GITHUB_CLIENT_SECRET` and/or `AR_OAUTH_GOOGLE_CLIENT_ID` / `AR_OAUTH_GOOGLE_CLIENT_SECRET`, stored as Floo secrets, plus `AR_OAUTH_SIGNUP` (`invite` by default, or `open`) and `AR_PRIVACY_URL`. The provider callback is `<AR_PUBLIC_URL>/authorize/callback/github` (or `.../google`). A half-configured OAuth setup stops the server from starting, so set the public URL and a full provider pair together, or none of them.

The Telegram error alerts from the Compose kit work unchanged: set `AR_ALERT_TELEGRAM_BOT_TOKEN` (as a secret) and `AR_ALERT_TELEGRAM_CHAT_ID`.

## Issue tokens and connect

Token and identity administration is CLI-only (`agent-recall-server token create --uid alice`, `identity link`, `oauth revoke`; see [Issue tokens](hosted-server.md#issue-tokens)). Run those commands against the deployed app's environment with the same `/data` storage attached, using whatever exec/console access your Floo app provides, or enable OAuth with `AR_OAUTH_SIGNUP=open` if you want users to self-provision a tenant on first sign-in. Do not run the CLI against a separate local `/data` copy: tokens are stored as hashes in `/data/_server/tokens.json`, and only the copy the running server reads takes effect.

Once deployed, clients connect exactly as in [Connect an agent](hosted-server.md#connect-an-agent), with your Floo app domain in place of the example:

```bash
claude mcp add --transport http agent-recall https://<your-app-domain>/mcp --header "Authorization: Bearer ar_…"
```

## Verify and operate

- `GET https://<your-app-domain>/healthz` returns `{ ok, version }`.
- Run the read-only smoke check from this repo: `node deploy/hosted/smoke.mjs --base https://<your-app-domain>`. It expects the security headers and OAuth metadata the server itself serves; a failure on proxy-added headers points at the Floo app's header configuration, not at AgentRecall.
- **Back up the persistent storage.** A user's memory is plain files under `/data/tenants/<uid>/`; that mount is the whole database. Snapshot or copy it on a schedule, and test a restore before inviting users.
- **Redeploys must keep the same `/data` mount.** If a deploy ever starts with an empty `/data`, stop and reattach the original storage before issuing new tokens, or existing users' memory is stranded in the old mount.
- Logs, restarts, and secret rotation are handled from Floo; per-user usage is still `agent-recall-server usage` against the same data directory.

Floo offers a 7-day free trial.
