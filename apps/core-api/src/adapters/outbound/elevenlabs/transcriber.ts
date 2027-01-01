import { z } from 'zod';
import type { TranscriberPort, TranscriptionInput, TranscriptionResult } from '@antiphony/core/ports/transcription';
import type { TranscriptSegment, TranscriptWord } from 'shared/types/audio';
import { audioFile, postForm, resolveModel } from './client.js';

/**
 * ElevenLabs Scribe transcriber — the reference deployment's `TranscriberPort`.
 *
 * Scribe returns WORD-level timings; `TimedTranscript` wants segments. One
 * segment per word is schema-valid but useless to a caption renderer, so this
 * adapter groups words into sentences (see `groupIntoSegments`). That grouping
 * is adapter policy, deliberately: the port describes what a transcript IS,
 * not how a given provider slices it.
 *
 * **A FACTORY, not a singleton, so the model can be bound per tenant.** This is
 * what keeps per-tenant model selection from violating the provider policy: the
 * model is chosen at WIRING time and closed over, so it never appears on
 * `TranscriptionInput` and `@antiphony/core` still names no vendor model. What
 * varies per tenant is composition — `resolveProviders(originAppId)` — not the
 * port.
 */

const DEFAULT_MODEL = 'scribe_v2';

/** Scribe's per-word entry. `start`/`end` are SECONDS, not milliseconds. */
const ScribeWordSchema = z.object({
    text: z.string().optional(),
    start: z.number().optional(),
    end: z.number().optional(),
    /** `word` | `spacing` | `audio_event` — spacing carries no content. */
    type: z.string().optional(),
});
type ScribeWord = z.infer<typeof ScribeWordSchema>;

const ScribeResponseSchema = z.object({
    language_code: z.string().optional(),
    text: z.string().optional(),
    words: z.array(ScribeWordSchema).optional(),
});

/**
 * Ends a sentence. Includes CJK full-stop/question/exclamation forms — an
 * ASCII-only check would emit one segment for an entire Japanese transcript.
 */
