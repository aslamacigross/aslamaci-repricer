# SENDING recovery diagnostics (FAZ 2D.13)

This implementation is deliberately read-only. It does not fix blocked live SKUs,
close actions, send prices, register jobs, or change scheduler/executor behavior.
There is no mutation feature flag that can turn closure on.

## API

Existing ERP authentication applies to both endpoints; POST also requires the
existing CSRF token. No new permission grants or background requests are added.

- GET /api/repricer/sending-recovery?marketplace=TRENDYOL
  Optional exact barcode, actionId, afterId and limit (default 50, max 200).
  Pagination uses action ID, never an unbounded full-table response.
- POST /api/repricer/sending-recovery/preview
  Body: actionId, marketplace; optionally the previous stateFingerprint.
  The operator explicitly selects one action. An old SENDING candidate triggers
  only the existing marketplace product/listing read method, never a price POST.
  Recent or completed actions do not trigger market reads.

The diagnostic threshold is 60 minutes after the most recent recorded activity
(creation, update, send, market preflight, batch check). This conservatively exceeds
normal executor HTTP budgets (TY 20 seconds per attempt, up to three GET attempts)
and aligns with the existing verification timeout. It is NOT proof of executor
inactivity or authority to close an action. Invalid/future clocks require review.

Each preview reads action, product settings and other open actions in one SQL
snapshot, then re-reads after the market GET. Changes reject the preview with
STALE_PREVIEW. The output fingerprints the observed state and market price.
Even a market price equal to the old target never proves the historical POST
outcome. A batch ID alone is not a verified external outcome either.

## Remaining safety boundaries

FAZ 2D.14 adds an explicit RECONCILED_UNKNOWN reader/terminal-guard contract;
FAILED must not silently mean "never submitted", and SUCCESS requires evidence.
Generic writers cannot create that status. Ownership and reconciliation receipts
still require schema and a shared execution protocol before a writer is safe.
Only an unregistered migration proposal is included under docs/migrations;
no migration is registered or applied. See sending-recovery-state-contract.md.

Current executors commit SENDING before remote submission and have no cross-process
recovery exclusion/fencing contract. A preview cannot safely fence a worker that
already passed its checks. Read-only snapshots and fingerprints are not a substitute
for transaction locks or fencing on a mutation path. Therefore no apply/reconcile
route is registered, and every preview returns canReconcile=false.

There is no mutation idempotency receipt, before/after repair audit, transaction
rollback or undo implementation yet. Repeated previews are deterministic reads,
not completed idempotent repairs. Tests of repair commit/rollback and double-apply
remain blocked until these capabilities exist. Existing executor idempotency,
normal AWAITING_RESULT verification and pricing protections remain unchanged.

## Required future controlled-live protocol

1. Obtain explicit approval for a temporary guard on ONLY the selected SKU:
   preserve original settings, then MANUAL and both auto_update=false. Closing
   SENDING while automatic repricing is enabled can indirectly release a new send.
2. Re-read exact action identity, current state/fingerprint, all open actions,
   product economics and external price. Recover historical batch evidence if
   available; retain UNKNOWN when it is not. Never replay the old target.
3. A separately approved repair implementation must lock the exact action/product
   scope, exclude concurrent execution, recheck state and operator authority, and
   atomically write a unique repair receipt plus before/after audit and a correctly
   defined outcome. No blind UPDATE, broad closure or direct price submission.
4. Repair undo must reject later action/price dependencies; it cannot simply reopen
   a blocker after a new send. External price reversal is a different operation.
5. Obtain a NEW current preview and separate price approval. Use the normal action
   creation/approval/executor/batch verification path after blockers are reconciled.
6. Restore only the selected SKU's original automation settings under explicitly
   approved conditions after verification. Never alter protected unrelated SKUs.

The same diagnostic API applies to TY/HB and other selected action IDs. No live
actions (#54910, #95699, #1118735 or others) are changed by this release.

## R4C operator review

The preview separates an exact durable dispatch ticket from an old action
with no ticket. A matching batch and dispatch receipt remains under the
normal provider verification path. A mismatched receipt, audit debt or HB
capacity reservation requires individual investigation. The read-only API
also lists AWAITING_RESULT when requested. A current listing GET is supporting
context and cannot determine a past unreceipted POST.

R1's existing operator-only stopped-worker ticket retirement requires actual
drain/termination evidence, the exact owner and protected action state. Do
not retire a ticket on age. A ticket-free historical SENDING record protects
its SKU and does not by itself require a closed global gate. Do not release
an ambiguous HB merchant reservation without provider-backed evidence.
The historical 043 design remains a draft. This package supplies diagnostics
and defensively handles terminal fixtures. It exposes no closure endpoint.
