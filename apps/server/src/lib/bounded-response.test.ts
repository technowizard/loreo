import { describe, expect, it, vi } from 'vitest';

import { readBoundedResponse, ResponseTooLargeError } from './bounded-response.js';

const bytes = (length: number, fill = 1) => new Uint8Array(length).fill(fill);

function streamOf(chunks: Uint8Array[], onCancel?: () => void) {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++]);
      } else {
        controller.close();
      }
    },
    cancel() {
      onCancel?.();
    }
  });
}

describe('readBoundedResponse', () => {
  it('returns bytes below the limit', async () => {
    const result = await readBoundedResponse(new Response(bytes(5)), 10);

    expect(result.length).toBe(5);
  });

  it('accepts a body of exactly the limit', async () => {
    const result = await readBoundedResponse(new Response(bytes(10)), 10);

    expect(result.length).toBe(10);
  });

  it('rejects a body one byte over the limit', async () => {
    await expect(readBoundedResponse(new Response(bytes(11)), 10)).rejects.toBeInstanceOf(
      ResponseTooLargeError
    );
  });

  it('rejects early when the advertised length exceeds the limit', async () => {
    const cancel = vi.fn();
    const response = new Response(streamOf([bytes(1)], cancel), {
      headers: { 'content-length': '11' }
    });

    await expect(readBoundedResponse(response, 10)).rejects.toBeInstanceOf(ResponseTooLargeError);
    expect(cancel).toHaveBeenCalled();
  });

  it('does not trust a small advertised length', async () => {
    const response = new Response(bytes(11), { headers: { 'content-length': '1' } });

    await expect(readBoundedResponse(response, 10)).rejects.toBeInstanceOf(ResponseTooLargeError);
  });

  it('does not trust a non-numeric advertised length', async () => {
    const response = new Response(bytes(11), { headers: { 'content-length': 'abc' } });

    await expect(readBoundedResponse(response, 10)).rejects.toBeInstanceOf(ResponseTooLargeError);
  });

  it('concatenates many chunks in order', async () => {
    const chunks = [bytes(3, 1), bytes(3, 2), bytes(4, 3)];
    const result = await readBoundedResponse(new Response(streamOf(chunks)), 10);

    expect([...result]).toEqual([1, 1, 1, 2, 2, 2, 3, 3, 3, 3]);
  });

  it('cancels the stream and stops reading on overflow', async () => {
    const cancel = vi.fn();
    const pulled = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled();
        controller.enqueue(bytes(4));
      },
      cancel
    });

    await expect(readBoundedResponse(new Response(stream), 10)).rejects.toBeInstanceOf(
      ResponseTooLargeError
    );
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(pulled.mock.calls.length).toBeLessThanOrEqual(4);
  });

  it('propagates reader failures', async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('socket reset'));
      }
    });

    await expect(readBoundedResponse(new Response(stream), 10)).rejects.toThrow('socket reset');
  });

  it('keeps the limit error when cancellation fails', async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(bytes(11));
      },
      cancel() {
        throw new Error('cancel failed');
      }
    });

    await expect(readBoundedResponse(new Response(stream), 10)).rejects.toBeInstanceOf(
      ResponseTooLargeError
    );
  });

  it('returns an empty buffer for a response without a body', async () => {
    const result = await readBoundedResponse(new Response(null), 10);

    expect(result.length).toBe(0);
  });
});
