import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { storageService } from './storage.service.js';

const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe('storageService.uploadImage', () => {
  it('rejects non-image bytes even when the filename looks like a png', async () => {
    await expect(
      storageService.uploadImage(Buffer.from('not-an-image'), 'fake.png', 'test-user', 'uploads')
    ).rejects.toThrow('File is not a supported image format');
  });

  it('accepts image bytes even when the filename extension is wrong', async () => {
    const result = await storageService.uploadImage(
      Buffer.concat([pngSignature, Buffer.from('fake image payload')]),
      'fake.txt',
      'test-user',
      'uploads'
    );

    expect(result.key).toContain('.png');
    expect(result.key).toContain('user-test-user/uploads/');

    await storageService.deleteFile(result.key);
  });
});

const maxImageBytes = 10 * 1024 * 1024;
const imageUrl = 'https://images.example.com/photo.png';

function imageBytes(length: number) {
  const body = new Uint8Array(length);
  body.set(pngSignature);
  return body;
}

interface StreamProbe {
  response: Response;
  cancelled: () => boolean;
}

// No content-length header, so the limit can only be enforced on streamed bytes.
function streamedImage(totalLength: number, chunkSize = 1024 * 1024): StreamProbe {
  const bytes = imageBytes(totalLength);
  let offset = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.subarray(offset, offset + chunkSize));
      offset += chunkSize;
    },
    cancel() {
      cancelled = true;
    }
  });

  return { response: new Response(stream), cancelled: () => cancelled };
}

const adapters = ['local', 's3'] as const;

describe.each(adapters)('%s uploadImageFromUrl byte limit', (provider) => {
  const fetchMock = vi.fn();
  const sendMock = vi.fn();
  let service: typeof storageService;

  beforeEach(async () => {
    vi.resetModules();
    fetchMock.mockReset();
    sendMock.mockReset().mockResolvedValue({});

    vi.doMock('@/lib/api-client.js', () => ({
      fetchWithValidatedRedirects: fetchMock,
      rotatedUserAgent: 'test-agent'
    }));
    vi.doMock('@/lib/url-validator.js', () => ({ isValidUrl: vi.fn().mockResolvedValue(true) }));
    vi.doMock('@/lib/env-config.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('@/lib/env-config.js')>();
      return {
        ...actual,
        env: {
          ...actual.env,
          STORAGE_PROVIDER: provider,
          S3_ACCESS_KEY_ID: 'test-access-key',
          S3_SECRET_ACCESS_KEY: 'test-secret-key',
          S3_BUCKET_NAME: 'test-bucket',
          S3_PUBLIC_URL: 'https://cdn.example.com'
        }
      };
    });
    vi.doMock('@aws-sdk/client-s3', async (importOriginal) => {
      const actual = await importOriginal<typeof import('@aws-sdk/client-s3')>();
      return {
        ...actual,
        S3Client: class {
          send = sendMock;
        }
      };
    });

    ({ storageService: service } = await import('./storage.service.js'));
  });

  afterEach(() => {
    vi.doUnmock('@/lib/api-client.js');
    vi.doUnmock('@/lib/url-validator.js');
    vi.doUnmock('@/lib/env-config.js');
    vi.doUnmock('@aws-sdk/client-s3');
  });

  it('uploads an image within the limit', async () => {
    fetchMock.mockResolvedValue(streamedImage(2048).response);

    const result = await service.uploadImageFromUrl(imageUrl, { userId: 'limit-user' });

    expect(result?.key).toContain('user-limit-user/articles/');
    expect(result?.key).toContain('.png');
    if (provider === 's3') {
      expect(sendMock).toHaveBeenCalledTimes(1);
    } else if (result) {
      await service.deleteFile(result.key);
    }
  });

  it('accepts a decoded body of exactly the limit', async () => {
    fetchMock.mockResolvedValue(streamedImage(maxImageBytes).response);

    const result = await service.uploadImageFromUrl(imageUrl, { userId: 'limit-user' });

    expect(result).not.toBeNull();
    if (provider === 'local' && result) {
      await service.deleteFile(result.key);
    }
  });

  it('stops reading and uploads nothing when the body has no length header and exceeds the limit', async () => {
    // Leave chunks unread so the stream is still open when cancelled.
    const probe = streamedImage(maxImageBytes + 2 * 1024 * 1024);
    fetchMock.mockResolvedValue(probe.response);
    const writeSpy = vi.spyOn(service, 'uploadFile');

    const result = await service.uploadImageFromUrl(imageUrl, { userId: 'limit-user' });

    expect(result).toBeNull();
    expect(probe.cancelled()).toBe(true);
    expect(sendMock).not.toHaveBeenCalled();
    expect(writeSpy).not.toHaveBeenCalled();
  });
});
