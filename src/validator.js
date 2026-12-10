/**
 * Strict request schema validation returning exact HTTP 400 error codes.
 */

import {
  AGE_BANDS,
  ENTRY_MODES,
  EVENT_TYPES,
  RAILS,
  SEGMENTS,
  VERDICTS,
} from "./constants.js";

const TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})([+-]\d{2}:\d{2})$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export class ValidationError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function isStrictInt(v) {
  return typeof v === "number" && Number.isInteger(v);
}

function isValidCalendarDate(y, m, d) {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

/**
 * Parse ISO timestamp YYYY-MM-DDTHH:MM:SS+HH:MM -> epoch milliseconds.
 */
export function parseTimestampMs(val) {
  if (typeof val !== "string") {
    throw new ValidationError(400, "INVALID_FIELD");
  }
  const m = TS_RE.exec(val);
  if (!m) {
    throw new ValidationError(400, "INVALID_FIELD");
  }
  const [, ys, ms, ds, hs, mins, secs] = m;
  const y = Number(ys);
  const mo = Number(ms);
  const d = Number(ds);
  const h = Number(hs);
  const mi = Number(mins);
  const s = Number(secs);
  if (
    !isValidCalendarDate(y, mo, d) ||
    h > 23 ||
    mi > 59 ||
    s > 59
  ) {
    throw new ValidationError(400, "INVALID_FIELD");
  }
  const msVal = Date.parse(val);
  if (Number.isNaN(msVal)) {
    throw new ValidationError(400, "INVALID_FIELD");
  }
  return msVal;
}

export function parseDateStr(val) {
  if (typeof val !== "string") {
    throw new ValidationError(400, "INVALID_FIELD");
  }
  const m = DATE_RE.exec(val);
  if (!m) {
    throw new ValidationError(400, "INVALID_FIELD");
  }
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (!isValidCalendarDate(y, mo, d)) {
    throw new ValidationError(400, "INVALID_FIELD");
  }
  return { y, m: mo, d };
}

function requireField(obj, key) {
  if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === null || obj[key] === undefined) {
    throw new ValidationError(400, "MISSING_FIELD");
  }
  return obj[key];
}

function requireStr(obj, key, allowEmpty = false) {
  const val = requireField(obj, key);
  if (typeof val !== "string") {
    throw new ValidationError(400, "INVALID_FIELD");
  }
  if (!allowEmpty && val.length === 0) {
    throw new ValidationError(400, "INVALID_FIELD");
  }
  return val;
}

function requireInt(obj, key, minVal = null) {
  const val = requireField(obj, key);
  if (!isStrictInt(val)) {
    throw new ValidationError(400, "INVALID_FIELD");
  }
  if (minVal !== null && val < minVal) {
    throw new ValidationError(400, "INVALID_FIELD");
  }
  return val;
}

function requireBool(obj, key) {
  const val = requireField(obj, key);
  if (typeof val !== "boolean") {
    throw new ValidationError(400, "INVALID_FIELD");
  }
  return val;
}

function requireEnum(obj, key, allowed) {
  const val = requireField(obj, key);
  if (typeof val !== "string" || !allowed.has(val)) {
    throw new ValidationError(400, "INVALID_FIELD");
  }
  return val;
}

function requireObj(obj, key) {
  const val = requireField(obj, key);
  if (!isPlainObject(val)) {
    throw new ValidationError(400, "INVALID_FIELD");
  }
  return val;
}

function validateOptionalMemo(obj) {
  if (Object.prototype.hasOwnProperty.call(obj, "memo") && obj.memo !== null && obj.memo !== undefined) {
    if (typeof obj.memo !== "string") {
      throw new ValidationError(400, "INVALID_FIELD");
    }
  }
}

function validateCustomer(obj) {
  const c = requireObj(obj, "customer");
  requireStr(c, "id");
  requireEnum(c, "segment", SEGMENTS);
  requireEnum(c, "age_band", AGE_BANDS);
  requireInt(c, "account_age_days", 0);
  requireInt(c, "last_active_days", 0);
  requireInt(c, "avg_monthly_out", 0);
  requireStr(c, "home_geo");
}

function validateCounterparty(obj) {
  const cp = requireObj(obj, "counterparty");
  requireStr(cp, "account_id");
  requireStr(cp, "bank");
  requireStr(cp, "name", true);
  if (!Object.prototype.hasOwnProperty.call(cp, "first_seen")) {
    throw new ValidationError(400, "MISSING_FIELD");
  }
  if (cp.first_seen !== null) {
    parseDateStr(cp.first_seen);
  }
}

function validateBeneficiary(obj) {
  const b = requireObj(obj, "beneficiary");
  requireStr(b, "account_id");
  requireStr(b, "bank");
  requireStr(b, "name", true);
}

