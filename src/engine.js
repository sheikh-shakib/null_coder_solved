/**
 * Bank Mechanics & Decision Pipeline (Problem Statement §10.1 - §10.5).
 * Completely synchronous state transitions -> zero race conditions under rush hour.
 */

import {
  BUILTIN_FACTS,
  DECISION_SEVERITY,
  DHAKA_OFFSET_MS,
  FEATURE_KEYWORDS,
  MONEY_IN_TYPES,
  MONEY_OUT_TYPES,
  makePlainAck,
} from "./constants.js";
import { evaluateCondition, extractReferencedFacts } from "./evaluator.js";
import { computeBuiltinFact, computeFeature, getNested } from "./features.js";

function formatFactVal(v) {
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  return String(v);
}

function buildExplanation(decision, matchedRules, reasonCodes, facts) {
  const reasonsStr = reasonCodes.join(", ");
  const head =
    matchedRules.length > 0
      ? `${decision} by ${matchedRules.join(", ")} (${reasonsStr})`
      : `${decision} by default (${reasonsStr})`;
  const entries = Object.entries(facts);
  if (entries.length > 0) {
    const factStr = entries.map(([k, v]) => `${k}=${formatFactVal(v)}`).join(", ");
    return `${head}; facts: ${factStr}.`;
  }
  return `${head}.`;
}

