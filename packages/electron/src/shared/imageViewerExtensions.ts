/**
 * Extensions the renderer's built-in image viewer opens. Main reads this too,
 * so it does not refuse a binary image as "not text" (`textFileGuard`).
 */
export const IMAGE_VIEWER_EXTENSIONS: readonly string[] = ['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.svg', '.webp'];
