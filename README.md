# Night Watch — Real-Time Fraud Rule Engine (Node.js)

**RUET CSE Fest 2K27 AI Hackathon — Mission 01: Night Watch**

Zero-dependency **Node.js (ESM, Node 18+/20+)** implementation of Byte City Bank's real-time fraud rule engine exposing `GET /health` and `POST /decide`.

## Features
- **Zero External Dependencies:** Pure `node:http` + native `fetch` + `node:test` — instant startup (<150ms), zero `npm install` bloat.
- **Complete Keyword Table:** All 36 `event.*` fields, 8 built-in facts, and 49 `f.*` windowed/history features implemented to exact spec.
- **Multi-Provider LLM Rule Compiler:** Supports **Gemini (`gemini-3.8-flash` / `gemini-3.5-flash-lite`)**, **Groq (`llama-3.3-70b-versatile`)**, **OpenAI (`gpt-4o-mini`)**, **Mistral**, and **DeepSeek**, with:
  - Cross-session rule text caching + in-flight deduplication
  - Deterministic §1.7 outcome verification (`decision`, `reason`, `freeze`, `stop`)
  - Background pre-compilation of buffered `RULES_UPDATE` events
  - Offline fallback parser for `Night_Watch_Night_0.json`
- **Strict Sequencer & Concurrency Safety:**
  - Per-`session_id` isolation
  - Out-of-order (OOO) buffering with exact `config.gap_timeout_ms` (1500 ms)
  - Strict idempotency (`409 PAYLOAD_MISMATCH`, `409 STALE_SEQ`, `422 COMPILATION_FAILED`)
  - Synchronous bank state mutation (zero race conditions under rush-hour bursts)

## Quick Start (Local)

```bash
# 1. Copy .env.example to .env and add your GROQ_API_KEY or GEMINI_API_KEY
cp .env.example .env

# 2. Run unit & integration tests
npm test

# 3. Replay Night 0 (including OOO wave [4, 3])
npm run test:night0

# 4. Start the server
npm start
```

## Deploy on Render (Fastest for Hackathon)
1. Push this folder to a GitHub repository.
2. On [Render](https://render.com), click **New + -> Web Service** and connect your repo (or use Blueprint with `render.yaml`).
3. Settings:
   - **Runtime:** Node
   - **Build Command:** *(leave empty)*
   - **Start Command:** `node src/server.js`
   - **Health Check Path:** `/health`
4. Add Environment Variable:
   - `GROQ_API_KEY=...` (recommended: ultra-fast ~280 tok/s!) **OR** `GEMINI_API_KEY=...`
5. Test your live deployed URL against Night 0:
   ```bash
   TARGET_URL=https://your-service.onrender.com npm run test:night0
   ```
