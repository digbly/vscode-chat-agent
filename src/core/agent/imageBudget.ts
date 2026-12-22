/**
 * Per-turn image count and byte budget for `read_image`.
 *
 * Mirrors the Digbly desktop/web limits: PNG/JPEG/GIF/WebP, at most 5 MB per
 * image and at most 4 images / 12 MB in one turn.
 */

export const MAX_IMAGE_BYTES = 5_000_000;
export const MAX_IMAGES_PER_TURN = 4;
export const MAX_IMAGE_BYTES_PER_TURN = 12_000_000;

export class ImageBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImageBudgetError";
  }
}

/** Thread-safe (single-threaded JS, so simply bounded) per-turn image budget. */
export class ImageBudget {
  private count = 0;
  private totalBytes = 0;

  constructor(
    private readonly maxImages: number = MAX_IMAGES_PER_TURN,
    private readonly maxBytes: number = MAX_IMAGE_BYTES_PER_TURN,
  ) {}

  get images(): number {
    return this.count;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  /** Throw `ImageBudgetError` when another image of `sizeBytes` would exceed a limit. */
  checkCanAdd(sizeBytes = 0): void {
    if (this.count + 1 > this.maxImages) {
      throw new ImageBudgetError(
        `per-turn image limit reached (${this.maxImages} images); start a new turn or read fewer images.`,
      );
    }
    if (this.totalBytes + Math.max(0, sizeBytes) > this.maxBytes) {
      throw new ImageBudgetError(
        `per-turn image byte limit reached (${this.maxBytes} bytes); start a new turn or read smaller images.`,
      );
    }
  }

  /** Reserve one image of `sizeBytes`, raising when a limit is exceeded. */
  consume(sizeBytes: number): void {
    this.checkCanAdd(sizeBytes);
    this.count += 1;
    this.totalBytes += Math.max(0, sizeBytes);
  }

  reset(): void {
    this.count = 0;
    this.totalBytes = 0;
  }
}
