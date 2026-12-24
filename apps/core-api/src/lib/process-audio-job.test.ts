import { describe, it, expect, vi, beforeEach } from 'vitest';

const processMock = vi.fn();
const audioProcessingServiceCtor = vi.fn();
const resolveProvidersMock = vi.fn();
const servicesForMock = vi.fn();

vi.mock('@antiphony/core/services/audio-processing', () => ({
    PROCESSING_LEASE_MS: 20 * 60 * 1000,
    AudioProcessingService: class MockAudioProcessingService {
        constructor(...args: unknown[]) {
            audioProcessingServiceCtor(...args);
        }
        process = processMock;
        hasPendingWork = async () => true;
    },
}));

vi.mock('./audio-processing.js', () => ({
    resolveProviders: resolveProvidersMock,
}));

vi.mock('../composition.js', () => ({
    servicesFor: servicesForMock,
}));

process.env.LOG_LEVEL = 'silent';

const { runProcessingJob, shouldRetry } = await import('./process-audio-job.js');

const hostedDeps = { kind: 'hosted-deps' };
const remoteDeps = { kind: 'remote-deps' };
const providers = { kind: 'providers' };
const notifier = { kind: 'notifier' };

beforeEach(() => {
    vi.resetAllMocks();
    servicesForMock.mockReturnValue({
        audioProcessingDeps: hostedDeps,
        remoteProcessingDeps: remoteDeps,
        notifier,
    });
    resolveProvidersMock.mockReturnValue(providers);
});

describe('shouldRetry', () => {
    it('returns true only for threw outcomes and false for ran and invalid', () => {
        expect(shouldRetry({ outcome: 'threw', err: new Error('db down') })).toBe(true);
        expect(shouldRetry({ outcome: 'ran', ran: true })).toBe(false);
        expect(shouldRetry({ outcome: 'ran', ran: false, pending: true })).toBe(false);
        expect(shouldRetry({ outcome: 'invalid' })).toBe(false);
    });
});

describe('runProcessingJob', () => {
    it('classifies malformed payloads as invalid (non-retryable) without touching services', async () => {
        const result = await runProcessingJob({ originAppId: '' }, undefined);

        expect(result).toEqual({ outcome: 'invalid' });
        expect(shouldRetry(result)).toBe(false);
        expect(servicesForMock).not.toHaveBeenCalled();
    });

    it('runs hosted post processing via audioProcessingDeps and services.notifier', async () => {
        processMock.mockResolvedValueOnce(true);

        const result = await runProcessingJob(
            { originAppId: 'did:web:did.voxpop.audio', postId: 'post-1' },
            undefined,
            { messageId: 'msg-1' },
        );

        expect(result).toEqual({ outcome: 'ran', ran: true });
        expect(shouldRetry(result)).toBe(false);
        expect(resolveProvidersMock).toHaveBeenCalledWith('did:web:did.voxpop.audio');
        expect(audioProcessingServiceCtor).toHaveBeenCalledWith(
            hostedDeps,
            providers,
            expect.anything(),
            notifier,
        );
        expect(processMock).toHaveBeenCalledWith('did:web:did.voxpop.audio', 'post-1');
    });

    it('classifies a declined lease (ran: false) as non-retryable', async () => {
        processMock.mockResolvedValueOnce(false);

        const result = await runProcessingJob({ originAppId: 'did:web:did.voxpop.audio', postId: 'post-2' }, undefined);

        expect(result).toEqual({ outcome: 'ran', ran: false, pending: true });
        expect(shouldRetry(result)).toBe(false);
    });

    it('classifies an exception escaping process() as threw (retryable)', async () => {
        const err = new Error('postgres timeout');
        processMock.mockRejectedValueOnce(err);

        const result = await runProcessingJob({ originAppId: 'did:web:did.voxpop.audio', postId: 'post-4' }, undefined);

        expect(result).toEqual({ outcome: 'threw', err });
        expect(shouldRetry(result)).toBe(true);
    });

    it('wires remoteProcessingDeps for remoteUri jobs', async () => {
        processMock.mockResolvedValueOnce(true);
        const remoteUri = 'at://did:plc:abc/dev.antiphony.audio.post/rkey1';

        const result = await runProcessingJob(
            { originAppId: 'did:web:did.bardcast.app', remoteUri },
            undefined,
        );

        expect(result).toEqual({ outcome: 'ran', ran: true });
        expect(resolveProvidersMock).toHaveBeenCalledWith('did:web:did.bardcast.app');
        expect(audioProcessingServiceCtor).toHaveBeenCalledWith(
            remoteDeps,
            providers,
            expect.anything(),
            notifier,
        );
        expect(processMock).toHaveBeenCalledWith('did:web:did.bardcast.app', remoteUri);
    });
});
