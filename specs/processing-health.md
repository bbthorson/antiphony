# Processing health — `dev.antiphony.tenant.getProcessingHealth` and `redriveProcessing`

**Status:** Implemented 2026-12-09, contract 0.12.1, `@phonicfactory/antiphony-shared` 0.18.0. Asked for by
Vox Pop's operator console (`specs/admin-dashboard.md` in `phonicfactory/vox-pop`), which had no way
to see whether the enrichment pipeline ([`enrichment-pipeline.md`](./enrichment-pipeline.md))
was working.

## The ask

| | |
|---|---|
| **Add** | A query, `dev.antiphony.tenant.getProcessingHealth`, and a procedure, `dev.antiphony.tenant.redriveProcessing`. Both service-token gated and actor-less, like `getStats`. |
| **Store** | Why each stage last failed, on the post's internal `ProcessingState.errors`. |
| **Returns** | Per-stage status counts over 7 days, the posts stuck in `pending`, and the posts with a failed stage and their reasons. |
| **Does not** | Name authors, request new stages, or cover remote posts (yet). |

## 1. Why — the pipeline failed silently

Before this, the only record of a processing failure was a log line:

- **A failure kept no reason.** `AudioProcessingService` caught each stage's error and settled
  the stage as the word `failed`. A denoise refused for being over the provider's 5 minute
  limit was indistinguishable from an expired API key.
- **A lost job left no trace.** A post whose queue message was dead-lettered, or whose
  runner died, sits `pending` with nothing to find it by. The dead-letter consumer logs
  and acks.
- **Nothing could be counted from outside.** Stage statuses live in each post's `processing`
  jsonb, which no tenant read aggregates.
- **The only fix was author-only.** `reprocessPost` checks the acting actor is the post's
  author. For a Vox Pop voicemail the author is the phone caller, whom the tenant cannot act
  as, so a stuck reply could not be re-queued at all.

## 2. Failure reasons — `ProcessingState.errors`

`errors` maps a stage to `{ message, at }`. Written when the stage settles `failed`, removed
when it next settles `ready`. Internal: `toProcessingView` drops it, so it never reaches a
post view; only the health read exposes it.

- **Bounded.** Messages are cut to 300 characters (`MAX_STAGE_ERROR_LENGTH`), since a
  provider error can carry its response body. No stack.
- **Written whole.** The store's patch is a shallow jsonb merge, so the service keeps the full
  map for the pass and writes it back. The lease makes that pass the only writer.
- **Shown only beside a stage that is failed now.** A retried stage is `pending` and still
  carries its old reason until it succeeds; the health read omits it rather than show a stale
  reason as a new failure.
- **Failures before this change have no reason.** They report an empty `errors` list.

## 3. `getProcessingHealth`

`GET /xrpc/dev.antiphony.tenant.getProcessingHealth`. No parameters.

| Field | Meaning |
| :--- | :--- |
| `stages` | For each stage, how many posts created in the last 7 days are `pending`, `ready`, `failed`, `skipped`. Posts that never requested the stage are not counted. |
| `stuck` | Posts of any age with a stage `pending`, whose state has not changed for `stuckAfterMinutes`, and that no live runner holds. Count plus the 50 most recently changed. |
| `failed` | Posts created in the last 7 days with a stage `failed`. Count plus the 50 most recently changed, each with its reasons. |
| `stuckAfterMinutes` | 30: the lease (20 minutes) plus a margin. Shorter would report as stuck a post no redelivery could have claimed yet. The queue's last retry can still arrive a little later; a redrive before then is a harmless duplicate. |

Each listed post carries its id, `kind`, `createdAt`, the state's `updatedAt`, its per-stage
status, its failure reasons, and `leaseUntil` when set. **Never its author**: an operator acts
on a post, and this is not a way to enumerate who posted what.

**Cost.** Stage statuses are inside jsonb, so each of the three statements scans the tenant's
rows that have processing. That is `getStats`'s shape and is milliseconds at current volume.
When it is not, add generated `has_pending` / `has_failed` columns with partial indexes. Do
not cache: a cached health read is stale exactly when someone needs it.

## 4. `redriveProcessing`

`POST /xrpc/dev.antiphony.tenant.redriveProcessing` with `{ id, retryFailed? }`.

- Dispatches the post's processing job if any stage is `pending`. That alone fixes a lost
  job: the worker acts on `pending`.
- With `retryFailed: true`, `failed` stages return to `pending` first. Opt-in, because a
  billable stage spends again.
- **Requests no new stage.** Unrequested stages stay unrequested and `skipped` stays
  `skipped`. That is what makes it safe to grant at tenant level, without the author check
  `reprocessPost` makes.
- Answers `{ dispatched, stages }`. `RecordNotFound` for an unknown or another tenant's post;
  `NoProcessingRequested` for a post that never asked for processing.
- A post whose lease is still held is dispatched anyway: the consumer declines it and hands it
  back after 60 seconds, then 5 minutes, then just over the lease, which is the same path a duplicate delivery takes.

## 5. Not done

- **Remote posts.** They process through the same service, keyed by URI, but are not in the
  health read or the redrive.
- **Dead-letter visibility.** The DLQ consumer still only logs. A post whose job dead-lettered
  shows up here as stuck, which is the part an operator can act on.
