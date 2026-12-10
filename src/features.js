/**
 * Exact computation of all 8 built-in facts and all 49 f.* features
 * per Night Watch Rule Language §1.5, §1.6, and §2 (Keyword Table).
 */

import { DHAKA_OFFSET_MS, FEATURE_KEYWORDS, MONEY_OUT_TYPES } from "./constants.js";
import { isPlainObject, isStrictInt, parseDateStr } from "./validator.js";

/**
 * Resolve dotted path inside an event object. Returns null if missing or null.
 */
export function getNested(obj, dottedPath) {
  const parts = dottedPath.split(".");
  let cur = obj;
  for (const p of parts) {
    if (!isPlainObject(cur) || !Object.prototype.hasOwnProperty.call(cur, p)) {
      return null;
    }
    cur = cur[p];
    if (cur === null || cur === undefined) {
      return null;
    }
  }
  return cur;
}

export function getEventField(event, factName) {
  if (!factName.startsWith("event.")) return null;
  return getNested(event, factName.slice("event.".length));
}

function isFailedLogin(ev) {
  return ev.success === false;
}

function isSuccessLogin(ev) {
  return ev.success === true;
}

function amountGte10000(ev) {
  return isStrictInt(ev.amount) && ev.amount >= 10000;
}

function amountLte100(ev) {
  return isStrictInt(ev.amount) && ev.amount <= 100;
}

function counterpartyIsNew(ev) {
  return isPlainObject(ev.counterparty) && ev.counterparty.first_seen === null;
}

