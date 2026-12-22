# RetailPulse Backend Architecture

Maintained in this independent Git repository at **docs/architecture.md**. Updated **2026-11-09**. The guide covers the implemented stack, interfaces, data model, operational limits, and release requirements.

## Contents

1. [Scope, users, and repository boundary](#1-scope-users-and-repository-boundary)
2. [Context, containers, and trust boundaries](#2-context-containers-and-trust-boundaries)
3. [Source ownership and module map](#3-source-ownership-and-module-map)
4. [Screens, navigation, and lifecycle](#4-screens-navigation-and-lifecycle)
5. [Primary workflows and recovery](#5-primary-workflows-and-recovery)
6. [Domain, persistence, and data ownership](#6-domain-persistence-and-data-ownership)
7. [API and internal contracts](#7-api-and-internal-contracts)
8. [Security, privacy, and egress](#8-security-privacy-and-egress)
9. [Design, accessibility, and platform adapters](#9-design-accessibility-and-platform-adapters)
10. [Build, checks, and deployment](#10-build-checks-and-deployment)
11. [Architecture decisions and tradeoffs](#11-architecture-decisions-and-tradeoffs)
12. [Requirements traceability](#12-requirements-traceability)
13. [Dated verification and limitations](#13-dated-verification-and-limitations)
14. [Extension rules and companion repository](#14-extension-rules-and-companion-repository)

## 1. Scope, users, and repository boundary

Synthetic sales analytics, report filtering, and alerts for retail managers.

Sales/product reports, filters, alerts, synthetic ingestion, and spreadsheet-safe CSV export.

This repository owns the Node.js ESM API and SQLite state. UI rendering belongs to the separate frontend. The service validates and executes the domain operations described below.

There are two independent Git roots for this application, each with its own README and architecture guide. A parent app/workspace folder is a checkout convenience. Use synthetic records; current local services remain on loopback.

The current implementation boundary is defined by the source map and contracts in this guide.

## 2. Context, containers, and trust boundaries

```mermaid
flowchart LR
  U["RetailPulse user"] --> F["React and Vite frontend - port 5701"]
  F -->|"API requests across an untrusted browser boundary"| A["Node.js ESM API - port 5702"]
  A --> D["SQLite - app-owned local persistence"]
  M["Validated public content model"] --> F
```

The API is the data authority, but only the identity/ownership controls actually implemented below can be relied on. CORS is not authentication.

### Component boundaries

1. `retailpulse-frontend/src/main.tsx` mounts the React application.
2. `retailpulse-frontend/src/App.tsx` loads the public model, checks API health, owns filters and navigation, and requests report data.
3. `retailpulse-frontend/src/components/` renders overview, revenue, store, product, alert, and settings views.
4. `retailpulse-frontend/src/lib/api.ts` builds requests, validates API response shapes, and propagates abort signals.
5. `retailpulse-backend/src/api-server.mjs` routes requests through the origin allowlist and validated reporting API.
6. `retailpulse-backend/src/http-utils.mjs` owns request IDs, safe response envelopes, bounded JSON parsing, and CSV escaping.
7. `retailpulse-backend/src/analytics.repository.mjs` coordinates transactional writes and report queries.
8. `retailpulse-backend/src/analytics.query.mjs`, `analytics.metrics.mjs`, and `analytics.seed.mjs` separate parameterized reads, pure calculations, and synthetic seed generation.
9. React updates the active view while retaining the selected reporting filters.

## 3. Source ownership and module map

| Owner/path                                                                                                                 | Responsibility                                                      |
| -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| [src/main.mjs](../src/main.mjs)<br>[src/server.mjs](../src/server.mjs)                                                     | Process bootstrap, HTTP composition, and configuration              |
| [src/api-routes.mjs](../src/api-routes.mjs)                                                                                | HTTP route and request-adapter owners                               |
| [src/analytics.repository.mjs](../src/analytics.repository.mjs)                                                            | Storage/transaction owners; memory where implemented                |
| [src/http-utils.mjs](../src/http-utils.mjs)                                                                                | Safe errors, origin handling, or request correlation as implemented |
| [src/api-routes.mjs](../src/api-routes.mjs)                                                                                | Executable route contract; no standalone OpenAPI file               |
| [.github/workflows](../.github/workflows)                                                                                  | Configured CI; hosted outcomes require separate verification        |
| [src/analytics.repository.test.mjs](../src/analytics.repository.test.mjs)<br>[src/server.test.mjs](../src/server.test.mjs) | Examples of existing colocated tests                                |

RP-03 and RP-R2 added these owners:

| Owner/path | Responsibility |
| --- | --- |
| [src/host-guard.mjs](../src/host-guard.mjs) | `Host` header allowlist (`421 HOST_NOT_ALLOWED`) |
| [src/identity.mjs](../src/identity.mjs) | scrypt passphrase hashing, bounded verification, opaque session tokens and their SHA-256 digests |
| [src/sign-in-limiter.mjs](../src/sign-in-limiter.mjs) | Process-local sign-in rate limit |
| [src/access.repository.mjs](../src/access.repository.mjs) | `profiles`, `profile_store_grants`, `sessions` tables and the audit columns on `activity_events` |
| [src/access.service.mjs](../src/access.service.mjs) | Sign-in, session lookup with idle/absolute expiry, revocation, role capabilities |
| [src/session-routes.mjs](../src/session-routes.mjs) | `POST`/`DELETE /session`, `GET /me` |
| [src/profile-admin.mjs](../src/profile-admin.mjs), [src/profile-cli.mjs](../src/profile-cli.mjs), [src/profile-create.mjs](../src/profile-create.mjs) | Profile validation, demo seeding, and the `profile:create` command |
| [src/analytics.schema.mjs](../src/analytics.schema.mjs), [src/analytics.ingest.mjs](../src/analytics.ingest.mjs), [src/transactions.mjs](../src/transactions.mjs) | Schema creation, sample-sales ingestion and the transaction helper, split out of the repository so it stays under 500 lines |
| [src/testkit.mjs](../src/testkit.mjs) | Test server, clock, temp database and random-passphrase helpers (synthetic only) |

The source map follows the existing framework directories and test placement.

## 4. Screens, navigation, and lifecycle

This repository has no rendered screens. It supports the frontend through the HTTP/domain contracts in sections 5–7. Its lifecycle entry, response/error mapping, session behavior where present, and storage ownership are listed in section 3. Startup health is http://127.0.0.1:5702/api/v1/health; that configured address is not evidence of a running service. Persistent state is owned by this backend; preserve existing database files during changes.

## 5. Primary workflows and recovery

### Primary workflows

1. Open workspace: fetch and validate the public model, check API health, request dashboard data, and show retryable loading/error states.
2. Filter performance: validate reporting period, store, and category on the server; return aggregates or a safe error with request ID.
3. Review revenue: compare the selected reporting period with the prior period and inspect daily trends.
4. Inspect a store: compare locations, open a detail view, and review its trend and category mix.
5. Find a product: search and sort products, then inspect an individual product.
6. Update an alert: validate threshold and enabled state, persist the rule and activity event transactionally, and refresh its status.
7. Add sales records: send an idempotency key, insert configured patterns once in a transaction, and refresh reports; replay does not duplicate rows.
8. Export a report: validate filters, escape CSV cells, and download the scoped report.
9. Change appearance: apply light or dark tokens and save the preference in browser storage.
10. Recover from API/network failure: preserve prior data when available, show a safe error, and retry. A browser-offline event adds a model-backed stale-data notice; an online event refreshes the API snapshot. This is not an offline write queue.

### Use-case authorization, state, and recovery

All current actors are unauthenticated local browser users; the displayed
"Retail analyst" identity is presentation copy, not a credential. Consequently
there is no role-specific permission matrix or store/tenant ownership boundary.

| Use case              | Preconditions and state changes                                                                                                                                                          | Authorization                                                            | Failures and recovery                                                                                                                                 |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Open workspace        | Load and validate the model, read local theme preference, request health and initial report. No business write.                                                                          | No sign-in. API origin allowlist only.                                   | Invalid model shows a visible bootstrap error code. API failures show safe model copy and retry; the prior snapshot is retained when one exists.      |
| Filter reports        | Select a supported range/store/category; API validates identifiers and recalculates aggregates. No write.                                                                                | No role or ownership checks.                                             | Invalid range/category returns a stable 400 code; unknown store returns 404. UI displays mapped copy and keeps filter controls available.             |
| Review revenue        | Read dashboard summary, current/previous comparisons, and daily series. No write.                                                                                                        | No sign-in.                                                              | Safe API error; refresh retries current filters.                                                                                                      |
| Inspect store/product | Select an API-backed result and read its detail endpoint. No write.                                                                                                                      | No resource ownership check; public only within local synthetic service. | Unknown identifiers return 404; safe model copy and back-to-list action.                                                                              |
| Change alert          | Validate a numeric threshold in the UI and again against API bounds; transactionally update the rule and activity event.                                                                 | No authenticated role; any local API caller can edit seeded rules.       | Malformed/out-of-range input returns 400; unknown alert returns 404; safe UI error and retry after correcting input.                                  |
| Add sales records     | Generate an idempotency key and transactionally insert configured synthetic sales patterns, batch record, and activity event. Replay returns the existing result without duplicate rows. | No authenticated role; endpoint is not a real POS integration.           | Missing/invalid key returns 400; oversized or malformed payloads are bounded/normalized; transaction failure rolls back. Retry with same key is safe. |
| Export CSV            | Recompute filtered store/product report and encode escaped CSV. No write.                                                                                                                | No role or tenant ownership checks.                                      | API/network failure produces safe copy; retry export with current filters.                                                                            |
| Change appearance     | Apply light/dark tokens and persist in browser `localStorage`; no API/database write.                                                                                                    | Local browser preference only.                                           | Invalid stored mode uses model default. Browser storage exceptions are not currently given a dedicated recovery screen.                               |
| Recover connectivity  | Keep current report visible, expose offline/stale status, and request a new snapshot when connectivity returns or the user retries.                                                      | No sign-in.                                                              | Network failures never surface raw server details. There is no queued offline mutation or conflict reconciliation.                                    |

The detailed sequence diagrams below describe each workflow. Operational logs record request ID, trace ID, route template, status, duration, outcome, and safe error code; raw request/response bodies are not logged.

### Workflow sequence diagrams

#### 1. Open the workspace

```mermaid
flowchart TD
    A[Open RetailPulse] --> B[React mounts]
    B --> C[Fetch public content model]
    C --> D{Model valid?}
    D -->|No| E[Show bootstrap failure state]
    D -->|Yes| F[Read theme preference]
    F --> G[GET API health]
    G --> H{API available?}
    H -->|No| I[Show retryable workspace error]
    H -->|Yes| J[GET dashboard, stores, alerts, activity]
    J --> K[API reads SQLite and aggregates]
    K --> L[Render overview and connection status]
```

#### 2. Filter performance

```mermaid
flowchart TD
    A[Choose period, store, or category] --> B[React builds validated query]
    B --> C[GET dashboard and related report endpoints]
    C --> D[API validates range and filter identifiers]
    D --> E{Filters valid?}
    E -->|No| F[Return safe error with request ID]
    E -->|Yes| G[Repository selects matching sales facts]
    G --> H[Calculate metrics and comparison period]
    H --> I[Return JSON aggregates]
    I --> J[Update charts, tables, and report scope]
```

#### 3. Review revenue

```mermaid
flowchart TD
    A[Select Revenue navigation item] --> B[React requests dashboard for active filters]
    B --> C[API validates query]
    C --> D[Repository calculates daily and period totals]
    D --> E[Return current and previous-period series]
    E --> F[Render trend, margin, leading store, and category]
    F --> G[Change a filter or select another view]
```

#### 4. Compare and inspect a store

```mermaid
flowchart TD
    A[Select Stores] --> B[GET store performance]
    B --> C[Render comparison table]
    C --> D[Select a store row]
    D --> E["GET stores/{storeId} with active filters"]
    E --> F[API validates the store identifier]
    F --> G[Repository returns metrics, series, and categories]
    G --> H[Render store detail]
    H --> I[Return to store comparison]
```

#### 5. Search and inspect a product

```mermaid
flowchart TD
    A[Select Products] --> B[Enter product name or SKU]
    B --> C[GET products with search, sort, and active filters]
    C --> D[API validates sort and category]
    D --> E[Repository filters and orders product results]
    E --> F[Render product table]
    F --> G[Select a product row]
    G --> H["GET products/{productId}"]
    H --> I[Render product sales, margin, and stock snapshot]
    I --> J[Return to search results]
```

#### 6. Update an alert

```mermaid
flowchart TD
    A[Open Alerts] --> B[Load saved alert rules]
    B --> C[Edit threshold or enabled state]
    C --> D{Threshold is numeric and in range?}
    D -->|No| E[Keep save action unavailable]
    D -->|Yes| F[Browser preflight for PATCH]
    F --> G["PATCH alerts/{alertId}"]
    G --> H[API validates body and alert identifier]
    H --> I[Update alert_rules in SQLite]
    I --> J[Return refreshed alert value and status]
    J --> K[Show saved status and refresh activity]
```

#### 7. Add sales records

```mermaid
flowchart TD
    A[Select Add latest sales] --> B[Reuse the pending intent key or create one]
    B --> C[Browser preflight for POST]
    C --> D[POST sales/ingest with Idempotency-Key and a new X-Request-ID]
    D --> E[API validates idempotency key]
    E --> P{Demo profile?}
    P -->|No| R[409 SAMPLE_SALES_DISABLED; client discards the key]
    P -->|Yes| F{Key already processed?}
    F -->|Yes| G[Return prior batch result]
    F -->|No| H[Insert configured sales patterns in a transaction]
    H --> I[Persist batch key and activity event]
    I --> J[Return batch result]
    G --> K[Refresh current reports]
    J --> K
```

#### 8. Export a report

```mermaid
flowchart TD
    A[Select Export report] --> B[GET report export with active filters]
    B --> C[API validates filter values]
    C --> D[Repository calculates the source summary, store and product results]
    D --> S{Awaiting first sale?}
    S -->|Yes| T[Source rows only]
    S -->|No| U[Source rows, then store and product rows]
    T --> E[Escape CSV cells and construct report]
    U --> E
    E --> F[Return CSV attachment]
    F --> G[Browser downloads configured filename]
    G --> H[Announce export result]
```

#### 9. Change appearance

```mermaid
flowchart TD
    A[Open Settings or theme control] --> B[Choose Light mode or Dark mode]
    B --> C[Update application theme tokens]
    C --> D[Persist preference under the model storage key]
    D --> E[Apply mode across navigation, charts, forms, and tables]
    E --> F[Reload workspace]
    F --> G[Restore saved appearance]
```

#### 10. Recover from an API error

```mermaid
flowchart TD
    A[Network offline or API request fails] --> B[Capture safe error and request ID]
    B --> C{Existing report available?}
    C -->|Yes| D[Keep previous report visible and announce stale/error state]
    C -->|No| E[Show error state and retry action]
    D --> F[Connectivity returns or user retries]
    E --> F
    F --> G[Issue a new request with active filters]
    G --> H{Request succeeds?}
    H -->|No| I[Keep error state available]
    H -->|Yes| J[Replace report and update connection status]
```

## 6. Domain, persistence, and data ownership

The API owns the current persistence boundary. Keep database engines, schema/migration order, exact-money rules where applicable, and transaction invariants consistent with executable source.

### Data ownership

```mermaid
erDiagram
    STORES ||--o{ SALES_FACTS : records
    PRODUCTS ||--o{ SALES_FACTS : contains
    STORES {
        string id PK
        string name
        string city
        string region
        string format
    }
    PRODUCTS {
        string id PK
        string sku UK
        string category
        integer unit_price_cents
        integer unit_cost_cents
        integer stock_on_hand
    }
    SALES_FACTS {
        string id PK
        string receipt_id
        string store_id FK
        string product_id FK
        datetime happened_at
        integer quantity
        integer unit_price_cents
        string channel
    }
    ALERT_RULES {
        string id PK
        string metric_key
        string operator
        decimal threshold
        boolean enabled
    }
    INGESTION_BATCHES {
        string idempotency_key PK
        integer batch_number
        datetime imported_at
        integer records_added
    }
    ACTIVITY_EVENTS {
        string id PK
        string event_name
        datetime occurred_at
    }
    APP_SETTINGS {
        string key PK
        string value
    }
```

### Install profile and reporting source (RP-01)

`app_settings` holds `profile` (`empty` or `demo`) next to `seed_version`. [analytics.source.mjs](../src/analytics.source.mjs) resolves it when the repository opens:

- A stored profile always wins.
- A database with sales but no stored profile predates profiles and is treated as `demo`.
- A fresh database takes `RETAILPULSE_PROFILE`, or `empty` when it is unset.
- A request that conflicts with the stored profile fails before anything is seeded, and the database handle is closed.

Only `demo` seeds fixture sales and stock snapshots. `empty` seeds the catalog with `stock_on_hand = 0`, which the UI shows as unavailable.

The reporting source summary is derived per request; nothing is stored for it. `connection` follows the profile (`fixture` for demo, `none` for empty), and no external producer exists yet. [getSourceActivity](../src/analytics.query.mjs) supplies four values:

| Value | Meaning |
| --- | --- |
| total committed sales | count of all sale facts |
| cutoff | latest sale at or before now |
| scope sales | sales in the selected period and filters |
| coverage | days in the period that have any sale, regardless of store or category |

[deriveSourceState](../src/analytics.source.mjs) applies these rules in order:

1. No sale at all gives `awaiting_first_sale`, whether or not a source is connected.
2. Sales without a connected source give `missing`.
3. A cutoff strictly older than `data.source.staleAfterHours` gives `stale`.
4. No sales in scope gives `empty_period`, where zero is accurate.
5. Otherwise the state is `current`.

Alerts never trigger while the state is `awaiting_first_sale`. Trading dates are UTC days, as in the rest of the API.

The API owns `stores`, `products`, `sales_facts`, `alert_rules`, `ingestion_batches`, `activity_events`, and `app_settings`. Sales amounts are stored as integer cents. Ingestion uses idempotency keys; alert changes and batch records are persisted transactionally. Seed records and labels come from `retailpulse-model.json`, whose strict envelope contains `version`, `appId`, `locale`, `messages`, and `data`. Backend unit tests use in-memory SQLite; the running service uses its configured local SQLite file.

## 7. API and internal contracts

The repository contract is [src/api-routes.mjs](../src/api-routes.mjs). There is no standalone OpenAPI file in this baseline; executable route definitions and validation schemas define the API.

### API contract

All business routes are under `/api/v1`; the API returns request IDs and stable error codes.

| Route | Access | Purpose |
| --- | --- | --- |
| `GET /health`, `GET /version` | public | Readiness (`profilesConfigured`) and version |
| `POST /session` | public, rate limited | Sign in with `{ profileId, passphrase }`; returns `{ accessToken, expiresAt, idleExpiresAt, subject }` |
| `GET /me`, `DELETE /session` | session | The signed-in subject and its capabilities; revoke the session (`204`) |
| `GET /dashboard`, `GET /stores`, `GET /stores/:storeId` | session, scoped | Reporting aggregates for the caller's stores |
| `GET /products`, `GET /products/:productId` | session, scoped | Product performance; stock is `null` for managers |
| `GET /alerts` | session | Read thresholds |
| `PATCH /alerts/:alertId` | owner | Update a local threshold |
| `GET /activity`, `GET /reports/export` | session, scoped | Activity (scope inside the caller's grants) and filtered CSV |
| `POST /sales/ingest` | owner | Idempotent insertion of configured sales patterns (demo profile only) |

Authentication: `Authorization: Bearer <accessToken>`. Error codes added by RP-03: `AUTH_REQUIRED` (401), `SESSION_EXPIRED` (401: expired, idle or revoked), `SIGN_IN_FAILED` (401), `SIGN_IN_THROTTLED` (429 with `Retry-After`), `NO_PROFILES_CONFIGURED` (503), `INVALID_SIGN_IN` (400), `FORBIDDEN` (403). RP-R2 adds `HOST_NOT_ALLOWED` (421). A route is checked in the order authentication, role, filter scope, handler, and an unknown path is `404`.

Additive changes for RP-01 (2026-11-26):

- **Dashboard:** `GET /dashboard` adds `source: { profile, connection, state, cutoffAt, coverage: { daysWithSales, daysInPeriod } }`. Existing fields are unchanged.
- **Export:** `GET /reports/export` adds four `Source` rows after the header: reporting state, source status, reporting cutoff, and coverage. An `awaiting_first_sale` export has no store or product rows.
- **Ingest:** `POST /sales/ingest` returns `409 SAMPLE_SALES_DISABLED` outside the demo profile. That check runs after idempotency-key validation, which still returns 400.
- **Request IDs:** a client `X-Request-ID` matching `^[A-Za-z0-9._:-]{8,128}$` is used as the request ID, echoed in the response and logged. Anything else is replaced with a UUID. CORS allows the header.

The API binds to loopback addresses for local use. Identity and authorization are local and synthetic (section 8); do not expose it externally.

## 8. Security, privacy, and egress

Current release limitation: sign-in, roles and location scope are enforced on the server (RP-03, 2026-12-06), but only as a **local, synthetic-data control**: loopback only, no TLS, no external identity provider, no password reset, a process-local rate limit, and an unencrypted SQLite file. Do not connect real retailer or customer records.

### Identity and authorization

Profiles are created by `npm run profile:create` (passphrase from standard input) or, in the demo profile only, seeded from `RETAILPULSE_DEMO_PASSPHRASE`. Roles are `owner` and `manager`. A manager has explicit store grants (`profile_store_grants`); an owner is unrestricted. Role and grants are read on every request, so a change or revocation takes effect immediately.

**Role / resource / action matrix**

| Resource and action | Anonymous | Manager | Owner |
| --- | --- | --- | --- |
| `GET /health`, `GET /version` | allowed | allowed | allowed |
| `POST /session` (sign in) | allowed, rate limited | allowed | allowed |
| `GET /me`, `DELETE /session` | 401 `AUTH_REQUIRED` | own session | own session |
| Dashboard, stores, products, export | 401 | granted stores only | all stores |
| A store or product outside the grants | 401 | 404, same as nonexistent | n/a |
| Product `stockOnHand` and `sort=stock` | 401 | `null`; `400 INVALID_SORT` | visible |
| `GET /alerts` | 401 | read | read |
| `PATCH /alerts/:id` | 401 | 403 `FORBIDDEN` | allowed, audited |
| `POST /sales/ingest` | 401 | 403 `FORBIDDEN` | allowed (demo profile), audited |
| `GET /activity` | 401 | events whose scope is inside the grants | all events, including pre-RP-03 events |
| A manager with no grants on a filtered route | n/a | 403 | n/a |

**Session flow**

```mermaid
sequenceDiagram
    participant B as Browser (token in memory only)
    participant A as API
    participant D as SQLite
    B->>A: POST /session {profileId, passphrase}
    A->>A: limiter admit (5 per profile, 30 overall, per minute)
    A->>D: read profile (unknown profiles hash a decoy)
    A->>A: scrypt verify (N=2^15, r=8, p=1)
    A->>D: insert session: SHA-256(token), expires +8 h, idle +30 min
    A-->>B: 201 token (shown once), subject
    B->>A: GET /dashboard, Authorization: Bearer token
    A->>D: look up digest; reject if revoked, past 8 h, or idle over 30 min
    A->>D: extend idle expiry (never past the 8 h limit)
    A-->>B: 200 scoped data
    B->>A: DELETE /session
    A->>D: set revoked_at
    A-->>B: 204, browser forgets the token
    Note over B,A: Any 401 SESSION_EXPIRED returns the browser to sign-in; filters are kept for the same person
```

Expiry is 8 hours absolute and 30 minutes idle; each authenticated request extends the idle window, never beyond the absolute limit. A revoked session answers `SESSION_EXPIRED`. Expired sessions are retained for a day, then removed. The token is 32 random bytes (base64url); only its SHA-256 digest is stored, so the database cannot replay a session. Changing a demo profile's passphrase revokes that profile's sessions.

**Passphrase hashing.** scrypt via `node:crypto`: N=2^15, r=8, p=1, 16-byte salt, 32-byte key, stored as `scrypt$N$r$p$salt$hash`. Measured 2026-12-06 on Node 24.15.0 (Windows, 16 logical CPUs, shared load, 12 runs): hash median 68 ms (65 to 78), verify median 68 ms (67 to 75). Verification accepts only a bounded cost (N 2^14 to 2^17, r at most 16, p at most 4) so a tampered record cannot demand unbounded memory. Passphrases are NFKC-normalized, 12 to 128 characters when created.

**Audit.** Every export, alert change and ingest writes one `activity_events` row:

| Field | Meaning |
| --- | --- |
| `event_name` | `report.exported`, `alert.updated` or `sales.ingested` |
| `subject_id` | The profile that acted |
| `scope` | JSON array of the store IDs the action covered |
| `reporting_cutoff` | The latest committed sale inside that scope when the action happened (an export records the cutoff it printed) |
| `request_id` | The request ID echoed to the client and in the log |

An ingest replayed with the same idempotency key writes no second row. Denials (401, 403) are written to the structured log with the status and subject, not to the table. The columns are added to an existing database by a guarded `ALTER TABLE`; rows from before RP-03 have no scope and are owner-only.

CORS and the Host allowlist reduce accidental exposure; they are not authorization. The Host allowlist (loopback plus `RETAILPULSE_ALLOWED_HOSTS`) refuses a foreign `Host` with `421 HOST_NOT_ALLOWED`, which blocks DNS-rebinding from a browser tab to the loopback API.

### Integration inventory and egress

| Destination | Status | Data boundary |
| --- | --- | --- |
| Point-of-sale provider | Absent | Ingestion inserts configured synthetic sales patterns only |
| Identity provider | Absent | Profiles and sessions live in the local SQLite file |
| Carrier, payments, or financial provider | Absent | No external financial or fulfillment action is performed |
| PortfolioOps collector | Not configured | API logs are written as structured JSON to local stdout |
| Any outbound HTTP, DNS or SMTP call | None | The API opens no outbound connection; tests make none |
| Inbound | `127.0.0.1` only | Origin allowlist, Host allowlist, bearer token |

Keep private credentials out of public models, browser bundles, logs, URLs, and source archives. Logs carry route, status, timing, request ID and subject ID, never payloads, passphrases or tokens. Backups, retention, deletion, and real-user ownership need explicit product and operations decisions before any external exposure.

## 9. Design, accessibility, and platform adapters

There is no visual rendering or native package in this API repository. Preserve safe errors and stable contracts so the frontend can present accessible recovery states. Hardware scanning, banking/payment rails, shipping providers, and native integrations remain limited to what the current source actually implements; simulator behavior is not device/provider integration.

## 10. Build, checks, and deployment

Configured npm scripts, from this repository with Node **24.15.0**; use `npm.cmd` in PowerShell:

| Command                    | Actual manifest definition                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm.cmd run dev`          | `node --watch src/main.mjs`                                                                                                                                                                                                                                                                                                                                                                              |
| `npm.cmd run start`        | `node src/main.mjs`                                                                                                                                                                                                                                                                                                                                                                                      |
| `npm.cmd run test`         | `node --test`                                                                                                                                                                                                                                                                                                                                                                                            |
| `npm.cmd run test:cov`     | `c8 --all --include=src/api-server.mjs --include=src/api-routes.mjs --include=src/http-utils.mjs --include=src/model.mjs --include=src/analytics.repository.mjs --include=src/analytics.metrics.mjs --include=src/analytics.query.mjs --include=src/analytics.seed.mjs --include=src/analytics.source.mjs --exclude=src/**/*.test.mjs --reporter=text --check-coverage --lines=90 --statements=90 --functions=90 --branches=90 node --test` |
| `npm.cmd run lint`         | `eslint . --max-warnings=0`                                                                                                                                                                                                                                                                                                                                                                              |
| `npm.cmd run format:check` | `prettier --check "src/**/*.mjs" ".github/workflows/*.yml" "package.json"`                                                                                                                                                                                                                                                                                                                               |
| `npm.cmd run check`        | `node --check src/main.mjs && node --check src/server.mjs && node --check src/api-server.mjs && node --check src/api-routes.mjs && node --check src/http-utils.mjs && node --check src/model.mjs && node --check src/analytics.repository.mjs && node --check src/analytics.metrics.mjs && node --check src/analytics.query.mjs && node --check src/analytics.seed.mjs && node --check src/analytics.source.mjs`                                  |

Also `npm.cmd run profile:create -- --id <id> --name <name> --role owner|manager [--stores a,b]` (passphrase on standard input). Install with `npm.cmd ci` and retain [package-lock.json](../package-lock.json). Registry access is required for a clean dependency installation. These commands describe the configured checks; execution results are listed in section 13.

The API remains loopback-only. Direct-start storage is `data/retailpulse.sqlite` relative to this repository. The adjacent `../retailpulse-frontend/public/retailpulse-model.json` file is a required seed/content input; process environment variables are read, and a .env file is not loaded automatically.

CI configuration is listed in section 3. Run the configured checks before merging or releasing. Deployment requires separate verification of the selected hosting environment.

## 11. Architecture decisions and tradeoffs

### Implemented design patterns and invariants

- **Modular monolith:** one loopback Node process owns the versioned API; there
  are no separately deployed domain services.
- **Repository boundary:** `analytics.repository.mjs` owns SQLite schema setup,
  parameterized queries, aggregate reads, and writes. HTTP route handlers call
  this repository directly; a separate application-service layer is not
  currently implemented.
- **Pure reporting calculations:** UTC date ranges, grouping, revenue/margin
  calculations, and alert comparisons live in `analytics.metrics.mjs`.
- **Atomic writes:** alert changes and their activity event share a SQLite
  transaction. Ingestion atomically writes generated sales rows, its
  idempotency record, and activity event. A failed batch rolls back and can be
  retried with the same key.
- **Server-side input validation:** report filters, alert bodies, idempotency
  keys, bounded JSON payloads, and the strict content-model envelope are
  validated before use. SQLite reads use bound parameters.
- **Safe output:** CSV text cells that can trigger spreadsheet formulas are
  prefixed before quoting; numeric report cells are not altered.
- **No invented figures (RP-01):** a database keeps the profile it was created
  with; fixtures are never mixed into an empty install. Awaiting-first-sale,
  an accurate zero, stale and missing are distinct states on screen and in the
  export.
- **Abortable browser reads:** route/filter changes cancel stale API reads;
  product search is debounced before network requests. There is no shared
  client cache or read-request deduplication layer.
- **API response isolation:** UI error mapping uses stable API codes and
  model-backed copy; raw backend error messages are not rendered.

There is no event bus, transactional outbox, background worker, Redis cache, or
database migration framework. SQLite tables are initialized by repository
startup code. These patterns are not claimed as present.

The two Git repositories remain separate. Each owns one maintained README and this repository-local architecture guide. Shared application behavior may be described here for contract context, but implementation changes belong to the owning source module.

## 12. Requirements traceability

| Capability                       | Acceptance                                                        | Owner/path                               | Current status                                                | Evidence                               | Risk                                                                                                                                                                                 |
| -------------------------------- | ----------------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Repository-local architecture    | Guide available in this checkout and linked from README           | docs/architecture.md; README.md          | Documented and validated                                      | File, link, and diagram checks         | Keep documentation consistent with source changes                                                                                                                                    |
| API composition and domain state | Preserve existing workflows and failure states                    | src/analytics.metrics.mjs and source map | Implemented; application verification limits are listed below | Current source and existing app design | Sign-in and scope are local and synthetic (section 8); keep the API loopback-only. |
| Public deployment                | Verified identity, data durability, recovery, and hosted behavior | Existing deployment/API boundaries       | Needs separate hardening/verification                         | No new hosted evidence                 | Local checks do not establish production readiness                                                                                                                                   |
| RP-01 source-aware states        | Awaiting first sale, accurate zero, stale/missing cutoff and coverage on screen and in the export; empty install invents nothing | src/analytics.source.mjs, analytics.query.mjs, http-utils.mjs | Implemented on `feature/rp-01-source-state-and-resize`; external sources stay disabled | analytics.source/repository/server tests | No real producer yet (RP-02); trading dates are UTC days |
| RP-03 sign-in and roles | A profile signs in; sessions expire at 8 h absolute and 30 min idle and can be revoked; the token is never stored | src/identity.mjs, access.service.mjs, access.repository.mjs, session-routes.mjs | Implemented on `feature/rp-03-location-scope` | identity, access, sign-in-limiter, server tests | Local control only: no TLS, no IdP, process-local limiter |
| RP-03 location scope | A manager sees only granted locations, including CSV, activity and drilldowns; ungranted stores are 404; stock is hidden | src/analytics.query.mjs, api-routes.mjs, analytics.repository.mjs | Implemented | scope and scope-guard tests, server tests | A missing scope fails closed (throws), but new read paths must pass `filters.access` |
| RP-03 owner-only actions and audit | Managers get 403 on alert change and ingest; every export, alert change and ingest is audited with subject, scope, cutoff and request ID | api-routes.mjs, analytics.repository.mjs | Implemented | server and repository tests | Denials are logged, not stored |
| RP-03 profile administration | `profile:create` takes the passphrase from stdin; the demo profile seeds only when `RETAILPULSE_DEMO_PASSPHRASE` is set | profile-admin.mjs, profile-cli.mjs | Implemented | profile-cli tests | No reset or rotation command beyond re-running with a new demo passphrase |
| RP-R2 host allowlist | A foreign `Host` gets 421 before any route runs | src/host-guard.mjs | Implemented | host-guard and server tests | Allow extra hosts only through `RETAILPULSE_ALLOWED_HOSTS` |
| RP-R6 file size | Repository and shell files under 500 lines | analytics.repository.mjs 387 lines | Met | `wc -l` at 2026-12-06 | `server.test.mjs` is 536 lines: one colocated test file for the whole HTTP surface, split when it next grows |

## 13. Dated verification and limitations

Last documentation review: **2026-11-09**. The checks below distinguish documentation validation from application and deployment testing.

- Repository-local guide, README link, source-path references, section/contents anchors, and Mermaid syntax: passed documentation validation.
- New application tests/builds, coverage, dependency audits, browser/device accessibility/performance, hosted CI, and Vercel deployment: **not rerun for the documentation updates**.
- Frontend production builds passed on 2026-11-09 with Node 24.15.0. Build success does not establish that all application quality gates pass.
- Outstanding baseline limit (superseded 2026-12-06): the baseline had no authentication; RP-03 adds local sign-in, roles and location scope (section 8). The API stays loopback-only.

**2026-11-26, branch `feature/rp-01-source-state-and-resize` (RP-01), Node 24.15.0, Windows.** These ran on a shared machine at 57–100% CPU from other workloads.

| Check | Command | Result |
| --- | --- | --- |
| Lint | `npm.cmd run lint` | passed |
| Syntax | `npm.cmd run check` | passed |
| Tests and coverage | `npm.cmd run test:cov` | 56/56; 100% statements, lines and functions, 97.74% branches; `analytics.source.mjs` at 100% on all four |
| Dependency audit | `npm.cmd audit` | 0 vulnerabilities |
| Format | portable Prettier check | failed, only on the recorded `src/app-version.mjs` |

One earlier `node --test` run reported 33 tests and 1 failure, a whole file ending early. It did not recur in the 16 runs that followed, and its cause is unknown. Frontend browser checks against this API are recorded in the frontend guide.

**2026-12-06, branch `feature/rp-03-location-scope` (RP-R1, RP-R2, RP-03, RP-R5, RP-R6), Node 24.15.0, Windows, shared machine.**

| Check | Command | Result |
| --- | --- | --- |
| Syntax | `npm.cmd run check` | exit 0 |
| Lint | `npm.cmd run lint` | exit 0 |
| Format | `npm.cmd run format:check` | exit 0 (the earlier `src/app-version.mjs` failure no longer reproduces) |
| Tests | `npm.cmd test` | 126 tests, 126 pass, 0 fail, 0 skipped |
| Coverage | `npm.cmd run test:cov` | exit 0; statements 99.95%, branches 97.84%, functions 99.47%, lines 99.95% (gate 90%) |

Not run for this round: `npm audit` (registry access), hosted CI, any deployment. The API was exercised in a browser only through the frontend's Playwright suites (see the frontend guide).

The baseline results below record earlier validation. Re-run the listed commands against the current revision before release.

Previously recorded application verification:

### Verification and known gaps

The frontend is built as a separate repository from the Node API. API-mode
browser tests use an isolated in-memory SQLite service on ports 5703/5704; the
unselected mock/live endpoint is made unavailable by the E2E runner.

| Scope                      | Command                               | Verified result                                                                               |
| -------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------- |
| Backend syntax             | `npm run check`                       | Pass                                                                                          |
| Backend tests and coverage | `npm run test:cov`                    | 26 tests; 100% statements, lines, and functions; 97.4% branches                               |
| Backend dependency audit   | `npm audit`                           | 0 vulnerabilities                                                                             |
| Frontend lint/build        | `npm run lint && npm run build`       | Pass                                                                                          |
| Frontend unit coverage     | `npm run test:cov`                    | 26 tests; 98.67% statements, 90.23% branches, 98.89% functions, 99.30% lines                  |
| Mock API selection         | `VITE_IS_MOCK=true npm run test:e2e`  | 15/15 passed against the isolated local API                                                   |
| Live API selection         | `VITE_IS_MOCK=false npm run test:e2e` | 15/15 passed against the isolated local API; this verifies routing, not a production database |
| Frontend dependency audit  | `npm audit`                           | 0 vulnerabilities                                                                             |

The API has no OpenAPI document, identity/role/tenant authorization, migrations,
production database, or external POS integration. SAST/secret scanning,
Core Web Vitals, slow-device/network budgets, CDN caching/compression,
PostgreSQL backup/restore, and hosted IT/QA-to-production isolation have not
been verified or configured. Keep those as explicit release blockers for any
external deployment, not as claims of completed work.

## 14. Extension rules and companion repository

Start with [README.md](../README.md) and this guide. The companion repository is [retailpulse-frontend](https://github.com/gopichand-retail-apps/retailpulse-frontend); clone the pair as siblings when using the existing local integration/model contract. This guide is inside the current repository and does not depend on a parent-folder architecture file to exist.

Update this guide when owned source, routes, persistence, identity, UI states, egress, or deployment behavior changes. Coordinate public contract changes with the companion repository and tests. Preserve existing data, run isolated checks with synthetic records, record failures, and review release and infrastructure changes before publication.
