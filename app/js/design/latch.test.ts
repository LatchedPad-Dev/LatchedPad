import { describe, expect, it } from "vitest";

import {
  SIM_DEFAULT_ENABLED,
  buybackFigures,
  parseRules,
  signedPct,
  simulateTransfer,
  type RuleKey,
  type Transfer,
} from "./latch";

const base: Transfer = {
  kind: "buy",
  amount: 2_500_000,
  receiverHolds: 4_000_000,
  daysSinceLaunch: 20,
  weekday: 2,
  hourUtc: 15,
};
const all: Record<RuleKey, boolean> = {
  max: true,
  cap: true,
  open: true,
  hours: true,
  days: true,
  lock: true,
  lots: true,
};
const refusedBy = (t: Partial<Transfer>, enabled = all) =>
  simulateTransfer({ ...base, ...t }, enabled).find((s) => s.result === "fail")?.rule;

describe("transfer rules", () => {
  it("settles the default transfer after six checks, in the contract's order", () => {
    const steps = simulateTransfer(base, SIM_DEFAULT_ENABLED);
    expect(steps.map((s) => s.rule)).toEqual(["open", "lock", "hours", "days", "max", "lots", "cap"]);
    expect(steps.filter((s) => s.result === "pass")).toHaveLength(6);
    expect(steps.find((s) => s.rule === "lock")?.result).toBe("skip");
  });

  it("refuses anything before the opening day and stops checking there", () => {
    const steps = simulateTransfer({ ...base, daysSinceLaunch: 2 }, all);
    expect(steps).toEqual([{ rule: "open", result: "fail" }]);
  });

  it("locks holders until day 14 but keeps buys from the curve open", () => {
    expect(refusedBy({ kind: "send", daysSinceLaunch: 13 })).toBe("lock");
    expect(refusedBy({ kind: "sell", daysSinceLaunch: 13 })).toBe("lock");
    expect(refusedBy({ kind: "buy", daysSinceLaunch: 13 })).toBeUndefined();
    expect(refusedBy({ kind: "send", daysSinceLaunch: 14 })).toBeUndefined();
  });

  it("settles only from 12:00 up to, not including, 23:00 UTC", () => {
    expect(refusedBy({ hourUtc: 11 })).toBe("hours");
    expect(refusedBy({ hourUtc: 12 })).toBeUndefined();
    expect(refusedBy({ hourUtc: 22 })).toBeUndefined();
    expect(refusedBy({ hourUtc: 23 })).toBe("hours");
  });

  it("trades Monday to Friday only", () => {
    expect(refusedBy({ weekday: 4 })).toBeUndefined();
    expect(refusedBy({ weekday: 5 })).toBe("days");
    expect(refusedBy({ weekday: 6 })).toBe("days");
  });

  it("limits one transfer to 5,000,000", () => {
    expect(refusedBy({ amount: 5_000_000 })).toBeUndefined();
    expect(refusedBy({ amount: 5_001_000 })).toBe("max");
  });

  it("moves whole lots of 1,000 only", () => {
    expect(refusedBy({ amount: 2_500_500 })).toBe("lots");
  });

  it("caps a wallet at 20,000,000, except when selling back to the curve", () => {
    expect(refusedBy({ receiverHolds: 17_500_000 })).toBeUndefined();
    expect(refusedBy({ receiverHolds: 18_000_000 })).toBe("cap");
    expect(refusedBy({ kind: "sell", receiverHolds: 18_000_000 })).toBeUndefined();
  });

  it("skips a rule the coin doesn't carry", () => {
    expect(refusedBy({ hourUtc: 3 }, { ...all, hours: false })).toBeUndefined();
  });
});

describe("fees and buyback", () => {
  it("matches the published figures at a 15% creator share and 24 hours", () => {
    const f = buybackFigures(15, 24);
    expect(signedPct(f.priceMovePct)).toBe("+1.45%");
    expect(signedPct(f.frontRunPct)).toBe("−0.57%");
    expect(f.fee.toFixed(2)).toBe("1.00");
    expect(f.creator.toFixed(3)).toBe("0.150");
    expect(f.pool.toFixed(3)).toBe("0.850");
  });

  it("moves nothing with no buybacks, so buying and selling only loses the fees", () => {
    const f = buybackFigures(0, 0);
    expect(f.priceMovePct).toBe(0);
    expect(signedPct(f.frontRunPct)).toBe("−1.99%");
    expect(f.pool).toBe(1);
  });
});

describe("rules link", () => {
  it("keeps known rules only, in library order", () => {
    expect(parseRules("lots,max,bogus")).toEqual(["max", "lots"]);
    expect(parseRules(undefined)).toEqual([]);
  });
});
