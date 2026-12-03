import { readFile, writeFile } from 'node:fs/promises';

// Decode and compare every RGBA pixel in the same Chromium used to capture.
// A missing pixel (different image dimensions) is a difference, not a crop.
export async function comparePixels(page, baseline, current, diff) {
  const images = await Promise.all(
    [baseline, current].map((file) => readFile(file, 'base64')),
  );
  if (images[0] === images[1]) return 0;
  const result = await page.evaluate(async (pngs) => {
    const decode = async (png) => {
      const image = new Image();
      image.src = `data:image/png;base64,${png}`;
      await image.decode();
      const canvas = new OffscreenCanvas(image.width, image.height);
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      return context.getImageData(0, 0, image.width, image.height);
    };
    const [before, after] = await Promise.all(pngs.map(decode));
    const width = Math.max(before.width, after.width);
    const height = Math.max(before.height, after.height);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    const output = context.createImageData(width, height);
    let count = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const inBefore = x < before.width && y < before.height;
        const inAfter = x < after.width && y < after.height;
        if (!inBefore && !inAfter) continue;
        const a = (y * before.width + x) * 4;
        const b = (y * after.width + x) * 4;
        const out = (y * width + x) * 4;
        const equal =
          inBefore &&
          inAfter &&
          before.data[a] === after.data[b] &&
          before.data[a + 1] === after.data[b + 1] &&
          before.data[a + 2] === after.data[b + 2] &&
          before.data[a + 3] === after.data[b + 3];
        if (equal) {
          const grey = 210 + after.data[b] / 6;
          output.data.set([grey, grey, grey, 255], out);
        } else {
          count++;
          output.data.set([255, 0, 96, 255], out);
        }
      }
    }
    context.putImageData(output, 0, 0);
    return { count, png: canvas.toDataURL('image/png').split(',')[1] };
  }, images);
  if (result.count > 0)
    await writeFile(diff, Buffer.from(result.png, 'base64'));
  return result.count;
}
