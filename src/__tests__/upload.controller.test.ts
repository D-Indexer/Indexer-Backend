import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express, type Request } from 'express';
import request from 'supertest';
import { getEnv } from '../config/env';
import { createResumableUploadController } from '../controllers/resumableUpload.controller';
import { upload, uploadBundle } from '../controllers/upload.controller';
import { errorHandler } from '../middleware/errorHandler';
import { createUploadRoutes } from '../routes/upload.routes';
import { isCidDenylisted } from '../services/cidDenylist';
import { sanitiseFilename } from '../services/filename';
import { pinFile } from '../services/ipfs';
import { createResumableUploads } from '../services/resumableUpload';
import { sniffContentType } from '../validation/fileType';
import { invokeHandler, mockResponse, waitFor } from './testUtils';

jest.mock('../services/ipfs', () => ({
  pinFile: jest.fn(),
}));
jest.mock('../services/imageSanitize', () => ({
  sanitizeImage: jest.fn(async (buffer: Buffer) => buffer),
}));
jest.mock('../services/cidDenylist', () => ({
  isCidDenylisted: jest.fn(),
}));

const mockPin = pinFile as jest.Mock;
const mockDenylisted = isCidDenylisted as jest.Mock;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);

describe('upload semaphore', () => {
  it('rejects the third concurrent upload with 503 and Retry-After', async () => {
    let release: (cid: string) => void = () => undefined;
    const gate = new Promise<string>((resolve) => {
      release = resolve;
    });
    const pin = jest.fn(() => gate);
    const app = express();
    app.use(
      createUploadRoutes({
        ipfs: { pinFile: pin, pinBundle: jest.fn() },
        isCidDenylisted: async () => false,
        limits: getEnv,
        maxConcurrent: 2,
      })
    );
    const server = app.listen(0, '127.0.0.1');
    try {
      const send = () =>
        request(server).post('/').attach('file', PNG, { filename: 'test.png', contentType: 'image/png' });

      const accepted = Promise.all([send(), send()]);
      await waitFor(() => pin.mock.calls.length === 2);

      const third = await send();
      expect(third.status).toBe(503);
      expect(third.headers['retry-after']).toBe('1');

      release('QmDone');
      expect((await accepted).map((res) => res.body)).toEqual([{ cid: 'QmDone' }, { cid: 'QmDone' }]);

      // The slots are free again.
      expect((await send()).status).toBe(200);
    } finally {
      server.close();
    }
  });
});

/** Build a PNG signature + IHDR chunk declaring the given dimensions. */
function craftPng(width: number, height: number): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 6; // color type RGBA
  const length = Buffer.alloc(4);
  length.writeUInt32BE(13, 0);
  const type = Buffer.from('IHDR');
  const crc = Buffer.alloc(4); // CRC not validated by header sniffing
  return Buffer.concat([signature, length, type, ihdrData, crc]);
}

/** Build a JPEG SOI + SOF0 frame declaring the given dimensions. */
function craftJpeg(width: number, height: number): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08]);
  const dims = Buffer.alloc(4);
  dims.writeUInt16BE(height, 0);
  dims.writeUInt16BE(width, 2);
  const rest = Buffer.from([0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]);
  return Buffer.concat([soi, sof, dims, rest]);
}

/** Build a WebP (VP8X) header declaring the given canvas dimensions. */
function craftWebp(width: number, height: number): Buffer {
  const riff = Buffer.from('RIFF');
  const size = Buffer.alloc(4);
  size.writeUInt32LE(30, 0);
  const webp = Buffer.from('WEBP');
  const vp8x = Buffer.from('VP8X');
  const chunkSize = Buffer.alloc(4);
  chunkSize.writeUInt32LE(10, 0);
  const flags = Buffer.from([0x00, 0x00, 0x00, 0x00]);
  const dims = Buffer.alloc(6);
  dims.writeUIntLE(width - 1, 0, 3);
  dims.writeUIntLE(height - 1, 3, 3);
  return Buffer.concat([riff, size, webp, vp8x, chunkSize, flags, dims]);
}

