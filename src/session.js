/**
 * Per-Session Isolated Sequencer:
 *  - Out-of-order buffering with exact config.gap_timeout_ms (1500 ms)
 *  - Pre-compilation of buffered RULES_UPDATE events
 *  - Strict idempotency (duplicate seq -> exact first response, mismatch -> 409 PAYLOAD_MISMATCH)
 *  - Late dropped events -> 409 STALE_SEQ
 *  - 422 COMPILATION_FAILED semantics (§1.8)
 */

import { MONEY_TYPES, makePlainAck } from "./constants.js";
import { RuleCompiler } from "./compiler.js";
import { applyEvent, createNightState } from "./engine.js";
import { getNested } from "./features.js";
import { ValidationError, validateEventSchema } from "./validator.js";

/**
 * Deterministic canonical JSON stringify (recursively sorted object keys) for payload comparison.
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

class NightSession {
  constructor(state, compiler) {
    this.state = state;
    this.compiler = compiler;
    this.nextSeq = 2;
    this.responses = new Map(); // seq -> { status, body }
    this.payloads = new Map(); // seq -> canonicalJsonString
    this.pending = new Map(); // seq -> { seq, event, tsMs, canon, promise, resolve, precompilePromise }
    this.draining = false;
    this.gapTimer = null;
    this.gapStartedAt = null;
  }

  submitEvent(seq, event, tsMs, canon) {
    // 1. Duplicate of already processed seq
    if (this.responses.has(seq)) {
      if (this.payloads.get(seq) === canon) {
        return Promise.resolve(this.responses.get(seq));
      }
      return Promise.resolve({ status: 409, body: { error: "PAYLOAD_MISMATCH" } });
    }

    // 2. Late arrival for a seq that was already skipped due to gap timeout
    if (seq < this.nextSeq) {
      return Promise.resolve({ status: 409, body: { error: "STALE_SEQ" } });
    }

    // 3. Duplicate of an event currently buffered in OOO queue
    if (this.pending.has(seq)) {
      const existing = this.pending.get(seq);
      if (existing.canon === canon) {
        return existing.promise;
      }
      return Promise.resolve({ status: 409, body: { error: "PAYLOAD_MISMATCH" } });
    }

    // 4. Buffer new event
    let resolveFn;
    const promise = new Promise((resolve) => {
      resolveFn = resolve;
    });

    // Overlap RULES_UPDATE LLM compilation with any OOO waiting
    let precompilePromise = null;
    if (event.type === "RULES_UPDATE") {
      precompilePromise = this.compiler
        .compileRuleset(event.rules)
        .then((ruleset) => ({ ok: true, ruleset }))
        .catch((err) => ({ ok: false, err }));
    }

    this.pending.set(seq, {
      seq,
      event,
      tsMs,
      canon,
      promise,
      resolve: resolveFn,
      precompilePromise,
    });

    this._scheduleDrain();
    return promise;
  }

  _clearGapTimer() {
    if (this.gapTimer !== null) {
      clearTimeout(this.gapTimer);
      this.gapTimer = null;
    }
    this.gapStartedAt = null;
  }

  _scheduleDrain() {
    if (this.draining) return;
    this.draining = true;
    this._drainLoop().finally(() => {
      this.draining = false;
      // Re-check in case an event arrived right as we exited
      if (this.pending.has(this.nextSeq)) {
        this._scheduleDrain();
      }
    });
  }

  async _drainLoop() {
    while (true) {
      if (this.pending.size === 0) {
        this._clearGapTimer();
        return;
      }

      if (this.pending.has(this.nextSeq)) {
        this._clearGapTimer();
        const item = this.pending.get(this.nextSeq);
        this.pending.delete(this.nextSeq);

        const result = await this._processItem(item);
        this.responses.set(item.seq, result);
        this.payloads.set(item.seq, item.canon);
        this.nextSeq += 1;
        item.resolve(result);
        continue;
      }

      // Gap exists: nextSeq is missing while higher seq(s) are waiting
      const now = Date.now();
      if (this.gapStartedAt === null) {
        this.gapStartedAt = now;
      }

      const elapsed = now - this.gapStartedAt;
      const remaining = this.state.gapTimeoutMs - elapsed;

      if (remaining <= 0) {
        let lowest = Infinity;
        for (const k of this.pending.keys()) {
          if (k < lowest) lowest = k;
        }
        this.nextSeq = lowest;
        this._clearGapTimer();
        continue;
      }

      // Set timer for the remaining gap window and yield until either nextSeq arrives or timeout fires
      if (this.gapTimer === null) {
        this.gapTimer = setTimeout(() => {
          this.gapTimer = null;
          this._scheduleDrain();
        }, remaining);
      }
      return;
    }
  }

  async _processItem(item) {
    const { event, tsMs } = item;
    let newRuleset = null;

    if (event.type === "RULES_UPDATE") {
      let comp;
      if (item.precompilePromise) {
        comp = await item.precompilePromise;
      } else {
        try {
          comp = { ok: true, ruleset: await this.compiler.compileRuleset(event.rules) };
        } catch (err) {
          comp = { ok: false, err };
        }
      }

      if (!comp.ok) {
        // §1.8: Takes its seq turn, previous ruleset stays in force
        const tsSec = Math.floor(tsMs / 1000);
        this.state.history.push({ seq: item.seq, tsSec, event });
        this.state.processedEvents.set(item.seq, event);
        return { status: 422, body: { error: "COMPILATION_FAILED" } };
      }
      newRuleset = comp.ruleset;
    }

    const body = applyEvent(this.state, event, tsMs, newRuleset);
    return { status: 200, body };
  }
}

export class NightWatchService {
  constructor(compiler = null) {
    this.compiler = compiler || new RuleCompiler();
    this.sessions = new Map(); // session_id -> NightSession
    this.starting = new Map(); // session_id -> Promise<{status, body}>
  }

  async handleRawText(rawText) {
    let payload;
    try {
      payload = JSON.parse(rawText);
    } catch {
      return { status: 400, body: { error: "MALFORMED_JSON" } };
    }
    return this.handlePayload(payload);
  }

  async handlePayload(payload) {
    // 1. Schema validation (400 errors mutate no state and consume no seq)
    let validated;
    try {
      validated = validateEventSchema(payload);
    } catch (err) {
      if (err instanceof ValidationError) {
        return { status: err.status, body: { error: err.code } };
      }
      throw err;
    }

    const { sessionId, seq, type, tsMs } = validated;
    const canon = canonicalJson(payload);

    // 2. SESSION_START
    if (type === "SESSION_START") {
      // Already started?
      const existing = this.sessions.get(sessionId);
      if (existing) {
        if (existing.payloads.get(1) === canon) {
          return existing.responses.get(1);
        }
        return { status: 409, body: { error: "PAYLOAD_MISMATCH" } };
      }

      // Concurrent duplicate SESSION_START while compiling?
      const inflight = this.starting.get(sessionId);
      if (inflight) {
        if (inflight.canon === canon) {
          return inflight.promise;
        }
        return { status: 409, body: { error: "PAYLOAD_MISMATCH" } };
      }

      const startPromise = this._initSession(sessionId, payload, tsMs, canon).finally(() => {
        this.starting.delete(sessionId);
      });
      this.starting.set(sessionId, { canon, promise: startPromise });
      return startPromise;
    }

    // 3. Session must exist
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { status: 400, body: { error: "UNKNOWN_SESSION" } };
    }

    // 4. Account existence check for money events (400 UNKNOWN_ACCOUNT)
    if (MONEY_TYPES.has(type)) {
      const accId = payload.account_id;
      if (!session.state.accounts.has(accId)) {
        return { status: 400, body: { error: "UNKNOWN_ACCOUNT" } };
      }
      if (type === "TRANSFER" && payload.rail === "INTERNAL") {
        const cpAccId = getNested(payload, "counterparty.account_id");
        if (!cpAccId || !session.state.accounts.has(cpAccId)) {
          return { status: 400, body: { error: "UNKNOWN_ACCOUNT" } };
        }
      }
    }

    // 5. Hand off to per-session sequencer
    return session.submitEvent(seq, payload, tsMs, canon);
  }

  async _initSession(sessionId, payload, tsMs, canon) {
    const cfg = payload.config;
    const rawRules = cfg.rules;

    const fallbackRuleset = {
      version: rawRules.version,
      defaultDecision: rawRules.default.decision,
      defaultReason: rawRules.default.reason,
      rules: [],
    };

    let compiledRuleset = fallbackRuleset;
    let compilationFailed = false;

    try {
      compiledRuleset = await this.compiler.compileRuleset(rawRules);
    } catch (err) {
      console.error(`[${sessionId}] SESSION_START compilation failed:`, err.message);
      compilationFailed = true;
    }

    const state = createNightState({
      sessionId,
      holdCapacityPerHour: cfg.hold_capacity_per_hour,
      gapTimeoutMs: cfg.gap_timeout_ms,
      accountsList: cfg.accounts,
      compiledRuleset,
    });

    const tsSec = Math.floor(tsMs / 1000);
    state.history.push({ seq: 1, tsSec, event: payload });
    state.processedEvents.set(1, payload);

    const session = new NightSession(state, this.compiler);
    const resp = compilationFailed
      ? { status: 422, body: { error: "COMPILATION_FAILED" } }
      : { status: 200, body: makePlainAck() };

    session.responses.set(1, resp);
    session.payloads.set(1, canon);
    session.nextSeq = 2;

    this.sessions.set(sessionId, session);
    return resp;
  }
}
