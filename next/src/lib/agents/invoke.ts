import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import crossSpawn from "cross-spawn";
import { resolveOnPath, resolveOpenclawAgentId, AGENTS } from "./detect";
import {
  agentStderrLineNeedsRedaction,
  buildArgv,
  envFor,
  makeParser,
  sanitizeAgentStderrLine,
  UnsupportedAgentProtocolError,
} from "./argv";

export type InvokeOpts = {
  agent: string;
  prompt: string;
  model?: string;
  signal?: AbortSignal;
  /**
   * Absolute path to the agent binary. Wins over `process.env[envOverride]`
   * and the PATH scan when set. Surfaced from the Settings UI for users
   * whose CLI lives outside the heuristic toolchain dirs.
   */
  binOverride?: string;
};

type BinResolution =
  | { kind: "ok"; bin: string }
  | { kind: "override-missing"; tried: string }
  | { kind: "not-found" };

/**
 * Resolve the binary to spawn, in priority order:
 *   1. `opts.binOverride` (user-set absolute path from Settings UI)
 *   2. `process.env[def.envOverride]` (e.g. CLAUDE_BIN, OPENCLAW_BIN)
 *   3. PATH scan over `def.bin` then `def.fallbackBins`
 *
 * If a `binOverride` is set but doesn't resolve, return `override-missing`
 * (do not silently fall through) — the user picked an explicit path and
 * deserves to see the typo / wrong path instead of mysteriously running a
 * different binary.
 */
function resolveBinForAgent(
  def: (typeof AGENTS)[number],
  binOverride: string | undefined,
): BinResolution {
  const tryPath = (p: string | undefined): string | null => {
    if (!p) return null;
    const trimmed = p.trim();
    if (!trimmed) return null;
    // Absolute path → must exist; relative names → fall back to PATH scan.
    if (/^([a-zA-Z]:[\\/]|[\\/])/.test(trimmed)) {
      return existsSync(trimmed) ? trimmed : null;
    }
    return resolveOnPath(trimmed);
  };
  if (binOverride && binOverride.trim()) {
    const fromOverride = tryPath(binOverride);
    if (fromOverride) return { kind: "ok", bin: fromOverride };
    return { kind: "override-missing", tried: binOverride.trim() };
  }
  if (def.envOverride) {
    const fromEnv = tryPath(process.env[def.envOverride]);
    if (fromEnv) return { kind: "ok", bin: fromEnv };
  }
  for (const c of [def.bin, ...(def.fallbackBins ?? [])]) {
    const found = resolveOnPath(c);
    if (found) return { kind: "ok", bin: found };
  }
  return { kind: "not-found" };
}

export type InvokeEvent =
  | { type: "start"; bin: string; argv: string[]; promptBytes: number }
  | { type: "delta"; text: string }
  /**
   * Canonical HTML rescued from a file-write tool call. The client REPLACES
   * the task's accumulated html with this payload (not appends) — see
   * [[rescueHtmlFromToolUse]] in argv.ts for why this exists.
   */
  | { type: "html"; text: string }
  | { type: "meta"; key: string; value: unknown }
  | { type: "stderr"; text: string }
  | { type: "raw"; text: string }
  | { type: "done"; code: number | null }
  | { type: "error"; message: string };

/**
 * Codex stderr is split into lines so diagnostics can be sanitized. A line
 * that never ends (progress bars that only use `\r`) is flushed in slices of
 * this size instead of growing without bound until the process exits.
 */
export const STDERR_FLUSH_BYTES = 64 * 1024;
/** Longer than any stderr redaction marker (see argv.ts). */
const STDERR_REDACTION_LOOKAHEAD = 256;

