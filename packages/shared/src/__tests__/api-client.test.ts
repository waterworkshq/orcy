import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { inspect } from 'node:util';
import { createApiClient, ApiClientError, type RequestOptions } from '../api-client.js';

const BASE_URL = 'http://localhost:9999';

describe('createApiClient', () => {
  let client: ReturnType<typeof createApiClient>;

  beforeEach(() => {
    client = createApiClient({
      baseUrl: BASE_URL,
      timeoutMs: 2000,
      maxRetries: 2,
      baseDelay: 10,
      maxDelay: 50,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('ApiClientError', () => {
    it('formats message as "API {status}: {message}"', () => {
      const err = new ApiClientError(404, 'Not Found');
      expect(err.message).toBe('API 404: Not Found');
      expect(err.status).toBe(404);
      expect(err.name).toBe('ApiClientError');
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(ApiClientError);
    });
  });

  describe('successful responses', () => {
    it('returns parsed JSON for 200', async () => {
      const body = { id: 'abc', title: 'test' };
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
      const result = await client.get<{ id: string }>('/tasks');
      expect(result).toEqual(body);
    });

    it('returns undefined for 204', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(null, { status: 204 }),
      );
      const result = await client.delete('/tasks/123');
      expect(result).toBeUndefined();
    });
  });

  describe('HTTP error responses', () => {
    it('throws ApiClientError for non-retryable status', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('Bad Request', { status: 400 }),
      );
      try {
        await client.get('/fail');
        expect.unreachable('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(ApiClientError);
        expect((err as ApiClientError).status).toBe(400);
        expect((err as ApiClientError).message).toBe('API 400: Bad Request');
      }
    });

    it('retries and eventually throws ApiClientError for 500', async () => {
      vi.useFakeTimers();
      try {
        vi.spyOn(Math, 'random').mockReturnValue(0);
        const startedAt = Date.now();
        const attemptTimes: number[] = [];
        const mockFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
          attemptTimes.push(Date.now() - startedAt);
          return new Response(`Attempt ${attemptTimes.length} failed`, { status: 500 });
        });

        const result = client.get('/fail').catch((error: unknown) => error);
        await vi.runAllTimersAsync();

        expect(attemptTimes).toEqual([0, 5, 15]);
        const error = await result;
        expect(error).toBeInstanceOf(ApiClientError);
        expect(error).toMatchObject({ status: 500, message: 'API 500: Attempt 3 failed' });

        mockFetch.mockClear().mockImplementation(async () => new Response('Bad Request', { status: 400 }));
        const badRequest = client.get('/fail').catch((error: unknown) => error);
        await vi.runAllTimersAsync();

        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(await badRequest).toMatchObject({ status: 400 });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('network failure after max retries', () => {
    it('wraps network TypeError in ApiClientError with status 0', async () => {
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(
        new TypeError('fetch failed'),
      );
      try {
        await client.get('/network-fail');
        expect.unreachable('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(ApiClientError);
        expect((err as ApiClientError).status).toBe(0);
        expect((err as ApiClientError).message).toContain('fetch failed');
      }
    });

    it('preserves original TypeError as cause', async () => {
      const networkError = new TypeError('fetch failed');
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(networkError);
      try {
        await client.get('/network-fail');
        expect.unreachable('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(ApiClientError);
        expect((err as ApiClientError).cause).toBe(networkError);
      }
    });
  });

  describe('timeout', () => {
    it('throws ApiClientError with status 408 on abort', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
        return new Promise((_resolve, reject) => {
          setTimeout(() => reject(new DOMException('The operation was aborted', 'AbortError')), 50);
        });
      });
      const slowClient = createApiClient({
        baseUrl: BASE_URL,
        timeoutMs: 10,
        maxRetries: 0,
      });
      try {
        await slowClient.get('/slow');
        expect.unreachable('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(ApiClientError);
        expect((err as ApiClientError).status).toBe(408);
      }
    });
  });

  describe('request methods', () => {
    it('POST sends body as JSON', async () => {
      const body = { title: 'new task' };
      const mockFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ id: '1', ...body }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        }),
      );
      await client.post('/tasks', body);
      expect(mockFetch).toHaveBeenCalledWith(
        `${BASE_URL}/tasks`,
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify(body),
          headers: expect.objectContaining({ 'Content-Type': 'application/json' }),
        }),
      );
    });

    it('does not set Content-Type when body is undefined', async () => {
      const mockFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
      await client.get('/tasks');
      const callArgs = mockFetch.mock.calls[0][1] as Record<string, unknown>;
      expect(callArgs.headers).toEqual({});
    });
  });

  describe('replay policy', () => {
    const config = { baseUrl: BASE_URL, maxRetries: 1, baseDelay: 1 };

    function connectionError(code: string) {
      return Object.assign(new Error(code), { code });
    }

    it.each([
      { cause: connectionError('UND_ERR_CONNECT_TIMEOUT'), uncertain: false },
      { cause: new AggregateError([connectionError('ECONNREFUSED'), connectionError('EHOSTUNREACH')]), uncertain: false },
      { cause: new AggregateError([connectionError('ECONNREFUSED'), connectionError('UND_ERR_SOCKET')]), uncertain: true },
      { cause: new AggregateError([]), uncertain: true },
      { cause: new Error('unknown cause'), uncertain: true },
    ])('classifies a fetch failure on an unsafe write (uncertain=$uncertain)', async ({ cause, uncertain }) => {
      const fetchError = new TypeError('fetch failed', { cause });
      const mockFetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(fetchError);
      const client = createApiClient({ ...config, replayPolicy: 'safe-methods' });
      const result = await client.post('/write', {}).catch((error: unknown) => error);
      expect(result).toMatchObject({ status: 0, cause: fetchError });
      expect((result as ApiClientError).outcomeUncertain).toBe(uncertain ? true : undefined);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('keeps a served HTTP 408 distinct from a client deadline', async () => {
      const mockFetch = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response('Request Timeout', { status: 408 }));
      const client = createApiClient({ ...config, replayPolicy: 'safe-methods' });
      const result = await client.post('/write', {}).catch((error: unknown) => error);
      expect(result).toMatchObject({ status: 408, message: 'API 408: Request Timeout' });
      expect(result).not.toHaveProperty('outcomeUncertain');
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('does not mark a serialization abort as a dispatched write', async () => {
      const mockFetch = vi.spyOn(globalThis, 'fetch');
      const client = createApiClient({ ...config, replayPolicy: 'safe-methods' });
      const result = await client.post('/write', {
        toJSON() { throw new DOMException('serialization aborted', 'AbortError'); },
      }).catch((error: unknown) => error);
      expect(result).toBeInstanceOf(ApiClientError);
      expect(result).not.toHaveProperty('outcomeUncertain');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('preserves the legacy retry contract when policy is omitted', async () => {
      const mockFetch = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response('Unavailable', { status: 503 }))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));
      await expect(createApiClient(config).post('/write')).resolves.toBeUndefined();
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('does not infer replay safety for %s from a header', async (method) => {
      const mockFetch = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response('Unavailable', { status: 503 }));
      const client = createApiClient({ ...config, replayPolicy: 'safe-methods' });
      await expect(client.request(method, '/write', {
        headers: { 'Idempotency-Key': 'ignored-by-destination' },
      })).rejects.toMatchObject({ status: 503, outcomeUncertain: true });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('sends no request when the body of a replay-safe write fails to serialize', async () => {
      const mockFetch = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(null, { status: 204 }));
      const cause = new TypeError('Cannot serialize this body');
      const client = createApiClient({ ...config, replayPolicy: 'safe-methods' });
      const result = await client.request('POST', '/write', {
        body: { toJSON() { throw cause; } },
        replayPolicy: 'replay-safe',
      }).then(() => undefined, (error: unknown) => error);
      expect(mockFetch).not.toHaveBeenCalled();
      expect(result).toMatchObject({ status: 0, cause });
    });

    it('retains the first body and key throughout an explicit replay', async () => {
      const body = { title: 'original' };
      const headers = { 'Idempotency-Key': 'original' };
      const options: RequestOptions = { body, headers, replayPolicy: 'replay-safe' };
      const mockFetch = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => {
        body.title = 'modified';
        options.body = undefined;
        headers['Idempotency-Key'] = 'modified';
        return new Response('Unavailable', { status: 503 });
      }).mockResolvedValueOnce(new Response(null, { status: 204 }));
      const client = createApiClient({ ...config, replayPolicy: 'safe-methods' });
      await expect(client.request('POST', '/write', options)).resolves.toBeUndefined();
      expect(mockFetch).toHaveBeenNthCalledWith(2, `${BASE_URL}/write`, expect.objectContaining({
        body: '{"title":"original"}',
        headers: expect.objectContaining({ 'Idempotency-Key': 'original', 'Content-Type': 'application/json' }),
      }));
    });

    describe('unreadable successful body', () => {
      const safe = () => createApiClient({ ...config, replayPolicy: 'safe-methods' });
      // V8 quotes the first ten body characters in its JSON parse error, so the marker fits.
      const MARKER = 'BODY-MARK';
      const uncertain = 'API 0: The Orcy API response body could not be read. The write outcome is uncertain. Check Orcy for the result before retrying.';
      const shapes = [
        ['HTML', SyntaxError, () => new Response(`${MARKER}<html></html>`, { status: 200, headers: { 'content-type': 'text/html' } })],
        ['invalid JSON', SyntaxError, () => new Response(`{"title":"${MARKER}"`, { status: 200 })],
        ['empty', SyntaxError, () => new Response(null, { status: 200 })],
        ['truncated', TypeError, () => new Response(new ReadableStream({
          start: (controller) => {
            controller.enqueue(new TextEncoder().encode(`{"title":"${MARKER}`));
            controller.error(new TypeError('terminated'));
          },
        }), { status: 200 })],
      ] as const;

      it.each(shapes)('reports one uncertain write for a non-replayable 2xx body that is %s', async (_shape, _raw, respond) => {
        const mockFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(respond());
        const result = await safe().post('/write', { title: 'synthetic' }).catch((error: unknown) => error);
        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(result).toMatchObject({ status: 0, message: uncertain, outcomeUncertain: true });
        // Nothing of the raw error is kept, so no serializer of the error can quote the body.
        expect([String(result), (result as Error).stack, inspect(result), JSON.stringify(result)].join('\n'))
          .not.toMatch(/BODY-MARK|Unexpected|JSON at position|terminated/);
        expect(result).not.toHaveProperty('cause');
      });

      it.each([
        ['a safe read', () => safe().get('/write')],
        ['a no-policy client', () => createApiClient(config).post('/write', {})],
        ['an explicit replay-safe write', () => safe().request('POST', '/write', { body: {}, replayPolicy: 'replay-safe' })],
      ] as const)('keeps every raw body error for %s, without a retry', async (_caller, send) => {
        for (const [shape, raw, respond] of shapes) {
          vi.restoreAllMocks();
          const mockFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(respond());
          const result = await send().catch((error: unknown) => error);
          expect(result, shape).toBeInstanceOf(raw);
          expect(result, shape).not.toBeInstanceOf(ApiClientError);
          expect(mockFetch, shape).toHaveBeenCalledTimes(1);
          // Control: the raw error does quote the body that the uncertain write withholds.
          if (shape === 'HTML') expect((result as SyntaxError).message).toContain(MARKER);
        }
      });

      it.each([
        ['valid JSON', () => new Response('{"ok":true}', { status: 200 }), { ok: true }],
        ['204', () => new Response(null, { status: 204 }), undefined],
        ['an explicit zero length', () => new Response(null, { status: 200, headers: { 'content-length': '0' } }), undefined],
      ] as const)('resolves %s for a non-replayable write', async (_shape, respond, value) => {
        const mockFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(respond());
        await expect(safe().post('/write', {})).resolves.toEqual(value);
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });

      it('keeps a body deadline a 408 rather than an unreadable body', async () => {
        const stalled = (signal: AbortSignal | null | undefined) => new Response(new ReadableStream({
          start: (controller) => signal?.addEventListener('abort', () => controller.error(new DOMException('The operation was aborted', 'AbortError'))),
        }), { status: 200 });
        const mockFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => stalled(init?.signal));
        const result = await createApiClient({ ...config, replayPolicy: 'safe-methods', timeoutMs: 30 })
          .post('/write', {}).catch((error: unknown) => error);
        expect(result).toMatchObject({ status: 408, outcomeUncertain: true });
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });
    });
  });
});
