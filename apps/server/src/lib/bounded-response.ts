import { Buffer } from 'node:buffer';

export class ResponseTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Response body exceeds ${maxBytes} bytes`);
    this.name = 'ResponseTooLargeError';
  }
}

// content-length can only reject early; a small or missing header proves nothing.
// Caps accumulated bytes, not the size of a single upstream chunk.
export async function readBoundedResponse(response: Response, maxBytes: number): Promise<Buffer> {
  const body = response.body;
  if (!body) {
    return Buffer.alloc(0);
  }

  const reader = body.getReader();

  const abort = async (error: unknown): Promise<never> => {
    try {
      await reader.cancel();
    } catch {
      // A failed cancel must not mask the original error.
    }
    throw error;
  };

  try {
    const advertised = Number(response.headers.get('content-length'));
    if (Number.isFinite(advertised) && advertised > maxBytes) {
      return await abort(new ResponseTooLargeError(maxBytes));
    }

    const chunks: Uint8Array[] = [];
    let total = 0;

    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }

      total += value.byteLength;
      if (total > maxBytes) {
        return await abort(new ResponseTooLargeError(maxBytes));
      }
      chunks.push(value);
    }

    return Buffer.concat(chunks, total);
  } finally {
    reader.releaseLock();
  }
}
