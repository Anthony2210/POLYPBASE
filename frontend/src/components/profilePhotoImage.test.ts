import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  centerPhotoCrop,
  encodeProfilePhoto,
  getPhotoCropSquare,
  loadProfilePhoto,
  panPhotoCrop,
  ProfilePhotoImageError,
  stripProfilePhotoJpegMetadata,
  zoomPhotoCrop,
} from './profilePhotoImage';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('profile photo crop geometry', () => {
  it('starts centered on landscape and portrait images, filling the square', () => {
    const landscape = { width: 1200, height: 800 };
    const portrait = { width: 800, height: 1200 };
    expect(getPhotoCropSquare(landscape, centerPhotoCrop(landscape))).toEqual({
      left: 200,
      top: 0,
      side: 800,
    });
    expect(getPhotoCropSquare(portrait, centerPhotoCrop(portrait))).toEqual({
      left: 0,
      top: 200,
      side: 800,
    });
  });

  it('retains the center on zoom in and clamps panning and zoom out to the source', () => {
    const image = { width: 1200, height: 800 };
    const zoomed = zoomPhotoCrop(image, centerPhotoCrop(image), 2);
    expect(getPhotoCropSquare(image, zoomed)).toEqual({
      left: 400,
      top: 200,
      side: 400,
    });
    const corner = panPhotoCrop(image, zoomed, -4, 4);
    expect(getPhotoCropSquare(image, corner)).toEqual({
      left: 800,
      top: 0,
      side: 400,
    });
    const zoomedOut = zoomPhotoCrop(image, corner, 1);
    expect(getPhotoCropSquare(image, zoomedOut)).toEqual({
      left: 400,
      top: 0,
      side: 800,
    });
    expect(
      getPhotoCropSquare(image, panPhotoCrop(image, zoomedOut, 0.1, 0)),
    ).toEqual({ left: 320, top: 0, side: 800 });
  });
});

describe('loadProfilePhoto', () => {
  const file = new File(['image'], 'photo.jpg');

  it('returns the oriented bitmap without closing it', async () => {
    const image = { width: 6400, height: 5000, close: vi.fn() };
    const decode = vi.fn().mockResolvedValue(image);
    vi.stubGlobal('createImageBitmap', decode);
    await expect(loadProfilePhoto(file)).resolves.toBe(image);
    expect(decode).toHaveBeenCalledWith(file, {
      imageOrientation: 'from-image',
    });
    expect(image.close).not.toHaveBeenCalled();
  });

  it('rejects a file over 20 MB without decoding it', async () => {
    const oversized = new File([], 'oversized.jpg');
    Object.defineProperty(oversized, 'size', { value: 20_000_001 });
    const decode = vi.fn();
    vi.stubGlobal('createImageBitmap', decode);
    await expect(loadProfilePhoto(oversized)).rejects.toMatchObject({
      code: 'tooLarge',
    });
    expect(decode).not.toHaveBeenCalled();
  });

  it('closes a bitmap over 32 MP and reports tooLarge', async () => {
    const close = vi.fn();
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn().mockResolvedValue({ width: 8000, height: 4001, close }),
    );
    await expect(loadProfilePhoto(file)).rejects.toMatchObject({
      code: 'tooLarge',
    });
    expect(close).toHaveBeenCalledOnce();
  });

  it('normalizes decode failures', async () => {
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn().mockRejectedValue(new Error('Decode failed')),
    );
    await expect(loadProfilePhoto(file)).rejects.toEqual(
      new ProfilePhotoImageError('unreadable'),
    );
  });
});

function segment(marker: number, ...payload: number[]) {
  return [0xff, marker, 0, payload.length + 2, ...payload];
}

const soi = [0xff, 0xd8];
const frame = segment(0xc0, 8, 1, 0, 1, 0, 1, 1, 0x11, 0);
const scan = [
  ...segment(0xda, 1, 1, 0, 0, 63, 0),
  0x12,
  0xff,
  0,
  0xe0,
  0xff,
  0xd9,
];

describe('profile photo JPEG', () => {
  it('strips every APP and COM header without touching the coding headers or scan', async () => {
    const comments = segment(0xfe, 0xff, 0xda);
    const apps = Array.from({ length: 16 }, (_, n) =>
      segment(0xe0 + n, 0xff, 0xd9),
    ).flat();
    const table = segment(0xdb, 0);
    const jpeg = stripProfilePhotoJpegMetadata(
      Uint8Array.from([
        ...soi,
        ...apps,
        ...table,
        ...frame,
        ...comments,
        ...scan,
      ]),
    );
    expect(jpeg.type).toBe('image/jpeg');
    expect(new Uint8Array(await jpeg.arrayBuffer())).toEqual(
      Uint8Array.from([...soi, ...table, ...frame, ...scan]),
    );
  });

  it.each([
    ['progressive frame', [...soi, ...segment(0xc2), ...scan]],
    ['second scan', [...soi, ...frame, ...scan.slice(0, -2), ...scan]],
    [
      'post-scan metadata',
      [...soi, ...frame, ...scan.slice(0, -2), ...segment(0xfe), 0xff, 0xd9],
    ],
    ['truncated segment', [...soi, 0xff, 0xe0, 0, 40, ...frame, ...scan]],
    ['missing EOI', [...soi, ...frame, ...scan.slice(0, -2)]],
    ['trailing data', [...soi, ...frame, ...scan, 0]],
  ] as const)('rejects %s', (_label, bytes) => {
    expect(() =>
      stripProfilePhotoJpegMetadata(Uint8Array.from(bytes)),
    ).toThrow();
  });

  it('draws a 256px square and retries oversized encodings at a lower quality', async () => {
    const image = { width: 1200, height: 800, close: vi.fn() };
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage,
      fillRect: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    const oversized = new Uint8Array(
      100_000 + soi.length + frame.length + scan.length,
    );
    oversized.set([...soi, ...frame, ...scan.slice(0, -2)]);
    oversized.set([0xff, 0xd9], oversized.length - 2);
    const renderJpeg = vi
      .spyOn(HTMLCanvasElement.prototype, 'toBlob')
      .mockImplementationOnce((callback) =>
        callback(new Blob([oversized], { type: 'image/jpeg' })),
      )
      .mockImplementationOnce((callback) =>
        callback(
          new Blob([Uint8Array.from([...soi, ...frame, ...scan])], {
            type: 'image/jpeg',
          }),
        ),
      );

    const result = await encodeProfilePhoto(image, centerPhotoCrop(image));
    expect(result.size).toBe(soi.length + frame.length + scan.length);
    expect(drawImage).toHaveBeenCalledWith(
      image,
      200,
      0,
      800,
      800,
      0,
      0,
      256,
      256,
    );
    expect(renderJpeg).toHaveBeenCalledTimes(2);
    expect(renderJpeg.mock.calls[1][2]).toBeLessThan(
      renderJpeg.mock.calls[0][2] ?? 0,
    );
  });
});