function dhakaHourBucket(tsMs) {
  const d = new Date(tsMs + DHAKA_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  const h = String(d.getUTCHours()).padStart(2, "0");
  return `${y}-${m}-${day}T${h}`;
}

export function createNightState({
  sessionId,
  holdCapacityPerHour,
  gapTimeoutMs,
  accountsList,
  compiledRuleset,
}) {
  const accounts = new Map();
  for (const a of accountsList) {
    accounts.set(a.account_id, {
      accountId: a.account_id,
      customerId: a.customer_id,
      balance: a.balance,
      frozen: false,
    });
  }

  return {
    sessionId,
    holdCapacityPerHour,
    gapTimeoutMs,
    accounts,
    ruleset: compiledRuleset,
    history: [], // Array of { seq, tsSec, event }
    processedEvents: new Map(), // seq -> event
    openHolds: new Map(), // seq -> { seq, accountId, amount, isInternal, counterpartyAccountId, open }
    holdsUsedByHour: new Map(), // "YYYY-MM-DDTHH" -> count
    confirmedFraudPayees: new Set(), // counterparty.account_id
    beneficiaryAddTimes: new Map(), // `${custId}\u0000${benAccId}` -> tsSec
  };
}

function handleAnalystVerdict(state, event) {
  const refSeq = event.ref_seq;
  const verdict = event.verdict;
  const refEvent = state.processedEvents.get(refSeq);
  if (!refEvent) return;

  // 1. Resolve open hold if still open
  const hold = state.openHolds.get(refSeq);
  if (hold && hold.open) {
    hold.open = false;
    if (verdict === "FRAUD") {
      // Return reserved amount to sender
      const sender = state.accounts.get(hold.accountId);
      if (sender) sender.balance += hold.amount;
    } else if (verdict === "LEGIT") {
      // Capture reserved debit; credit receiver if INTERNAL transfer
      if (hold.isInternal && hold.counterpartyAccountId) {
        const recv = state.accounts.get(hold.counterpartyAccountId);
        if (recv) recv.balance += hold.amount;
      }
    }
  }

  // 2. Confirmed fraudster payee on ANY TRANSFER with FRAUD verdict (§10.4)
  if (verdict === "FRAUD" && refEvent.type === "TRANSFER") {
    const cpAcc = getNested(refEvent, "counterparty.account_id");
    if (cpAcc) {
      state.confirmedFraudPayees.add(cpAcc);
    }
  }
}

/**
 * Synchronously apply a validated event in strict seq order and return HTTP 200 JSON body.
 */
export function applyEvent(state, event, tsMs, newCompiledRuleset = null) {
  const seq = event.seq;
  const evType = event.type;
  const tsSec = Math.floor(tsMs / 1000);

  // 1. Non-money events
  if (!MONEY_IN_TYPES.has(evType) && !MONEY_OUT_TYPES.has(evType)) {
    if (evType === "RULES_UPDATE" && newCompiledRuleset) {
      state.ruleset = newCompiledRuleset;
    } else if (evType === "BENEFICIARY_ADD") {
      const custId = getNested(event, "customer.id");
      const benAcc = getNested(event, "beneficiary.account_id");
      if (custId && benAcc) {
        state.beneficiaryAddTimes.set(`${custId}\u0000${benAcc}`, tsSec);
      }
    } else if (evType === "ANALYST_VERDICT") {
      handleAnalystVerdict(state, event);
    }

    state.history.push({ seq, tsSec, event });
    state.processedEvents.set(seq, event);
    return makePlainAck();
  }

  // 2. Money-in events (Step 1 of §10.2) — always credited, even into a frozen account
  if (MONEY_IN_TYPES.has(evType)) {
    const accId = event.account_id;
    const amt = event.amount;
    const acc = state.accounts.get(accId);
    acc.balance += amt;

    state.history.push({ seq, tsSec, event });
    state.processedEvents.set(seq, event);
    return {
      decision: "APPROVE",
      reason_codes: ["NONE"],
      matched_rules: [],
      actions: [],
      balance_after: acc.balance,
      explanation: `APPROVE ${evType} credit of ${amt} Taka to ${accId}.`,
    };
  }

  // 3. Money-out events (Steps 2 - 7 of §10.2)
  const accId = event.account_id;
  const amt = event.amount;
  const acc = state.accounts.get(accId);

  // Step 2: Frozen account
  if (acc.frozen) {
    state.history.push({ seq, tsSec, event });
    state.processedEvents.set(seq, event);
    return {
      decision: "DECLINE",
      reason_codes: ["ACCOUNT_FROZEN"],
      matched_rules: [],
      actions: [],
      balance_after: acc.balance,
      explanation: `DECLINE because account ${accId} is frozen (ACCOUNT_FROZEN).`,
    };
  }

  // Step 3: Funds check
  if (acc.balance < amt) {
    state.history.push({ seq, tsSec, event });
    state.processedEvents.set(seq, event);
    return {
      decision: "DECLINE",
      reason_codes: ["INSUFFICIENT_FUNDS"],
      matched_rules: [],
      actions: [],
      balance_after: acc.balance,
      explanation: `DECLINE because available balance ${acc.balance} is less than ${amt} (INSUFFICIENT_FUNDS).`,
    };
  }

  // Step 4: Rule engine
  // Compute every built-in fact and feature read by ANY enabled rule in the live ruleset
  const refOrder = [];
  const refSeen = new Set();
  for (const rule of state.ruleset.rules) {
    if (rule.enabled) {
      extractReferencedFacts(rule.when, refOrder, refSeen);
    }
  }

  const computedFacts = {};
  for (const fname of refOrder) {
    if (BUILTIN_FACTS.has(fname)) {
      computedFacts[fname] = computeBuiltinFact({
        factName: fname,
        event,
        tsMs,
        availableBalance: acc.balance,
        confirmedFraudPayees: state.confirmedFraudPayees,
        beneficiaryAddTimes: state.beneficiaryAddTimes,
      });
    } else if (FEATURE_KEYWORDS.has(fname)) {
      computedFacts[fname] = computeFeature({
        featName: fname,
        event,
        tsSec,
        history: state.history,
      });
    }
  }

  const matchedRulesObjs = [];
  for (const rule of state.ruleset.rules) {
    if (!rule.enabled) continue;
    if (evaluateCondition(rule.when, event, computedFacts)) {
      matchedRulesObjs.push(rule);
      if (rule.stop) break;
    }
  }

  const matchedRuleIds = matchedRulesObjs.map((r) => r.id);

  let decision;
  let reasonCodes;

  if (matchedRulesObjs.length === 0) {
    decision = state.ruleset.defaultDecision;
    reasonCodes = [state.ruleset.defaultReason];
  } else {
    // Strictest decision wins: DECLINE > HOLD > APPROVE
    decision = matchedRulesObjs[0].decision;
    for (const r of matchedRulesObjs) {
      if (DECISION_SEVERITY[r.decision] > DECISION_SEVERITY[decision]) {
        decision = r.decision;
      }
    }

    // Reasons in evaluation order, deduplicated, dropping NONE unless nothing else
    const orderedReasons = [];
    const seenReasons = new Set();
    for (const r of matchedRulesObjs) {
      if (r.reason !== "NONE" && !seenReasons.has(r.reason)) {
        seenReasons.add(r.reason);
        orderedReasons.push(r.reason);
      }
    }
    reasonCodes = orderedReasons.length > 0 ? orderedReasons : ["NONE"];
  }

  // Step 5: Hold capacity (§10.2 & §10.3)
  if (decision === "HOLD") {
    const bucket = dhakaHourBucket(tsMs);
    const used = state.holdsUsedByHour.get(bucket) || 0;
    if (used >= state.holdCapacityPerHour) {
      decision = "APPROVE";
      reasonCodes = ["HOLD_CAPACITY_EXCEEDED"];
    } else {
      state.holdsUsedByHour.set(bucket, used + 1);
    }
  }

  // Step 6: Freeze (§10.2 & §10.5)
  let actions = [];
  if (
    decision === "DECLINE" &&
    matchedRulesObjs.some((r) => r.decision === "DECLINE" && r.freeze)
  ) {
    acc.frozen = true;
    actions = [{ type: "FREEZE", account_id: accId }];
  }

  // Step 7: Apply money effect, update history, build response
  const isInternal = evType === "TRANSFER" && event.rail === "INTERNAL";
  const cpAccId = isInternal ? getNested(event, "counterparty.account_id") : null;

  if (decision === "APPROVE") {
    acc.balance -= amt;
    if (isInternal && cpAccId && state.accounts.has(cpAccId)) {
      state.accounts.get(cpAccId).balance += amt;
    }
  } else if (decision === "HOLD") {
    acc.balance -= amt;
    state.openHolds.set(seq, {
      seq,
      accountId: accId,
      amount: amt,
      isInternal,
      counterpartyAccountId: cpAccId,
      open: true,
    });
  }
  // DECLINE: balance unchanged

  state.history.push({ seq, tsSec, event });
  state.processedEvents.set(seq, event);

  return {
    decision,
    reason_codes: reasonCodes,
    matched_rules: matchedRuleIds,
    actions,
    balance_after: acc.balance,
    facts: computedFacts,
    explanation: buildExplanation(decision, matchedRuleIds, reasonCodes, computedFacts),
  };
}
