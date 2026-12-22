# GlobalCaller Scalability Readiness Plan

**Status:** Baseline audit recorded; no infrastructure changes made.
**Growth objective:** 20,000 to 1,000,000 registered accounts. Capacity must be measured by peak concurrency, requests per second, and simultaneous calls—not account count alone.

## 1. Capacity model

For initial planning only, use a provisional peak of 1% of registered accounts online simultaneously: 200 sessions at 20,000 accounts and 10,000 sessions at 1,000,000 accounts. This is an assumption, not a capacity claim. Voice concurrency must be modelled separately using call attempts per second, average duration, concurrent PSTN calls, private WebRTC calls, and TURN relay share. Confirm these assumptions before treating them as launch targets.

## 2. Baseline audit (2026-12-22)

- Production Render service twilio-voice-backend is currently Free plan, one instance, Oregon, and has no configured health-check path.
- Isolated globalcaller-staging is Free plan, one instance, Singapore, with /health/live as its health-check path.
- The Express/Node backend hosts voice, wallet/payment, and private-calling routes together. Keep the modular monolith initially; split services only when measured bottlenecks justify it.
- index.js uses a process-local JavaScript Map for rate limiting. Its source comment explicitly says a shared store is required before multiple instances are used.
- private.js has a second process-local Map rate limiter. Limits will diverge across instances and reset on restarts.
- index.js owns a PostgreSQL pool; wallet.js owns another pool and private.js reuses the wallet pool. Pool sizes and total connection budgets must be explicit before horizontal scaling.
- There is no evidence yet of a tested multi-instance deployment, distributed rate limiting, queue-backed workloads, or load-test results at the proposed scale.
- Twilio PSTN media, private WebRTC signalling, and TURN relay bandwidth are separate capacity budgets from ordinary REST API traffic.

Current traffic metrics are insufficient to infer throughput. No load test has demonstrated the proposed concurrency levels. The current Free-plan configuration is not evidence of readiness for 20,000–1,000,000 users. No production setting, deployment, database, or user record was changed for this audit.

## 3. Target architecture

### Stateless API tier
- Keep API instances stateless and horizontally scalable behind a load balancer.
- Move rate limits, abuse counters, temporary coordination, and cross-instance locks to a shared store such as managed Redis/Key Value, with explicit TTLs and failure behavior.
- Add graceful shutdown, readiness checks, request IDs, bounded concurrency, request timeouts, and safe provider timeouts.
- Separate API traffic from slow background work.

### Database
- Keep PostgreSQL/Neon as the source of truth for accounts, wallet ledger, call records, and private-call state.
- Use a connection pooler and define a total connection budget across every API instance and worker. Configure pool sizes explicitly; do not multiply default pools blindly.
- Review query plans and indexes for high-volume endpoints. Enforce pagination and avoid unbounded history/admin queries.
- Preserve transactional, idempotent wallet credits and call charges.
- Add read replicas or workload-specific databases only when measured read pressure warrants them. Partition/archive high-volume call and event tables when volume and retention justify it.
- Test backups, point-in-time recovery, restore time, and migration rollback.

### Background processing
- Introduce a durable queue for retries, notifications, reconciliation, cleanup, and analytics aggregation.
- Use idempotency keys, bounded retries, dead-letter handling, and queue depth/age monitoring.
- Keep payment webhooks fast: authenticate and persist/queue events safely, then process verification and credit using existing ledger safeguards.

### Calling and real-time systems
- Measure call attempts per second, concurrent calls, call setup latency, ICE success, TURN relay percentage, packet loss, and call drop rate.
- Use shared real-time delivery/presence for multi-instance signalling; do not assume database polling scales indefinitely.
- Plan PSTN/Twilio media and WebRTC/TURN relay separately from API capacity.
- Add regions only after latency and data-residency requirements are defined.

### Frontend, security, and operations
- Serve static assets through a CDN; use bounded payloads, pagination, and retry backoff in web/mobile clients.
- Apply distributed per-account/device rate limits, replay protection, least-privilege credentials, admin audit trails, and abuse alerts.
- Never put Twilio, Flutterwave, database, or TURN secrets in browser/mobile bundles.
- Monitor request rate, p50/p95/p99 latency, errors, CPU, memory, instance count, database connections, slow queries, queue depth, provider errors, and call quality.
- Document incident response, rollback, backup restore, and degraded-mode behavior.

## 4. Delivery phases

1. **Baseline:** inventory frontend calls, routes, tables/indexes, providers, and user journeys; agree traffic assumptions and service objectives; capture staging baselines.
2. **Remove single-instance assumptions:** replace both local Map limiters with a shared distributed limiter; set explicit pool budgets; add graceful shutdown, timeouts, request IDs, and readiness checks.
3. **Protect critical workflows:** review indexes/query plans; add durable queues where appropriate; preserve atomic wallet/call billing; test backup and restore.
4. **Load and resilience tests:** use isolated staging and ramp through 200, 1,000, 5,000, and 10,000 concurrent online sessions as applicable. Test voice signalling and actual concurrent voice calls separately. Test spikes, restarts, provider timeouts, database pressure, queue backlogs, and recovery. Never load-test production users, live funds, or live calls.
5. **Measured infrastructure scaling:** choose paid instance/database/cache/queue capacity from measured resource use and budget; enable horizontal scaling and safe autoscaling; canary and retain rollback before production changes.

## 5. Proposed initial service objectives (not yet measured)

- 99.9% monthly availability for core authenticated API once production operations support it.
- Ordinary authenticated API p95 under 300 ms for reads and under 500 ms for writes, excluding external provider latency.
- Private-call signalling p95 under 500 ms for accepted signalling operations, subject to delivery architecture.
- Server errors below 1% under the agreed steady-state load profile.
- Zero duplicate wallet credits or call charges under retries and concurrency.
- Explicit, tested recovery point objective and recovery time objective before public scale-up.

## 6. Go-live gates

Do not claim readiness based on registered account count. A milestone requires passing the agreed staging concurrency/call profile with headroom; no correctness dependency on local in-memory state; database connections below budget; concurrent wallet/call invariants passing; alerts, backups, restore drills, rollback, and incident ownership in place; and known provider quotas/costs. A 1,000,000-account milestone requires a fresh capacity review using production telemetry and new load tests; passing the 20,000-account gate does not prove one-million-account readiness.