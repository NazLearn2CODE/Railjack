#!/usr/bin/env node
/**
 * T3 Code reverse proxy — thin localhost shim so the t3 host service (:3773)
 * can be framed inside Railjack (:8700) even when upstream sends frame-blocking
 * headers. Zero dependencies; Node >= 22 ESM.
 *
 *   HOST/PORT (listen, default 127.0.0.1:3774)
 *     -> UPSTREAM_HOST/UPSTREAM_PORT (default 127.0.0.1:3773)
 *
 * HTTP: strips x-frame-options, rewrites CSP frame-ancestors 'none' -> Railjack
 * origins; every other header (incl. set-cookie arrays) and streaming bodies
 * pass through untouched. WebSocket upgrades tunnel at the raw socket level.
 * Upstream failures -> 502 (HTTP) / socket destroy (WS); never crashes.
 */
import http from "node:http";
import net from "node:net";

const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 3774);
const UPSTREAM_HOST = process.env.UPSTREAM_HOST || "127.0.0.1";
const UPSTREAM_PORT = Number(process.env.UPSTREAM_PORT || 3773);

const FRAME_ANCESTORS =
  "frame-ancestors 'self' http://localhost:8700 http://127.0.0.1:8700";
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
]);

function rewriteResponseHeaders(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (lower === "x-frame-options") continue;
    if (lower === "content-security-policy" && typeof value === "string") {
      out[name] = value.replace(/frame-ancestors\s+'none'/gi, FRAME_ANCESTORS);
      continue;
    }
    out[name] = value;
  }
  return out;
}

const server = http.createServer((req, res) => {
  const headers = { ...req.headers };
  for (const h of HOP_BY_HOP) delete headers[h];
  const upstream = http.request(
    {
      host: UPSTREAM_HOST,
      port: UPSTREAM_PORT,
      method: req.method,
      path: req.url,
      headers,
    },
    (upstreamRes) => {
      res.writeHead(
        upstreamRes.statusCode,
        rewriteResponseHeaders(upstreamRes.headers),
      );
      upstreamRes.pipe(res);
    },
  );
  upstream.on("error", (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "text/plain" });
      res.end(`upstream unreachable: ${err.message}`);
    } else {
      res.destroy();
    }
  });
  req.on("aborted", () => upstream.destroy());
  req.pipe(upstream);
});

server.on("upgrade", (req, clientSocket, head) => {
  const upstream = net.connect(UPSTREAM_PORT, UPSTREAM_HOST);
  upstream.on("connect", () => {
    let request = `${req.method} ${req.url} HTTP/1.1\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      request += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
    }
    upstream.write(request + "\r\n");
    if (head.length) upstream.write(head);
    clientSocket.pipe(upstream);
    upstream.pipe(clientSocket);
  });
  const drop = () => {
    upstream.destroy();
    clientSocket.destroy();
  };
  upstream.on("error", drop);
  clientSocket.on("error", drop);
  upstream.on("close", () => clientSocket.destroy());
  clientSocket.on("close", () => upstream.destroy());
});

server.on("error", (err) => {
  console.error(`t3 proxy: ${err.message}`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`t3 proxy ${HOST}:${PORT} -> ${UPSTREAM_HOST}:${UPSTREAM_PORT}`);
});