function buildFeatureSpecs() {
  const specs = {
    "f.agents_90m": {
      kind: "distinct",
      eventTypes: new Set(["MFS_CASHOUT"]),
      keyPath: "account_id",
      windowMins: 90,
      includeCurrent: true,
      valuePath: "agent_id",
    },
    "f.bills_20m": {
      kind: "count",
      eventTypes: new Set(["BILL_PAY"]),
      keyPath: "account_id",
      windowMins: 20,
      includeCurrent: false,
    },
    "f.card_30m": {
      kind: "count",
      eventTypes: new Set(["CARD_TXN"]),
      keyPath: "card_id",
      windowMins: 30,
      includeCurrent: false,
    },
    "f.card_cnt_5m": {
      kind: "count",
      eventTypes: new Set(["CARD_TXN"]),
      keyPath: "card_id",
      windowMins: 5,
      includeCurrent: false,
    },
    "f.card_count_10m": {
      kind: "count",
      eventTypes: new Set(["CARD_TXN"]),
      keyPath: "card_id",
      windowMins: 10,
      includeCurrent: false,
    },
    "f.card_max_120m": {
      kind: "max",
      eventTypes: new Set(["CARD_TXN"]),
      keyPath: "card_id",
      windowMins: 120,
      includeCurrent: true,
      valuePath: "amount",
    },
    "f.card_max_30m": {
      kind: "max",
      eventTypes: new Set(["CARD_TXN"]),
      keyPath: "card_id",
      windowMins: 30,
      includeCurrent: false,
      valuePath: "amount",
    },
    "f.card_txn_15m": {
      kind: "count",
      eventTypes: new Set(["CARD_TXN"]),
      keyPath: "card_id",
      windowMins: 15,
      includeCurrent: false,
    },
    "f.cash_count_60m": {
      kind: "count",
      eventTypes: new Set(["MFS_CASHOUT"]),
      keyPath: "customer.id",
      windowMins: 60,
      includeCurrent: false,
    },
    "f.cash_max_45m": {
      kind: "max",
      eventTypes: new Set(["MFS_CASHOUT"]),
      keyPath: "account_id",
      windowMins: 45,
      includeCurrent: false,
      valuePath: "amount",
    },
    "f.cashouts_10m": {
      kind: "count",
      eventTypes: new Set(["MFS_CASHOUT"]),
      keyPath: "account_id",
      windowMins: 10,
      includeCurrent: false,
    },
    "f.cp_senders_30m": {
      kind: "distinct",
      eventTypes: new Set(["TRANSFER"]),
      keyPath: "counterparty.account_id",
      windowMins: 30,
      includeCurrent: true,
      valuePath: "account_id",
    },
    "f.cust_amt_60m": {
      kind: "sum",
      eventTypes: new Set(["TRANSFER", "LOGIN"]),
      keyPath: "customer.id",
      windowMins: 60,
      includeCurrent: false,
      valuePath: "amount",
    },
    "f.dev_big_60m": {
      kind: "count",
      eventTypes: new Set(["TRANSFER", "MFS_CASHOUT"]),
      keyPath: "device_id",
      windowMins: 60,
      includeCurrent: false,
      predicate: amountGte10000,
    },
    "f.dev_fail_30m": {
      kind: "count",
      eventTypes: new Set(["LOGIN"]),
      keyPath: "device_id",
      windowMins: 30,
      includeCurrent: false,
      predicate: isFailedLogin,
    },
    "f.dev_people_60m": {
      kind: "distinct",
      eventTypes: new Set(["LOGIN", "TRANSFER"]),
      keyPath: "device_id",
      windowMins: 60,
      includeCurrent: false,
      valuePath: "customer.id",
    },
    "f.devices_60m": {
      kind: "distinct",
      eventTypes: new Set(["LOGIN"]),
      keyPath: "customer.id",
      windowMins: 60,
      includeCurrent: false,
      valuePath: "device_id",
    },
    "f.failed_25m": {
      kind: "count",
      eventTypes: new Set(["LOGIN"]),
      keyPath: "customer.id",
      windowMins: 25,
      includeCurrent: false,
      predicate: isFailedLogin,
    },
    "f.last_memo": {
      kind: "last",
      eventTypes: new Set(["TRANSFER"]),
      keyPath: "account_id",
      valuePath: "memo",
    },
    "f.last_out_memo": {
      kind: "last",
      eventTypes: new Set(["TRANSFER", "MFS_CASHOUT"]),
      keyPath: "account_id",
      valuePath: "memo",
    },
    "f.last_reset_method": {
      kind: "last",
      eventTypes: new Set(["PASSWORD_RESET"]),
      keyPath: "customer.id",
      valuePath: "method",
    },
    "f.mins_since_device_change": {
      kind: "mins_since",
      eventTypes: new Set(["DEVICE_CHANGE"]),
      keyPath: "customer.id",
    },
    "f.mins_since_fail": {
      kind: "mins_since",
      eventTypes: new Set(["LOGIN"]),
      keyPath: "customer.id",
      predicate: isFailedLogin,
    },
    "f.mins_since_login": {
      kind: "mins_since",
      eventTypes: new Set(["LOGIN"]),
      keyPath: "customer.id",
      predicate: isSuccessLogin,
    },
    "f.mins_since_out": {
      kind: "mins_since",
      eventTypes: MONEY_OUT_TYPES,
      keyPath: "account_id",
    },
    "f.mins_since_reset": {
      kind: "mins_since",
      eventTypes: new Set(["PASSWORD_RESET"]),
      keyPath: "customer.id",
    },
    "f.mins_since_sim_swap": {
      kind: "mins_since",
      eventTypes: new Set(["SIM_SWAP"]),
      keyPath: "customer.id",
    },
    "f.new_device": {
      kind: "last",
      eventTypes: new Set(["DEVICE_CHANGE"]),
      keyPath: "customer.id",
      valuePath: "new_device_id",
    },
    "f.out_cnt_60m": {
      kind: "count",
      eventTypes: MONEY_OUT_TYPES,
      keyPath: "account_id",
      windowMins: 60,
      includeCurrent: false,
    },
    "f.out_new_sum_90m": {
      kind: "sum",
      eventTypes: new Set(["TRANSFER"]),
      keyPath: "account_id",
      windowMins: 90,
      includeCurrent: false,
      valuePath: "amount",
      predicate: counterpartyIsNew,
    },
    "f.out_sum_30m_inc": {
      kind: "sum",
      eventTypes: MONEY_OUT_TYPES,
      keyPath: "account_id",
      windowMins: 30,
      includeCurrent: true,
      valuePath: "amount",
    },
    "f.payers_60m": {
      kind: "distinct",
      eventTypes: new Set(["TRANSFER"]),
      keyPath: "counterparty.account_id",
      windowMins: 60,
      includeCurrent: false,
      valuePath: "account_id",
    },
    "f.senders_15m": {
      kind: "distinct",
      eventTypes: new Set(["TRANSFER"]),
      keyPath: "counterparty.account_id",
      windowMins: 15,
      includeCurrent: true,
      valuePath: "account_id",
    },
    "f.senders_to_cp_60m": {
      kind: "distinct",
      eventTypes: new Set(["TRANSFER"]),
      keyPath: "counterparty.account_id",
      windowMins: 60,
      includeCurrent: true,
      valuePath: "account_id",
    },
    "f.small_card_10m": {
      kind: "count",
      eventTypes: new Set(["CARD_TXN"]),
      keyPath: "card_id",
      windowMins: 10,
      includeCurrent: false,
      predicate: amountLte100,
    },
    "f.tr_max_60m": {
      kind: "max",
      eventTypes: new Set(["TRANSFER"]),
      keyPath: "account_id",
      windowMins: 60,
      includeCurrent: false,
      valuePath: "amount",
    },
  };

  for (const n of [20, 30, 45, 60]) {
    specs[`f.failed_logins_${n}m`] = {
      kind: "count",
      eventTypes: new Set(["LOGIN"]),
      keyPath: "customer.id",
      windowMins: n,
      includeCurrent: false,
      predicate: isFailedLogin,
    };
  }

  for (const n of [10, 15, 20, 25, 30]) {
    specs[`f.out_count_${n}m`] = {
      kind: "count",
      eventTypes: MONEY_OUT_TYPES,
      keyPath: "account_id",
      windowMins: n,
      includeCurrent: false,
    };
  }

  for (const n of [15, 30, 60, 90]) {
    specs[`f.out_sum_${n}m`] = {
      kind: "sum",
      eventTypes: MONEY_OUT_TYPES,
      keyPath: "account_id",
      windowMins: n,
      includeCurrent: false,
      valuePath: "amount",
    };
  }

  // Integrity check against Keyword Table
  const specKeys = Object.keys(specs);
  if (
    specKeys.length !== FEATURE_KEYWORDS.size ||
    !specKeys.every((k) => FEATURE_KEYWORDS.has(k))
  ) {
    throw new Error("FEATURE_SPECS does not match FEATURE_KEYWORDS!");
  }

  return specs;
}

