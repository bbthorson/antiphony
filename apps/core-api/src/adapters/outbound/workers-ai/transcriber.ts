import { z } from 'zod';
import type { TranscriberPort, TranscriptionInput, TranscriptionResult } from '@antiphony/core/ports/transcription';
import type { TranscriptSegment, TranscriptWord } from 'shared/types/audio';
import { logger } from '../../../lib/logger.js';
import { normalizeLang } from '../elevenlabs/transcriber.js';
import { workersAi } from './binding.js';

/**
 * Whisper on Cloudflare Workers AI — a `TranscriberPort` that runs inside the
 * Worker through its own `AI` binding, so audio never leaves Cloudflare and
 * there is no vendor key to hold.
 *
 * Whisper returns sentence-ish SEGMENTS with second-based timings, which is
 * already the `TimedTranscript` shape, so unlike Scribe there is no word
 * grouping here — only a unit conversion and the same guards the Scribe
 * adapter applies (non-negative, `endMs >= startMs`, BCP-47 `lang`).
 *
 * A factory for the same reason `elevenLabsTranscriber` is one: a tenant's
 * model (the processing profile's `transcribe.model`) is closed over at wiring time and never
 * crosses the port.
 */

const DEFAULT_MODEL = '@cf/openai/whisper-large-v3-turbo';

/** `<VENDOR>_<CAPABILITY>_MODEL`, per `specs/provider-selection.md`. */
const MODEL_VAR = 'WORKERS_AI_STT_MODEL';

const WhisperWordSchema = z.object({
    word: z.string().optional(),
    start: z.number().optional(),
    end: z.number().optional(),
});

/**
 * Only the fields we read. Everything optional and non-strict: a model that
 * drops `segments` should still yield its `text`, and one that adds fields
 * should not fail the parse.
 */
const WhisperOutputSchema = z.object({
    text: z.string().optional(),
    segments: z
        .array(
            z.object({
                start: z.number().optional(),
                end: z.number().optional(),
                text: z.string().optional(),
                words: z.array(WhisperWordSchema).optional(),
            }),
        )
        .optional(),
    transcription_info: z.object({ language: z.string().optional() }).optional(),
});

export function workersAiTranscriber(modelOverride?: string): TranscriberPort {
    return {
        async transcribe(input: TranscriptionInput): Promise<TranscriptionResult> {
            const ai = workersAi();
            // `available()` guards this in the registry; a throw here settles
            // the stage `failed` rather than saving an empty transcript.
            if (!ai) throw new Error('Workers AI binding (AI) is not bound');

            const model = modelOverride ?? (process.env[MODEL_VAR]?.trim() || DEFAULT_MODEL);

            // Whisper takes ISO-639-1. Same trimming as the Scribe adapter: a
            // BCP-47 or POSIX hint (`en-US`, `en_US`) keeps its language only.
            const language = input.langHint?.split(/[-_]/)[0]?.trim().toLowerCase();

            const initialPrompt = buildInitialPrompt(input.hints);

            const raw = await ai.run(model, {
                audio: bytesToBase64(input.bytes),
                ...(language ? { language } : {}),
                // Whisper conditions its spelling on this text, which is how a
                // show name it has never heard comes out right. Cloudflare
                // documents it as "a text prompt to help provide context to
                // the model on the contents of the audio".
                ...(initialPrompt ? { initial_prompt: initialPrompt } : {}),
                // Voice replies routinely open and close on silence, which is
                // where Whisper hallucinates; VAD trims it before decoding.
                vad_filter: true,
            });

            const parsed = WhisperOutputSchema.safeParse(raw);
            if (!parsed.success) {
                logger.error({ model, issues: parsed.error.issues }, '[workers-ai] unexpected Whisper output shape');
                throw new Error(`Workers AI ${model} returned an unexpected shape`);
            }

            const body = parsed.data;
            const segments = toSegments(body.segments ?? []);
            const text = body.text?.trim();
            const lang = normalizeLang(body.transcription_info?.language);

            return {
                transcript: {
                    segments: segments.length > 0
                        ? segments
                        : text
                            ? [{ startMs: 0, endMs: input.durationMs ?? 0, text }]
                            : [],
                    ...(text ? { text } : {}),
                },
                ...(lang ? { lang } : {}),
                model,
                // Whisper always conditions on `initial_prompt` when sent.
                ...(initialPrompt ? { hinted: true } : {}),
            };
        },
    };
}

