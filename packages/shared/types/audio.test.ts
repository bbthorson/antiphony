import { describe, it, expect } from 'vitest';
import { SpacePlacementSchema } from './spaces';
import {
    StrongRefSchema,
    ReplyRefSchema,
    AudioEmbedSchema,
    AudioEmbedViewSchema,
    TimedTranscriptSchema,
    AudioPostRecordSchema,
    TranscriptEnrichmentRecordSchema,
    ActorProfileRecordSchema,
    AudioPostViewSchema,
    ViewerStateSchema,
} from './audio';
import { CreateAudioPostRequestSchema } from '../api-codecs';

const STRONGREF = { uri: 'at://did:plc:abc/dev.antiphony.audio.post/3kj', cid: 'bafyabc' };

const AUDIO_EMBED = {
    $type: 'dev.antiphony.embed.audio' as const,
    audio: { $type: 'blob' as const, ref: { $link: 'bafyaudio' }, mimeType: 'audio/webm', size: 1024 },
    durationMs: 12500,
    alt: 'A spoken reply',
    waveform: [0, 50, 100, 25],
};

describe('StrongRef / ReplyRef', () => {
    it('accepts a valid StrongRef', () => {
        expect(StrongRefSchema.parse(STRONGREF)).toEqual(STRONGREF);
    });

    it('rejects a non-at:// uri', () => {
        expect(() => StrongRefSchema.parse({ uri: 'https://x/y', cid: 'b' })).toThrow();
    });

    it('requires both root and parent on a ReplyRef', () => {
        expect(ReplyRefSchema.parse({ root: STRONGREF, parent: STRONGREF })).toBeTruthy();
        expect(() => ReplyRefSchema.parse({ root: STRONGREF })).toThrow();
    });
});

describe('AudioEmbed (record) + AudioEmbedView (hydrated)', () => {
    it('round-trips the stored embed (blob, no transcript)', () => {
        const parsed = AudioEmbedSchema.parse(AUDIO_EMBED);
        expect(parsed.audio.ref.$link).toBe('bafyaudio');
        expect(parsed.durationMs).toBe(12500);
        // The stored embed has no transcript field — it's lifted onto the view.
        expect('transcript' in parsed).toBe(false);
    });

    it('round-trips the hydrated view (signed url + lifted transcript)', () => {
        const view = {
            $type: 'dev.antiphony.embed.audio#view' as const,
            url: 'https://signed.example.com/audio.webm?sig=x',
            durationMs: 12500,
            transcript: { segments: [{ startMs: 0, endMs: 1000, text: 'Hi' }], text: 'Hi' },
        };
        const parsed = AudioEmbedViewSchema.parse(view);
        expect(parsed.url).toContain('signed');
        expect(parsed.transcript?.segments[0].text).toBe('Hi');
    });

    // `url` is what a client hands to `<audio src>`, so a scheme other than
    // http(s) reaching a consumer is stored XSS. The field-level rule and its
    // full case table live in `url.test.ts`; these assert that the SCHEMA
    // actually applies it, which is the part a refactor can silently drop.
    describe('the hydrated view restricts `url` to http(s)', () => {
        const view = (url: string) => ({ $type: 'dev.antiphony.embed.audio#view' as const, url });

        it.each([
            'javascript:alert(1)',
            'data:text/html,<script>alert(1)</script>',
            'file:///etc/passwd',
        ])('rejects %s', (url) => {
            expect(AudioEmbedViewSchema.safeParse(view(url)).success).toBe(false);
        });

        it('accepts the https URL the API actually serves', () => {
            const url = 'https://api.antiphony.dev/api/v1/audio?url=blobs%2Fapp%2Fbafyaudio';
            expect(AudioEmbedViewSchema.parse(view(url)).url).toBe(url);
        });

        it('accepts a plain-http self-hosted base', () => {
            // `ANTIPHONY_PUBLIC_BASE_URL` is http://localhost in development and
            // `audioPlaybackUrl()` builds this value straight off it, so an
            // https-only rule would make the contract unparseable in dev.
            const url = 'http://localhost:8787/api/v1/audio?url=x';
            expect(AudioEmbedViewSchema.parse(view(url)).url).toBe(url);
        });
    });
});

describe('TimedTranscript', () => {
    it('round-trips segments + optional rollup', () => {
        const t = { segments: [{ startMs: 0, endMs: 500, text: 'a' }, { startMs: 500, endMs: 900, text: 'b' }], text: 'a b' };
        expect(TimedTranscriptSchema.parse(t).segments).toHaveLength(2);
    });

    it('allows omitting the text rollup', () => {
        const t = { segments: [{ startMs: 0, endMs: 1, text: 'x' }] };
        expect(TimedTranscriptSchema.parse(t).text).toBeUndefined();
    });
});

