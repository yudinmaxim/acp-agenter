#!/usr/bin/env node
// Tiny HTTP CONNECT proxy for Koda (and other ACP agents) running inside the
// VPN container. The host has direct egress; the container does not, so Koda's
// upstream requests fail with "Connection error". Pointing Koda's HTTP_PROXY /
// HTTPS_PROXY at this proxy routes its traffic through the host's network.
//
// Usage:
//   PROXY_HOST=0.0.0.0 PROXY_PORT=8888 node host-runner/koda-proxy.js
//
// Then set in the koda-acp provider env (AcpAgenter dashboard -> Providers):
//   HTTP_PROXY=http://<host>:8888
//   HTTPS_PROXY=http://<host>:8888
//   NO_PROXY=localhost,127.0.0.1,172.20.0.1
//   NODE_USE_ENV_PROXY=1   (Node 22+ fetch honours HTTP_PROXY only with this)
//
// Run as a systemd user service or via `nohup ... &` — NOT via hostrunner,
// whose jobs have a hard timeout.

import http from "node:http";
import net from "node:net";
import { URL } from "node:url";

const HOST = process.env.PROXY_HOST || "0.0.0.0";
const PORT = Number(process.env.PROXY_PORT || 8888);

const log = (msg) => process.stderr.write(`[koda-proxy] ${msg}\n`);

const server = http.createServer((req, res) => {
  // Plain HTTP forwarding (rare for Koda, but handle it).
  let target;
  try { target = new URL(req.url); } catch { res.writeHead(400); res.end("bad url"); return; }
  const opts = {
    host: target.hostname,
    port: target.port || 80,
    method: req.method,
    path: target.pathname + target.search,
    headers: { ...req.headers, host: target.host },
  };
  const upstream = http.request(opts, (upRes) => {
    res.writeHead(upRes.statusCode, upRes.headers);
    upRes.pipe(res);
  });
  upstream.on("error", (e) => { log(`http error: ${e.message}`); if (!res.headersSent) res.writeHead(502); res.end(); });
  req.pipe(upstream);
});

server.on("connect", (req, clientSocket, head) => {
  const [host, port] = String(req.url || "").split(":");
  const targetPort = Number(port) || 443;
  const upstream = net.connect(targetPort, host, () => {
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    upstream.write(head);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });
  upstream.on("error", (e) => {
    log(`connect error ${host}:${targetPort}: ${e.message}`);
    try { clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n"); } catch {}
    clientSocket.destroy();
  });
  clientSocket.on("error", () => upstream.destroy());
});

server.listen(PORT, HOST, () => {
  log(`listening on ${HOST}:${PORT}`);
});

process.on("SIGINT", () => { server.close(); process.exit(0); });
process.on("SIGTERM", () => { server.close(); process.exit(0); });