export const FEATURE_SPECS = buildFeatureSpecs();

function dhakaDateParts(tsMs) {
  const d = new Date(tsMs + DHAKA_OFFSET_MS);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
  };
}

export function computeBuiltinFact({
  factName,
  event,
  tsMs,
  availableBalance,
  confirmedFraudPayees,
  beneficiaryAddTimes,
}) {
  const isMoneyOut = MONEY_OUT_TYPES.has(event.type);

  if (factName === "account.balance") {
    return isMoneyOut ? availableBalance : null;
  }

  if (factName === "txn.hour") {
    if (!isMoneyOut) return null;
    return dhakaDateParts(tsMs).hour;
  }

  if (factName === "txn.geo_is_home") {
    if (!isMoneyOut) return null;
    const geo = event.geo;
    const homeGeo = getNested(event, "customer.home_geo");
    if (geo === null || geo === undefined || homeGeo === null || homeGeo === undefined) {
      return null;
    }
    return geo === homeGeo;
  }

  if (factName === "txn.amount_pct_of_monthly_avg") {
    if (!isMoneyOut) return null;
    const amt = event.amount;
    const avg = getNested(event, "customer.avg_monthly_out");
    if (!isStrictInt(amt) || !isStrictInt(avg)) return null;
    return Math.floor((amt * 100) / Math.max(1, avg));
  }

  if (event.type !== "TRANSFER") {
    return null;
  }

  const cp = event.counterparty;
  if (!isPlainObject(cp)) return null;

  if (factName === "counterparty.is_new") {
    return cp.first_seen === null;
  }

  if (factName === "counterparty.first_seen_days") {
    if (cp.first_seen === null || cp.first_seen === undefined) return null;
    const fs = parseDateStr(cp.first_seen);
    const evD = dhakaDateParts(tsMs);
    const fsUtc = Date.UTC(fs.y, fs.m - 1, fs.d);
    const evUtc = Date.UTC(evD.year, evD.month - 1, evD.day);
    return Math.round((evUtc - fsUtc) / 86400000);
  }

  if (factName === "counterparty.confirmed_fraud") {
    const cpAcc = cp.account_id;
    return cpAcc ? confirmedFraudPayees.has(cpAcc) : false;
  }

  if (factName === "counterparty.mins_since_beneficiary_add") {
    const custId = getNested(event, "customer.id");
    const cpAcc = cp.account_id;
    if (!custId || !cpAcc) return null;
    const key = `${custId}\u0000${cpAcc}`;
    if (!beneficiaryAddTimes.has(key)) return null;
    const lastSec = beneficiaryAddTimes.get(key);
    const curSec = Math.floor(tsMs / 1000);
    return Math.floor((curSec - lastSec) / 60);
  }

  return null;
}