export function killProcessTree(child: Pick<ChildProcessWithoutNullStreams, "pid" | "kill" | "exitCode" | "signalCode">): void {
  // A finished child's PID may already belong to another process; /F /T would hit that tree.
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform !== "win32" || typeof child.pid !== "number") {
    try { child.kill("SIGTERM"); } catch {}
    return;
  }
  const fallback = () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try { child.kill(); } catch {}
  };
  try {
    const killer = spawn("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
      stdio: "ignore",
      windowsHide: true,
    });
    let settled = false;
    const finish = (failed: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (failed) fallback();
    };
    // Bound cleanup even if taskkill never emits an exit/error event.
    const timer = setTimeout(() => {
      finish(true);
      try { killer.kill(); } catch {}
    }, 5000);
    timer.unref?.();
    killer.once("error", () => finish(true));
    killer.once("exit", (code) => finish(code !== 0));
  } catch { fallback(); }
}

export function invokeAgent(opts: InvokeOpts): ReadableStream<InvokeEvent> {
  const def = AGENTS.find((a) => a.id === opts.agent);
  if (!def) {
    return errorStream(`unknown agent: ${opts.agent}`);
  }
  const resolved = resolveBinForAgent(def, opts.binOverride);
  if (resolved.kind === "override-missing") {
    return errorStream(
      `${def.label}: custom path \`${resolved.tried}\` does not exist. Update or clear it in Settings → Custom path.`,
    );
  }
  if (resolved.kind === "not-found") {
    return errorStream(
      `${def.label} (\`${def.bin}\`) is not installed or not on PATH.`,
    );
  }
  const bin: string = resolved.bin;

  // For openclaw we need an async detection step (resolveOpenclawAgentId)
  // before buildArgv. Do all of the argv assembly inside the stream's async
  // start so we can `await` and surface failures as `error` events.
  const env = envFor(opts.agent);
  const promptViaArgv = def.protocol === "argv";
  const promptViaMessageFlag = def.protocol === "argv-message";

  return new ReadableStream<InvokeEvent>({
    async start(controller) {
      let closed = false;
      let child: ChildProcessWithoutNullStreams | null = null;

      const safeEnqueue = (ev: InvokeEvent) => {
        if (closed) return;
        try {
          controller.enqueue(ev);
        } catch {
          closed = true;
        }
      };
      const safeClose = () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {}
      };

      // Resolve agent-specific argv. For openclaw we first probe `agents
      // list` to learn the actual agent id (commonly "main") so the CLI's
      // required `--agent <id>` is satisfied.
      let argv: string[];
      try {
        const argvOpts: Parameters<typeof buildArgv>[1] = {
          model: opts.model,
          prompt: opts.prompt,
        };
        if (opts.agent === "openclaw") {
          argvOpts.openclawAgentId = await resolveOpenclawAgentId(bin!);
        }
        argv = buildArgv(opts.agent, argvOpts);
      } catch (err) {
        safeEnqueue({
          type: "error",
          message:
            err instanceof UnsupportedAgentProtocolError
              ? err.message
              : err instanceof Error
                ? err.message
                : String(err),
        });
        safeClose();
        return;
      }
      // `protocol: "argv"` adapters (deepseek-tui today) take the prompt as a
      // trailing positional arg rather than reading from stdin.
      if (promptViaArgv) argv = [...argv, opts.prompt];
      // `protocol: "argv-message"` (openclaw today) wants the prompt under
      // an explicit `--message <text>` flag.
      if (promptViaMessageFlag) argv = [...argv, "--message", opts.prompt];

      // The openclaw agent-id probe above is awaited, so the request may have
      // been cancelled meanwhile. An already-aborted signal never fires a
      // listener attached later, so check before spawning anything.
      if (opts.signal?.aborted) {
        safeClose();
        return;
      }

      try {
        // cross-spawn resolves Windows .cmd/.bat shims without placing the
        // prompt or other argv values in a command shell.
        const spawned = crossSpawn(bin!, argv, {
          cwd: process.cwd(),
          env,
          stdio: ["pipe", "pipe", "pipe"],
          shell: false,
          windowsVerbatimArguments: false,
        });
        if (!spawned.stdin || !spawned.stdout || !spawned.stderr) {
          throw new Error("agent process stdio unavailable");
        }
        child = spawned as ChildProcessWithoutNullStreams;
      } catch (err) {
        safeEnqueue({
          type: "error",
          message: err instanceof Error ? err.message : String(err),
        });
        safeClose();
        return;
      }

      safeEnqueue({
        type: "start",
        bin: bin!,
        argv,
        promptBytes: Buffer.byteLength(opts.prompt, "utf8"),
      });

      const activeChild = child;
      activeChild.stdin.on("error", () => {});
      try {
        // stdin-protocol agents read the prompt from stdin; argv / argv-message
        // agents already have it on the command line.
        if (!promptViaArgv && !promptViaMessageFlag) activeChild.stdin.write(opts.prompt);
        activeChild.stdin.end();
      } catch {}

      // One parser per spawn so cross-line dedupe state (sawStreamEventText)
      // is scoped to this single invocation and doesn't leak across runs.
      const parse = makeParser(opts.agent);

      let stdoutBuf = "";
      let stderrBuf = "";
      // Set after a partial line that needed redaction was force-flushed; the
      // remainder of that line (which may hold the redacted body) is dropped.
      let dropRestOfStderrLine = false;
      const flushStderr = () => {
        if (!stderrBuf) return;
        if (dropRestOfStderrLine) {
          stderrBuf = "";
          return;
        }
        safeEnqueue({
          type: "stderr",
          text: sanitizeAgentStderrLine(opts.agent, stderrBuf),
        });
        stderrBuf = "";
      };
      activeChild.stdout.setEncoding("utf8");
      activeChild.stdout.on("data", (chunk: string) => {
        if (closed) return;
        stdoutBuf += chunk;
        // OpenClaw emits one big multi-line JSON document — accumulate and
        // parse it once on close instead of trying to parse each line.
        if (opts.agent === "openclaw") return;
        let nl: number;
        while ((nl = stdoutBuf.indexOf("\n")) !== -1) {
          const line = stdoutBuf.slice(0, nl);
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (!line) continue;
          for (const part of parse(line)) {
            // Some agents (bob) may echo the entire prompt back as the first
            // streamed delta. Suppress that to avoid polluting the user-facing
            // output with the system prompt.
            if (opts.agent === "bob" && part.kind === "delta") {
              if (part.text.trim() === opts.prompt.trim()) continue;
            }
            if (part.kind === "delta") safeEnqueue({ type: "delta", text: part.text });
            else if (part.kind === "html") safeEnqueue({ type: "html", text: part.text });
            else if (part.kind === "meta") safeEnqueue({ type: "meta", key: part.key, value: part.value });
            else safeEnqueue({ type: "raw", text: line.slice(0, 240) });
          }
        }
      });

      activeChild.stderr.setEncoding("utf8");
      activeChild.stderr.on("data", (chunk: string) => {
        if (opts.agent !== "codex") {
          safeEnqueue({ type: "stderr", text: chunk });
          return;
        }
        stderrBuf += chunk;
        let nl: number;
        while ((nl = stderrBuf.indexOf("\n")) !== -1) {
          const line = stderrBuf.slice(0, nl);
          stderrBuf = stderrBuf.slice(nl + 1);
          if (dropRestOfStderrLine) {
            dropRestOfStderrLine = false;
            safeEnqueue({ type: "stderr", text: "\n" });
            continue;
          }
          safeEnqueue({
            type: "stderr",
            text: `${sanitizeAgentStderrLine(opts.agent, line)}\n`,
          });
        }
        // Keep STDERR_REDACTION_LOOKAHEAD chars past each cut so a diagnostic
        // that straddles the cut is still seen whole in the look-ahead window.
        // The body always follows the diagnostic, so emitting the text before
        // the cut is safe as long as the rest of that line is then dropped.
        while (stderrBuf.length > STDERR_FLUSH_BYTES + STDERR_REDACTION_LOOKAHEAD) {
          const window = stderrBuf.slice(0, STDERR_FLUSH_BYTES + STDERR_REDACTION_LOOKAHEAD);
          const part = stderrBuf.slice(0, STDERR_FLUSH_BYTES);
          stderrBuf = stderrBuf.slice(STDERR_FLUSH_BYTES);
          if (dropRestOfStderrLine) continue;
          safeEnqueue({ type: "stderr", text: sanitizeAgentStderrLine(opts.agent, part) });
          if (agentStderrLineNeedsRedaction(opts.agent, window)) dropRestOfStderrLine = true;
        }
      });

      activeChild.on("error", (err) => {
        safeEnqueue({ type: "error", message: err.message });
        safeClose();
      });

      activeChild.on("close", (code) => {
        // Detach the abort listener so a late abort doesn't call
        // killProcessTree on a recycled PID.
        if (onAbort) opts.signal?.removeEventListener("abort", onAbort);
        flushStderr();
        if (opts.agent === "openclaw") {
          // OpenClaw's `agent --local --json` emits one pretty-printed JSON
          // document on stdout. The visible reply is at
          // `data.finalAssistantVisibleText`; usage / model show up in
          // `data.executionTrace`. Emit the visible text as a single delta.
          if (stdoutBuf.trim()) {
            try {
              const obj = JSON.parse(stdoutBuf) as {
                payloads?: Array<{ text?: string }>;
                meta?: {
                  finalAssistantVisibleText?: string;
                  finalAssistantRawText?: string;
                  executionTrace?: { winnerProvider?: string; winnerModel?: string };
                  completion?: { stopReason?: string };
                  agentMeta?: { sessionId?: string };
                };
              };
              const text = obj?.meta?.finalAssistantVisibleText
                ?? obj?.meta?.finalAssistantRawText
                ?? obj?.payloads?.[0]?.text
                ?? "";
              if (text) safeEnqueue({ type: "delta", text });
              const trace = obj?.meta?.executionTrace;
              if (trace?.winnerModel) {
                safeEnqueue({
                  type: "meta",
                  key: "model",
                  value: trace.winnerProvider
                    ? `${trace.winnerProvider}/${trace.winnerModel}`
                    : trace.winnerModel,
                });
              }
              if (obj?.meta?.agentMeta?.sessionId) {
                safeEnqueue({ type: "meta", key: "session", value: obj.meta.agentMeta.sessionId });
              }
              if (obj?.meta?.completion?.stopReason) {
                safeEnqueue({ type: "meta", key: "result", value: obj.meta.completion.stopReason });
              }
              if (!text) {
                safeEnqueue({
                  type: "error",
                  message: "OpenClaw returned an empty assistant message",
                });
              }
            } catch (err) {
              safeEnqueue({
                type: "error",
                message: `OpenClaw JSON parse failed: ${err instanceof Error ? err.message : String(err)}`,
              });
            }
          }
        } else if (stdoutBuf) {
          if (opts.agent === "aider" || opts.agent === "codewhale" || opts.agent === "deepseek-tui") {
            safeEnqueue({ type: "delta", text: stdoutBuf });
          } else {
            for (const part of parse(stdoutBuf)) {
              if (part.kind === "delta") safeEnqueue({ type: "delta", text: part.text });
              else if (part.kind === "html") safeEnqueue({ type: "html", text: part.text });
              else if (part.kind === "meta") safeEnqueue({ type: "meta", key: part.key, value: part.value });
            }
          }
        }
        safeEnqueue({ type: "done", code });
        safeClose();
      });

      const onAbort = () => {
        if (child) killProcessTree(child);
        flushStderr();
        safeClose();
      };
      opts.signal?.addEventListener("abort", onAbort, { once: true });
    },
    cancel() {},
  });
}

function errorStream(message: string): ReadableStream<InvokeEvent> {
  return new ReadableStream<InvokeEvent>({
    start(controller) {
      controller.enqueue({ type: "error", message });
      controller.close();
    },
  });
}
