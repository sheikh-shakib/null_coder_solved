import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadEnv } from "./env.js";
import { NightWatchService } from "./session.js";

loadEnv();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INDEX_HTML_PATH = path.resolve(__dirname, "..", "public", "index.html");
const MAX_BODY_BYTES = 5 * 1024 * 1024;

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("BODY_TOO_LARGE"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", reject);
  });
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

function sendJson(res, statusCode, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(statusCode, {
    ...CORS_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

export function createServer(service = new NightWatchService()) {
  const server = http.createServer(async (req, res) => {
    try {
      const urlPath = (req.url || "/").split("?")[0];

      // CORS preflight (lets the dashboard call the API from Live Server / file://)
      if (req.method === "OPTIONS") {
        res.writeHead(204, CORS_HEADERS);
        res.end();
        return;
      }

      if (req.method === "GET" && urlPath === "/") {
        if (fs.existsSync(INDEX_HTML_PATH)) {
          const html = fs.readFileSync(INDEX_HTML_PATH, "utf-8");
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Length": Buffer.byteLength(html),
          });
          res.end(html);
          return;
        }
      }

      if (req.method === "GET" && urlPath === "/health") {
        sendJson(res, 200, { status: "ok" });
        return;
      }

      if (req.method === "POST" && urlPath === "/decide") {
        const raw = await readRequestBody(req);
        const { status, body } = await service.handleRawText(raw);
        sendJson(res, status, body);
        return;
      }

      sendJson(res, 404, { error: "NOT_FOUND" });
    } catch (err) {
      console.error("Unhandled HTTP error:", err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: "INTERNAL_ERROR" });
      }
    }
  });

  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;

  return { server, service };
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain || process.env.START_SERVER === "1") {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || "0.0.0.0";
  const { server, service } = createServer();
  const provider = service.compiler.detectProvider();

  server.listen(port, host, () => {
    console.log(`[Night Watch] Listening on http://${host}:${port}`);
    if (provider) {
      console.log(`[Night Watch] LLM Compiler: ${provider.provider} (${provider.model})`);
    } else {
      console.log("[Night Watch] WARNING: No LLM API key set!");
    }
  });
}