describe('AudioPostRecord (single collection; reply-presence discriminator)', () => {
    const base = {
        id: 'post1',
        cid: 'bafyreipost1',
        originAppId: 'demo-app',
        authorId: 'user1',
        text: 'What did you think?',
        embed: AUDIO_EMBED,
        createdAt: new Date('2026-06-26T00:00:00Z'),
    };

    it('round-trips a prompt-kind post (no reply)', () => {
        const parsed = AudioPostRecordSchema.parse({ ...base, kind: 'prompt', title: 'A question' });
        expect(parsed.kind).toBe('prompt');
        expect(parsed.reply).toBeUndefined();
        expect(parsed.title).toBe('A question');
    });

    it('round-trips a reply-kind post (with reply StrongRefs + rootAuthorId)', () => {
        const parsed = AudioPostRecordSchema.parse({
            ...base,
            kind: 'reply',
            text: '',
            reply: { root: STRONGREF, parent: STRONGREF },
            rootAuthorId: 'prompt-author',
        });
        expect(parsed.kind).toBe('reply');
        expect(parsed.reply?.root.cid).toBe('bafyabc');
        // The recipient facet (thread-root author) is stamped on replies.
        expect(parsed.rootAuthorId).toBe('prompt-author');
        // Reply text may be empty (pure-audio reply).
        expect(parsed.text).toBe('');
    });

    it('rejects a reply missing the rootAuthorId recipient facet', () => {
        expect(() =>
            AudioPostRecordSchema.parse({
                ...base,
                kind: 'reply',
                text: '',
                reply: { root: STRONGREF, parent: STRONGREF },
            }),
        ).toThrow(/rootAuthorId/);
    });

    it('rejects a prompt that carries a rootAuthorId (reply-only facet)', () => {
        expect(() =>
            AudioPostRecordSchema.parse({ ...base, kind: 'prompt', rootAuthorId: 'someone' }),
        ).toThrow(/rootAuthorId/);
    });

    it('requires the tenancy key (originAppId)', () => {
        const { originAppId, ...noTenancy } = base;
        void originAppId;
        expect(() => AudioPostRecordSchema.parse({ ...noTenancy, kind: 'prompt' })).toThrow();
    });
});

describe('SpacePlacement (atproto spaces; storage-layer, out of the CID)', () => {
    const placement = { type: 'game.bardcast.space.campaign', skey: '3kcampaign2abc', authorSegment: 'did:plc:abc123' };
    const prompt = {
        id: 'p1', cid: 'bafyreiaaa', originAppId: 'bardcast', authorId: 'dm', kind: 'prompt',
        text: 'the scene', createdAt: new Date('2026-10-07T00:00:00Z'),
    };

    it('accepts a placement, including a DID as the space key', () => {
        expect(SpacePlacementSchema.safeParse(placement).success).toBe(true);
        expect(SpacePlacementSchema.safeParse({ ...placement, skey: 'did:plc:abc123' }).success).toBe(true);
    });

    it('rejects a placement whose parts are not atproto syntax', () => {
        expect(SpacePlacementSchema.safeParse({ ...placement, type: 'campaign' }).success).toBe(false);
        expect(SpacePlacementSchema.safeParse({ ...placement, skey: 'has space' }).success).toBe(false);
        expect(SpacePlacementSchema.safeParse({ ...placement, skey: '..' }).success).toBe(false);
        expect(SpacePlacementSchema.safeParse({ ...placement, authorSegment: 'alice' }).success).toBe(false);
        expect(SpacePlacementSchema.safeParse({ type: placement.type, skey: placement.skey }).success).toBe(false);
    });

    it('is optional on a post record: flat posts carry none', () => {
        expect(AudioPostRecordSchema.safeParse(prompt).success).toBe(true);
        expect(AudioPostRecordSchema.parse({ ...prompt, space: placement }).space).toEqual(placement);
    });
});

describe('TranscriptEnrichmentRecord (platform enrichment, by StrongRef)', () => {
    it('round-trips a transcript enrichment record', () => {
        const rec = {
            id: 'tr1',
            subject: STRONGREF,
            transcript: { segments: [{ startMs: 0, endMs: 1000, text: 'Hello' }] },
            lang: 'en',
            model: 'whisper-x',
            createdAt: new Date('2026-06-26T00:00:00Z'),
        };
        const parsed = TranscriptEnrichmentRecordSchema.parse(rec);
        expect(parsed.subject.uri).toContain('at://');
        expect(parsed.transcript.segments[0].text).toBe('Hello');
    });
});

describe('ActorProfileRecord', () => {
    it('round-trips an all-optional profile', () => {
        expect(ActorProfileRecordSchema.parse({ handle: 'brad', usageIntent: 'Podcaster' }).handle).toBe('brad');
        expect(ActorProfileRecordSchema.parse({})).toEqual({});
    });

    // `rssFeed` is user-authored and gets rendered as a link, so it carries the
    // same rule as the playback URL — a feed is a fetchable web document, and
    // nothing legitimate loses anything to the restriction.
    it.each([
        'javascript:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        'file:///etc/passwd',
    ])('rejects an rssFeed with a %s scheme', (rssFeed) => {
        expect(ActorProfileRecordSchema.safeParse({ rssFeed }).success).toBe(false);
    });

    it('accepts an http(s) feed and trims it', () => {
        expect(ActorProfileRecordSchema.parse({ rssFeed: 'https://example.com/feed.xml' }).rssFeed)
            .toBe('https://example.com/feed.xml');
        expect(ActorProfileRecordSchema.parse({ rssFeed: '  http://example.com/feed.xml  ' }).rssFeed)
            .toBe('http://example.com/feed.xml');
    });
});

