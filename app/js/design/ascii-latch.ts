// The opening drawing: a latch-hook shaded in ASCII. Pure maths, so the first
// frame can be rendered on the server and animated in the browser afterwards.

export const LATCH_COLS = 36;
export const LATCH_ROWS = 37;

/** A monospace cell is this wide for every unit of height. */
const ASPECT = 0.6;
const PIVOT_X = 26.5 * ASPECT;
/** Lightest to heaviest. */
const RAMP = " .:-=+*#%@";

export interface LatchFrame {
  /** Seconds, drives the light that travels along the metal. */
  time: number;
  /** Radians the hook swings from its line. */
  sway: number;
  /** 0 = gate latched shut, 1 = swung open. */
  gate: number;
  /** Extra rows of line above the hook; it swings from the top of that line. */
  line?: number;
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** How deep a point sits inside a tapered bar: above 0 is inside, 1 is the centre line. */
function bar(px: number, py: number, ax: number, ay: number, bx: number, by: number, w0: number, w1: number) {
  const vx = bx - ax;
  const vy = by - ay;
  const h = clamp01(((px - ax) * vx + (py - ay) * vy) / (vx * vx + vy * vy));
  const w = w0 + (w1 - w0) * h;
  return 1 - Math.hypot(px - ax - vx * h, py - ay - vy * h) / w;
}

export function renderLatch({ time, sway, gate, line = 0 }: LatchFrame): string {
  const cos = Math.cos(-sway);
  const sin = Math.sin(-sway);
  const gateAngle = Math.atan2(5, -9.1) - gate * 0.95;
  const gx = -0.9 + Math.cos(gateAngle) * 10.2;
  const gy = 16 + Math.sin(gateAngle) * 10.2;

  const rows = LATCH_ROWS + line;
  let out = "";
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < LATCH_COLS; col++) {
      // Swing the sample point back around the pivot instead of moving the shape.
      const rx = (col + 0.5) * ASPECT - PIVOT_X;
      const ry = row + 0.5;
      const x = rx * cos - ry * sin;
      const y = rx * sin + ry * cos - line;

      if (y < 8) {
        out += Math.abs(x) < 0.3 ? "|" : " ";
        continue;
      }

      let depth = 1 - Math.abs(Math.hypot(x, y - 11) - 2) / 0.95; // eye
      depth = Math.max(depth, bar(x, y, 0, 13, 0, 28, 1.3, 1.3)); // shank
      if (y >= 28) depth = Math.max(depth, 1 - Math.abs(Math.hypot(x + 5, y - 28) - 5) / 1.3); // bend
      depth = Math.max(depth, bar(x, y, -10, 28, -10, 20.5, 1.3, 0.3)); // point
      depth = Math.max(depth, bar(x, y, -10, 23, -7.9, 25.8, 0.6, 0.2)); // barb
      depth = Math.max(depth, bar(x, y, -0.9, 16, gx, gy, 0.8, 0.6)); // gate

      if (depth > 0) {
        const glint = Math.max(0, Math.cos(x * 0.45 + y * 0.3 - time * 1.4)) ** 8;
        const lum = clamp01(0.22 + 0.5 * depth ** 0.7 + 0.55 * glint);
        out += RAMP[2 + Math.round(lum * 7)] ?? "@";
      } else if (y < 9 && Math.abs(x) < 0.3) {
        out += "|"; // the line it hangs from
      } else {
        out += " ";
      }
    }
    if (row < rows - 1) out += "\n";
  }
  return out;
}
