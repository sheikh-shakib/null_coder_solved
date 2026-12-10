/**
 * Strict-typed condition AST evaluator and referenced-fact extractor
 * per Night Watch Rule Language §1.3 - §1.5.
 */

import { BUILTIN_FACTS, FEATURE_KEYWORDS } from "./constants.js";
import { getEventField } from "./features.js";
import { isPlainObject, isStrictInt } from "./validator.js";

function sameJsonType(a, b) {
  return typeof a === typeof b;
}

function normStr(s) {
  return s.normalize("NFC").toLowerCase();
}

/**
 * Walk condition AST and collect referenced built-in facts and f.* features
 * in encounter order (excluding event.* and unknown names).
 */
export function extractReferencedFacts(condition, outList, seenSet) {
  if (!isPlainObject(condition)) return;

  if (Array.isArray(condition.all)) {
    for (const child of condition.all) {
      extractReferencedFacts(child, outList, seenSet);
    }
    return;
  }

  if (Array.isArray(condition.any)) {
    for (const child of condition.any) {
      extractReferencedFacts(child, outList, seenSet);
    }
    return;
  }

  if (isPlainObject(condition.not)) {
    extractReferencedFacts(condition.not, outList, seenSet);
    return;
  }

  if (typeof condition.fact === "string") {
    const fname = condition.fact;
    if (BUILTIN_FACTS.has(fname) || FEATURE_KEYWORDS.has(fname)) {
      if (!seenSet.has(fname)) {
        seenSet.add(fname);
        outList.push(fname);
      }
    }
  }
}

/**
 * Evaluate a compiled condition AST strictly (never throws; returns boolean).
 */
export function evaluateCondition(condition, event, computedFacts) {
  if (!isPlainObject(condition)) return false;

  if (Object.prototype.hasOwnProperty.call(condition, "all")) {
    if (!Array.isArray(condition.all)) return false;
    return condition.all.every((c) => evaluateCondition(c, event, computedFacts));
  }

  if (Object.prototype.hasOwnProperty.call(condition, "any")) {
    if (!Array.isArray(condition.any)) return false;
    return condition.any.some((c) => evaluateCondition(c, event, computedFacts));
  }

  if (Object.prototype.hasOwnProperty.call(condition, "not")) {
    return !evaluateCondition(condition.not, event, computedFacts);
  }

  const factName = condition.fact;
  const op = condition.op;
  const val = condition.value;

  if (typeof factName !== "string" || typeof op !== "string") {
    return false;
  }

  let factVal = null;
  if (factName.startsWith("event.")) {
    factVal = getEventField(event, factName);
  } else if (Object.prototype.hasOwnProperty.call(computedFacts, factName)) {
    factVal = computedFacts[factName];
  } else {
    factVal = null;
  }

  if (op === "is_missing") {
    return factVal === null || factVal === undefined;
  }

  // For EVERY operator except is_missing, missing/null fact => false (including neq & not_in!)
  if (factVal === null || factVal === undefined) {
    return false;
  }

  if (op === "eq") {
    if (val === null || val === undefined || !sameJsonType(factVal, val)) {
      return false;
    }
    return factVal === val;
  }

  if (op === "neq") {
    if (val === null || val === undefined || !sameJsonType(factVal, val)) {
      return false;
    }
    return factVal !== val;
  }

  if (op === "gt" || op === "gte" || op === "lt" || op === "lte") {
    if (!isStrictInt(factVal) || !isStrictInt(val)) {
      return false;
    }
    if (op === "gt") return factVal > val;
    if (op === "gte") return factVal >= val;
    if (op === "lt") return factVal < val;
    return factVal <= val;
  }

  if (op === "in") {
    if (!Array.isArray(val)) return false;
    return val.some(
      (el) => el !== null && el !== undefined && sameJsonType(factVal, el) && factVal === el
    );
  }

  if (op === "not_in") {
    if (!Array.isArray(val)) return false;
    return val.every(
      (el) => !(el !== null && el !== undefined && sameJsonType(factVal, el) && factVal === el)
    );
  }

  if (op === "contains_any") {
    if (typeof factVal !== "string" || !Array.isArray(val)) return false;
    const normFact = normStr(factVal);
    return val.some((el) => typeof el === "string" && normFact.includes(normStr(el)));
  }

  return false;
}