describe('AudioPostView (record + viewer state)', () => {
    it('round-trips a hydrated view with embed view + viewer', () => {
        const view = {
            uri: 'at://did:plc:abc/dev.antiphony.audio.post/3kj',
            cid: 'bafyreiview',
            kind: 'prompt' as const,
            authorId: 'user1',
            authorDid: 'did:web:voxpop.audio',
            record: { text: 'Q?', title: 'A question', createdAt: new Date('2026-06-26T00:00:00Z') },
            embed: {
                $type: 'dev.antiphony.embed.audio#view' as const,
                url: 'https://signed.example.com/a.webm',
            },
            viewer: { isAuthor: true },
        };
        const parsed = AudioPostViewSchema.parse(view);
        expect(parsed.viewer.isAuthor).toBe(true);
        expect(parsed.embed?.url).toContain('signed');
        expect(parsed.authorId).toBe('user1');
        expect(parsed.authorDid).toBe('did:web:voxpop.audio');
    });

    it('defaults viewer.isAuthor to false', () => {
        expect(ViewerStateSchema.parse({}).isAuthor).toBe(false);
    });
});

describe('CreateAudioPostRequest codec', () => {
    it('defaults text to empty string and accepts a reply', () => {
        const parsed = CreateAudioPostRequestSchema.parse({
            embed: AUDIO_EMBED,
            reply: { root: STRONGREF, parent: STRONGREF },
        });
        expect(parsed.text).toBe('');
        expect(parsed.reply?.parent.uri).toContain('at://');
    });

    it('accepts a prompt create (title + text, no reply)', () => {
        const parsed = CreateAudioPostRequestSchema.parse({ text: 'desc', title: 'Headline', embed: AUDIO_EMBED });
        expect(parsed.title).toBe('Headline');
        expect(parsed.reply).toBeUndefined();
    });

    it('rejects a reply with a title', () => {
        expect(() => CreateAudioPostRequestSchema.parse({
            embed: AUDIO_EMBED, reply: { root: STRONGREF, parent: STRONGREF }, title: 'nope',
        })).toThrow();
    });

    it('rejects a completely empty post (no text, no embed)', () => {
        expect(() => CreateAudioPostRequestSchema.parse({ text: '   ' })).toThrow();
    });

    it('accepts rootAuthorId on a reply', () => {
        const parsed = CreateAudioPostRequestSchema.parse({
            embed: AUDIO_EMBED,
            reply: { root: STRONGREF, parent: STRONGREF },
            rootAuthorId: 'user-root-1',
        });
        expect(parsed.rootAuthorId).toBe('user-root-1');
    });

    it('rejects rootAuthorId on a prompt', () => {
        expect(() => CreateAudioPostRequestSchema.parse({
            text: 'a prompt',
            rootAuthorId: 'user-root-1',
        })).toThrow(/rootAuthorId/);
    });

    it('rejects empty or whitespace-only rootAuthorId on a reply', () => {
        for (const rootAuthorId of ['', '   ']) {
            expect(() => CreateAudioPostRequestSchema.parse({
                embed: AUDIO_EMBED,
                reply: { root: STRONGREF, parent: STRONGREF },
                rootAuthorId,
            })).toThrow();
        }
    });
});

describe('cross-field invariants (Gemini #680)', () => {
    const base = {
        id: 'p', cid: 'bafyreip', originAppId: 'demo-app', authorId: 'u', embed: AUDIO_EMBED,
        text: 'x', createdAt: new Date('2026-06-26T00:00:00Z'),
    };

    it('rejects kind=reply without a reply ref', () => {
        expect(() => AudioPostRecordSchema.parse({ ...base, kind: 'reply' })).toThrow();
    });

    it('rejects kind=reply that carries a title', () => {
        expect(() => AudioPostRecordSchema.parse({
            ...base, kind: 'reply', title: 'no', reply: { root: STRONGREF, parent: STRONGREF },
        })).toThrow();
    });

    it('rejects kind=prompt that carries a reply ref', () => {
        expect(() => AudioPostRecordSchema.parse({
            ...base, kind: 'prompt', reply: { root: STRONGREF, parent: STRONGREF },
        })).toThrow();
    });

    it('rejects a transcript segment with endMs < startMs', () => {
        expect(() => TimedTranscriptSchema.parse({ segments: [{ startMs: 1000, endMs: 500, text: 'x' }] })).toThrow();
    });
});
