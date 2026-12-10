/**
 * English-to-Rule AST Compiler.
 * Supports Gemini (gemini-3.8-flash / gemini-3.5-flash-lite), Groq (llama-3.3-70b-versatile),
 * OpenAI, Mistral, and DeepSeek using native fetch (zero external SDKs).
 * Features:
 *  - Full Night Watch Keyword Table & §1.7 conventions in system prompt
 *  - Deterministic §1.7 outcome verification (decision, reason, freeze, stop)
 *  - Cross-session rule text cache + in-flight request deduplication
 *  - Automatic retry on transient LLM errors (429/5xx)
 *  - Deterministic offline fallback parser (passes Night 0 even without an API key)
 */

import { DECISIONS, FRAUD_REASONS, OPERATORS } from "./constants.js";
import { isPlainObject } from "./validator.js";

export class CompilationError extends Error {
  constructor(message) {
    super(message);
    this.name = "CompilationError";
  }
}

export const SYSTEM_PROMPT = `You are an exact, deterministic compiler for the Byte City Bank Night Watch Fraud Rule Language.
Convert each English fraud rule into a strict JSON AST matching the specification below.

OUTPUT FORMAT:
Return ONLY a valid JSON object:
{
  "rules": [
    {
      "id": "<exact rule id>",
      "when": <condition>,
      "then": {
        "decision": "APPROVE" | "HOLD" | "DECLINE",
        "reason": "ACCOUNT_TAKEOVER" | "MULE_ACTIVITY" | "SOCIAL_ENGINEERING_SCAM" | "CARD_TESTING" | "DORMANT_REACTIVATION" | "NONE",
        "freeze": true | false
      },
      "stop": true | false
    }
  ]
}

CONDITION AST FORMS:
- Leaf: {"fact": "<keyword>", "op": "<operator>", "value": <value>}
  (For op "is_missing", set "value": null)
- All (AND): {"all": [<condition>, ...]}   (empty all [] = always true)
- Any (OR):  {"any": [<condition>, ...]}   (empty any [] = always false)
- Not:       {"not": <condition>}

OPERATORS (exact names):
- "eq" / "neq": strict equality / inequality ("is not equal to", "is something other than")
- "gt": "more than X"
- "gte": "X or more", "at least X"
- "lt": "less than X"
- "lte": "X or less", "no more than X"
- "in": "is one of" (value MUST be a JSON array, even for 1 element or empty list [])
- "not_in": "is none of" (value MUST be a JSON array, even for 1 element like ["BD"] or empty list []; NEVER use neq for "is none of")
- "contains_any": "contains any of these, ignoring case" (value is array of strings; preserve exact text inside double quotes including case, spaces, and Bangla)
- "is_missing": "is missing or null" (value: null)

STRICT TYPES & UNKNOWN FACTS:
- Preserve exact JSON types! If the text explicitly names a mismatched type like "the number 1" -> 1 (number), "the string \"7000\"" -> "7000" (string), booleans -> true/false.
- Numbers are ALWAYS exact integers as written in digits.
- Open text values in double quotes MUST keep exact case, spacing, and Bangla characters.
- Published enum mappings:
  - event.type: LOGIN ("login"), DEVICE_CHANGE ("device change"), SIM_SWAP ("SIM swap"), PASSWORD_RESET ("password reset"), BENEFICIARY_ADD ("beneficiary add"), TRANSFER ("transfer"), MFS_CASHOUT ("MFS cash-out"), CARD_TXN ("card payment"), BILL_PAY ("bill payment"), SALARY_CREDIT ("salary credit"), REMITTANCE_IN ("incoming remittance"), ANALYST_VERDICT ("analyst verdict")
  - event.rail: NPSB, BEFTN, RTGS, INTERNAL
  - event.customer.segment: STUDENT, SALARIED, BUSINESS, ELDERLY, EXPAT_FAMILY, GENERAL
  - event.customer.age_band: "18-25", "26-35", "36-45", "46-59", "60+" ("aged 60 or more" -> "60+")
  - event.entry_mode: ONLINE, POS
  - event.verdict: FRAUD, LEGIT
- CRITICAL: If a rule mentions a concept or time window NOT in the keyword table below (e.g., a risk score, or a 12-minute window when only 10/15/20/25/30/60 exist), DO NOT map it to a nearby feature! Emit a non-table keyword like "unknown.<slug>" (e.g., "unknown.risk_score") so the engine treats it as missing.

OUTCOME CONVENTIONS:
- decision: "approve" -> APPROVE, "hold" -> HOLD, "decline" -> DECLINE
- reason: "account takeover" -> ACCOUNT_TAKEOVER, "mule activity" -> MULE_ACTIVITY, "social engineering scam" -> SOCIAL_ENGINEERING_SCAM, "card testing" -> CARD_TESTING, "dormant reactivation" -> DORMANT_REACTIVATION, "no fraud reason" -> NONE
- freeze: true ONLY if "freeze the account" is stated (and decision is DECLINE); otherwise false.
- stop: true if "don't check any further rules"; false if "keep checking the rest".

COMPLETE KEYWORD TABLE:

1. EVENT FIELDS:
- event.type, event.amount, event.account_id
- event.customer.id, event.customer.segment, event.customer.age_band, event.customer.account_age_days, event.customer.last_active_days, event.customer.avg_monthly_out, event.customer.home_geo
- event.geo, event.device_id, event.rail, event.memo
- event.counterparty.account_id, event.counterparty.bank, event.counterparty.name, event.counterparty.first_seen
- event.agent_id, event.card_id
- event.merchant.id, event.merchant.category, event.merchant.country, event.entry_mode
- event.biller_category, event.source, event.source_country
- event.success, event.old_device_id, event.new_device_id, event.method
- event.beneficiary.account_id, event.beneficiary.bank, event.beneficiary.name
- event.ref_seq, event.verdict

2. BUILT-IN FACTS:
- account.balance: available balance of account_id just before this event (money-out only)
- txn.hour: hour on Dhaka clock 0-23 (money-out only)
- txn.geo_is_home: whether geo is exactly customer.home_geo (money-out with geo only)
- txn.amount_pct_of_monthly_avg: floor(amount * 100 / max(1, avg_monthly_out)) (money-out only)
- counterparty.is_new: transfer to a payee this customer has never paid before (first_seen is null; TRANSFER only). NOTE: "it's a transfer to a payee they have never paid before" compiles ONLY to {"fact": "counterparty.is_new", "op": "eq", "value": true} (do NOT add an extra event.type == TRANSFER leaf unless separately stated!).
- counterparty.first_seen_days: calendar days in Dhaka since customer first paid this payee (TRANSFER only)
- counterparty.confirmed_fraud: analysts confirmed this payee as a fraudster (TRANSFER only)
- counterparty.mins_since_beneficiary_add: full minutes since customer last added this payee as beneficiary (TRANSFER only)

3. FEATURES (PAY EXTREME ATTENTION TO EXACT NAME, WINDOW, KEY, AND WHETHER CURRENT EVENT COUNTS):
- f.agents_90m: distinct event.agent_id of MFS_CASHOUT, same account_id, 90m, INCLUDES current event
- f.bills_20m: count of BILL_PAY, same account_id, 20m, excludes current
- f.card_cnt_5m: count of CARD_TXN, same card_id, 5m, excludes current
- f.card_count_10m: count of CARD_TXN, same card_id, 10m, excludes current
- f.card_txn_15m: count of CARD_TXN, same card_id, 15m, excludes current
- f.card_30m: count of CARD_TXN, same card_id, 30m, excludes current
- f.card_max_30m: max event.amount of CARD_TXN, same card_id, 30m, excludes current
- f.card_max_120m: max event.amount of CARD_TXN, same card_id, 120m, INCLUDES current event
- f.small_card_10m: count of CARD_TXN with amount <= 100, same card_id, 10m, excludes current
- f.cashouts_10m: count of MFS_CASHOUT, same account_id, 10m, excludes current
- f.cash_max_45m: max event.amount of MFS_CASHOUT, same account_id, 45m, excludes current
- f.cash_count_60m: count of MFS_CASHOUT, same customer.id, 60m, excludes current
- f.cp_senders_30m: distinct event.account_id of TRANSFER, same counterparty.account_id, 30m, INCLUDES current event
- f.senders_15m: distinct event.account_id of TRANSFER, same counterparty.account_id, 15m, INCLUDES current event
- f.senders_to_cp_60m: distinct event.account_id of TRANSFER, same counterparty.account_id, 60m, INCLUDES current event
- f.payers_60m: distinct event.account_id of TRANSFER, same counterparty.account_id, 60m, EXCLUDES current event
- f.cust_amt_60m: sum of event.amount of TRANSFER or LOGIN, same customer.id, 60m, excludes current
- f.dev_big_60m: count of TRANSFER or MFS_CASHOUT with amount >= 10000, same device_id, 60m, excludes current
- f.dev_fail_30m: count of failed LOGIN (success=false), same device_id, 30m, excludes current
- f.dev_people_60m: distinct event.customer.id of LOGIN or TRANSFER, same device_id, 60m, excludes current
- f.devices_60m: distinct event.device_id of LOGIN, same customer.id, 60m, excludes current
- f.failed_25m: count of failed LOGIN (success=false), same customer.id, 25m, excludes current
- f.failed_logins_20m: count of failed LOGIN, same customer.id, 20m, excludes current
- f.failed_logins_30m: count of failed LOGIN, same customer.id, 30m, excludes current
- f.failed_logins_45m: count of failed LOGIN, same customer.id, 45m, excludes current
- f.failed_logins_60m: count of failed LOGIN, same customer.id, 60m, excludes current
- f.last_memo: event.memo of latest earlier TRANSFER, same account_id
- f.last_out_memo: event.memo of latest earlier TRANSFER or MFS_CASHOUT, same account_id
- f.last_reset_method: event.method of latest earlier PASSWORD_RESET, same customer.id
- f.new_device: event.new_device_id of latest earlier DEVICE_CHANGE, same customer.id
- f.mins_since_device_change: whole minutes since latest earlier DEVICE_CHANGE, same customer.id
- f.mins_since_fail: whole minutes since latest earlier failed LOGIN (success=false), same customer.id
- f.mins_since_login: whole minutes since latest earlier successful LOGIN (success=true), same customer.id
- f.mins_since_out: whole minutes since latest earlier outgoing payment (TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY), same account_id
- f.mins_since_reset: whole minutes since latest earlier PASSWORD_RESET, same customer.id
- f.mins_since_sim_swap: whole minutes since latest earlier SIM_SWAP, same customer.id
- f.out_count_10m: count of outgoing payments (TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY), same account_id, 10m, excludes current
- f.out_count_15m: count of outgoing payments, same account_id, 15m, excludes current
- f.out_count_20m: count of outgoing payments, same account_id, 20m, excludes current
- f.out_count_25m: count of outgoing payments, same account_id, 25m, excludes current
- f.out_count_30m: count of outgoing payments, same account_id, 30m, excludes current
- f.out_cnt_60m: count of outgoing payments, same account_id, 60m, excludes current
- f.out_new_sum_90m: sum of event.amount of earlier TRANSFER to new payee (first_seen is null), same account_id, 90m, excludes current
- f.out_sum_15m: sum of event.amount of outgoing payments, same account_id, 15m, excludes current
- f.out_sum_30m: sum of event.amount of outgoing payments, same account_id, 30m, EXCLUDES current
- f.out_sum_30m_inc: sum of event.amount of outgoing payments, same account_id, 30m, INCLUDES current event
- f.out_sum_60m: sum of event.amount of outgoing payments, same account_id, 60m, excludes current
- f.out_sum_90m: sum of event.amount of outgoing payments, same account_id, 90m, excludes current
- f.tr_max_60m: max event.amount of TRANSFER, same account_id, 60m, excludes current

EXAMPLES:
Rule R-ATO-02:
"If the customer's SIM was swapped 60 minutes ago or less, and it's a transfer to a payee they have never paid before, and on top of both of those either the amount is 50000 Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, then decline it as an account takeover, freeze the account, and don't check any further rules."
Compiled:
{
  "id": "R-ATO-02",
  "when": {
    "all": [
      {"fact": "f.mins_since_sim_swap", "op": "lte", "value": 60},
      {"fact": "counterparty.is_new", "op": "eq", "value": true},
      {
        "any": [
          {"fact": "event.amount", "op": "gte", "value": 50000},
          {"fact": "f.out_count_10m", "op": "gte", "value": 1}
        ]
      }
    ]
  },
  "then": {"decision": "DECLINE", "reason": "ACCOUNT_TAKEOVER", "freeze": true},
  "stop": true
}

Rule R-ATO-03:
"If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest."
Compiled:
{
  "id": "R-ATO-03",
  "when": {
    "all": [
      {"fact": "f.failed_logins_45m", "op": "gte", "value": 2},
      {"fact": "f.mins_since_sim_swap", "op": "lte", "value": 60}
    ]
  },
  "then": {"decision": "HOLD", "reason": "ACCOUNT_TAKEOVER", "freeze": false},
  "stop": false
}`;

