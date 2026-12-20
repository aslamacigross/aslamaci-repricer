# FAZ 2D.14: terminal contract and migration boundary

## Current implementation / explicit stop

RECONCILED_UNKNOWN is a terminal workflow result with external outcome UNKNOWN.
It means neither successful delivery nor failed/nonexistent delivery. Old target,
idempotency key and history must be preserved. Shared JSON defines its API/UI
meaning. Generic create/updateStatus cannot produce this state. Once present,
generic status updates, idempotency-key reuse and delayed market-preflight writes
cannot reopen it. There is still NO reconciliation/apply endpoint.

Persistent ownership and a uniquely keyed, audit-linked repair receipt need new
schema. Per task section 8, development stops at this migration boundary. The
043 proposal lives only in docs/migrations, is not auto-discovered, and has NOT
been applied (including by tests). Existing tests use disposable fixture DDL.
It is not an approved or complete production migration.

## Consumer inventory

| Consumer                                                       | UNKNOWN contract                                                                                                  |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| ActionRepository list/get/count                                | Filterable exact status; API explicitly exposes UNKNOWN and terminal=true                                         |
| findOpen / openAutomationActions                               | Explicit active-state whitelists exclude UNKNOWN; unblocking is a guarded future side effect                      |
| create / idempotency conflict                                  | Cannot create UNKNOWN or reuse a closed action as a new request                                                   |
| updateStatus / recordMarketPreflight                           | Late generic writes cannot overwrite UNKNOWN                                                                      |
| Approval, edit, reject, executor apply                         | Existing PENDING/APPROVED allowlists reject UNKNOWN                                                               |
| createBuyboxRecovery / requestRevert                           | Only verified-success allowlists qualify; UNKNOWN is not a success                                                |
| findReversal                                                   | UNKNOWN remains an existing attempt, preventing duplicate reversal of an ambiguous request                        |
| pendingVerifications / confirmApplied / markVerificationFailed | AWAITING_RESULT only; UNKNOWN never enters verification                                                           |
| pendingOutcomes / todayStats / recordOutcome                   | Existing sent/success allowlists exclude UNKNOWN; stale outcome writes are rejected under row lock                |
| dashboard success/failure counters and action charts           | UNKNOWN is neither success nor failure; a separate last-24h reconciliation counter uses updated_at (closure time) |
| Actions UI / CSV                                               | Warning label and explicit status filter; no approve/apply/revert/recheck button                                  |
| SendingRecovery diagnostics                                    | NOT_SENDING after terminal closure, never a retry candidate                                                       |
| audit_logs / future receipt                                    | Actor, reason, before/after and external uncertainty must be committed atomically; receipt writer not implemented |

## Proposed shared executor protocol (NOT implemented)

ProductRepository list/history expose the raw status without coercing it into
success or failure. Repricer routes delegate exact status filtering to the
repository; recheck delegates to the verification/outcome allowlists. JobService
and the HB automation worker use those same repository/executor entry points;
there is no recovery scheduler or automatic closure hook. These shared paths
must remain compatible in a later rollout.

1. Both TY and HB executors must participate before recovery is enabled.
   Claim a durable worker_instance + owner_token + deployment/protocol identity,
   with a conditional state transition and action/SKU mutual exclusion.
2. Ownership must span preparation, market preflight, dispatch authorization,
   external POST and response persistence. A transaction-only lock released
   before POST is insufficient. A session advisory lock alone also fails to
   revoke an HTTP request after session loss.
3. A restart cannot inherit another worker's token. Two executors must not claim
   the same action; a claim that may have dispatched must never auto-retry.
   Lease expiry triggers review, not automatic takeover/closure.
4. Recovery must reject a live owner. Retiring DISPATCH_AUTHORIZED requires proof
   that the worker can no longer initiate a POST, not merely an old heartbeat.
   A paused worker can resume after a lease expires. This must be fenced or the
   worker must be verifiably drained/stopped before retiring its authority.
5. Late responses can be recorded only with the matching owner token and expected
   action phase. They must not overwrite a recovery receipt or trigger a resend.
6. Provider-side pending requests can outlive local processes. TY/HB submission
   methods currently do not transmit the local DB idempotency key. Local fencing
   cannot prove remote exactly-once or cancel an accepted request. UNKNOWN must
   remain visible; current GET price alone is not historical submission proof.

Implementation and multi-process/concurrency tests of this protocol remain
required. This document is not a claim that a lease or token closes that gap.