export function computeFeature({ featName, event, tsSec, history }) {
  const spec = FEATURE_SPECS[featName];
  if (!spec) return null;

  const curKey = getNested(event, spec.keyPath);
  if (curKey === null || curKey === undefined) {
    return null;
  }

  // "last" and "mins_since": scan backwards from most recent history entry
  if (spec.kind === "last" || spec.kind === "mins_since") {
    for (let i = history.length - 1; i >= 0; i--) {
      const entry = history[i];
      const pev = entry.event;
      if (!spec.eventTypes.has(pev.type)) continue;
      const pkey = getNested(pev, spec.keyPath);
      if (pkey === null || typeof pkey !== typeof curKey || pkey !== curKey) continue;
      if (spec.predicate && !spec.predicate(pev)) continue;

      if (spec.kind === "mins_since") {
        return Math.floor((tsSec - entry.tsSec) / 60);
      }
      return spec.valuePath ? getNested(pev, spec.valuePath) : null;
    }
    return null;
  }

  // Windowed features: [t - W*60, t] (both ends included)
  const windowStartSec = tsSec - spec.windowMins * 60;
  const matched = [];

  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i];
    if (entry.tsSec < windowStartSec) break;
    if (entry.tsSec > tsSec) continue;
    const pev = entry.event;
    if (!spec.eventTypes.has(pev.type)) continue;
    const pkey = getNested(pev, spec.keyPath);
    if (pkey === null || typeof pkey !== typeof curKey || pkey !== curKey) continue;
    if (spec.predicate && !spec.predicate(pev)) continue;
    matched.push(pev);
  }

  if (spec.includeCurrent) {
    if (spec.eventTypes.has(event.type)) {
      if (!spec.predicate || spec.predicate(event)) {
        matched.push(event);
      }
    }
  }

  if (spec.kind === "count") {
    return matched.length;
  }

  if (spec.kind === "sum") {
    let total = 0;
    for (const mev of matched) {
      const v = spec.valuePath ? getNested(mev, spec.valuePath) : null;
      if (isStrictInt(v)) {
        total += v;
      }
    }
    return total;
  }

  if (spec.kind === "max") {
    let best = null;
    for (const mev of matched) {
      const v = spec.valuePath ? getNested(mev, spec.valuePath) : null;
      if (isStrictInt(v)) {
        if (best === null || v > best) best = v;
      }
    }
    return best;
  }

  if (spec.kind === "distinct") {
    // Values of different JSON types differ (e.g., "1" vs 1)
    const seen = new Set();
    for (const mev of matched) {
      const v = spec.valuePath ? getNested(mev, spec.valuePath) : null;
      if (v !== null && v !== undefined) {
        seen.add(`${typeof v}:${String(v)}`);
      }
    }
    return seen.size;
  }

  return null;
}