function extractOutcomeDeterministic(text) {
  const low = text.toLowerCase();

  let stop = null;
  if (low.includes("don't check any further rules") || low.includes("do not check any further rules")) {
    stop = true;
  } else if (low.includes("keep checking the rest")) {
    stop = false;
  }

  let freeze = low.includes("freeze the account");

  let reason = null;
  const reasonPatterns = [
    ["account takeover", "ACCOUNT_TAKEOVER"],
    ["mule activity", "MULE_ACTIVITY"],
    ["social engineering scam", "SOCIAL_ENGINEERING_SCAM"],
    ["card testing", "CARD_TESTING"],
    ["dormant reactivation", "DORMANT_REACTIVATION"],
    ["no fraud reason", "NONE"],
  ];
  for (const [phrase, code] of reasonPatterns) {
    if (low.includes(phrase)) {
      reason = code;
      break;
    }
  }

  let decision = null;
  if (/\bdecline\b/.test(low)) {
    decision = "DECLINE";
  } else if (/\bhold\b/.test(low)) {
    decision = "HOLD";
  } else if (/\bapprove\b/.test(low)) {
    decision = "APPROVE";
  }

  if (decision !== "DECLINE") {
    freeze = false;
  }

  return { decision, reason, freeze, stop };
}

function validateConditionAst(cond, depth = 0) {
  if (depth > 12 || !isPlainObject(cond)) {
    throw new CompilationError("Invalid condition AST node");
  }
  if (Object.prototype.hasOwnProperty.call(cond, "all")) {
    if (!Array.isArray(cond.all)) throw new CompilationError("all must be array");
    for (const c of cond.all) validateConditionAst(c, depth + 1);
    return;
  }
  if (Object.prototype.hasOwnProperty.call(cond, "any")) {
    if (!Array.isArray(cond.any)) throw new CompilationError("any must be array");
    for (const c of cond.any) validateConditionAst(c, depth + 1);
    return;
  }
  if (Object.prototype.hasOwnProperty.call(cond, "not")) {
    validateConditionAst(cond.not, depth + 1);
    return;
  }
  if (typeof cond.fact !== "string" || !cond.fact || !OPERATORS.has(cond.op)) {
    throw new CompilationError(`Invalid leaf node: ${JSON.stringify(cond)}`);
  }
  if ((cond.op === "in" || cond.op === "not_in" || cond.op === "contains_any") && !Array.isArray(cond.value)) {
    throw new CompilationError(`Operator ${cond.op} requires array value`);
  }
}

