import assert from "node:assert/strict";
import test from "node:test";
import { NightWatchService } from "../src/session.js";
import { evaluateCondition } from "../src/evaluator.js";

function makeCustomer(overrides = {}) {
  return {
    id: "C-1",
    segment: "SALARIED",
    age_band: "26-35",
    account_age_days: 500,
    last_active_days: 2,
    avg_monthly_out: 20000,
    home_geo: "Dhaka",
    ...overrides,
  };
}

function makeStart(sessionId, { accounts, rules = [], holdCap = 2, gapMs = 150 } = {}) {
  return {
    session_id: sessionId,
    seq: 1,
    type: "SESSION_START",
    ts: "2026-12-10T22:00:00+06:00",
    received_at: "2026-12-10T22:00:00+06:00",
    config: {
      night_start: "2026-12-10T22:00:00+06:00",
      night_end: "2026-12-11T04:00:00+06:00",
      hold_capacity_per_hour: holdCap,
      gap_timeout_ms: gapMs,
      accounts: accounts || [
        { account_id: "A-1", customer_id: "C-1", balance: 50000 },
        { account_id: "A-2", customer_id: "C-2", balance: 10000 },
      ],
      rules: {
        version: "R-1",
        default: { decision: "APPROVE", reason: "NONE" },
        rules,
      },
    },
  };
}

class MockCompiler {
  constructor(map) {
    this.map = map;
  }
  async compileRuleset(raw) {
    const compiled = raw.rules
      .filter((r) => r.enabled)
      .map((r) => {
        const spec = this.map[r.id];
        if (!spec) throw new Error(`Unknown rule ${r.id}`);
        return {
          id: r.id,
          priority: r.priority,
          enabled: true,
          when: spec.when,
          decision: spec.decision,
          reason: spec.reason,
          freeze: Boolean(spec.freeze),
          stop: Boolean(spec.stop),
        };
      })
      .sort((a, b) =>
        a.priority !== b.priority ? a.priority - b.priority : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
      );
    return {
      version: raw.version,
      defaultDecision: raw.default.decision,
      defaultReason: raw.default.reason,
      rules: compiled,
    };
  }
}

test("Validation returns exact 400 error codes without consuming seq", async () => {
  const svc = new NightWatchService(new MockCompiler({}));

  assert.deepEqual(await svc.handleRawText("{broken json"), {
    status: 400,
    body: { error: "MALFORMED_JSON" },
  });

  assert.deepEqual(await svc.handlePayload({ session_id: "S-1", seq: 1, type: "FOO", ts: "2026-12-10T22:00:00+06:00", received_at: "2026-12-10T22:00:00+06:00" }), {
    status: 400,
    body: { error: "UNKNOWN_TYPE" },
  });

  assert.deepEqual(await svc.handlePayload({ session_id: "NOPE", seq: 2, type: "SESSION_END", ts: "2026-12-10T22:01:00+06:00", received_at: "2026-12-10T22:01:00+06:00" }), {
    status: 400,
    body: { error: "UNKNOWN_SESSION" },
  });

  await svc.handlePayload(makeStart("S-V1"));

  // Negative amount -> INVALID_FIELD (does NOT consume seq 2)
  const badAmt = await svc.handlePayload({
    session_id: "S-V1",
    seq: 2,
    type: "BILL_PAY",
    ts: "2026-12-10T22:05:00+06:00",
    received_at: "2026-12-10T22:05:00+06:00",
    customer: makeCustomer(),
    account_id: "A-1",
    amount: 0,
    biller_category: "ELECTRICITY",
  });
  assert.deepEqual(badAmt, { status: 400, body: { error: "INVALID_FIELD" } });

  // Unknown account -> UNKNOWN_ACCOUNT (does NOT consume seq 2)
  const badAcc = await svc.handlePayload({
    session_id: "S-V1",
    seq: 2,
    type: "BILL_PAY",
    ts: "2026-12-10T22:05:00+06:00",
    received_at: "2026-12-10T22:05:00+06:00",
    customer: makeCustomer(),
    account_id: "A-999",
    amount: 500,
    biller_category: "ELECTRICITY",
  });
  assert.deepEqual(badAcc, { status: 400, body: { error: "UNKNOWN_ACCOUNT" } });

  // Valid seq 2 still succeeds!
  const good = await svc.handlePayload({
    session_id: "S-V1",
    seq: 2,
    type: "BILL_PAY",
    ts: "2026-12-10T22:05:00+06:00",
    received_at: "2026-12-10T22:05:00+06:00",
    customer: makeCustomer(),
    account_id: "A-1",
    amount: 500,
    biller_category: "ELECTRICITY",
  });
  assert.equal(good.status, 200);
  assert.equal(good.body.balance_after, 49500);
});