/**
 * Whisper's prompt budget is about 224 tokens, and it keeps the END of an
 * over-long prompt. 600 characters is roughly 150 English tokens: inside the
 * budget with room to spare, and the cut is ours, at a word, from the end
 * rather than Whisper's from the start, so the first (highest-priority) hints
 * survive.
 */
export const MAX_INITIAL_PROMPT_CHARS = 600;

/**
 * Turn hints into Whisper's `initial_prompt`: trimmed, empty and duplicate
 * (case-insensitive) hints dropped, joined as sentences, and cut to
 * `MAX_INITIAL_PROMPT_CHARS` at a word boundary. Undefined when there is
 * nothing to send.
 *
 * Sentences rather than a bare word list: Whisper treats the prompt as text
 * that came before the audio, and a list of words reads to it as a list, which
 * it may continue. Exported for tests.
 */
export function buildInitialPrompt(hints: readonly string[] | undefined): string | undefined {
    if (!hints) return undefined;
    const seen = new Set<string>();
    const kept: string[] = [];
    for (const hint of hints) {
        const text = hint.replace(/\s+/g, ' ').trim();
        const key = text.toLowerCase();
        if (!text || seen.has(key)) continue;
        seen.add(key);
        kept.push(/[.!?]$/.test(text) ? text : `${text}.`);
    }
    if (kept.length === 0) return undefined;

    const joined = kept.join(' ');
    if (joined.length <= MAX_INITIAL_PROMPT_CHARS) return joined;
    const cut = joined.slice(0, MAX_INITIAL_PROMPT_CHARS);
    const lastSpace = cut.lastIndexOf(' ');
    return (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trim();
}

/** Exported for tests. Whisper reports seconds; the schema is integer ms. */
export function toSegments(
    raw: ReadonlyArray<{
        start?: number;
        end?: number;
        text?: string;
        words?: ReadonlyArray<z.infer<typeof WhisperWordSchema>>;
    }>,
): TranscriptSegment[] {
    const segments: TranscriptSegment[] = [];
    for (const seg of raw) {
        const text = seg.text?.trim();
        if (!text) continue;
        const startMs = toMs(seg.start);
        const words = toWords(seg.words ?? []);
        segments.push({
            startMs,
            endMs: Math.max(toMs(seg.end), startMs),
            text,
            ...(words.length > 0 ? { words } : {}),
        });
    }
    return segments;
}

/** Whisper's timed words. One with no timing is left out rather than put at 0 ms. */
function toWords(raw: ReadonlyArray<z.infer<typeof WhisperWordSchema>>): TranscriptWord[] {
    const words: TranscriptWord[] = [];
    for (const word of raw) {
        const text = word.word?.trim();
        if (!text || word.start === undefined || word.end === undefined) continue;
        const startMs = toMs(word.start);
        words.push({ startMs, endMs: Math.max(toMs(word.end), startMs), text });
    }
    return words;
}

function toMs(seconds: number | undefined): number {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return 0;
    return Math.round(seconds * 1000);
}

/**
 * Base64 without `Buffer` (not guaranteed on workerd) and without spreading the
 * whole array into one `String.fromCharCode` call, which overflows the stack
 * on a few hundred KB of audio.
 */
export function bytesToBase64(bytes: Uint8Array): string {
    const CHUNK = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += CHUNK) {
        binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
    }
    return btoa(binary);
}