function validateMerchant(obj) {
  const m = requireObj(obj, "merchant");
  requireStr(m, "id");
  requireStr(m, "category");
  requireStr(m, "country");
}

function validateRulesetShape(rulesObj) {
  requireStr(rulesObj, "version");
  requireObj(rulesObj, "default");
  const list = requireField(rulesObj, "rules");
  if (!Array.isArray(list)) {
    throw new ValidationError(400, "INVALID_FIELD");
  }
}

function validateConfig(obj) {
  const cfg = requireObj(obj, "config");
  parseTimestampMs(requireField(cfg, "night_start"));
  parseTimestampMs(requireField(cfg, "night_end"));
  requireInt(cfg, "hold_capacity_per_hour", 0);
  requireInt(cfg, "gap_timeout_ms", 0);

  const accounts = requireField(cfg, "accounts");
  if (!Array.isArray(accounts)) {
    throw new ValidationError(400, "INVALID_FIELD");
  }
  for (const acc of accounts) {
    if (!isPlainObject(acc)) {
      throw new ValidationError(400, "INVALID_FIELD");
    }
    requireStr(acc, "account_id");
    requireStr(acc, "customer_id");
    requireInt(acc, "balance", 0);
  }

  const rules = requireObj(cfg, "rules");
  validateRulesetShape(rules);
}

/**
 * Validate envelope & event-type-specific schema.
 * Returns { sessionId, seq, type, tsMs }.
 */
export function validateEventSchema(payload) {
  if (!isPlainObject(payload)) {
    throw new ValidationError(400, "MALFORMED_JSON");
  }

  const sessionId = requireStr(payload, "session_id");
  const seq = requireInt(payload, "seq", 1);

  const type = requireField(payload, "type");
  if (typeof type !== "string") {
    throw new ValidationError(400, "INVALID_FIELD");
  }
  if (!EVENT_TYPES.has(type)) {
    throw new ValidationError(400, "UNKNOWN_TYPE");
  }

  const tsMs = parseTimestampMs(requireField(payload, "ts"));
  parseTimestampMs(requireField(payload, "received_at"));

  switch (type) {
    case "SESSION_START":
      if (seq !== 1) throw new ValidationError(400, "INVALID_FIELD");
      validateConfig(payload);
      break;
    case "SESSION_END":
      break;
    case "RULES_UPDATE":
      validateRulesetShape(requireObj(payload, "rules"));
      break;
    case "ANALYST_VERDICT":
      requireInt(payload, "ref_seq", 1);
      requireEnum(payload, "verdict", VERDICTS);
      break;
    case "BENEFICIARY_ADD":
      validateCustomer(payload);
      validateBeneficiary(payload);
      break;
    case "BILL_PAY":
      validateCustomer(payload);
      requireStr(payload, "account_id");
      requireInt(payload, "amount", 1);
      requireStr(payload, "biller_category");
      break;
    case "CARD_TXN":
      validateCustomer(payload);
      requireStr(payload, "account_id");
      requireInt(payload, "amount", 1);
      requireStr(payload, "card_id");
      validateMerchant(payload);
      requireEnum(payload, "entry_mode", ENTRY_MODES);
      break;
    case "DEVICE_CHANGE":
      validateCustomer(payload);
      requireStr(payload, "old_device_id");
      requireStr(payload, "new_device_id");
      break;
    case "LOGIN":
      validateCustomer(payload);
      requireStr(payload, "device_id");
      requireStr(payload, "geo");
      requireBool(payload, "success");
      break;
    case "MFS_CASHOUT":
      validateCustomer(payload);
      requireStr(payload, "account_id");
      requireInt(payload, "amount", 1);
      requireStr(payload, "agent_id");
      requireStr(payload, "geo");
      validateOptionalMemo(payload);
      break;
    case "PASSWORD_RESET":
      validateCustomer(payload);
      requireStr(payload, "device_id");
      requireStr(payload, "method");
      break;
    case "REMITTANCE_IN":
      validateCustomer(payload);
      requireStr(payload, "account_id");
      requireInt(payload, "amount", 1);
      requireStr(payload, "source_country");
      break;
    case "SALARY_CREDIT":
      validateCustomer(payload);
      requireStr(payload, "account_id");
      requireInt(payload, "amount", 1);
      requireStr(payload, "source");
      break;
    case "SIM_SWAP":
      validateCustomer(payload);
      break;
    case "TRANSFER":
      validateCustomer(payload);
      requireStr(payload, "account_id");
      requireInt(payload, "amount", 1);
      requireEnum(payload, "rail", RAILS);
      requireStr(payload, "device_id");
      requireStr(payload, "geo");
      validateCounterparty(payload);
      validateOptionalMemo(payload);
      break;
    default:
      throw new ValidationError(400, "UNKNOWN_TYPE");
  }

  return { sessionId, seq, type, tsMs };
}