test("Idempotency, PAYLOAD_MISMATCH, Gap Timeout & STALE_SEQ", async () => {
  const svc = new NightWatchService(new MockCompiler({}));
  await svc.handlePayload(makeStart("S-OOO", { gapMs: 120 }));

  // Send seq 3 without seq 2 -> waits ~120ms, skips seq 2, processes seq 3
  const ev3 = {
    session_id: "S-OOO",
    seq: 3,
    type: "BILL_PAY",
    ts: "2026-12-10T22:05:00+06:00",
    received_at: "2026-12-10T22:05:00+06:00",
    customer: makeCustomer(),
    account_id: "A-1",
    amount: 1000,
    biller_category: "GAS",
  };
  const r3 = await svc.handlePayload(ev3);
  assert.equal(r3.status, 200);
  assert.equal(r3.body.balance_after, 49000);

  // Late seq 2 arrives -> 409 STALE_SEQ
  const late2 = await svc.handlePayload({
    session_id: "S-OOO",
    seq: 2,
    type: "SIM_SWAP",
    ts: "2026-12-10T22:02:00+06:00",
    received_at: "2026-12-10T22:02:00+06:00",
    customer: makeCustomer(),
  });
  assert.deepEqual(late2, { status: 409, body: { error: "STALE_SEQ" } });

  // Exact duplicate of seq 3 -> exact same response (balance NOT debited twice!)
  const dup3 = await svc.handlePayload({ ...ev3 });
  assert.deepEqual(dup3, r3);

  // Same seq 3 with modified amount -> 409 PAYLOAD_MISMATCH
  const mis3 = await svc.handlePayload({ ...ev3, amount: 2000 });
  assert.deepEqual(mis3, { status: 409, body: { error: "PAYLOAD_MISMATCH" } });
});