## Proposed controlled apply transaction (NOT implemented)

- Default off, explicit operator allowlist + existing auth/CSRF + per-action
  confirmation, reason and independent idempotency key.
- Verify temporary MANUAL / both auto_update=false guard for ONLY selected SKU.
  Do not change these settings implicitly inside reconciliation.
- Require protocol enrollment and separately audited legacy-worker drain.
- Read current external price; lock exact action/product and ownership scope;
  compare full preview fingerprint, expected SENDING state and all open actions.
- Reject an active owner, competing receipt or changed external/state evidence.
- Atomically append before/after audit, unique repair receipt, owner retirement
  and RECONCILED_UNKNOWN. No price or mapping update.
- Failure rolls back all three writes. Repeated key returns the same receipt;
  a reused key with a different target/payload is a conflict.
- No generic state-changing endpoint or bulk repair.
- Undo cannot reopen UNKNOWN after a new action, price or external dependency.
  Price reversal is a separate approved operation.

## Rollout / rollback

1. Reserve migration number after branch review; obtain explicit migration/merge
   approval. Apply schema only in separately authorized rollout; flags stay off.
2. Deploy compatible readers and the completed shared executor protocol. Keep
   recovery off throughout mixed old/new worker operation.
3. Drain/stop ALL legacy executors, including old Railway instances/manual
   callers; verify no old process can initiate a send. New-worker registration
   alone cannot establish this. Record operator drain evidence before enabling.
4. Run critical concurrency/lease/crash/late-response tests against the completed
   protocol; obtain separate live repair approval for one action.
5. Guard the SKU, fresh preview, controlled repair, then NEW price preview and
   separate price approval via normal executor. Restore only approved settings.
6. Rollback first disables recovery/new claims and drains workers. Keep schema,
   receipts and UNKNOWN-compatible readers/guards. Never blindly downgrade to
   an old executor that can overwrite UNKNOWN; never delete audit evidence.

No current live record (#54910, #95699, #1118735 or others) has been repaired.

## Test scope / remaining blockers

The new disposable-DB tests seed UNKNOWN fixtures directly to exercise consumers;
they do not execute a repair, the draft migration, a claim or a remote POST.

| Safety requirement                                                   | Current evidence                                           |
| -------------------------------------------------------------------- | ---------------------------------------------------------- |
| Recent/old SENDING, read-only preview, fingerprints, auth/CSRF       | Existing 2D.13 diagnostic tests retained                   |
| UNKNOWN cannot become sendable, verified success or ordinary failure | Isolated repository/executor tests                         |
| Duplicate old idempotency key, late preflight/status/verification    | Isolated DB tests reject writes and preserve other records |
| Normal verification / pricing protections                            | Existing regression suites retained                        |
| UNKNOWN API/UI/filter and no row send/revert controls                | Repository and frontend tests                              |
| Active owner exclusion, two executors, two recovery applies          | NOT IMPLEMENTED; ownership protocol and migration required |
| Crash/restart, expired lease, old/new worker fencing                 | NOT IMPLEMENTED; design and rollout requirements only      |
| Atomic repair + audit + receipt, repair retry/rollback/undo          | NOT IMPLEMENTED; schema/controlled writer required         |
| Remote exactly-once / accepted request cancellation                  | NOT GUARANTEED by local DB or proposed fencing             |

The full repair feature is not merge-ready and no live repair can proceed from
this commit. Separate schema/design approval and implementation/testing of the
shared protocol are required; then migration, rollout and each live repair/price
operation require their own explicit authorizations.

## Post-045 candidate: recover an existing dispatch audit receipt

A separate operator CLI can repair the audit debt for one already persisted,
accepted receipt. It requires the exact marketplace, action ID and batch ID, an
operator identity, and an explicitly confirmed execution. It serializes with
the dispatch gate, requires closed/quiescent state, locks the action and writes
one audit event with the debt clear in the same transaction. Repeating the same
operation does not add another audit entry. This CLI is not called from any
worker, timer or route.

The command has no provider client. It preserves the persisted receipt, SKU
barrier, action status, prices, ownership and normal batch verification.
Missing/inconsistent receipts and SENDING/UNKNOWN remain in the existing
reconciliation path. Audit recovery does not retire an owner or establish the
outcome of a historical POST. Any live use needs separate authorization.

```sh
node scripts/recover-price-dispatch-audit.js MARKETPLACE ACTION_ID BATCH_ID OPERATOR --confirm-exact-receipt-audit-only
```
