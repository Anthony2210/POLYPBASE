const MAX_FILE_BYTES = 20_000_000;
const MAX_IMAGE_PIXELS = 32_000_000;
const MAX_JPEG_BYTES = 100_000;
export const PROFILE_PHOTO_SIZE = 256;

export class ProfilePhotoImageError extends Error {
  constructor(public readonly code: 'tooLarge' | 'unreadable') {
    super(code);
    this.name = 'ProfilePhotoImageError';
  }
}

/** Decodes an oriented photo. The caller owns the returned bitmap and must close it. */
export async function loadProfilePhoto(file: File): Promise<ImageBitmap> {
  if (file.size > MAX_FILE_BYTES) throw new ProfilePhotoImageError('tooLarge');
  let image: ImageBitmap;
  try {
    image = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    throw new ProfilePhotoImageError('unreadable');
  }

  if (!image.width || !image.height) {
    image.close();
    throw new ProfilePhotoImageError('unreadable');
  }
  if (image.width * image.height > MAX_IMAGE_PIXELS) {
    image.close();
    throw new ProfilePhotoImageError('tooLarge');
  }
  return image;
}

type ImageSize = Pick<ImageBitmap, 'width' | 'height'>;
export type PhotoCrop = { x: number; y: number; zoom: number };

export function centerPhotoCrop({ width, height }: ImageSize): PhotoCrop {
  return { x: width / 2, y: height / 2, zoom: 1 };
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

export function getPhotoCropSquare(
  { width, height }: ImageSize,
  { x, y, zoom }: PhotoCrop,
) {
  const side = Math.min(width, height) / zoom;
  return {
    left: clamp(x - side / 2, 0, width - side),
    top: clamp(y - side / 2, 0, height - side),
    side,
  };
}

export function zoomPhotoCrop(image: ImageSize, crop: PhotoCrop, zoom: number) {
  const { left, top, side } = getPhotoCropSquare(image, { ...crop, zoom });
  return { x: left + side / 2, y: top + side / 2, zoom };
}

/** Moves the image by fractions of the displayed square, not by source pixels. */
export function panPhotoCrop(
  image: ImageSize,
  crop: PhotoCrop,
  dx: number,
  dy: number,
) {
  const { side } = getPhotoCropSquare(image, crop);
  return zoomPhotoCrop(
    image,
    { x: crop.x - dx * side, y: crop.y - dy * side, zoom: crop.zoom },
    crop.zoom,
  );
}

export function drawPhotoCrop(
  canvas: HTMLCanvasElement,
  image: ImageBitmap,
  crop: PhotoCrop,
) {
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('Photo canvas is unavailable');
  const { left, top, side } = getPhotoCropSquare(image, crop);
  // Use the same matte in the preview and JPEG for transparent input images.
  context.fillStyle = 'white';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(
    image,
    left,
    top,
    side,
    side,
    0,
    0,
    canvas.width,
    canvas.height,
  );
}

function invalidJpeg(): never {
  throw new Error('Expected a baseline, single-scan JPEG');
}

function checkJpegScan(bytes: Uint8Array, offset: number) {
  while (offset < bytes.length) {
    if (bytes[offset++] !== 0xff) continue;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 && offset === bytes.length) return;
    invalidJpeg();
  }
  invalidJpeg();
}

/** Drops all APP and COM headers, preserving the encoded scan byte for byte. */
export function stripProfilePhotoJpegMetadata(
  bytes: Uint8Array<ArrayBuffer>,
): Blob {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) invalidJpeg();
  const parts: BlobPart[] = [bytes.subarray(0, 2)];
  let baseline = false;
  let offset = 2;

  while (offset < bytes.length) {
    const start = offset;
    if (bytes[offset++] !== 0xff) invalidJpeg();
    while (bytes[offset] === 0xff) offset++;
    if (offset + 2 >= bytes.length) invalidJpeg();
    const marker = bytes[offset++];
    const length = bytes[offset] * 256 + bytes[offset + 1];
    if (length < 2 || offset + length > bytes.length) invalidJpeg();
    offset += length;

    if (marker === 0xda) {
      if (!baseline) invalidJpeg();
      checkJpegScan(bytes, offset);
      parts.push(bytes.subarray(start));
      return new Blob(parts, { type: 'image/jpeg' });
    }
    if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) continue;
    if (marker === 0xc0 && !baseline) baseline = true;
    else if (marker !== 0xc4 && marker !== 0xdb && marker !== 0xdd)
      invalidJpeg();
    parts.push(bytes.subarray(start, offset));
  }
  return invalidJpeg();
}

export async function encodeProfilePhoto(image: ImageBitmap, crop: PhotoCrop) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = PROFILE_PHOTO_SIZE;
  drawPhotoCrop(canvas, image, crop);

  for (const quality of [0.9, 0.75, 0.6, 0.45, 0.3]) {
    const jpeg = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(resolve, 'image/jpeg', quality);
    });
    if (jpeg?.type !== 'image/jpeg') invalidJpeg();
    const stripped = stripProfilePhotoJpegMetadata(
      new Uint8Array(await jpeg.arrayBuffer()),
    );
    if (stripped.size <= MAX_JPEG_BYTES) return stripped;
  }
  throw new Error('Profile photo JPEG exceeds the upload limit');
}
