import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invokeAgent, killProcessTree } from "../invoke";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  // Vite may access Node builtins through either named or default exports.
  const spawnMock = vi.fn(actual.spawn);
  return { ...actual, spawn: spawnMock, default: { ...actual, spawn: spawnMock } };
});

const originalPlatform = process.platform;

afterEach(() => {
  Object.defineProperty(process, "platform", { value: originalPlatform });
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.mocked(spawn).mockReset();
});

describe("taskkill cleanup", () => {
  const setup = () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    vi.useFakeTimers();
    const killer = Object.assign(new EventEmitter(), { kill: vi.fn() });
    vi.mocked(spawn).mockReturnValueOnce(killer as unknown as ReturnType<typeof spawn>);
    const child = {
      pid: 99999,
      kill: vi.fn(),
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
    };
    return { killer, child };
  };

  it("starts taskkill asynchronously and clears its deadline on success", () => {
    const { killer, child } = setup();
    killProcessTree(child);
    expect(spawn).toHaveBeenCalledWith("taskkill", ["/T", "/F", "/PID", "99999"], {
      stdio: "ignore",
      windowsHide: true,
    });
    expect(child.kill).not.toHaveBeenCalled();
    killer.emit("exit", 0);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(5000);
    expect(child.kill).not.toHaveBeenCalled();
    expect(killer.kill).not.toHaveBeenCalled();
  });

  it.each(["nonzero exit", "error", "signal exit"])("falls back once on %s", (failure) => {
    const { killer, child } = setup();
    killProcessTree(child);
    if (failure === "error") killer.emit("error", new Error("taskkill unavailable"));
    else killer.emit("exit", failure === "signal exit" ? null : 1);
    // A later lifecycle event must not kill the agent twice.
    killer.emit("exit", 1);
    expect(child.kill).toHaveBeenCalledExactlyOnceWith();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("falls back and stops a hung taskkill after five seconds", () => {
    const { killer, child } = setup();
    killProcessTree(child);
    vi.advanceTimersByTime(4999);
    expect(child.kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(child.kill).toHaveBeenCalledExactlyOnceWith();
    expect(killer.kill).toHaveBeenCalledOnce();
    killer.emit("error", new Error("late error"));
    killer.emit("exit", 1);
    expect(child.kill).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not signal an agent that exited before taskkill failed", () => {
    const { killer, child } = setup();
    killProcessTree(child);
    child.exitCode = 0;
    killer.emit("exit", 1);
    expect(child.kill).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("falls back when spawn throws synchronously", () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    vi.mocked(spawn).mockImplementationOnce(() => { throw new Error("spawn failed"); });
    const kill = vi.fn();
    killProcessTree({ pid: 99999, kill, exitCode: null, signalCode: null });
    expect(kill).toHaveBeenCalledExactlyOnceWith();
  });

  it("keeps SIGTERM on non-Windows platforms", () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    const kill = vi.fn();
    killProcessTree({ pid: 99999, kill, exitCode: null, signalCode: null });
    expect(kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("falls back without spawning taskkill when the PID is missing", () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    const kill = vi.fn();
    killProcessTree({ pid: undefined, kill, exitCode: null, signalCode: null });
    expect(kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe("process tree termination on abort", () => {
  it.runIf(process.platform === "win32")(
    "terminates grandchild processes via invokeAgent abort signal",
    async () => {
      // Fixture agent binary: a .cmd shim (cross-spawn runs it through cmd.exe)
      // that launches a long-sleeping powershell grandchild and records its PID.
      const dir = mkdtempSync(join(tmpdir(), "invoke-abort-"));
      const pidFile = join(dir, "grandchild.pid");
      const fixture = join(dir, "fake-agent.cmd");
      const dollar = String.fromCharCode(36);
      const psCommand = `Set-Content -Path '${pidFile}' -Value ${dollar}PID; Start-Sleep -Seconds 60`;
      writeFileSync(fixture, `@echo off\r\npowershell.exe -NoProfile -Command "${psCommand}"\r\n`);

      const isAlive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch (e) {
          return (e as NodeJS.ErrnoException).code !== "ESRCH";
        }
      };

      let grandPid = NaN;
      const controller = new AbortController();
      try {
        const stream = invokeAgent({
          agent: "claude",
          prompt: "test",
          binOverride: fixture,
          signal: controller.signal,
        });
        const reader = stream.getReader();
        const firstEvent = await reader.read();
        expect(firstEvent.done).toBe(false);
        expect(firstEvent.value?.type).toBe("start");

        // Wait for the grandchild to report its PID.
        for (let i = 0; i < 60 && !existsSync(pidFile); i++) {
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        expect(existsSync(pidFile)).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 300));
        grandPid = parseInt(readFileSync(pidFile, "utf8").replace(/^\uFEFF/, "").trim(), 10);
        expect(Number.isInteger(grandPid)).toBe(true);
        expect(isAlive(grandPid)).toBe(true);

        controller.abort();

        // Drain until the stream closes.
        for (;;) {
          const r = await reader.read();
          if (r.done) break;
        }
        await expect.poll(() => isAlive(grandPid), { timeout: 10000 }).toBe(false);
      } finally {
        controller.abort();
        if (Number.isInteger(grandPid) && isAlive(grandPid)) {
          try {
            process.kill(grandPid);
          } catch {}
        }
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
    },
    30000,
  );

  it("does not signal an already-exited child (PID may be recycled)", () => {
    const kill = vi.fn();
    const fakeChild = {
      pid: 99999,
      kill,
      exitCode: 0,
      signalCode: null as NodeJS.Signals | null,
    };
    killProcessTree(fakeChild);
    expect(kill).not.toHaveBeenCalled();

    // Also covers the signal-terminated case.
    killProcessTree({ ...fakeChild, exitCode: null, signalCode: "SIGKILL" });
    expect(kill).not.toHaveBeenCalled();
  });

  it.runIf(process.platform === "win32")(
    "does not run taskkill for an already-exited child on Windows",
    () => {
      // Fake exited child carrying a live PID (our own): if the guard were missing,
      // taskkill would kill this test worker, so the run fails loudly.
      const kill = vi.fn();
      killProcessTree({ pid: process.pid, kill, exitCode: 0, signalCode: null });
      // Had taskkill run against our own PID, this test process would be dead.
      expect(kill).not.toHaveBeenCalled();
    },
  );
});