/** Build a minimal PDF document from raw body content. */
function craftPdf(body: string, opts: { encrypted?: boolean } = {}): Buffer {
  const parts = ['%PDF-1.7\n'];
  if (opts.encrypted) {
    parts.push('1 0 obj\n<< /Filter /Standard /V 1 /R 2 >>\nendobj\n');
  }
  parts.push(body);
  parts.push(`\ntrailer\n<< /Root 2 0 R ${opts.encrypted ? '/Encrypt 1 0 R ' : ''}>>\n%%EOF\n`);
  return Buffer.from(parts.join(''));
}

describe('upload controller', () => {
  afterEach(() => jest.clearAllMocks());

  it('returns 400 when no file attached', async () => {
    const req = {} as Request;
    const res = mockResponse();

    const { next } = await invokeHandler(upload, req, res);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
    expect(mockPin).not.toHaveBeenCalled();
  });

  it('returns cid on successful upload', async () => {
    mockPin.mockResolvedValue('QmTestCID');
    const req = {
      file: { buffer: PNG, originalname: 'test.png', mimetype: 'image/png', size: 100 },
    } as unknown as Request;
    const res = mockResponse();

    const { next } = await invokeHandler(upload, req, res);

    expect(next).not.toHaveBeenCalled();
    expect(mockPin).toHaveBeenCalledWith(PNG, 'test.png');
    expect(res.json).toHaveBeenCalledWith({ cid: 'QmTestCID' });
  });

  it.each([
    ['../../a', 'upload.png'],
    ['evil\u0000name.png', 'upload.png'],
    ['evil\r\nname.png', 'upload.png'],
    ['a'.repeat(1000) + '.png', 'upload.png'],
    ['..\\..\\windows.png', 'upload.png'],
    ['\u202Egnp.exe', 'upload.png'],
  ])('passes a sanitised filename to pinFile for %j', async (originalname, expected) => {
    mockPin.mockResolvedValue('QmTestCID');
    const req = {
      file: { buffer: PNG, originalname, mimetype: 'image/png', size: PNG.length },
    } as unknown as Request;
    const res = mockResponse();

    const { next } = await invokeHandler(upload, req, res);

    expect(next).not.toHaveBeenCalled();
    const passedName = mockPin.mock.calls[0]?.[1] as string;
    expect(passedName).toBe(expected);
    expect(passedName).toMatch(/^[A-Za-z0-9._-]{1,100}$/);
    expect(passedName).not.toContain('/');
    expect(passedName).not.toContain('\\');
    // eslint-disable-next-line no-control-regex -- control characters are the point
    expect(passedName).not.toMatch(/[\u0000-\u001f\u202a-\u202e]/);
  });

  it('rejects re-upload of denylisted content', async () => {
    mockDenylisted.mockResolvedValueOnce(true);
    const req = {
      file: { buffer: PNG, originalname: 'test.png', mimetype: 'image/png', size: PNG.length },
    } as unknown as Request;
    const res = mockResponse();

    const { next } = await invokeHandler(upload, req, res);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 451 }));
    expect(mockPin).not.toHaveBeenCalled();
  });

  it('flags contentRemoved when the pinned CID is denylisted', async () => {
    // Not known before pinning, then found under the CID Kubo returned.
    mockDenylisted.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    mockPin.mockResolvedValue('QmTestCID');
    const req = {
      file: { buffer: PNG, originalname: 'test.png', mimetype: 'image/png', size: PNG.length },
    } as unknown as Request;
    const res = mockResponse();

    await invokeHandler(upload, req, res);

    expect(res.json).toHaveBeenCalledWith({ cid: 'QmTestCID', contentRemoved: true });
  });

  it('rejects unsupported file types', async () => {
    const req = {
      file: {
        buffer: Buffer.from('data'),
        originalname: 'test.exe',
        mimetype: 'application/x-msdownload',
        size: 100,
      },
    } as unknown as Request;
    const res = mockResponse();

    const { next } = await invokeHandler(upload, req, res);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
    expect(mockPin).not.toHaveBeenCalled();
  });

  it('rejects files whose bytes do not match the declared type', async () => {
    const req = {
      file: { buffer: Buffer.from('MZ\x90\x00'), originalname: 'evil.png', mimetype: 'image/png', size: 4 },
    } as unknown as Request;

    const { next } = await invokeHandler(upload, req);

    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 400, message: 'File content does not match its declared type' })
    );
    expect(mockPin).not.toHaveBeenCalled();
  });

  describe('image dimension limits', () => {
    it.each([
      ['PNG', craftPng(50_000, 50_000), 'image/png', 'bomb.png'],
      ['JPEG', craftJpeg(50_000, 50_000), 'image/jpeg', 'bomb.jpg'],
      ['WebP', craftWebp(50_000, 50_000), 'image/webp', 'bomb.webp'],
    ])('rejects a %s decompression bomb before decoding', async (_label, buffer, mimetype, name) => {
      const req = {
        file: { buffer, originalname: name, mimetype, size: buffer.length },
      } as unknown as Request;

      const { next } = await invokeHandler(upload, req);

      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 400, message: 'Image dimensions exceed limit' })
      );
      expect(mockPin).not.toHaveBeenCalled();
    });

    it.each([
      ['PNG', craftPng(800, 600), 'image/png', 'ok.png'],
      ['JPEG', craftJpeg(1920, 1080), 'image/jpeg', 'ok.jpg'],
      ['WebP', craftWebp(1024, 768), 'image/webp', 'ok.webp'],
    ])('accepts a normal %s image', async (_label, buffer, mimetype, name) => {
      mockPin.mockResolvedValue('QmNormal');
      const req = {
        file: { buffer, originalname: name, mimetype, size: buffer.length },
      } as unknown as Request;
      const res = mockResponse();

      const { next } = await invokeHandler(upload, req, res);

      expect(next).not.toHaveBeenCalled();
      expect(mockPin).toHaveBeenCalledWith(buffer, name);
      expect(res.json).toHaveBeenCalledWith({ cid: 'QmNormal' });
    });
  });

  describe('PDF active content', () => {
    it.each([
      ['JavaScript', '/JS (app.alert(1))'],
      ['JavaScript name', '/JavaScript (app.alert(1))'],
      ['Launch action', '/Launch << /F (cmd.exe) >>'],
      ['EmbeddedFile', '/EmbeddedFile << /Length 0 >>'],
      ['RichMedia', '/RichMedia << /Subtype /Sound >>'],
      ['OpenAction with JS', '/OpenAction << /S /JavaScript /JS (app.alert(1)) >>'],
    ])('rejects a PDF containing %s', async (_label, body) => {
      const buffer = craftPdf(`2 0 obj\n<< /Type /Catalog ${body} >>\nendobj\n`);
      const req = {
        file: { buffer, originalname: 'doc.pdf', mimetype: 'application/pdf', size: buffer.length },
      } as unknown as Request;

      const { next } = await invokeHandler(upload, req);

      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 400, message: expect.stringMatching(/^PDF contains/) })
      );
      expect(mockPin).not.toHaveBeenCalled();
    });

    it('rejects an encrypted PDF', async () => {
      const buffer = craftPdf('2 0 obj\n<< /Type /Catalog >>\nendobj\n', { encrypted: true });
      const req = {
        file: { buffer, originalname: 'enc.pdf', mimetype: 'application/pdf', size: buffer.length },
      } as unknown as Request;

      const { next } = await invokeHandler(upload, req);

      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 400, message: 'Encrypted PDFs are not allowed' })
      );
      expect(mockPin).not.toHaveBeenCalled();
    });

    it('accepts a plain text PDF', async () => {
      mockPin.mockResolvedValue('QmPdf');
      const buffer = craftPdf('2 0 obj\n<< /Type /Catalog /Pages 3 0 R >>\nendobj\n');
      const req = {
        file: { buffer, originalname: 'plain.pdf', mimetype: 'application/pdf', size: buffer.length },
      } as unknown as Request;
      const res = mockResponse();

      const { next } = await invokeHandler(upload, req, res);

      expect(next).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith({ cid: 'QmPdf' });
    });

    it('rejects a pathological PDF within a bounded time', async () => {
      const deep = '<< /Kids ['.repeat(5_000) + '] >>'.repeat(5_000);
      const buffer = craftPdf(`2 0 obj\n${deep}\nendobj\n`);
      const req = {
        file: { buffer, originalname: 'patho.pdf', mimetype: 'application/pdf', size: buffer.length },
      } as unknown as Request;

      const start = Date.now();
      const { next } = await invokeHandler(upload, req);
      const elapsed = Date.now() - start;

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
      expect(elapsed).toBeLessThan(5_000);
      expect(mockPin).not.toHaveBeenCalled();
    });
  });
});

