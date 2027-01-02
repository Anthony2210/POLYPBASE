// Writes a Y4M clip that Chromium plays as a fake camera
// (--use-file-for-fake-video-capture). Each segment shows one synthetic QR
// value, or an empty scene when `value` is null, for `frames` frames. Chromium
// loops the clip.
import { writeFile } from 'node:fs/promises';
import { BarcodeFormat, EncodeHintType, QRCodeWriter } from '@zxing/library';

const WIDTH = 640;
const HEIGHT = 480;
const FPS = 10;

function lumaFrame(value, { size = 260, offsetX = 0, offsetY = 0 } = {}) {
  // A light grey scene, like a shelf, with a white label holding the code.
  const luma = new Uint8Array(WIDTH * HEIGHT).fill(170);
  if (value == null) return luma;
  const hints = new Map([[EncodeHintType.MARGIN, 2]]);
  const matrix = new QRCodeWriter().encode(
    value,
    BarcodeFormat.QR_CODE,
    size,
    size,
    hints,
  );
  const left = Math.round((WIDTH - size) / 2 + offsetX);
  const top = Math.round((HEIGHT - size) / 2 + offsetY);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const px = left + x;
      const py = top + y;
      if (px < 0 || py < 0 || px >= WIDTH || py >= HEIGHT) continue;
      luma[py * WIDTH + px] = matrix.get(x, y) ? 0 : 255;
    }
  }
  return luma;
}

export async function writeFakeQrCamera(path, segments) {
  const chroma = new Uint8Array((WIDTH / 2) * (HEIGHT / 2)).fill(128);
  const header = Buffer.from(
    `YUV4MPEG2 W${WIDTH} H${HEIGHT} F${FPS}:1 Ip A1:1 C420jpeg\n`,
  );
  const parts = [header];
  for (const { value, frames, ...placement } of segments) {
    const luma = lumaFrame(value, placement);
    for (let index = 0; index < frames; index += 1) {
      parts.push(Buffer.from('FRAME\n'), luma, chroma, chroma);
    }
  }
  await writeFile(path, Buffer.concat(parts));
}

export const FAKE_CAMERA_FPS = FPS;
