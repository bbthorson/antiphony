import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
    INTENT_SET,
    QUALITY_SET,
    RELEVANCE_SET,
    toPerMilleDistribution,
} from '@antiphony/core/assess/question-sets';
import { logger } from '../../../lib/logger.js';
import { setWorkersAiForTest } from './binding.js';
import { buildState, parseClefResponse, toClefQuestions, workersAiAssessor } from './assessor.js';

const MODEL_VAR = 'WORKERS_AI_ASSESS_MODEL';
let savedModelVar: string | undefined;

beforeEach(() => {
    process.env.LOG_LEVEL = 'silent';
    savedModelVar = process.env[MODEL_VAR];
    delete process.env[MODEL_VAR];
    setWorkersAiForTest(undefined);
});

afterEach(() => {
    if (savedModelVar === undefined) delete process.env[MODEL_VAR];
    else process.env[MODEL_VAR] = savedModelVar;
    setWorkersAiForTest(undefined);
});

/** Answers in the shapes the live model returns. Score levels are keyed by 0-based index. */
const noul = (p: number) => ({ type: 'noul', noul: p });
const score = (levels: number[]) => ({
    type: 'score',
    score: levels.reduce((acc, p, i) => acc + p * i, 0),
    legend: Object.fromEntries(levels.map((_, i) => [String(i), String(i + 1)])),
    probabilities: Object.fromEntries(levels.map((p, i) => [String(i), p])),
    confidence: 0.3,
});

/** A reply recorded from `@cf/cloudflare/clef-flash` on 2027-01-02, for an invented sentence. */
const RECORDED = {
    model: 'clef-flash',
    answers: {
        'quality.speech': { type: 'noul', noul: 0.9591 },
        'quality.intelligible': {
            type: 'score',
            score: 3.369,
            legend: { '0': '1', '1': '2', '2': '3', '3': '4', '4': '5' },
            probabilities: { '0': 0.0128, '1': 0.0227, '2': 0.0847, '3': 0.3421, '4': 0.5377 },
            confidence: 0.2674,
        },
        'relevance.answers': {
            type: 'choice',
            choice: 'yes',
            probabilities: { yes: 0.6104, partly: 0.1039, no: 0.2857 },
            confidence: 0.1975,
        },
    },
    usage: { input_tokens: 379, output_tokens: 0 },
};