function validateAndRepairCompiled(rawRule, compiledObj) {
  if (!isPlainObject(compiledObj)) {
    throw new CompilationError("Compiled rule is not an object");
  }
  const when = compiledObj.when;
  validateConditionAst(when);

  const then = compiledObj.then;
  if (!isPlainObject(then)) {
    throw new CompilationError("Compiled rule missing 'then'");
  }

  const det = extractOutcomeDeterministic(rawRule.text);

  let decision = DECISIONS.has(then.decision) ? then.decision : det.decision;
  if (!DECISIONS.has(decision)) {
    throw new CompilationError(`Invalid decision for ${rawRule.id}: ${decision}`);
  }

  let reason = FRAUD_REASONS.has(then.reason) ? then.reason : det.reason;
  if (det.reason && reason !== det.reason) {
    reason = det.reason;
  }
  if (!FRAUD_REASONS.has(reason)) {
    throw new CompilationError(`Invalid reason for ${rawRule.id}: ${reason}`);
  }

  let freeze = Boolean(then.freeze);
  if (decision !== "DECLINE") {
    freeze = false;
  } else if (det.freeze) {
    freeze = true;
  }

  let stop = typeof compiledObj.stop === "boolean" ? compiledObj.stop : det.stop;
  if (typeof det.stop === "boolean" && stop !== det.stop) {
    stop = det.stop;
  }
  if (typeof stop !== "boolean") {
    throw new CompilationError(`Missing stop boolean for ${rawRule.id}`);
  }

  return {
    when,
    then: { decision, reason, freeze },
    stop,
  };
}

