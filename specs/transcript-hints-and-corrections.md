# Transcript vocabulary hints and author corrections

**Status:** partial. Proposed 2026-12-18. **Step 1 built 2026-12-18** (§ 4): the post's own text
is sent to Whisper as `initial_prompt`. Steps 2 to 4 are proposal.

Two changes to the `transcribe` stage, from one report: a creator uploaded a prompt for *The
Vergecast*, made a share video from it, and the captions read "Virtual Gas".

1. **Hints** (§ 2): tell the transcriber which unusual words to expect, so it gets them right the
   first time. Helps prompts and replies, and every channel, with no client changes required.
2. **Corrections** (§ 3): let a post's author fix their own transcript after processing. A prompt's
   transcript is ready seconds after upload, so a client can offer "check the transcript" before
   the creator shares or makes a video, which works like a pre-submission edit.

Both belong to Antiphony rather than to an app: a transcript is a fact about the audio
(`specs/core-bff-boundary.md`), and any app built on Antiphony wants correct captions.

### Considered and not proposed: transcribing in the browser

A client could run a small Whisper model in the browser and send its transcript with the upload.
Rejected:

- **It would not fix this case.** A browser-sized model (tiny or base) does worse on names that are
  not dictionary words than the server's `whisper-large-v3-turbo`. The fix is vocabulary, not
  location.
- **Cost on mobile:** a 40–150 MB model download before the first transcript.
- **Two transcripts.** The API, telephony and every other channel would still have none, and a
  client-supplied transcript would compete with Antiphony's with no rule for which wins. A
  correction (§ 3) is the same idea with a clear rule: the author's edit of the machine transcript.

## 1. Today

- `TranscriberPort.transcribe` takes bytes, mime type, duration and `langHint` (the post's first
  `langs` entry). Nothing about vocabulary.
- The Workers AI adapter sends `audio`, `language` and `vad_filter`; the ElevenLabs adapter sends
  `file`, `model_id`, word timestamps and `language_code`.
- The result is a `dev.antiphony.audio.transcript` enrichment record (`TimedTranscript`: segments,
  plus an optional rollup), lifted into `AudioEmbedView.transcript` at read time. Nobody can edit it;
  `reprocessPost` replaces it.

## 2. Vocabulary hints

### 2.1 Where hints come from

Three sources. They are numbered here in the order they were built; they are sent in the order
of § 2.3 (per-post list, post text, tenant list), de-duplicated case-insensitively:

1. **The post's own `text`.** Already on the record, so this needs no contract change. A prompt
   titled "What should we cover on the Vergecast?" carries its own fix.
2. **A per-post list** on the processing request: `processing.transcribeHints: string[]`. An app
   sends what it knows and the post text does not say: for Vox Pop, the creator's show name and
   the prompt's title for replies to it. Optional field, so a contract **patch** bump
   (`api-versioning.md`: a new optional field is additive).
3. **A per-tenant list** in the processing profile: `transcribe.params.vocabulary`
   ([`processing-profiles.md`](processing-profiles.md) § 2.2). For words every post from that
   tenant may contain.

**Changed while building step 2:** the per-post list is a sibling field, `transcribeHints`, not
`transcribe: true | { hints }`. A lexicon property cannot be "boolean or object" (a union takes
only object refs), and changing `transcribe` to an object would break every existing caller. Like
`reprocess`, it names no stage. It is stored in the post's processing state, because the
transcriber runs later from a queue and again on every re-transcribe: omitted on a later request
keeps the stored list, `[]` clears it.

A reply inherits nothing from its parent automatically; the app passes the parent's hints in (2)
if it wants them, as Vox Pop would.

### 2.2 How they reach the provider

`TranscriptionInput` gains `hints?: string[]`. A vocabulary list is not a vendor concept, so it
may cross the port (unlike a model name, provider-selection § 6.2). Each adapter maps it:

- **Workers AI Whisper:** `initial_prompt`, written as a short sentence that uses the words
  ("This is The Vergecast."), which is how Whisper conditions on spelling.
- **ElevenLabs Scribe:** its key-terms parameter, if the model in use supports one.

**Verified 2026-12-18:**