describe('sanitiseFilename', () => {
  it.each([
    ['../../a', 'upload'],
    ['a\u0000b', 'upload'],
    ['a\r\nb', 'upload'],
    ['a'.repeat(1000), 'upload'],
    ['\u202Eevil', 'upload'],
    ['photo.PNG', 'photo.PNG'],
    ['my-file_1.jpg', 'my-file_1.jpg'],
  ])('sanitises %j', (input, expected) => {
    const result = sanitiseFilename(input);
    expect(result).toBe(expected);
    expect(result).toMatch(/^[A-Za-z0-9._-]{1,100}$/);
  });

  it('never returns path separators or control characters', () => {
    const result = sanitiseFilename('..\\..\\a\u0000\r\n\u202E' + 'x'.repeat(2000));
    // eslint-disable-next-line no-control-regex -- control characters are the point
    expect(result).not.toMatch(/[/\\\u0000-\u001f\u202a-\u202e]/);
    expect(result.length).toBeLessThanOrEqual(100);
  });
});

describe('resumable upload protocol', () => {
  const FULL = Buffer.concat([PNG, Buffer.from('second-half-of-file')]);
  const CID = 'QmResumableCID';
  const pin = jest.fn<Promise<string>, [Buffer, string?]>();
  const denylisted = jest.fn<Promise<boolean>, [string]>();
  let dir: string;
  let app: Express;

  beforeEach(async () => {
    pin.mockReset().mockResolvedValue(CID);
    denylisted.mockReset().mockResolvedValue(false);
    dir = await mkdtemp(join(tmpdir(), 'resumable-'));
    const deps = { ipfs: { pinFile: pin, pinBundle: jest.fn() }, isCidDenylisted: denylisted };
    const uploads = createResumableUploadController(
      createResumableUploads({ ...deps, dir, ttlMs: 60_000, limits: getEnv() })
    );

    app = express();
    app.use('/upload', createUploadRoutes({ ...deps, limits: getEnv, maxConcurrent: 5 }));
    const router = express.Router();
    router.post('/', uploads.create);
    router.head('/:id', uploads.head);
    router.patch('/:id', uploads.patch);
    router.post('/:id/complete', uploads.complete);
    app.use('/uploads', router);
    app.use(errorHandler);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const base64 = (value: string) => Buffer.from(value).toString('base64');

  async function create(size = FULL.length): Promise<string> {
    const res = await request(app)
      .post('/uploads')
      .set('Upload-Length', String(size))
      .set('Upload-Metadata', `filename ${base64('test.png')},filetype ${base64('image/png')}`);
    expect(res.status).toBe(201);
    expect(res.headers['upload-offset']).toBe('0');
    return String(res.headers['location']);
  }

  const patch = (location: string, offset: number, chunk: Buffer) =>
    request(app)
      .patch(location)
      .set('Upload-Offset', String(offset))
      .set('Content-Type', 'application/offset+octet-stream')
      .send(chunk);

  it('creates an upload and returns its location', async () => {
    await expect(create()).resolves.toMatch(/^\/uploads\/[0-9a-f-]{36}$/);
  });

  it('patches a chunk and reports the new offset', async () => {
    const res = await patch(await create(), 0, PNG);

    expect(res.status).toBe(204);
    expect(res.headers['upload-offset']).toBe(String(PNG.length));
  });

  it('rejects a patch whose offset does not match the stored offset', async () => {
    const location = await create();

    expect((await patch(location, 999, PNG)).status).toBe(409);
    expect((await request(app).head(location)).headers['upload-offset']).toBe('0');
  });

  it('rejects a chunk past the declared length and keeps the stored offset', async () => {
    const location = await create(PNG.length + 1);
    await patch(location, 0, PNG);

    expect((await patch(location, PNG.length, Buffer.from('too long'))).status).toBe(413);
    expect((await request(app).head(location)).headers['upload-offset']).toBe(String(PNG.length));
  });

  it('resumes from the stored offset after an interruption at 60%', async () => {
    const cut = Math.floor(FULL.length * 0.6);
    const location = await create();
    await patch(location, 0, FULL.subarray(0, cut));

    expect((await request(app).post(`${location}/complete`)).status).toBe(409);

    const head = await request(app).head(location);
    expect(head.headers['upload-offset']).toBe(String(cut));
    expect(head.headers['upload-length']).toBe(String(FULL.length));

    const rest = await patch(location, cut, FULL.subarray(cut));
    expect(rest.headers['upload-offset']).toBe(String(FULL.length));

    const done = await request(app).post(`${location}/complete`);
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ cid: CID });
    expect(pin).toHaveBeenCalledWith(FULL, 'test.png');
    expect((await request(app).head(location)).status).toBe(404);
  });

  it('pins the same bytes under the same name as a single-request upload', async () => {
    await request(app)
      .post('/upload')
      .attach('file', FULL, { filename: 'test.png', contentType: 'image/png' });
    const location = await create();
    await patch(location, 0, FULL);
    await request(app).post(`${location}/complete`);

    expect(pin).toHaveBeenCalledTimes(2);
    expect(pin.mock.calls[1]).toEqual(pin.mock.calls[0]);
  });

  it('rejects completion of a denylisted upload', async () => {
    denylisted.mockResolvedValue(true);
    const location = await create();
    await patch(location, 0, FULL);

    expect((await request(app).post(`${location}/complete`)).status).toBe(451);
    expect(pin).not.toHaveBeenCalled();
  });
});

