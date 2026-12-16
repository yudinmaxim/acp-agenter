import { NextResponse } from "next/server";
import { submitJob } from "@/lib/hostRunner/jobs";
import { getHostRunnerStatus } from "@/lib/hostRunner/status";
import { HostRunnerConfigError } from "@/lib/hostRunner/config";
import { verifyDashboardPassword } from "@/lib/auth/dashboardSession";

export const dynamic = "force-dynamic";

/**
 * POST /api/host-runner/control — run one fixed host-runner action.
 *
 * The client picks an action name, never a tool or argv: each action maps to a
 * whitelisted daemon tool with fixed arguments, so this route cannot become a
 * generic command channel. Mutating actions (daemon restart/stop, VPN switch)
 * additionally require the dashboard password — the same gate the whitelist
 * editor uses, because both can disrupt the host.
 *
 * Jobs are queued, not executed here: the response carries `jobId` and the
 * client polls GET /api/host-runner/jobs?id=<jobId>. A `wait: true` body flag
 * instead blocks up to ~20s for quick actions (preflight, status probes).
 */

const VPN_CHANNELS = new Set(["gluetun", "singbox"]);
// Same shape as the daemon's argPattern for docker_inspect/logs and the
// docker_compose_* wrappers — never let the dashboard become a generic shell.
const DOCKER_TARGET = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

function resolveAction(body) {
  const action = typeof body?.action === "string" ? body.action : "";
  switch (action) {
    case "preflight":
      return { tool: "host_preflight", args: [], auth: false };
    case "daemon_status":
      return { tool: "daemon_ctl", args: ["status"], auth: false };
    case "daemon_restart":
      return { tool: "daemon_ctl", args: ["restart"], auth: true };
    case "daemon_stop":
      return { tool: "daemon_ctl", args: ["stop"], auth: true };
    case "daemon_start":
      return { tool: "daemon_ctl", args: ["start"], auth: true };
    case "vpn_status":
      return { tool: "vpn_switch", args: ["status"], auth: false };
    case "docker_ps":
      return { tool: "docker_ps", args: [], auth: false };
    case "docker_compose_ps":
      return { tool: "docker_compose_ps", args: [], auth: false };
    case "docker_logs":
    case "docker_compose_restart": {
      const field = body?.action === "docker_logs" ? "container" : "service";
      const target = typeof body?.[field] === "string" ? body[field].trim() : "";
      if (!DOCKER_TARGET.test(target)) {
        return { error: `${field} must be a container/service name (letters, digits, ._-)` };
      }
      return {
        tool: body.action,
        args: [target],
        auth: body.action === "docker_compose_restart",
      };
    }
    case "vpn_switch": {
      const channel = typeof body?.channel === "string" ? body.channel : "";
      if (!VPN_CHANNELS.has(channel)) {
        return { error: "channel must be one of: gluetun, singbox" };
      }
      return { tool: "vpn_switch", args: [channel], auth: true };
    }
    default:
      return { error: `unknown action: ${action || "(empty)"}` };
  }
}

export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "request body must be JSON" },
      { status: 400 },
    );
  }

  const resolved = resolveAction(body);
  if (resolved.error) {
    return NextResponse.json({ error: resolved.error }, { status: 400 });
  }
  const { tool, args, auth } = resolved;

  if (auth) {
    const password = body?.password;
    if (typeof password !== "string" || !password) {
      return NextResponse.json(
        {
          error: "The dashboard password is required for this action.",
          code: "password_required",
        },
        { status: 401 },
      );
    }
    try {
      if (!(await verifyDashboardPassword(password))) {
        return NextResponse.json(
          { error: "Invalid password.", code: "invalid_password" },
          { status: 401 },
        );
      }
    } catch (error) {
      console.error("[host-runner] control password check failed:", error);
      return NextResponse.json(
        { error: "failed to verify the password" },
        { status: 500 },
      );
    }
  }

  let status;
  try {
    status = await getHostRunnerStatus();
  } catch (error) {
    console.error("[host-runner] control status failed:", error);
    return NextResponse.json(
      { error: "failed to read host-runner status" },
      { status: 500 },
    );
  }

  if (!status.queue.inMounted || !status.queue.outMounted) {
    return NextResponse.json(
      {
        error: "The host-runner queue is not mounted in this container.",
        code: "queue_unavailable",
      },
      { status: 503 },
    );
  }
  // A missing heartbeat is not proof of death: daemons built before the
  // heartbeat existed never write daemon.state.json, and a snapshot proves the
  // daemon ran at least once. Submit anyway and let the job status tell the
  // truth — a dead daemon just leaves the job `queued` forever.
  const degraded = !status.daemon.running;
  if (degraded && !status.snapshot) {
    return NextResponse.json(
      {
        error:
          "The host daemon is not running — queued jobs would never execute. Start it on the host first (systemd --user status aag-host-runner).",
        code: "daemon_unavailable",
        daemon: status.daemon,
      },
      { status: 503 },
    );
  }

  const cwd = status.config?.allowedRoots?.[0];
  if (!cwd) {
    return NextResponse.json(
      {
        error: "The daemon whitelist has no allowedRoots to run the job in.",
        code: "no_allowed_roots",
      },
      { status: 409 },
    );
  }

  try {
    const result = await submitJob(
      { tool, args, cwd, requester: `dashboard:${body?.action || tool}` },
      { waitMs: body?.wait === true ? 20_000 : 0 },
    );
    return NextResponse.json({ ok: true, degraded, job: result });
  } catch (error) {
    if (error instanceof HostRunnerConfigError) {
      return NextResponse.json(
        { error: error.message, code: "queue_unavailable" },
        { status: 503 },
      );
    }
    console.error("[host-runner] control submit failed:", error);
    return NextResponse.json(
      { error: "failed to submit the job" },
      { status: 500 },
    );
  }
}