function stripJsonFences(text) {
  let s = text.trim();
  if (s.startsWith("```")) {
    s = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  }
  return s.trim();
}

// ---------------------------------------------------------------------------
// Offline / Fallback Deterministic Parser (handles Night 0 & common §1.7 text)
// ---------------------------------------------------------------------------
function resolveNumOp(pre, post) {
  if (pre === "at least" || post === "or more") return "gte";
  if (pre === "no more than" || post === "or less") return "lte";
  if (pre === "more than") return "gt";
  if (pre === "less than") return "lt";
  return "eq";
}

function parseSingleClauseFallback(clause) {
  const c = clause.trim().replace(/[.,;:]+$/, "");
  const low = c.toLowerCase();

  if (low.includes("empty list of conditions")) {
    if (low.includes("all of")) return { all: [] };
    if (low.includes("any")) return { any: [] };
  }

  // SIM swap mins
  let m = /sim (?:was swapped|swap was)\s+(-?\d+)\s+minutes?\s+ago\s+(or less|or more)/.exec(low);
  if (m) {
    return {
      fact: "f.mins_since_sim_swap",
      op: m[2].includes("less") ? "lte" : "gte",
      value: Number(m[1]),
    };
  }
  m = /sim (?:was swapped|swap was)\s+(at least|no more than|more than|less than)\s+(-?\d+)\s+minutes?/.exec(low);
  if (m) {
    return {
      fact: "f.mins_since_sim_swap",
      op: resolveNumOp(m[1], null),
      value: Number(m[2]),
    };
  }

  // Counterparty is new
  if (low.includes("transfer to a payee") && low.includes("never paid before")) {
    return { fact: "counterparty.is_new", op: "eq", value: true };
  }

  // Counterparty confirmed fraud
  if (low.includes("confirmed") && low.includes("fraudster")) {
    return { fact: "counterparty.confirmed_fraud", op: "eq", value: true };
  }

  // Failed logins in N minutes
  m = /failed to log in\s+(?:(at least|no more than|more than|less than)\s+)?(-?\d+)(?:\s+(or more|or less))?\s+times?\s+in the\s+(\d+)\s+minutes?/.exec(low);
  if (m) {
    const win = Number(m[4]);
    const feat =
      win === 25
        ? "f.failed_25m"
        : [20, 30, 45, 60].includes(win)
        ? `f.failed_logins_${win}m`
        : `unknown.failed_logins_${win}m`;
    return { fact: feat, op: resolveNumOp(m[1], m[3]), value: Number(m[2]) };
  }

  // Outgoing payments count in N minutes
  m = /(?:sent|made)\s+(?:(at least|no more than|more than|less than)\s+)?(-?\d+)(?:\s+(or more|or less))?\s+outgoing payments?.*?in the\s+(\d+)\s+minutes?/.exec(low);
  if (m) {
    const win = Number(m[4]);
    const feat =
      win === 60
        ? "f.out_cnt_60m"
        : [10, 15, 20, 25, 30].includes(win)
        ? `f.out_count_${win}m`
        : `unknown.out_count_${win}m`;
    return { fact: feat, op: resolveNumOp(m[1], m[3]), value: Number(m[2]) };
  }

  // Amount comparison
  m = /\bamount is\s+(?:(at least|no more than|more than|less than)\s+)?(-?\d+)(?:\s+taka)?(?:\s+(or more|or less))?/.exec(low);
  if (m) {
    return { fact: "event.amount", op: resolveNumOp(m[1], m[3]), value: Number(m[2]) };
  }

  // Memo contains_any
  if (low.includes("memo") && low.includes("contains any of")) {
    const vals = [...c.matchAll(/"([^"]*)"/g)].map((x) => x[1]);
    return { fact: "event.memo", op: "contains_any", value: vals };
  }

  // Rail
  m = /\b(npsb|beftn|rtgs|internal)\b/.exec(low);
  if (m && (low.includes("rail") || low.includes("sent by") || low.includes("transfer"))) {
    return { fact: "event.rail", op: "eq", value: m[1].toUpperCase() };
  }

  // Customer segment
  const segMap = [
    ["elderly", "ELDERLY"],
    ["student", "STUDENT"],
    ["salaried", "SALARIED"],
    ["business", "BUSINESS"],
    ["expat family", "EXPAT_FAMILY"],
    ["general", "GENERAL"],
  ];
  for (const [word, segVal] of segMap) {
    if (low.includes(word) && low.includes("customer")) {
      return { fact: "event.customer.segment", op: "eq", value: segVal };
    }
  }

  // Last active days
  m = /last active\s+(?:(at least|no more than|more than|less than)\s+)?(-?\d+)(?:\s+(or more|or less))?\s+days?/.exec(low);
  if (m) {
    return {
      fact: "event.customer.last_active_days",
      op: resolveNumOp(m[1], m[3]),
      value: Number(m[2]),
    };
  }

  return null;
}

