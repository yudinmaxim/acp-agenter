# Backlog

## Koda ACP: routing outside the VPN

- Status: deferred by user on 2026-11-29.
- Revisit whether Koda CLI traffic can be routed outside the VPN while keeping
  the rest of 9Router's traffic in its current VPN network namespace.
- Current diagnostic clue: Koda starts and opens an ACP session, but its
  upstream request can fail with `Connection error`; this may be an egress,
  TLS, or upstream API issue rather than ACP session framing.
- Evaluate a narrowly scoped external HTTP proxy or a separate Koda worker
  reachable by 9Router. Do not change broad VPN routing until the networking
  constraints are understood.
