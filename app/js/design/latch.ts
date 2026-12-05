// Latch's rule set and maths, shared by the home page demos and the launcher.
// Values mirror the contracts' demo configuration; keep the simulator, the copy
// and the tests reading from here so they cannot drift apart.

export type RuleKey = "max" | "cap" | "open" | "hours" | "days" | "lock" | "lots";

export const RULE_KEYS: readonly RuleKey[] = ["max", "cap", "open", "hours", "days", "lock", "lots"];

/** The order LatchToken checks its rules in; the first refusal reverts the transfer. */
export const CHECK_ORDER: readonly RuleKey[] = ["open", "lock", "hours", "days", "max", "lots", "cap"];

export const WEEKDAYS = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
] as const;

export const fmt = (n: number) => n.toLocaleString("en-US");
const hh = (h: number) => `${String(h).padStart(2, "0")}:00`;

export interface RuleInfo {
  key: RuleKey;
  /** Short label used on chambers, gates and chips. */
  tag: string;
  name: string;
  what: string;
  note: string;
  /** The line of the coin's transfer check that enforces this rule. */
  code: string;
  /** What the demo coin in the simulator is set to. */
  simSetting: string;
  /** A one-slider probe used by the rule library. */
  probe: {
    label: string;
    min: number;
    max: number;
    step: number;
    initial: number;
    show: (v: number) => string;
    test: (v: number) => boolean;
  };
}

export const RULES: Record<RuleKey, RuleInfo> = {
  max: {
    key: "max",
    tag: "max",
    name: "Max per transfer",
    what: "No single transfer moves more than the limit, so large positions build in measured steps.",
    note: "limit 5,000,000",
    code: "if (f & MAX_TX != 0 && amount > c.maxTx) return 1;",
    simSetting: "5,000,000 per transfer",
    probe: {
      label: "Transfer size",
      min: 0,
      max: 100,
      step: 4,
      initial: 40,
      show: (v) => `${fmt(v * 1e5)} coins`,
      test: (v) => v * 1e5 <= 5e6,
    },
  },
  cap: {
    key: "cap",
    tag: "cap",
    name: "Wallet cap",
    what: "No wallet holds more than the cap. It can open low and rise in a straight line over time.",
    note: "cap 20,000,000",
    code: "if (f & WALLET_CAP != 0 && to != pad && toBalanceAfter > _capAt(c, t)) return 2;",
    simSetting: "20,000,000 per wallet",
    probe: {
      label: "Wallet after the transfer",
      min: 0,
      max: 100,
      step: 4,
      initial: 32,
      show: (v) => `${fmt(v * 25e4)} coins`,
      test: (v) => v * 25e4 <= 2e7,
    },
  },
  open: {
    key: "open",
    tag: "open",
    name: "Opens at",
    what: "Nothing moves before the opening time you set, up to 30 days after launch.",
    note: "opens at launch + 1 h",
    code: "if (f & OPEN_AT != 0 && t < c.openTs) return 3;",
    simSetting: "opens on day 3",
    probe: {
      label: "Minutes from opening",
      min: -120,
      max: 120,
      step: 10,
      initial: -40,
      show: (v) => (v < 0 ? `${-v} min before` : `${v} min after`),
      test: (v) => v >= 0,
    },
  },
  hours: {
    key: "hours",
    tag: "hours",
    name: "Trading hours",
    what: "Transfers settle inside a daily window in UTC. Outside it, the coin rests.",
    note: "12:00 to 23:00 UTC",
    code: "if (f & HOURS != 0 && !open(hour(t), c.hoursStart, c.hoursEnd)) return 4;",
    simSetting: "12:00–23:00 UTC",
    probe: {
      label: "Hour, UTC",
      min: 0,
      max: 23,
      step: 1,
      initial: 15,
      show: hh,
      test: (v) => v >= 12 && v < 23,
    },
  },
  days: {
    key: "days",
    tag: "days",
    name: "Trading days",
    what: "Pick the weekdays the coin trades on. On the others it holds still.",
    note: "Monday to Friday",
    code: "if (f & WEEKDAYS != 0 && c.weekdayMask & (1 << weekday(t)) == 0) return 5;",
    simSetting: "Monday to Friday",
    probe: {
      label: "Day",
      min: 0,
      max: 6,
      step: 1,
      initial: 2,
      show: (v) => WEEKDAYS[v] ?? "",
      test: (v) => v < 5,
    },
  },
  lock: {
    key: "lock",
    tag: "lock",
    name: "Lock-up",
    what: "Holders keep their coins until the lock-up ends, 90 days at most. Buying from the curve stays open throughout.",
    note: "unlocks on day 30",
    code: "if (f & LOCKUP != 0 && t < c.unlockTs && from != pad) return 6;",
    simSetting: "holders locked until day 14",
    probe: {
      label: "Days since launch",
      min: 0,
      max: 40,
      step: 1,
      initial: 8,
      show: (v) => `day ${v}`,
      test: (v) => v >= 30,
    },
  },
  lots: {
    key: "lots",
    tag: "lot",
    name: "Whole lots",
    what: "Amounts move in fixed steps, so every transfer is a whole number of lots.",
    note: "lot of 1,000",
    code: "if (f & LOTS != 0 && amount % c.lot != 0) return 7;",
    simSetting: "lots of 1,000",
    probe: {
      label: "Amount",
      min: 0,
      max: 36,
      step: 1,
      initial: 8,
      show: (v) => `${fmt(v * 250)} coins`,
      test: (v) => (v * 250) % 1000 === 0,
    },
  },
};

