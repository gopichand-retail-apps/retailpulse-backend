# RetailPulse Backend

![CI](https://github.com/gopichand-retail-apps/retailpulse-backend/actions/workflows/ci.yml/badge.svg)

[Architecture guide](docs/architecture.md) — source map, workflows, contracts, data, security, and checks.

## Repository layout and deployment boundary

This independent repository owns RetailPulse's Node.js ESM API and authoritative SQLite state. The UI is the separate [retailpulse-frontend](https://github.com/gopichand-retail-apps/retailpulse-frontend) repository. Keep the current directory names, Git histories, origins, and independent builds.

The Vercel configuration belongs to the frontend only. This API has no verified Vercel deployment adapter. The local file database is not shared durable storage for stateless function instances. Do not deploy the local simulator as a public API or point it at real records.

Use Node **24.15.0**, npm, and the committed package-lock.json. From the full Retail Apps workspace, `./scripts/Start-Apps.ps1 -App RetailPulse` uses the correct built/native entry after setup. With the required sibling frontend available, install with `npm.cmd ci` and start with `npm.cmd start`; no API build is needed.

Health: http://127.0.0.1:5702/api/v1/health. Direct startup stores data under `data/retailpulse.sqlite`; the workspace launcher can select a separate app-owned path. The [implemented API routes](src/api-routes.mjs) and [canonical architecture](docs/architecture.md) describe the existing routes and trust boundaries. No standalone OpenAPI file is configured. The architecture guide is inside this repository.

The API reads its seed/content contract from the adjacent frontend at `../retailpulse-frontend/public/retailpulse-model.json`. Clone both repositories as siblings before starting it; this existing file dependency is not a network integration. Backend configuration is read from process environment variables; creating a .env file alone does not load it.

Known release gaps: sign-in and location scoping exist (RP-03) but are a local, single-process control; keep the API loopback-only and synthetic. There is no TLS, no external identity provider, no password reset and no multi-process limiter. See [Profiles, sign-in and access (RP-03)](#profiles-sign-in-and-access-rp-03).

## Install profile and reporting source (RP-01)

A fresh install is **empty**: no invented sales, no seeded stock numbers, and `POST /api/v1/sales/ingest` returns `409 SAMPLE_SALES_DISABLED`. Synthetic fixtures are opt-in with `RETAILPULSE_PROFILE=demo`. The store, product and alert-rule catalog is seeded in both profiles.

| `RETAILPULSE_PROFILE` | Fresh database | Existing database |
| --- | --- | --- |
| unset or empty | `empty` | keeps the profile it was created with; a database that already holds sales but predates profiles is treated as `demo` |
| `empty` or `demo` | that profile | must match the stored profile, otherwise startup fails rather than mixing fixtures into an empty install |
| anything else | startup fails | startup fails |

The profile is stored in the existing `app_settings` table; there is no schema change. `GET /api/v1/dashboard` returns a `source` object (`profile`, `connection`, `state`, `cutoffAt`, `coverage`). The state is one of `awaiting_first_sale`, `empty_period`, `current`, `stale` or `missing`. The CSV export starts with the same four source rows, and an awaiting export carries no zero-filled sales rows. The freshness window is `data.source.staleAfterHours` in the content model. No external sales source exists yet, so none can be connected.

Node.js API for the RetailPulse analytics workspace. This repository owns HTTP validation, report calculations, SQLite persistence, alert updates, synthetic sales ingestion, exports, and structured request logging. The React frontend is a separate repository.

## Run and Verify

Requires Node.js 24.15.0 (see `.nvmrc`). From this repository:

```sh
npm ci
npm run dev
```

The API binds to `127.0.0.1:5702`. `GET /api/v1/health` is the readiness endpoint. The frontend on port 5701 calls versioned `/api/v1` routes. `RETAILPULSE_DB_PATH` selects the local SQLite file; by default it is `data/retailpulse.sqlite` under this repository. `RETAILPULSE_PROFILE=demo` starts a fresh database with synthetic fixtures; see below.

```sh
npm run format:check
npm run lint
npm run check
npm test
npm run test:cov
npm audit
```

Backend tests use in-memory SQLite. `npm run test:cov` enforces 90% line,
statement, function, and branch coverage for the HTTP API, route handlers,
content-model validation, query, calculation, seed, and repository modules.
The `main.mjs` process bootstrap is excluded. No GitHub Actions workflow,
SAST, or secret-history scan existed before this upgrade; CI now runs the
formatting, lint, syntax, unit/coverage, and dependency-audit gates.
The API persists only synthetic records and returns filtered CSV reports. Do
not connect real point-of-sale data.

## Profiles, sign-in and access (RP-03)

Every route except `GET /health`, `GET /version` and `POST /session` needs a signed-in profile. A profile is an **owner** (all stores; may change alert thresholds and add sample sales; sees stock) or a **manager** (only the stores they are granted; read-only alerts; no ingest; no stock figures).

| Environment variable | Purpose |
| --- | --- |
| `PORT` | Listen port (default 5702), always bound to `127.0.0.1`. |
| `RETAILPULSE_DB_PATH` | SQLite file (default `data/retailpulse.sqlite`); `:memory:` for tests. |
| `RETAILPULSE_PROFILE` | `empty` (default) or `demo`; see above. |
| `RETAILPULSE_DEMO_PASSPHRASE` | Demo profile only: seeds the three synthetic profiles `owner-demo`, `manager-harbor` and `manager-market-river` with this passphrase (12 to 128 characters). Ignored in the empty profile. A changed value replaces the hash and revokes those sessions. Read from the environment, never logged. |
| `RETAILPULSE_ALLOWED_HOSTS` | Extra `Host` header values accepted besides loopback (`127.0.0.1`, `localhost`, `[::1]`), comma separated. Any other Host gets `421 HOST_NOT_ALLOWED` (RP-R2, DNS-rebinding defence). |
| `RETAILPULSE_E2E_FRONTEND_ORIGIN` | Browser-test origin added to the CORS allowlist. |

**Create a profile on an install that has none** (the passphrase is read from standard input, typed without echo or piped, and is never a command-line argument):

```sh
npm run profile:create -- --id owner-main --name "Main owner" --role owner
npm run profile:create -- --id manager-harbor --name "Harbor manager" --role manager --stores store-harbor
```

With no profile at all, `GET /health` reports `profilesConfigured: false`, `POST /session` answers `503 NO_PROFILES_CONFIGURED`, and the UI shows a "no profiles" screen naming the command. Passphrases are NFKC-normalized and hashed with scrypt (N=2^15, r=8, p=1, 16-byte salt, 32-byte key; about 68 ms per hash or verify on the Node 24.15.0 development machine, measured 2026-12-06). Verification accepts only a bounded cost range, and an unknown profile pays the same hashing cost as a wrong passphrase.

A session is an opaque 32-byte random token (43 characters, base64url). Only its SHA-256 digest is stored. It expires 8 hours after sign-in (absolute) or 30 minutes after its last use (idle). `DELETE /api/v1/session` revokes it. The browser keeps the token in memory only, so a reload signs out. Sign-in is limited to 5 attempts per profile and 30 overall per minute (HTTP 429 with `Retry-After`); the limiter is process-local.

Scoped reads: an ungranted store answers `404`, exactly like a store that does not exist. For a manager, product `stockOnHand` is `null`, `sort=stock` is `400 INVALID_SORT`, and the source cutoff and coverage describe only their stores. Managers get `403 FORBIDDEN` on `PATCH /alerts/:id` and on `POST /sales/ingest`.

Audit: every export, alert change and ingest writes an `activity_events` row with `subject_id`, `scope` (the store IDs the action covered), `reporting_cutoff` and `request_id`. Denials are logged (status and subject) but not stored. Activity events are visible only when their scope is inside the caller's grants; events written before RP-03 have no scope and are owner-only.

## Security and Limitations

The API applies a local origin allowlist and a Host allowlist, validates request parameters, authenticates profiles, and enforces role and location scope on the server. This is a **local, synthetic-data control**: no TLS, no external identity provider, no password reset or rotation, no account lockout beyond the process-local rate limit, no multi-process session sharing, and the SQLite file is not encrypted. Keep it on loopback. Request logs contain safe route, status, timing, request ID and subject ID fields, never payloads, passphrases or tokens. The API makes no outbound network calls.

Canonical architecture, data ownership, workflows, and deployment boundary: [../docs/architecture.md](docs/architecture.md).
