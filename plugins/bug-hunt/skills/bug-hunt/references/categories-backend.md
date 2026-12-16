# Backend catalog

Pick the 3–6 highest-risk attacks per category that the diff or the spec make plausible — not all of them. Every
hypothesis cites its motivation (diff line, AC/BR, invariant, convention id).

## concurrency
- Two or more simultaneous requests on the same aggregate (same product/warehouse/invoice/sequence): duplicates,
  lost writes, inconsistent counter/balance/stock? Probe with N = 10–20 in parallel + jitter, plus a sequential
  control scenario giving the expected result.
- Read outside the lock, decide inside it (check-then-act).
- Different lock order on two paths → deadlock; a retry that is not idempotent.
- A job/queue overlapping itself or a manual action (two instances, retry after timeout).
- A transaction with effects outside it (event, message, file) before commit; rollback that does not undo them.

## money-stock-invariants
- An invariant stated in the spec or repo rules (e.g. on-hand × average == Σ ledger value, Σ allocated == total,
  derived balance == Σ movements): build an operation sequence that breaks it, including mixed sequences (entry,
  exit, reversal, transfer, return) and their timing.
- Rounding: error accumulating over long cycles, rounding at the wrong step, division by zero (stock 0, qty 0),
  negatives, fractional quantities, cents vs units.
- Reversal of a reversal, acting on a voided/closed document, quantity larger than available (negative stock).
- The same calculation through two paths (engine vs report, handler vs diagnostic script) giving different results.
- Mixed currency / scale (cents vs decimals, DECIMAL(p,s) truncation).

## tenancy-isolation
- Read, list, update or delete another tenant's resource by direct id, filter, join or nested relation.
- Raw SQL / query builder without the tenant filter; a job or script that walks all tenants and mixes data.
- New entity not declared in backup/wipe manifests (if the repo has them).
- Cache or keys shared across tenants.

## authz
- Route without a guard or with the wrong permission; a lesser role that still gets through; read permission that
  allows writes.
- Acting on another user's/branch's resource inside the same tenant when the rule forbids it.
- Revoked/expired token or session still working; escalation through an extra body field.

## http-contract
- Body with extra, missing or wrongly typed fields, empty strings, explicit `null` vs absent (PATCH that cannot tell),
  unknown enum values, booleans as strings (`'false'`).
- Inconsistent status codes (500 where a 4xx belongs), error code/message differing from the contract, response
  shape differing from the documented one (OpenAPI/DTO).
- Pagination: out-of-range page, limit 0/negative/huge, unstable ordering.

## data-migrations
- up/down/up of the migration on a disposable DB; existing data violating a new constraint; defaults not applied
  to old rows; index/unique clashing with real data.
- Cascades deleting too much; FK without an index; charset/collation different from the source.

## time-dates
- Process timezone vs business/tenant timezone; midnight, month end, February, year change, DST.
- Inclusive/exclusive limits; date-only vs timestamp; comparing date strings.

## idempotency
- The same event/webhook/job twice; retry after a partial failure; missing or malformed idempotency key; upsert that
  overwrites newer data.

## edge-inputs-errors
- Empty collections, a single element, maximums; long strings, unicode, whitespace; non-existent ids or ids of
  another type; transitions the state machine does not allow.
- Error paths: the exception leaves partial state, swallows the error, or returns success.