function parseCompoundFallback(text) {
  const s = text.trim().replace(/\.$/, "");

  const mEither = /(?:,\s*and\s+(?:on top of both of those\s+)?)either\s+(.+?)\s+or\s+(?!more\b|less\b)(.+)$/i.exec(s);
  if (mEither) {
    const prefix = s.slice(0, mEither.index).trim().replace(/,$/, "");
    const left = parseSingleClauseFallback(mEither[1]);
    const right = parseSingleClauseFallback(mEither[2]);
    if (!left || !right) return null;
    const anyNode = { any: [left, right] };
    if (!prefix) return anyNode;

    const prefixParts = prefix.split(/,\s*and\s+|,\s+/i).map((p) => p.trim()).filter(Boolean);
    const children = [];
    for (const p of prefixParts) {
      const parsed = parseSingleClauseFallback(p);
      if (!parsed) return null;
      children.push(parsed);
    }
    children.push(anyNode);
    return { all: children };
  }

  const andParts = s.split(/,\s*and\s+/i).map((p) => p.trim()).filter(Boolean);
  if (andParts.length > 1) {
    const children = [];
    for (const p of andParts) {
      const parsed = parseSingleClauseFallback(p);
      if (!parsed) return null;
      children.push(parsed);
    }
    return { all: children };
  }

  return parseSingleClauseFallback(s);
}

