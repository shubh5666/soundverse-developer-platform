# Soundverse Developer Platform

Soundverse Developer Platform is an asynchronous API for AI music generation. A
developer creates an account, creates a scoped API key, submits a generation request,
and polls a durable job until signed audio is available. The repository also contains
a small dashboard for account, key, usage, webhook, and team management.

The mock-provider path is fully testable locally. An ElevenLabs adapter is available
for live keys, but a successful paid-provider generation has not been verified.

## Core features

- Email verification, login, HTTP-only dashboard sessions, and two team roles.
- Test and live API keys with scopes, one-time secret display, rotation, and revocation.
- Asynchronous generation jobs with polling, listing, pagination, cancellation, worker
  leases, heartbeats, retries, and recovery after an expired lease.
- Sandbox, Starter, and Growth plans with license entitlements, monthly credits,
  hourly/daily request limits, parallel-generation limits, and Growth overage.
- Transactional credit reservations and an append-only usage ledger. Test-key jobs do
  not consume monthly credits.
- Account-scoped idempotency: the same key and body reuse one job; a changed body
  returns a conflict.
- Signed, expiring audio URLs backed by local storage or an S3-compatible service.
- Persisted, signed webhook deliveries with retries, replay checks, and SSRF filtering.
- React/Vite dashboard views for usage, generations, API keys, webhooks, and teams.

## How it works

```mermaid
flowchart LR
  D[Dashboard<br/>cookie session] --> A[Express API]
  C[Developer client<br/>Bearer API key] --> A
  A -->|transactional create| P[(PostgreSQL)]
  P -->|queued job| W[Worker]
  W --> M{Provider}
  M -->|test key| Mock[Deterministic mock]
  M -->|live key| Eleven[ElevenLabs adapter]
  W --> S[(Local or S3 audio)]
  A -->|signed audio URL| S
  W --> H[Persisted webhook delivery]
```

The API authenticates the key before a create request enters the generation service.
The service locks the account and usage period, checks plan limits, records
idempotency, reserves capacity/credits, and inserts a queued job in one PostgreSQL
transaction. The worker claims jobs with a lease, calls the selected provider, stores
the result under a lease-specific object key, and settles or releases the reservation.
Stale workers cannot overwrite a recovered worker's result.

## Technology stack

| Area | Technologies |
|---|---|
| Frontend | React 18, TypeScript, Vite, responsive CSS |
| Backend | Node.js 22+, TypeScript, Express 5, Zod, JWT, bcryptjs, Helmet |
| Database | PostgreSQL 16, migrations, parameterized SQL, row-locking transactions |
| Storage | Local filesystem or S3-compatible storage via AWS SDK |
| Infrastructure | Docker Compose, LocalStack S3 for local development |
| Testing | Jest, Supertest, PostgreSQL-backed integration tests, security tests |

Raw SQL is intentional. The concurrency-sensitive behavior uses PostgreSQL row locks,
`SKIP LOCKED`, unique constraints, conditional updates, and append-only triggers.

## Project structure

```text
backend/
  src/routes/          Dashboard, auth, and public v1 routes
  src/services/        Accounts, keys, generations, metering, teams, webhooks
  src/providers/       Mock and ElevenLabs provider adapters
  src/storage/         Local/S3 audio storage and signed URLs
  src/webhooks/        Signing and SSRF validation
  src/db/migrations/   PostgreSQL schema and plan data
  src/tests/           Acceptance integration tests
frontend/src/          Dashboard application and components
openapi.yaml            Public API contract
docker-compose.yml      PostgreSQL, LocalStack, API, worker, and dashboard
```

## Getting started

### Prerequisites

- Docker Desktop with Compose v2 for the complete local stack.
- Node.js 22 or newer for running commands outside Docker.

### Docker Compose

The Compose file supplies development database, LocalStack, storage, and server
settings. Start the complete stack with:

```sh
docker compose up --build
```

Compose runs migrations and verifies the seeded Sandbox, Starter, and Growth plans
before starting the API and worker. The services are available at:

- API: `http://localhost:3000`
- Dashboard: `http://localhost:5173`
- Swagger UI: `http://localhost:3000/docs`
- OpenAPI document: `http://localhost:3000/openapi.yaml`

Stop the stack with `docker compose down`. Add `-v` only when you intentionally want
to remove the local PostgreSQL and LocalStack volumes.

### Manual processes

For a non-Docker run, provide a reachable PostgreSQL instance and configure
`backend/.env` from [backend/.env.example](./backend/.env.example). The example uses
S3-compatible storage at `http://localhost:4566`; either run LocalStack or set
`STORAGE_BACKEND=local` and `LOCAL_STORAGE_DIR`.

Backend terminal:

```sh
cd backend
npm ci
npm run db:migrate
npm run db:seed
npm run dev
```

Worker terminal:

```sh
cd backend
npm run worker
```

Frontend terminal:

```sh
cd frontend
npm ci
npm run dev
```

Important environment variables are `DATABASE_URL`, `APP_BASE_URL`,
`DASHBOARD_ORIGIN`, `STORAGE_BACKEND`, the S3 settings, worker timing settings,
`MOCK_PROVIDER_LATENCY_MS`, `MOCK_PROVIDER_FAILURE_RATE`, `ELEVENLABS_API_KEY`, and
`ELEVENLABS_MODEL`. Production startup also requires non-empty `JWT_SECRET`,
`API_KEY_PEPPER`, `AUDIO_SIGNING_SECRET`, and `WEBHOOK_ENCRYPTION_KEY`. Never commit
real values from `.env`.

## API usage

