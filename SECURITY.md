# Security controls

This is an implementation summary, not a formal penetration-test report. Test
evidence is recorded in `README.md`.

## Implemented controls

| Area | Implemented behavior |
|---|---|
| Dashboard authentication | bcrypt password hashes, hashed verification tokens, JWT sessions, HTTP-only cookies, logout/session revocation |
| API keys | Cryptographically random secrets shown once, bcrypt/pepper verification, scopes, database-authoritative revocation |
| Authorization | Account-scoped resources and usage; owner-only key, webhook, and team administration |
| Metering | PostgreSQL row locks, unique constraints, atomic reservations, append-only ledger triggers, once-only settlement/release |
| Worker safety | Leases, heartbeats, `SKIP LOCKED`, lease-token completion checks, retries, lease-specific audio keys |
| Webhooks | HMAC-SHA256 signatures, delivery IDs, bounded retries, timestamp/replay checks, redirect blocking |
| SSRF | Registration and delivery validation rejects private, loopback, link-local, metadata, reserved, and mapped-loopback targets |
| Audio | Short-lived HMAC-signed URLs; only succeeded jobs with stored output are served; storage objects are not public |
| Secrets | Environment-based configuration; `.env` is ignored; production requires all signing/encryption secrets; verification and invitation bearer URLs are logged only outside production |
| HTTP hardening | Helmet and configured dashboard-origin CORS |

## Verification

The acceptance and security suites cover one-time secrets, revocation, concurrent
metering/idempotency, timeout settlement, tenant isolation, signed audio, webhook
recovery, signature tampering/replay, private-address filtering, mapped loopback, and
lease-specific storage keys. The latest complete run passed 4 suites and 25 tests.
The rebuilt API runtime resolves `zod@4.6.7`; its full `npm audit` reports zero
vulnerabilities.

## Limitations

- MFA, enterprise SSO, device management, and HSM-backed key management are out of
  scope.
- A provider could duplicate work after a crash at its response boundary if it does
  not support provider-side idempotency; platform settlement remains once-only.
- Public deployment needs hardened TLS, origins, egress policy, and a secret manager.
- License labels are product entitlements, not legal advice or a guarantee of provider
  rights.
- Successful paid-provider generation and public deployment were not verified.