describe('workersAiAssessor', () => {
    it('reads a recorded live reply, with score levels shifted from index to label', () => {
        const questions = [QUALITY_SET.questions[0]!, QUALITY_SET.questions[1]!, RELEVANCE_SET.questions[0]!];
        expect(parseClefResponse(RECORDED, questions, 'm')).toEqual({
            'quality.speech': { distribution: { true: 0.9591, false: expect.closeTo(0.0409, 6) }, top: 'true' },
            'quality.intelligible': {
                distribution: { '1': 0.0128, '2': 0.0227, '3': 0.0847, '4': 0.3421, '5': 0.5377 },
                top: '5',
            },
            'relevance.answers': { distribution: { yes: 0.6104, partly: 0.1039, no: 0.2857 }, top: 'yes' },
        });
    });

    it('answers the two intent questions independently', async () => {
        setWorkersAiForTest({
            run: async () => ({ answers: { 'intent.todo': noul(0.9), 'intent.addressed': noul(0.8) } }),
        });
        const { answers } = await workersAiAssessor().assess({ text: 'x', questions: INTENT_SET.questions });
        expect(answers['intent.todo']!.top).toBe('true');
        expect(answers['intent.addressed']!.top).toBe('true');
    });

    describe('never logs a transcript or an answer, or puts one in an error', () => {
        const SECRET = 'call the clinic about my results';
        const logged = () =>
            (['debug', 'info', 'warn', 'error'] as const).map((level) =>
                vi.spyOn(logger, level).mockImplementation(() => undefined),
            );
        const contents = (spies: ReturnType<typeof logged>) => JSON.stringify(spies.flatMap((s) => s.mock.calls));
        afterEach(() => vi.restoreAllMocks());

        it('on success, truncation included', async () => {
            const spies = logged();
            setWorkersAiForTest({
                run: async () => ({ answers: { 'intent.todo': noul(0.8123), 'intent.addressed': noul(0.1) } }),
            });
            await workersAiAssessor().assess({ text: SECRET.repeat(2_000), questions: INTENT_SET.questions });
            expect(contents(spies)).toContain('truncated');
            expect(contents(spies)).not.toMatch(/clinic|0\.8123/);
        });

        it('when the provider quotes the input back in its error', async () => {
            const spies = logged();
            setWorkersAiForTest({
                run: async () => {
                    throw new Error(`3030: invalid state "${SECRET}"`);
                },
            });
            const err = await workersAiAssessor()
                .assess({ text: SECRET, questions: INTENT_SET.questions })
                .catch((e: unknown) => e as Error);
            expect(err).toMatchObject({ message: 'Workers AI @cf/cloudflare/clef-flash call failed (code 3030)' });
            expect((err as Error).cause).toBeUndefined();
            expect(contents(spies)).not.toContain('clinic');
        });

        it('when the answer has a shape it does not know', () => {
            const spies = logged();
            expect(() =>
                parseClefResponse({ answers: { 'intent.todo': { said: SECRET } } }, INTENT_SET.questions, 'm'),
            ).toThrow(/^Workers AI m returned invalid boolean answer for "intent.todo"$/);
            expect(contents(spies)).not.toContain('clinic');
        });
    });

    it('maps Clef noul, choice, and score responses to AssessResult and uses default clef-flash model', async () => {
        const run = vi.fn(async () => ({
            answers: {
                'quality.speech': noul(0.92),
                'quality.intelligible': score([0.02, 0.03, 0.1, 0.25, 0.6]),
                'quality.substantive': noul(0.8),
                'relevance.answers': { type: 'choice', choice: 'yes', probabilities: { yes: 0.7, partly: 0.2, no: 0.1 }, confidence: 0.2 },
                'relevance.on_topic': score([0.05, 0.05, 0.1, 0.3, 0.5]),
            },
        }));
        setWorkersAiForTest({ run });

        const questions = [...QUALITY_SET.questions, ...RELEVANCE_SET.questions];
        const result = await workersAiAssessor().assess({
            text: 'My favorite book is Dune.',
            parent: { text: 'What is your favorite book?' },
            questions,
        });

        expect(run).toHaveBeenCalledTimes(1);
        expect(run).toHaveBeenCalledWith('@cf/cloudflare/clef-flash', expect.objectContaining({ model: 'clef-flash' }));
        expect(result.model).toBe('@cf/cloudflare/clef-flash');
        expect(result.answers['quality.speech']).toEqual({
            distribution: { true: 0.92, false: expect.closeTo(0.08, 6) },
            top: 'true',
        });
        expect(result.answers['relevance.answers']).toEqual({
            distribution: { yes: 0.7, partly: 0.2, no: 0.1 },
            top: 'yes',
        });
        expect(result.answers['quality.intelligible']!.top).toBe('5');

        // Verify per-mille conversion sums cleanly without exceeding 1000.
        for (const ans of Object.values(result.answers)) {
            const perMille = toPerMilleDistribution(ans.distribution);
            const total = perMille.reduce((acc, o) => acc + o.probability, 0);
            expect(total).toBe(1000);
            for (const o of perMille) {
                expect(Number.isInteger(o.probability)).toBe(true);
                expect(o.probability).toBeGreaterThanOrEqual(0);
                expect(o.probability).toBeLessThanOrEqual(1000);
            }
        }
    });

    it('honors modelOverride over WORKERS_AI_ASSESS_MODEL', async () => {
        process.env[MODEL_VAR] = '@cf/cloudflare/clef';
        const run = vi.fn(async () => ({
            answers: {
                'quality.speech': noul(0.9),
            },
        }));
        setWorkersAiForTest({ run });

        const res = await workersAiAssessor('@cf/cloudflare/clef-omni').assess({
            text: 'hello',
            questions: [QUALITY_SET.questions[0]!],
        });
        expect(run).toHaveBeenCalledWith('@cf/cloudflare/clef-omni', expect.objectContaining({ model: 'clef-omni' }));
        expect(res.model).toBe('@cf/cloudflare/clef-omni');
    });

    it('throws when Clef omits an answer for any requested question', () => {
        expect(() =>
            parseClefResponse(
                { answers: { 'quality.speech': noul(0.9) } },
                QUALITY_SET.questions,
                '@cf/cloudflare/clef-flash',
            ),
        ).toThrow(/omitted answer for question "quality.intelligible"/);
    });

    it('truncates excessively long state defensively without failing', () => {
        const longText = 'a'.repeat(60_000);
        const { state, truncated } = buildState({
            text: longText,
            questions: QUALITY_SET.questions,
        });
        expect(truncated).toBe(true);
        expect(state.length).toBe(48_000);
    });

    it('maps core questions to Clef noul/choice/score schema', () => {
        const mapped = toClefQuestions([
            QUALITY_SET.questions[0]!,
            QUALITY_SET.questions[1]!,
            RELEVANCE_SET.questions[0]!,
        ]);
        expect(mapped['quality.speech']).toEqual({
            type: 'noul',
            instructions: QUALITY_SET.questions[0]!.prompt,
        });
        expect(mapped['quality.intelligible']).toEqual({
            type: 'score',
            instructions: QUALITY_SET.questions[1]!.prompt,
            criteria: ['1', '2', '3', '4', '5'],
        });
        expect(mapped['relevance.answers']).toEqual({
            type: 'choice',
            instructions: RELEVANCE_SET.questions[0]!.prompt,
            criteria: { yes: 'yes', partly: 'partly', no: 'no' },
        });
    });
});