The complete public contract is [`openapi.yaml`](./openapi.yaml). Public API requests
use `Authorization: Bearer <secret>`. Dashboard routes under `/api` use the HTTP-only
`sv_session` cookie created by `/api/auth/login`.

### Create a generation

After creating a test key with `generations:write` and `generations:read` scopes:

```sh
curl -sS http://localhost:3000/v1/generations \
  -H "Authorization: Bearer $SOUNDVERSE_TEST_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: quickstart-001" \
  --data '{
    "prompt":"uplifting acoustic pop for a travel vlog, warm guitars",
    "duration_sec":30,
    "license":"royalty_free",
    "instrumental":true
  }'
```

The response is `202 Accepted` and includes an object like:

```json
{
  "id": "gen_...",
  "status": "queued",
  "license": "royalty_free",
  "credits_charged": 0,
  "output": null,
  "model": null,
  "completed_at": null
}
```

### Poll and retrieve audio

```sh
curl -sS "http://localhost:3000/v1/generations/$GENERATION_ID" \
  -H "Authorization: Bearer $SOUNDVERSE_TEST_KEY"
```

When the job reaches `succeeded`, `output.audio_url` contains a signed URL for
`GET /v1/audio/{id}`. That audio request uses its `expires` and `signature` query
parameters and does not require an API-key header.

### Public endpoints

| Method | Path | Authentication | Purpose |
|---|---|---|---|
| `POST` | `/v1/generations` | API key, `generations:write` | Queue a job; requires `Idempotency-Key` |
| `GET` | `/v1/generations` | API key, `generations:read` | List account-owned jobs |
| `GET` | `/v1/generations/{generationId}` | API key, `generations:read` | Read status/result |
| `POST` | `/v1/generations/{generationId}/cancel` | API key, `generations:write` | Cancel queued/running work |
| `GET` | `/v1/usage` | API key, `generations:read` | Read account usage and allowance |
| `GET`, `POST` | `/v1/webhook_endpoints` | API key | List or register webhook destinations |
| `DELETE` | `/v1/webhook_endpoints/{endpointId}` | API key | Delete a destination |
| `GET` | `/v1/audio/{id}` | Signed query parameters | Fetch completed audio |

Generation input is `prompt`, `duration_sec` from 3 to 600, `license`, optional
`instrumental`, and optional `metadata`. Validation and error response shapes are
defined in the OpenAPI document.

## Plans and provider behavior

| Limit | Sandbox | Starter | Growth |
|---|---:|---:|---:|
| Monthly credits | 0; test keys only | 200 | 2,000 |
| Parallel generations | 1 | 3 | 10 |
| Requests per hour | 60 | 300 | 2,000 |
| Requests per day | 500 | 3,000 | 30,000 |
| Licenses | `royalty_free` | `royalty_free`, `sync` | `royalty_free`, `sync`, `full_ownership` |

Credit costs per started 60 seconds are `royalty_free=1`, `sync=6`, and
`full_ownership=14`. Starter requests stop at the allowance; Growth can record
overage. A test key always uses the deterministic mock provider and reserves no
monthly credits. A live key selects the ElevenLabs adapter only when configured.
Retries stay on the same provider; automatic provider failover is not implemented.

## Testing

Backend commands:

```sh
cd backend
npm ci
npm test
npm run test:acceptance
npm run typecheck
npm run build
```

Frontend production build:

```sh
cd frontend
npm ci
npm run build
```

The PostgreSQL-backed integration suite drives the worker functions directly. When
the Compose worker is running, pause it for deterministic test assertions and restore
it afterward:

```sh
docker compose stop worker
docker compose exec -T -e NODE_ENV=test api npm test
docker compose start worker
```

Browser workflow (requires the Docker Compose stack and the Playwright dependency):

```sh
cd testing
npm ci
npm test
```

The integration tests require PostgreSQL. The latest recorded backend run passed 4
suites and 25 tests, including API-key secrecy and revocation, concurrent limits and
credits, idempotency, timeout recovery, tenant isolation, signed audio, webhook
retries/replay protection, SSRF filtering, plan downgrades, license checks, and
polling at the parallel limit. The latest recorded frontend build transformed 39
modules successfully. The rebuilt API runtime image reports zero dependency
vulnerabilities. The latest headed-Chrome workflow passed registration, verification,
login/session refresh, API-key creation and revocation, mock generation, dashboard
status, signed audio retrieval, logout, and re-login. Browser audio decoding/playback
was separately verified with the returned WAV through an HTML audio element. The
runner records console and network diagnostics; development-server module reloads and
intentionally unauthenticated or revoked requests may appear there without failing
the workflow.

## Important implementation notes

- The mock provider returns a deterministic, browser-decodable WAV tone; it is not
  real music and does not exercise a paid provider.
- Historical ElevenLabs attempts reached the provider but returned
  `402 paid_plan_required`; successful paid-provider generation remains unverified.
- Audio objects are private. The API serves them only after validating a short-lived
  HMAC signature and a succeeded generation.
- Local and test verification/invitation links are printed to server logs; production
  suppresses those bearer URLs.
- Webhook destinations are resolved and checked against private, loopback, link-local,
  metadata, reserved, and mapped-loopback addresses. Redirects are disabled.
- Public deployment, production TLS verification, and provider-side idempotency are
  not included.

## Additional documentation

- [`DECISIONS.md`](./DECISIONS.md) — engineering choices and trade-offs.
- [`AI_USAGE.md`](./AI_USAGE.md) — factual AI assistance disclosure.
- [`SECURITY.md`](./SECURITY.md) — implemented controls and security limitations.