test("HOLD capacity per Dhaka hour, INTERNAL transfer verdicts, confirmed_fraud & FREEZE", async () => {
  const compiler = new MockCompiler({
    "R-HOLD": {
      when: { fact: "event.amount", op: "gte", value: 10000 },
      decision: "HOLD",
      reason: "MULE_ACTIVITY",
      freeze: false,
      stop: false,
    },
    "R-FRAUD-PAYEE": {
      when: { fact: "counterparty.confirmed_fraud", op: "eq", value: true },
      decision: "DECLINE",
      reason: "SOCIAL_ENGINEERING_SCAM",
      freeze: true,
      stop: true,
    },
  });

  const svc = new NightWatchService(compiler);
  await svc.handlePayload(
    makeStart("S-BANK", {
      holdCap: 1,
      rules: [
        { id: "R-FRAUD-PAYEE", priority: 5, enabled: true, text: "fraud payee" },
        { id: "R-HOLD", priority: 10, enabled: true, text: "hold >= 10000" },
      ],
    })
  );

  // seq 2: INTERNAL transfer 10000 A-1 -> A-2 => HELD (uses 1/1 capacity for hour 22)
  const t1 = await svc.handlePayload({
    session_id: "S-BANK",
    seq: 2,
    type: "TRANSFER",
    ts: "2026-12-10T22:10:00+06:00",
    received_at: "2026-12-10T22:10:00+06:00",
    customer: makeCustomer(),
    account_id: "A-1",
    amount: 10000,
    rail: "INTERNAL",
    device_id: "D-1",
    geo: "Dhaka",
    counterparty: { account_id: "A-2", bank: "Byte City Bank", name: "Bob", first_seen: null },
  });
  assert.equal(t1.body.decision, "HOLD");
  assert.equal(t1.body.balance_after, 40000);
  // A-2 NOT credited yet while held!
  assert.equal(svc.sessions.get("S-BANK").state.accounts.get("A-2").balance, 10000);

  // seq 3: Second 10000 transfer in same hour (22) => HOLD_CAPACITY_EXCEEDED -> APPROVE
  const t2 = await svc.handlePayload({
    session_id: "S-BANK",
    seq: 3,
    type: "TRANSFER",
    ts: "2026-12-10T22:20:00+06:00",
    received_at: "2026-12-10T22:20:00+06:00",
    customer: makeCustomer(),
    account_id: "A-1",
    amount: 10000,
    rail: "NPSB",
    device_id: "D-1",
    geo: "Dhaka",
    counterparty: { account_id: "X-BAD", bank: "Other", name: "Scammer", first_seen: null },
  });
  assert.equal(t2.body.decision, "APPROVE");
  assert.deepEqual(t2.body.reason_codes, ["HOLD_CAPACITY_EXCEEDED"]);
  assert.deepEqual(t2.body.matched_rules, ["R-HOLD"]);
  assert.equal(t2.body.balance_after, 30000);

  // seq 4: ANALYST_VERDICT LEGIT on seq 2 -> credits A-2!
  await svc.handlePayload({
    session_id: "S-BANK",
    seq: 4,
    type: "ANALYST_VERDICT",
    ts: "2026-12-10T22:25:00+06:00",
    received_at: "2026-12-10T22:25:00+06:00",
    ref_seq: 2,
    verdict: "LEGIT",
  });
  assert.equal(svc.sessions.get("S-BANK").state.accounts.get("A-2").balance, 20000);

  // seq 5: ANALYST_VERDICT FRAUD on seq 3 -> X-BAD becomes confirmed_fraud!
  await svc.handlePayload({
    session_id: "S-BANK",
    seq: 5,
    type: "ANALYST_VERDICT",
    ts: "2026-12-10T22:30:00+06:00",
    received_at: "2026-12-10T22:30:00+06:00",
    ref_seq: 3,
    verdict: "FRAUD",
  });

  // seq 6: Transfer to X-BAD -> DECLINE + FREEZE!
  const t3 = await svc.handlePayload({
    session_id: "S-BANK",
    seq: 6,
    type: "TRANSFER",
    ts: "2026-12-10T22:35:00+06:00",
    received_at: "2026-12-10T22:35:00+06:00",
    customer: makeCustomer(),
    account_id: "A-1",
    amount: 5000,
    rail: "NPSB",
    device_id: "D-1",
    geo: "Dhaka",
    counterparty: { account_id: "X-BAD", bank: "Other", name: "Scammer", first_seen: null },
  });
  assert.equal(t3.body.decision, "DECLINE");
  assert.deepEqual(t3.body.actions, [{ type: "FREEZE", account_id: "A-1" }]);
  assert.equal(t3.body.facts["counterparty.confirmed_fraud"], true);
  assert.equal(t3.body.balance_after, 30000);

  // seq 7: Money-in STILL credits a frozen account!
  const credit = await svc.handlePayload({
    session_id: "S-BANK",
    seq: 7,
    type: "SALARY_CREDIT",
    ts: "2026-12-10T22:40:00+06:00",
    received_at: "2026-12-10T22:40:00+06:00",
    customer: makeCustomer(),
    account_id: "A-1",
    amount: 5000,
    source: "Acme",
  });
  assert.equal(credit.body.decision, "APPROVE");
  assert.equal(credit.body.balance_after, 35000);

  // seq 8: Any later money-out declined at step 2 with ACCOUNT_FROZEN
  const afterFreeze = await svc.handlePayload({
    session_id: "S-BANK",
    seq: 8,
    type: "BILL_PAY",
    ts: "2026-12-10T22:45:00+06:00",
    received_at: "2026-12-10T22:45:00+06:00",
    customer: makeCustomer(),
    account_id: "A-1",
    amount: 100,
    biller_category: "GAS",
  });
  assert.equal(afterFreeze.body.decision, "DECLINE");
  assert.deepEqual(afterFreeze.body.reason_codes, ["ACCOUNT_FROZEN"]);
});

test("Strict typing, missing fact neq/not_in, and Bangla contains_any", () => {
  const ev = { memo: "জরুরি টাকা পাঠান Bonus" };
  const facts = { "counterparty.is_new": true };

  // Boolean !== number 1
  assert.equal(evaluateCondition({ fact: "counterparty.is_new", op: "eq", value: 1 }, ev, facts), false);
  // Missing fact with neq / not_in is FALSE; wrapped in not is TRUE
  assert.equal(evaluateCondition({ fact: "unknown.score", op: "neq", value: 5 }, ev, facts), false);
  assert.equal(evaluateCondition({ not: { fact: "unknown.score", op: "neq", value: 5 } }, ev, facts), true);
  assert.equal(evaluateCondition({ fact: "unknown.score", op: "is_missing", value: null }, ev, facts), true);
  // Bangla + case-insensitive contains_any
  assert.equal(evaluateCondition({ fact: "event.memo", op: "contains_any", value: ["জরুরি"] }, ev, facts), true);
  assert.equal(evaluateCondition({ fact: "event.memo", op: "contains_any", value: ["BONUS"] }, ev, facts), true);
});
