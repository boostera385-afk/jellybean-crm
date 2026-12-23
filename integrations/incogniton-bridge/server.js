/**
 * Incogniton Bridge — local proxy for jellybean-crm.lovable.app
 * Runs on the marketing PC, auto-starts with Windows.
 * Listens on http://localhost:27842 and forwards launch/stop commands to Incogniton.
 * Also replaces the JellyJar files on this PC when the CRM sends new ones.
 */

const http = require("http");
const { version: BRIDGE_VERSION } = require("./package.json");
const { listFolders, updateAll } = require("./jellyjar");

const PORT = Number(process.env.BRIDGE_PORT) || 27842;
const INCOGNITON_BASE = "http://localhost:35000";
const ALLOWED_ORIGINS = [
  "https://jellybean-crm.lovable.app",
  "https://lead-flow-crm-by-accboost.lovable.app",
];

function isOriginAllowed(origin) {
  if (!origin) return true;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  if (/^https:\/\/[a-z0-9-]+\.lovable\.app$/i.test(origin)) return true;
  return false;
}

// Updating JellyJar changes code that runs in every profile, so it is stricter
// than launching: only the CRM itself, never another lovable.app site.
const UPDATE_ORIGIN = "https://jellybean-crm.lovable.app";
const MAX_UPDATE_BYTES = 20 * 1024 * 1024;

function isFromCrm(req) {
  const host = String(req.headers.host || "").replace(/:\d+$/, "");
  return req.headers.origin === UPDATE_ORIGIN && (host === "127.0.0.1" || host === "localhost");
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size <= MAX_UPDATE_BYTES) chunks.push(chunk);
    });
    req.on("end", () => {
      if (size > MAX_UPDATE_BYTES) return reject(new Error("The update is too large."));
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("The update could not be read."));
      }
    });
    req.on("error", reject);
  });
}

function log(msg) {
  const time = new Date().toLocaleTimeString();
  console.log(`[${time}] ${msg}`);
}

// Forward a GET request to Incogniton
function callIncogniton(path) {
  return new Promise((resolve, reject) => {
    const url = `${INCOGNITON_BASE}${path}`;
    log(`→ Incogniton: GET ${url}`);
    http
      .get(url, (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => {
          log(`← Incogniton: ${res.statusCode} ${body.slice(0, 120)}`);
          resolve({ status: res.statusCode, body });
        });
      })
      .on("error", (err) => {
        log(`✗ Incogniton error: ${err.message}`);
        reject(err);
      });
  });
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers["origin"] || "";
  const allowOrigin = isOriginAllowed(origin) ? origin || ALLOWED_ORIGINS[0] : ALLOWED_ORIGINS[0];

  // Set CORS headers
  res.setHeader("Access-Control-Allow-Origin", allowOrigin);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Max-Age", "86400");
  res.setHeader("Content-Type", "application/json");

  // Handle preflight
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  // Block requests not from your CRM (basic security)
  if (origin && !isOriginAllowed(origin)) {
    log(`✗ Blocked request from: ${origin}`);
    res.writeHead(403);
    res.end(JSON.stringify({ error: "Forbidden" }));
    return;
  }

  const url = new URL(req.url, `http://localhost:${PORT}`);
  log(`← CRM: ${req.method} ${url.pathname}`);

  try {
    // GET /launch/:profileId
    if (url.pathname.startsWith("/launch/")) {
      const profileId = decodeURIComponent(url.pathname.replace("/launch/", ""));
      if (!profileId) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: "Missing profile ID" }));
        return;
      }
      const result = await callIncogniton(
        `/profile/launch/${encodeURIComponent(profileId)}/force/cloud`,
      );
      res.writeHead(result.status);
      res.end(result.body || JSON.stringify({ ok: true }));
      return;
    }

    // GET /stop/:profileId
    if (url.pathname.startsWith("/stop/")) {
      const profileId = decodeURIComponent(url.pathname.replace("/stop/", ""));
      const result = await callIncogniton(`/profile/stop/${encodeURIComponent(profileId)}`);
      res.writeHead(result.status);
      res.end(result.body || JSON.stringify({ ok: true }));
      return;
    }

    // GET /status/:profileId
    if (url.pathname.startsWith("/status/")) {
      const profileId = decodeURIComponent(url.pathname.replace("/status/", ""));
      const result = await callIncogniton(`/profile/status/${encodeURIComponent(profileId)}`);
      res.writeHead(result.status);
      res.end(result.body || JSON.stringify({ ok: true }));
      return;
    }

    // GET /ping — health check from CRM
    if (url.pathname === "/ping") {
      try {
        await callIncogniton("/profile/all");
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, incogniton: "reachable" }));
      } catch {
        res.writeHead(200);
        res.end(JSON.stringify({ ok: false, incogniton: "not reachable" }));
      }
      return;
    }

    // GET /jellyjar — the Bridge version and the JellyJar folders on this PC
    // POST /jellyjar — replace the files in those folders
    if (url.pathname === "/jellyjar") {
      if (!isFromCrm(req)) {
        log(`✗ Blocked JellyJar request from: ${origin || "unknown"}`);
        res.writeHead(403);
        res.end(JSON.stringify({ error: "Forbidden" }));
        return;
      }
      if (req.method === "GET") {
        res.writeHead(200);
        res.end(JSON.stringify({ bridge: BRIDGE_VERSION, folders: listFolders() }));
        return;
      }
      if (req.method === "POST") {
        try {
          const body = await readJson(req);
          const results = updateAll(body && body.files);
          for (const r of results) {
            log(`${r.ok ? `✓ JellyJar ${r.from} → ${r.version}` : `✗ ${r.error}`}: ${r.folder}`);
          }
          res.writeHead(200);
          res.end(JSON.stringify({ results }));
        } catch (err) {
          log(`✗ JellyJar update refused: ${err.message}`);
          res.writeHead(400);
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }
    }

    res.writeHead(404);
    res.end(JSON.stringify({ error: "Not found" }));
  } catch (err) {
    log(`✗ Error: ${err.message}`);
    res.writeHead(502);
    res.end(JSON.stringify({ error: "Could not reach Incogniton. Is it running?" }));
  }
});

server.listen(PORT, "127.0.0.1", () => {
  log(`✓ Incogniton Bridge running on http://127.0.0.1:${PORT}`);
  log(`✓ Accepting requests from: ${ALLOWED_ORIGINS.join(", ")}`);
  log(`✓ Forwarding to Incogniton at: ${INCOGNITON_BASE}`);
  log(`  Press Ctrl+C to stop.`);
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`✗ Port ${PORT} is already in use. Bridge may already be running.`);
  } else {
    console.error(`✗ Server error: ${err.message}`);
  }
  process.exit(1);
});
