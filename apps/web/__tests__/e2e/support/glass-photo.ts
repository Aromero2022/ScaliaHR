// D18, PR 7f-2: the image the e2e uploads as Glass's background. It is made here on each run, and no picture is
// kept in the repository: a drawing with a photograph's character (a sky that fades from night to dusk, a sun
// with its glow, soft clouds, ridges in layers, their light on the water, and grain), so the layer is read over
// slow gradients, hard edges, a spot near white and areas near black, as a company's own photograph has them.
// The same seed gives the same picture.
import sharp from "sharp";

type Rgb = [number, number, number];

/** A small seeded generator (mulberry32): the same picture on every run. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const mix = (a: Rgb, b: Rgb, t: number): Rgb => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const clamp = (v: number) => Math.max(0, Math.min(1, v));
const smooth = (edge0: number, edge1: number, v: number) => {
  const t = clamp((v - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
};

/** The picture as a JPEG of `width` × `height` px. */
export async function glassPhoto(width = 2400, height = 1600, seed = 20261224): Promise<Buffer> {
  const next = random(seed);
  const sky: [number, Rgb][] = [
    [0, [18, 24, 66]],
    [0.26, [64, 48, 122]],
    [0.44, [176, 74, 118]],
    [0.56, [244, 148, 82]],
    [0.66, [255, 214, 150]],
  ];
  const skyAt = (v: number): Rgb => {
    for (let i = 1; i < sky.length; i++) if (v <= sky[i][0]) return mix(sky[i - 1][1], sky[i][1], (v - sky[i - 1][0]) / (sky[i][0] - sky[i - 1][0]));
    return sky[sky.length - 1][1];
  };
  const horizon = 0.8;
  const sun = { x: 0.68, y: 0.47, r: 0.055 };
  // Each ridge: where its skyline lies, how much it rises, its waves and its color (the nearest is almost black).
  const ridges = [0, 1, 2, 3].map((i) => ({
    base: 0.63 + i * 0.05,
    rise: 0.085 - i * 0.012,
    waves: [0, 1, 2].map((k) => ({ f: (1.3 + k * 1.9 + next() * 1.4) * (1 + i * 0.35), p: next() * Math.PI * 2, a: 1 / (k + 1) })),
    color: mix([70, 62, 112], [8, 12, 22], i / 3),
  }));
  const clouds = Array.from({ length: 7 }, () => ({ x: next(), y: 0.1 + next() * 0.32, rx: 0.08 + next() * 0.14, ry: 0.012 + next() * 0.022, a: 0.18 + next() * 0.3 }));
  const aspect = width / height;
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    const v = y / height;
    for (let x = 0; x < width; x++) {
      const u = x / width;
      // Above the horizon the sky; below it, its reflection, darker and broken by ripples.
      const water = v > horizon;
      const sv = water ? horizon - (v - horizon) * 1.6 : v;
      const ripple = water ? Math.sin(v * height * 0.45 + Math.sin(u * 23) * 2.2) * 0.5 + 0.5 : 0;
      const su = water ? u + (ripple - 0.5) * 0.012 : u;
      let color = skyAt(clamp(sv));
      const dx = (su - sun.x) * aspect;
      const dy = sv - sun.y;
      const d = Math.sqrt(dx * dx + dy * dy);
      color = mix(color, [255, 232, 176], 0.75 * Math.exp(-d * 5.5));
      color = mix(color, [255, 250, 232], 1 - smooth(sun.r * 0.92, sun.r * 1.08, d));
      for (const c of clouds) {
        const cx = (su - c.x) / c.rx;
        const cy = (sv - c.y) / c.ry;
        color = mix(color, [250, 206, 196], c.a * Math.exp(-(cx * cx + cy * cy)));
      }
      for (const ridge of ridges) {
        let line = ridge.base;
        for (const w of ridge.waves) line -= ridge.rise * w.a * (Math.sin(su * Math.PI * 2 * w.f + w.p) * 0.5 + 0.5);
        if (sv > line) color = mix(color, ridge.color, smooth(line, line + 0.002, sv));
      }
      if (water) color = mix(mix(color, [10, 16, 40], 0.38), [255, 236, 200], ripple > 0.86 ? 0.22 * Math.exp(-Math.abs(dx) * 9) : 0);
      const grain = (next() - 0.5) * 14;
      const i = (y * width + x) * 3;
      raw[i] = Math.max(0, Math.min(255, color[0] + grain));
      raw[i + 1] = Math.max(0, Math.min(255, color[1] + grain));
      raw[i + 2] = Math.max(0, Math.min(255, color[2] + grain));
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } }).jpeg({ quality: 86 }).toBuffer();
}