const SENTENCE_END = /[.!?。！？]["')\]]?$/;

/**
 * Cap on how long one segment may run before it is cut regardless of
 * punctuation. Speech without sentence-final punctuation (dictation, a long
 * unbroken clause, a provider that omits it) would otherwise produce a single
 * segment spanning the whole clip, which defeats the point of timings.
 */
const MAX_SEGMENT_MS = 12_000;

/**
 * Build a Scribe transcriber.
 *
 * `modelOverride` is one tenant's pinned model (`ANTIPHONY_APP_STT_MODELS`).
 * Omitted — the normal case — the model resolves per call off
 * `ELEVENLABS_STT_MODEL`, then the adapter default, exactly as before.
 */
export function elevenLabsTranscriber(modelOverride?: string): TranscriberPort {
    return {
        async transcribe(input: TranscriptionInput): Promise<TranscriptionResult> {
            // Resolved per call, not captured at build time, so the
            // deployment-wide path keeps its "no module-load singleton"
            // property. Only the tenant override is fixed at wiring, which is
            // the whole reason this is a factory.
            const model = modelOverride ?? resolveModel('ELEVENLABS_STT_MODEL', DEFAULT_MODEL);

            const form = new FormData();
            form.append('file', audioFile(input.bytes, input.mimeType));
            form.append('model_id', model);
            form.append('timestamps_granularity', 'word');
            // Audio-event tags like "(laughter)" are transcription noise for a
            // caption track; the post's own text is the place for that colour.
            form.append('tag_audio_events', 'false');
            // Scribe takes ISO-639-1/3; a BCP-47 hint like `en-US` needs its region
            // subtag dropped or the request is rejected outright. Trim and re-check
            // after splitting: a whitespace-only hint is truthy but yields a blank
            // `language_code`, which fails the whole request with a 400 — losing a
            // transcript over a bad hint that is safe to simply omit.
            // Split on `_` too: `langs` is a bare `z.string()`, so a POSIX-style
            // `en_US` validates and reaches an immutable record. Splitting on `-`
            // alone would forward it whole and lose the transcript to a 400.
            const langCode = input.langHint?.split(/[-_]/)[0]?.trim().toLowerCase();
            if (langCode) {
                form.append('language_code', langCode);
            }

            const res = await postForm('/speech-to-text', form);
            const parsed = ScribeResponseSchema.safeParse(await res.json());
            if (!parsed.success) {
                throw new Error(`ElevenLabs Scribe returned invalid response: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}`);
            }
            const body = parsed.data;

            const segments = groupIntoSegments(body.words ?? []);
            const text = body.text?.trim();
            const lang = normalizeLang(body.language_code);

            return {
                transcript: {
                    segments: segments.length > 0
                        ? segments
                        // Timings unavailable (or every word filtered out) but text
                        // came back: the port explicitly allows one whole-clip
                        // segment, which beats discarding a valid transcript.
                        : text
                            ? [{ startMs: 0, endMs: input.durationMs ?? 0, text }]
                            : [],
                    ...(text ? { text } : {}),
                },
                ...(lang ? { lang } : {}),
                model,
            };
        },
    };
}

/**
 * One timed word, or null for an entry that is not speech (`audio_event`, like
 * "(laughs)") or has no usable timing: a word at 0 ms because its start was
 * missing would be a wrong timing, not an absent one.
 */
function toWord(word: ScribeWord): TranscriptWord | null {
    const text = word.text?.trim();
    if (!text || word.type === 'audio_event' || word.start === undefined || word.end === undefined) return null;
    const startMs = toMs(word.start);
    return { startMs, endMs: Math.max(toMs(word.end), startMs), text };
}

/**
 * Group Scribe's word list into sentence-shaped segments.
 *
 * Exported for tests — this is the part of the adapter with real logic, and it
 * is pure, so it is testable without touching the network.
 */
export function groupIntoSegments(words: ScribeWord[]): TranscriptSegment[] {
    const segments: TranscriptSegment[] = [];
    let current: { startMs: number; endMs: number; parts: string[]; words: TranscriptWord[] } | null = null;

    const flush = () => {
        if (!current) return;
        const text = current.parts.join('').trim();
        // Guard the schema's `endMs >= startMs` refinement: a provider that
        // reports a zero-length or inverted span would otherwise produce a
        // record that fails validation at save time.
        if (text) {
            segments.push({
                startMs: current.startMs,
                endMs: Math.max(current.endMs, current.startMs),
                text,
                ...(current.words.length > 0 ? { words: current.words } : {}),
            });
        }
        current = null;
    };

    for (const word of words) {
        // `spacing` entries carry the whitespace BETWEEN words — they are joined
        // into the text below, but must never start a segment or the segment
        // would begin on a gap.
        const raw = word.text ?? '';
        if (!raw) continue;
        const isSpacing = word.type === 'spacing';

        if (!current) {
            if (isSpacing) continue;
            current = { startMs: toMs(word.start), endMs: toMs(word.end), parts: [raw], words: [] };
        } else {
            current.parts.push(raw);
            current.endMs = Math.max(current.endMs, toMs(word.end));
        }

        if (isSpacing) continue;
        const timed = toWord(word);
        if (timed) current.words.push(timed);
        const overlong = current.endMs - current.startMs >= MAX_SEGMENT_MS;
        if (SENTENCE_END.test(raw.trim()) || overlong) flush();
    }
    flush();

    return segments;
}

/**
 * Normalize a provider language code to BCP-47, which is what the
 * `dev.antiphony.audio.transcript` lexicon specifies for `lang`.
 *
 * Scribe reports ISO-639-3 (`eng`, `fra`); BCP-47 requires the SHORTEST
 * available code, so English must be `en`. The Zod type is a bare
 * `z.string()`, so a raw `eng` would validate and get written into a published,
 * immutable record — a silent contract violation that is expensive to correct
 * afterwards, hence normalizing at the adapter boundary.
 *
 * `Intl.getCanonicalLocales` does the mapping natively AND correctly leaves
 * three-letter codes alone when no two-letter form exists (`yue`, `haw` are
 * already canonical), so there is no table to maintain.
 *
 * Exported for tests.
 */
export function normalizeLang(code: string | undefined): string | undefined {
    const raw = code?.trim();
    if (!raw) return undefined;
    try {
        return Intl.getCanonicalLocales(raw)[0] ?? raw;
    } catch {
        // Not a structurally valid tag — pass it through rather than dropping
        // provenance. Better a slightly-off tag than a lost one.
        return raw;
    }
}

/** Scribe reports seconds; the transcript schema is integer milliseconds. */
function toMs(seconds: number | undefined): number {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return 0;
    return Math.round(seconds * 1000);
}
