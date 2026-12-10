/**
 * End-to-end replay of Night_Watch_Night_0.json over real HTTP (including OOO wave [4, 3]).
 * Usage:
 *   npm run test:night0                    (starts local ephemeral server)
 *   TARGET_URL=https://your-app.onrender.com npm run test:night0  (tests deployed server!)
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnv } from "../src/env.js";
import { createServer } from "../src/server.js";

loadEnv();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const night0 = JSON.parse(
  fs.readFileSync(path.join(__dirname, "Night_Watch_Night_0.json"), "utf-8")
);

async function postDecide(baseUrl, event) {
  const res = await fetch(`${baseUrl}/decide`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(event),
  });
  const body = await res.json();
  return { status: res.status, body };
}

function assertMatchesExpected(seq, actual, expectedStatus, expectedBody) {
  assert.equal(actual.status, expectedStatus, `seq ${seq} HTTP status mismatch`);
  const gradedFields = [
    "decision",
    "reason_codes",
    "matched_rules",
    "actions",
    "balance_after",
    "facts",
  ];
  for (const field of gradedFields) {
    if (field in expectedBody) {
      assert.deepEqual(
        actual.body[field],
        expectedBody[field],
        `seq ${seq} field '${field}' mismatch:\nActual:   ${JSON.stringify(actual.body[field])}\nExpected: ${JSON.stringify(expectedBody[field])}`
      );
    }
  }
  if ("balance_after" in expectedBody) {
    assert.equal(typeof actual.body.explanation, "string", `seq ${seq} explanation must be string`);
    assert.ok(actual.body.explanation.length > 0, `seq ${seq} explanation must be non-empty`);
  }
}

async function run() {
  let server = null;
  let baseUrl = process.env.TARGET_URL?.replace(/\/+$/, "");

  if (!baseUrl) {
    const created = createServer();
    server = created.server;
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
    console.log(`[Night 0] Started local server at ${baseUrl}`);
  } else {
    console.log(`[Night 0] Testing remote server at ${baseUrl}`);
  }

  try {
    // 1. Health check
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), { status: "ok" });
    console.log("✔ GET /health -> 200 { status: 'ok' }");

    // 2. Replay deliveries respecting waves (seq 4 sent BEFORE seq 3!)
    const deliveries = night0.deliveries;
    const bySeq = new Map(deliveries.map((d) => [d.event.seq, d]));

    let i = 0;
    while (i < deliveries.length) {
      const d = deliveries[i];
      if (d.wave === "ooo") {
        const blockIdx = d.block;
        const waveDef = night0.waves[blockIdx];
        const order = waveDef.order; // [4, 3]
        console.log(`→ Sending OOO wave block ${blockIdx} in order [${order.join(", ")}]...`);
        const promises = order.map((seq, idx) =>
          new Promise((resolve) =>
            setTimeout(async () => {
              const target = bySeq.get(seq);
              const res = await postDecide(baseUrl, target.event);
              resolve({ seq, target, res });
            }, idx * 50)
          )
        );
        const results = await Promise.all(promises);
        for (const { seq, target, res } of results) {
          assertMatchesExpected(seq, res, target.status, target.body);
          console.log(`✔ seq ${seq} (${target.event.type}) [OOO] -> ${res.status} ${res.body.decision}`);
        }
        // Advance past all deliveries in this block
        while (i < deliveries.length && deliveries[i].wave === "ooo" && deliveries[i].block === blockIdx) {
          i++;
        }
      } else {
        const res = await postDecide(baseUrl, d.event);
        assertMatchesExpected(d.event.seq, res, d.status, d.body);
        console.log(
          `✔ seq ${d.event.seq} (${d.event.type}) -> ${res.status} ${res.body.decision}` +
            (res.body.facts ? ` | facts=${JSON.stringify(res.body.facts)}` : "")
        );
        i++;
      }
    }

    console.log("\n🎉 ALL NIGHT 0 CHECKS PASSED 100%!");
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  }
}

run().catch((err) => {
  console.error("\n❌ NIGHT 0 FAILED:", err);
  process.exit(1);
});