/* ---------- Transfer simulator ---------- */

/** The demo coin the simulator sends transfers through. */
export const SIM_COIN = {
  max: 5_000_000,
  cap: 20_000_000,
  openDay: 3,
  hoursStart: 12,
  hoursEnd: 23,
  /** Bit i set = WEEKDAYS[i] trades. 31 = Monday to Friday. */
  weekdayMask: 31,
  unlockDay: 14,
  lot: 1_000,
} as const;

export type TransferKind = "buy" | "send" | "sell";

export interface Transfer {
  kind: TransferKind;
  amount: number;
  receiverHolds: number;
  daysSinceLaunch: number;
  /** 0 = Monday … 6 = Sunday */
  weekday: number;
  hourUtc: number;
}

export type StepResult = "pass" | "fail" | "skip";
export interface SimStep {
  rule: RuleKey;
  result: StepResult;
}

export const SIM_DEFAULT_ENABLED: Record<RuleKey, boolean> = {
  max: true,
  cap: true,
  open: true,
  hours: true,
  days: true,
  lock: false,
  lots: true,
};

function passes(rule: RuleKey, t: Transfer): boolean {
  const c = SIM_COIN;
  switch (rule) {
    case "open":
      return t.daysSinceLaunch >= c.openDay;
    case "lock":
      // Buying from the curve stays open during the lock-up.
      return !(t.daysSinceLaunch < c.unlockDay && t.kind !== "buy");
    case "hours":
      return t.hourUtc >= c.hoursStart && t.hourUtc < c.hoursEnd;
    case "days":
      return (c.weekdayMask & (1 << t.weekday)) !== 0;
    case "max":
      return t.amount <= c.max;
    case "lots":
      return t.amount % c.lot === 0;
    case "cap":
      // Selling sends coins to the pad, which the cap does not apply to.
      return t.kind === "sell" || t.receiverHolds + t.amount <= c.cap;
  }
}

/** Runs a transfer through the rules in the contract's order, stopping at the first refusal. */
export function simulateTransfer(t: Transfer, enabled: Record<RuleKey, boolean>): SimStep[] {
  const steps: SimStep[] = [];
  for (const rule of CHECK_ORDER) {
    if (!enabled[rule]) {
      steps.push({ rule, result: "skip" });
      continue;
    }
    const ok = passes(rule, t);
    steps.push({ rule, result: ok ? "pass" : "fail" });
    if (!ok) break;
  }
  return steps;
}

export function refusalReason(rule: RuleKey, t: Transfer): string {
  const c = SIM_COIN;
  switch (rule) {
    case "open":
      return `the coin opens on day ${c.openDay}, and this is day ${t.daysSinceLaunch}`;
    case "lock":
      return `holders are locked until day ${c.unlockDay}; only buys from the curve move before then`;
    case "hours":
      return `it's ${hh(t.hourUtc)} UTC, outside 12:00–23:00`;
    case "days":
      return `the coin doesn't trade on ${WEEKDAYS[t.weekday] ?? "that day"}s`;
    case "max":
      return `${fmt(t.amount)} is more than 5,000,000 in one transfer`;
    case "lots":
      return `${fmt(t.amount)} isn't a whole number of 1,000-coin lots`;
    case "cap":
      return `the receiver would hold ${fmt(t.receiverHolds + t.amount)}, over the 20,000,000 cap`;
  }
}

/* ---------- Fees and buyback ---------- */

/** Figures fixed when LatchPad is deployed. */
export const FEES = {
  feeBps: 100,
  maxCreatorShareBps: 5000,
  launchFeeHype: "0.1",
  buybackMaxBps: 3,
  buybackIntervalSeconds: 3600,
} as const;

export interface BuybackFigures {
  /** % the price moves after the given hours of buybacks. */
  priceMovePct: number;
  /** % result of buying ahead of the buybacks and selling after, fees included. */
  frontRunPct: number;
  /** Of each 100 HYPE traded. */
  fee: number;
  creator: number;
  pool: number;
}

export function buybackFigures(creatorSharePct: number, hours: number): BuybackFigures {
  const step = FEES.buybackMaxBps / 10_000;
  const growth = Math.pow(1 + step, 2 * hours);
  const fee = FEES.feeBps / 10_000;
  const per100 = 100 * fee;
  return {
    priceMovePct: (growth - 1) * 100,
    frontRunPct: (growth * (1 - fee) * (1 - fee) - 1) * 100,
    fee: per100,
    creator: (per100 * creatorSharePct) / 100,
    pool: (per100 * (100 - creatorSharePct)) / 100,
  };
}

export const signedPct = (v: number) => `${v < 0 ? "−" : "+"}${Math.abs(v).toFixed(2)}%`;

/** Parses the `rules` search value ("max,cap") into known rule keys, in library order. */
export function parseRules(raw: unknown): RuleKey[] {
  if (typeof raw !== "string") return [];
  const wanted = new Set(raw.split(","));
  return RULE_KEYS.filter((k) => wanted.has(k));
}
