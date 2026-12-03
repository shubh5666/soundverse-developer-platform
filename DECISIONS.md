# Engineering decisions

This file records decisions that affect correctness, security, or assignment
acceptance behavior. Setup, API usage, and test evidence are in `README.md`.

## PostgreSQL-backed modular monolith

**Context:** Credits, limits, idempotency, jobs, and webhook delivery must remain
correct across concurrent requests and worker restarts.

**Decision:** Use an Express/TypeScript modular monolith with PostgreSQL as the source
of truth and a database-backed worker queue.

**Trade-off:** This keeps deployment simple and makes `FOR UPDATE`, `SKIP LOCKED`,
unique constraints, and append-only triggers explicit. It is less independently
scalable than separate services, which is unnecessary for this assignment.

## Reject at the parallel limit

**Context:** Each plan has a maximum number of active generations.

**Decision:** Return `429 parallel_limit_reached` when an account is at capacity.

**Trade-off:** Rejection gives deterministic client behavior and keeps capacity
reservation atomic. The platform does not build an unbounded per-account queue.

## Transactional metering and idempotency

**Context:** Concurrent creates and retries must not double-charge or over-reserve.

**Decision:** Lock the account and monthly usage row, reserve credits/capacity, write
the idempotency record, and insert the job in one transaction.

**Trade-off:** The transaction is more involved, but success settles once and
failure/cancellation releases once. A changed request body cannot reuse an existing
idempotency key.

## Zero-downtime key rotation

**Context:** Customers need to replace credentials without interrupting an integration.

**Decision:** Rotation creates a replacement key and leaves the previous key active
until the customer explicitly revokes it.

**Trade-off:** This supports overlap during deployment while revocation remains
database-authoritative and effective on the next request.

## Same-provider retries

**Context:** Transient provider failures need bounded retries, but license rights must
not silently change when a different provider is selected.

**Decision:** Retry a job on its original provider up to three attempts. Do not perform
automatic cross-provider failover.

**Trade-off:** Failover could improve availability, but rights equivalence has not been
demonstrated. Test keys always use the deterministic mock; live keys use ElevenLabs
when configured.

## Lease-specific audio objects

**Context:** A stale worker may finish after another worker has recovered the job.

**Decision:** Each worker lease writes to a unique audio object key, and completion
checks the lease token before settling the job.

**Trade-off:** This leaves cleanup work for stale objects, but prevents an old worker
from overwriting a recovered result.

## Webhook SSRF and replay controls

**Context:** Webhook URLs are customer-controlled network destinations.

**Decision:** Resolve and validate addresses at registration and delivery, reject
private/metadata targets, disable redirects, persist deliveries, retry with bounded
backoff, and sign each payload with HMAC-SHA256.

**Trade-off:** DNS validation and delivery are more work than a simple HTTP callback,
but the checks address SSRF, DNS rebinding, forgery, and replay risks.
