// The simulator drawing: one gate per rule over a track, in plain characters.
// Pure text, so it renders on the server like any other copy.

import type { StepResult } from "./latch";

export const GATE_COLS = 88;
export const GATE_START = 2;
export const GATE_END = 84;
const ROWS = 9;

/** Column of the centre of gate i. */
export const gateCol = (i: number) => 10 + i * 11;

export interface Gate {
  label: string;
  on: boolean;
  /** Undefined when the transfer was refused before reaching this gate. */
  result: StepResult | undefined;
}

export interface GateScene {
  /** Everything drawn in ink. */
  base: string;
  /** Only what a refusal marks, drawn over the base in vermilion. */
  alert: string;
}

const blank = () => Array.from({ length: ROWS }, () => Array<string>(GATE_COLS).fill(" "));

function put(grid: string[][], row: number, col: number, text: string) {
  const line = grid[row];
  if (!line) return;
  for (let i = 0; i < text.length; i++) {
    const c = col + i;
    if (c >= 0 && c < GATE_COLS) line[c] = text[i] ?? " ";
  }
}

const join = (grid: string[][]) => grid.map((l) => l.join("")).join("\n");

export function renderGates(opts: { gates: Gate[]; x: number; running: boolean; from: string; to: string }): GateScene {
  const { gates, x, running } = opts;
  const base = blank();
  const alert = blank();
  const refused = !running && gates.some((g) => g.result === "fail");

  put(base, 6, 0, "=".repeat(GATE_COLS));
  put(base, 7, 1, opts.from);
  put(base, 7, GATE_COLS - 1 - opts.to.length, opts.to);

  gates.forEach((g, i) => {
    const c = gateCol(i);
    const post = g.on ? "|" : ":";
    put(base, 0, c - Math.floor(g.label.length / 2), g.label);
    put(base, 1, c - 3, g.on ? ".-----." : ". . . .");
    for (let r = 2; r <= 5; r++) {
      put(base, r, c - 3, post);
      put(base, r, c + 3, post);
    }
    if (g.on) {
      const failedHere = !running && g.result === "fail";
      const down = running ? Math.abs(x - c) <= 2 : failedHere;
      const head = down ? 4 : 3;
      for (let r = 2; r < head; r++) put(base, r, c, "|");
      put(failedHere ? alert : base, head, c - 1, "[#]");
    }
    const seen = !running || x > c;
    if (seen && g.result === "pass") put(base, 8, c - 1, "ok");
    if (seen && g.result === "skip") put(base, 8, c - 1, "--");
    if (seen && g.result === "fail") put(alert, 8, c - 3, "refused");
  });

  const tx = Math.round(x) - 1;
  put(base, 5, tx, "   ");
  put(refused ? alert : base, 5, tx, "(L)");
  return { base: join(base), alert: join(alert) };
}