- **Workers AI:** the `whisper-large-v3-turbo` model page documents `initial_prompt` ("a text
  prompt to help provide context to the model on the contents of the audio"), alongside `prefix`,
  `condition_on_previous_text` and `hallucination_silence_threshold`.
- **ElevenLabs:** speech-to-text takes `keyterms`, a list of at most 1,000 terms, each at most 50
  characters and 5 words, at a **20% surcharge** on transcription. Whole sentences such as a
  post's text do not fit, so the ElevenLabs adapter ignores `hints`, and the surcharge makes it a
  per-tenant choice, not a default.

  **Still deferred after step 2.** Sending `keyterms` needs the adapter to tell terms from
  sentences (the post's text is one hint today) and a per-tenant opt-in for the surcharge, such as
  `transcribe.params.keyterms: true`. Neither is built: Workers AI is the transcriber in use, and
  nobody has asked for ElevenLabs hints. Until then ElevenLabs transcripts are never `hinted`.

An adapter whose provider has no such parameter ignores `hints` and says so in its manifest
(`hints: false`), so selection and docs do not promise it.

### 2.3 Limits

- **Bounded:** at most 50 hints of at most 64 characters each, and the merged prompt is cut to
  Whisper's context budget (about 200 tokens), keeping the per-post list (2) first, since the app
  chose those deliberately.
- **Whisper can repeat its prompt over silence.** A known failure: on near-empty audio it may
  output the prompt text as the transcript. `vad_filter` already strips silence, and the hints go in
  as a sentence rather than a bare list. A test transcribes a silent clip with hints and
  asserts the transcript is empty.
- **Provenance:** the transcript record gains `hinted: true` when hints were sent, so a bad
  transcript can be traced to them. **Built in step 2**, as "sent and used": the adapter reports
  it (`TranscriptionResult.hinted`), so a provider that ignores hints does not mark its
  transcript.

## 3. Author corrections

### 3.1 Who and what

- **Who:** only the post's author, the same rule as `setProcessing`
  (`record.authorId !== actorUid` → forbidden). For Vox Pop, the creator for prompts. Replies are
  authored by listeners, so Vox Pop simply does not offer editing on them, and nothing on
  Antiphony's side needs to stop it.
- **What:** segment **text** only. Timings stay the machine's: an author fixes words, not
  timestamps, and captions and the share video need timings they can trust. The request is the
  full segment list with the same count and the same start and end times as the machine
  transcript, or it is refused.
- **New method:** `dev.antiphony.audio.correctTranscript`, a procedure taking the post URI, the version of the machine transcript it corrects, and the edited segments. XRPC-first, per
  `xrpc-surface.md`.

### 3.2 Storage: the machine transcript is never overwritten

The correction is stored beside the machine transcript, not over it:

- The transcript record gains `correction?: { segments, correctedAt, correctedBy, basedOn }`,
  where `basedOn` identifies the machine transcript the author edited (its record id and
  `createdAt`, which change when it is regenerated).
- **Reads serve the correction when present**, and `AudioEmbedView.transcript` gains
  `source: 'machine' | 'author'`, so a client can show "edited".
- **Reprocessing** (re-trim, re-transcribe) writes a new machine transcript. The correction then no
  longer matches `basedOn`, so reads serve the new machine transcript and the correction is kept
  but marked stale, never silently re-applied to timings it was not written against. An app can
  ask the author to re-check.

### 3.3 Telling the app

A correction fires the existing enrichment webhook
([`enrichment-webhooks.md`](enrichment-webhooks.md)) for `transcribe`, so the tenant refreshes
whatever it built from the transcript: Vox Pop re-runs its sentiment and engagement scoring, and a
cached share video's captions are rebuilt.

### 3.4 The Vox Pop flow (for reference; built in Vox Pop)

After a prompt upload, the creation flow waits for `transcribe: ready` (a few seconds) and shows
the transcript with each segment editable, before the share and embed-video steps. The same
editor is reachable later from the prompt page. Replies show their transcript read-only.

## 4. Rollout

1. **Post text as hints** (§ 2.1 source 1), Workers AI adapter first. No contract change. Fixes
   the reported case if the prompt text names the show.

   **Built 2026-12-18.** `TranscriptionInput.hints` in `packages/core/ports/transcription.ts`,
   filled from the post's trimmed `text` by `AudioProcessingService`; `buildInitialPrompt` in
   `apps/core-api/src/adapters/outbound/workers-ai/transcriber.ts` dedupes, joins as sentences
   and cuts at 600 characters at a word. The silent-clip test in § 2.3 needs the real model and is
   not yet run: check a few short and silent clips after deploy for the prompt being echoed.
2. **Per-post and per-tenant hints** (sources 2 and 3), contract patch bump; Vox Pop sends the
   show name.

   **Built 2026-12-18**, contract `0.12.7`, `@phonicfactory/antiphony-shared` `0.20.1`.
   `ProcessingRequestSchema.transcribeHints` (`TranscribeHintsSchema`: at most 50, each 1 to 64
   characters) in `packages/shared/types/processing.ts`, persisted on `ResolvedProcessing` by
   `resolveInitialProcessing`; `transcribe.params.vocabulary` in the profile
   (`apps/core-api/src/lib/processing-profile.ts`), passed as
   `ProcessingProviders.transcribeVocabulary`; merged by `transcriptionHints` in
   `packages/core/services/audio-processing.ts`; `hinted` on the transcript record. ElevenLabs
   `keyterms` stays deferred (§ 2.2). Vox Pop sending the show name is its own change, after
   `@phonicfactory/antiphony-shared` `0.20.1` is published.
3. **`correctTranscript`**, the `correction` field, `source` on the view, and the webhook.
   Contract minor bump.
4. **Vox Pop's editor** in the prompt creation flow.

## 5. Open questions

1. Should hints from the parent prompt flow to replies automatically, without the app passing them
   in? Proposed no: the app knows which parent words matter, and Antiphony would have to read the
   parent on every reply.
2. Should a correction be allowed to merge or split segments? Proposed no for now: same count and
   same timings keeps captions trustworthy. Revisit if authors need it.
3. Should corrected text be fed back as future hints for the same author? Tempting, but it would
   make one author's vocabulary leak into the tenant list. Proposed not without a per-author list.