export function fallbackCompileRule(rawRule) {
  const text = rawRule.text.trim();
  const det = extractOutcomeDeterministic(text);
  if (!det.decision || !det.reason || typeof det.stop !== "boolean") {
    throw new CompilationError(`Fallback parser failed outcome extraction for ${rawRule.id}`);
  }

  let condText = text;
  const mIfThen = /^if\s+(.+?),?\s+then\s+(.+)$/is.exec(text);
  if (mIfThen) {
    condText = mIfThen[1];
  } else {
    const mWhen = /\bwhen\s+(?:(?:two|three|four|five|\d+)\s+things\s+come\s+together:\s*)?(.+?)(?:\.\s+(?:once that matches|don't check|keep checking)|$)/is.exec(text);
    if (mWhen) {
      condText = mWhen[1];
    } else {
      const mIfComma = /^if\s+(.+?),\s*(?:approve|hold|decline)\s+it\b.*$/is.exec(text);
      if (mIfComma) {
        condText = mIfComma[1];
      }
    }
  }

  const when = parseCompoundFallback(condText);
  if (!when) {
    throw new CompilationError(`Fallback parser failed condition for ${rawRule.id}: ${condText}`);
  }

  return {
    when,
    then: {
      decision: det.decision,
      reason: det.reason,
      freeze: det.freeze,
    },
    stop: det.stop,
  };
}

// ---------------------------------------------------------------------------
// Multi-Provider LLM Compiler Class
// ---------------------------------------------------------------------------
export class RuleCompiler {
  constructor() {
    this.cache = new Map(); // ruleText -> { when, then, stop }
    this.inFlight = new Map(); // batchKey -> Promise
  }

  detectProvider() {
    const explicit = (process.env.LLM_PROVIDER || "").trim().toLowerCase();
    const geminiKey = (process.env.GEMINI_API_KEY || "").trim();
    const groqKey = (process.env.GROQ_API_KEY || "").trim();
    const openaiKey = (process.env.OPENAI_API_KEY || "").trim();
    const mistralKey = (process.env.MISTRAL_API_KEY || "").trim();
    const deepseekKey = (process.env.DEEPSEEK_API_KEY || "").trim();

    if (explicit === "gemini" && geminiKey) {
      return {
        provider: "gemini",
        apiKey: geminiKey,
        model: process.env.LLM_MODEL || "gemini-3.8-flash",
      };
    }
    if (explicit === "groq" && groqKey) {
      return {
        provider: "openai_compat",
        apiKey: groqKey,
        model: process.env.LLM_MODEL || "llama-3.3-70b-versatile",
        baseUrl: "https://api.groq.com/openai/v1",
      };
    }
    if (explicit === "openai" && openaiKey) {
      return {
        provider: "openai_compat",
        apiKey: openaiKey,
        model: process.env.LLM_MODEL || "gpt-4o-mini",
        baseUrl: process.env.OPENAI_BASE_URL || "https://api.openai.com/v1",
      };
    }
    if (explicit === "mistral" && mistralKey) {
      return {
        provider: "openai_compat",
        apiKey: mistralKey,
        model: process.env.LLM_MODEL || "mistral-large-latest",
        baseUrl: "https://api.mistral.ai/v1",
      };
    }
    if (explicit === "deepseek" && deepseekKey) {
      return {
        provider: "openai_compat",
        apiKey: deepseekKey,
        model: process.env.LLM_MODEL || "deepseek-chat",
        baseUrl: "https://api.deepseek.com/v1",
      };
    }

    // Auto-detect order: Gemini -> Groq -> OpenAI -> Mistral -> DeepSeek
    if (geminiKey) {
      return {
        provider: "gemini",
        apiKey: geminiKey,
        model: process.env.LLM_MODEL || "gemini-3.8-flash",
      };
    }
    if (groqKey) {
      return {
        provider: "openai_compat",
        apiKey: groqKey,
        model: process.env.LLM_MODEL || "llama-3.3-70b-versatile",
        baseUrl: "https://api.groq.com/openai/v1",
      };
    }
    if (openaiKey) {
      return {
        provider: "openai_compat",
        apiKey: openaiKey,
        model: process.env.LLM_MODEL || "gpt-4o-mini",
        baseUrl: process.env.OPENAI_BASE_URL || "https://api.openai.com/v1",
      };
    }
    if (mistralKey) {
      return {
        provider: "openai_compat",
        apiKey: mistralKey,
        model: process.env.LLM_MODEL || "mistral-large-latest",
        baseUrl: "https://api.mistral.ai/v1",
      };
    }
    if (deepseekKey) {
      return {
        provider: "openai_compat",
        apiKey: deepseekKey,
        model: process.env.LLM_MODEL || "deepseek-chat",
        baseUrl: "https://api.deepseek.com/v1",
      };
    }
    return null;
  }

  async callLlmBatch(rawRules, providerInfo) {
    const timeoutMs = Number(process.env.LLM_TIMEOUT_MS || 5500);
    const userPayload = rawRules.map((r) => ({ id: r.id, text: r.text }));
    const userMsg =
      "Compile the following Night Watch rules into exact JSON ASTs:\n" +
      JSON.stringify(userPayload, null, 2);

    let textOut = "";

    if (providerInfo.provider === "gemini") {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        providerInfo.model
      )}:generateContent?key=${encodeURIComponent(providerInfo.apiKey)}`;
      const body = {
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [{ role: "user", parts: [{ text: userMsg }] }],
        generationConfig: {
          temperature: 0.0,
          responseMimeType: "application/json",
        },
      };
      const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!resp.ok) {
        const errBody = await resp.text().catch(() => "");
        throw new CompilationError(`Gemini HTTP ${resp.status}: ${errBody.slice(0, 200)}`);
      }
      const data = await resp.json();
      textOut = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    } else {
      const url = `${providerInfo.baseUrl.replace(/\/+$/, "")}/chat/completions`;
      const body = {
        model: providerInfo.model,
        temperature: 0.0,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: userMsg },
        ],
      };
      const resp = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${providerInfo.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!resp.ok) {
        const errBody = await resp.text().catch(() => "");
        throw new CompilationError(`LLM HTTP ${resp.status}: ${errBody.slice(0, 200)}`);
      }
      const data = await resp.json();
      textOut = data?.choices?.[0]?.message?.content || "";
    }

    const parsed = JSON.parse(stripJsonFences(textOut));
    const arr = Array.isArray(parsed?.rules)
      ? parsed.rules
      : Array.isArray(parsed)
      ? parsed
      : null;

    if (!arr) {
      throw new CompilationError("LLM returned unexpected JSON structure");
    }

    const byId = new Map();
    for (const item of arr) {
      if (isPlainObject(item) && typeof item.id === "string") {
        byId.set(item.id, item);
      }
    }
    return byId;
  }

  async compileUncached(uncachedRules) {
    const providerInfo = this.detectProvider();

    if (!providerInfo) {
      for (const r of uncachedRules) {
        this.cache.set(r.text, fallbackCompileRule(r));
      }
      return;
    }

    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const byId = await this.callLlmBatch(uncachedRules, providerInfo);
        for (const r of uncachedRules) {
          const obj = byId.get(r.id);
          if (!obj) {
            throw new CompilationError(`LLM omitted rule ${r.id}`);
          }
          const validated = validateAndRepairCompiled(r, obj);
          this.cache.set(r.text, validated);
        }
        return;
      } catch (err) {
        lastErr = err;
        if (attempt === 0) {
          await new Promise((res) => setTimeout(res, 250));
        }
      }
    }

    // Try deterministic fallback before failing compilation
    for (const r of uncachedRules) {
      if (!this.cache.has(r.text)) {
        try {
          this.cache.set(r.text, fallbackCompileRule(r));
        } catch {
          throw lastErr || new CompilationError(`Failed to compile rule ${r.id}`);
        }
      }
    }
  }

  async compileRuleset(rulesetRaw) {
    const version = rulesetRaw.version;
    const defaultDecision = rulesetRaw.default.decision;
    const defaultReason = rulesetRaw.default.reason;
    const enabledRaw = rulesetRaw.rules.filter((r) => r.enabled === true);

    // Deduplicate identical rule texts within the same batch
    const uncachedMap = new Map();
    for (const r of enabledRaw) {
      if (!this.cache.has(r.text) && !uncachedMap.has(r.text)) {
        uncachedMap.set(r.text, r);
      }
    }
    const uncached = Array.from(uncachedMap.values());

    if (uncached.length > 0) {
      const batchKey = uncached.map((r) => r.text).sort().join("\u0000");
      let promise = this.inFlight.get(batchKey);
      if (!promise) {
        promise = this.compileUncached(uncached).finally(() => {
          this.inFlight.delete(batchKey);
        });
        this.inFlight.set(batchKey, promise);
      }
      await promise;
    }

    const compiledRules = enabledRaw.map((r) => {
      const c = this.cache.get(r.text);
      return {
        id: r.id,
        priority: r.priority,
        enabled: true,
        when: c.when,
        decision: c.then.decision,
        reason: c.then.reason,
        freeze: c.then.freeze,
        stop: c.stop,
      };
    });

    // Priority ascending; ties broken by id in ascending code-point order
    compiledRules.sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

    return {
      version,
      defaultDecision,
      defaultReason,
      rules: compiledRules,
    };
  }
}
