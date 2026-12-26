export const FRAMES = 96000;
// Pseudo-random full-range 24-bit samples: any resampling or dither would show.
export const sample = (i) => ((Math.imul(i + 1, 2654435761) >>> 8) & 0xffffff) - 0x800000;