describe('sniffContentType', () => {
  it.each([
    [[0xff, 0xd8, 0xff, 0xe0], 'image/jpeg'],
    [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'image/png'],
    [[...Buffer.from('RIFF'), 0, 0, 0, 0, ...Buffer.from('WEBP')], 'image/webp'],
    [[...Buffer.from('%PDF-1.7')], 'application/pdf'],
    [[...Buffer.from('<svg>')], null],
    [[], null],
  ])('detects %#', (bytes, expected) => {
    expect(sniffContentType(Buffer.from(bytes as number[]))).toBe(expected);
  });
});

describe('upload bundle controller', () => {
  afterEach(() => jest.clearAllMocks());

  it('rejects a bundle with too many files', async () => {
    const files = Array.from({ length: 50 }, (_, i) => ({
      buffer: PNG,
      originalname: `f${i}.png`,
      mimetype: 'image/png',
      size: PNG.length,
    }));
    const req = { files, body: { manifest: '{}' } } as unknown as Request;

    const { next } = await invokeHandler(uploadBundle, req);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
    expect(mockPin).not.toHaveBeenCalled();
  });

  it('rejects a bundle whose total size exceeds the limit', async () => {
    const size = getEnv().UPLOAD_BUNDLE_MAX_BYTES / 2 + 1;
    const files = [
      { buffer: PNG, originalname: 'a.png', mimetype: 'image/png', size },
      { buffer: PNG, originalname: 'b.png', mimetype: 'image/png', size },
    ];
    const req = { files, body: { manifest: '{}' } } as unknown as Request;

    const { next } = await invokeHandler(uploadBundle, req);

    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 400, message: expect.stringMatching(/at most \d+ bytes/) })
    );
    expect(mockPin).not.toHaveBeenCalled();
  });

  it('rejects a bundle containing an invalid file', async () => {
    const files = [
      { buffer: PNG, originalname: 'ok.png', mimetype: 'image/png', size: PNG.length },
      {
        buffer: Buffer.from('MZ\x90\x00'),
        originalname: 'evil.png',
        mimetype: 'image/png',
        size: 4,
      },
    ];
    const req = { files, body: { manifest: '{}' } } as unknown as Request;

    const { next } = await invokeHandler(uploadBundle, req);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
    expect(mockPin).not.toHaveBeenCalled();
  });

  it('rejects a bundle with an invalid manifest', async () => {
    const files = [{ buffer: PNG, originalname: 'ok.png', mimetype: 'image/png', size: PNG.length }];
    const req = { files, body: { manifest: 'not-json' } } as unknown as Request;

    const { next } = await invokeHandler(uploadBundle, req);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
    expect(mockPin).not.toHaveBeenCalled();
  });
});
