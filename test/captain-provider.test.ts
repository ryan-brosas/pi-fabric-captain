import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  FABRIC_PROVIDER_DISCOVER_EVENT,
  FABRIC_PROVIDER_REGISTER_EVENT,
  FABRIC_PROVIDER_WITHDRAW_EVENT,
  type FabricInvocationContext,
  type FabricProvider,
} from "pi-fabric/protocol";
import { createCaptainProvider } from "../src/captain/provider.js";
import type { HerdrClient } from "../src/herdr/types.js";
import piFabricCaptainExtension from "../src/index.js";

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-provider-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "README.md"), "# demo\n");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

function makeFakeContext(cwd: string): FabricInvocationContext {
  return {
    cwd,
    signal: undefined,
    parentToolCallId: "parent-1",
    nestedToolCallId: "nested-1",
    extensionContext: {} as FabricInvocationContext["extensionContext"],
    update: () => {},
    activity: () => {},
  };
}

describe("captain FabricProvider and Pi extension wiring", () => {
  test("lists typed descriptors and executes full init -> slice -> verify -> integrate + herdr keep/park flow", async () => {
    const repo = initTempGitRepo();
    const appCalls: Array<{ cmd: string; payload?: Record<string, unknown> }> = [];
    const fakeHerdr = {
      appCommand: async (cmd: string, payload?: Record<string, unknown>) => {
        appCalls.push({ cmd, payload });
        return "ok";
      },
    } as unknown as HerdrClient;

    const provider = createCaptainProvider({ herdrClient: fakeHerdr });
    const ctx = makeFakeContext(repo);

    try {
      const actions = await provider.list({}, ctx);
      expect(actions.map((a) => a.name)).toContain("init");
      expect(actions.map((a) => a.name)).toContain("integrate");
      expect(actions.map((a) => a.name)).toContain("herdr_keep");

      await provider.invoke("init", { slug: "m1", goal: "Build v1" }, ctx);
      await provider.invoke(
        "slice_add",
        { slug: "m1", id: "s1", title: "Add file", scopeGlobs: ["foo.txt"] },
        ctx,
      );
      const claimed = (await provider.invoke("slice_claim", { slug: "m1", sliceId: "s1" }, ctx)) as {
        ok: boolean;
        worktree: { worktreePath: string };
      };
      expect(claimed.ok).toBe(true);

      fs.writeFileSync(path.join(claimed.worktree.worktreePath, "foo.txt"), "hello\n");
      execFileSync("git", ["add", "."], { cwd: claimed.worktree.worktreePath, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "feat"], { cwd: claimed.worktree.worktreePath, stdio: "ignore" });

      await provider.invoke("slice_update", { slug: "m1", sliceId: "s1", action: "complete" }, ctx);
      const verified = (await provider.invoke(
        "verify",
        { slug: "m1", sliceId: "s1", commands: ["true"] },
        ctx,
      )) as { passed: boolean };
      expect(verified.passed).toBe(true);

      await provider.invoke(
        "slice_update",
        {
          slug: "m1",
          sliceId: "s1",
          action: "review",
          verdict: { reviewer: "r1", runner: "herdr.reviewer", passed: true, findings: "PASS" },
        },
        ctx,
      );

      const integrated = (await provider.invoke(
        "integrate",
        { slug: "m1", sliceId: "s1", postMergeCommands: ["true"] },
        ctx,
      )) as { ok: boolean };
      expect(integrated.ok).toBe(true);

      await provider.invoke(
        "decision_record",
        {
          slug: "m1",
          id: "dec-1",
          sliceId: "s1",
          title: "Approve release?",
          summary: "1 file added",
          terminalAddress: "t9",
          status: "open",
        },
        ctx,
      );

      await provider.invoke("herdr_keep", { terminal: "t9", place: "right" }, ctx);
      await provider.invoke("herdr_park", { terminal: "t9" }, ctx);
      expect(appCalls).toEqual([
        { cmd: "terminal.keep", payload: { terminal: "t9", place: "right" } },
        { cmd: "terminal.park", payload: { terminal: "t9" } },
      ]);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("piFabricCaptainExtension emits register, answers discovery, registers /captain, and withdraws on shutdown", () => {
    const emitted: Array<{ event: string; payload: unknown }> = [];
    const listeners = new Map<string, Array<(payload: unknown) => void>>();
    const hooks = new Map<string, Array<() => void>>();
    const commands: string[] = [];

    const fakePi = {
      events: {
        emit(event: string, payload: unknown) {
          emitted.push({ event, payload });
        },
        on(event: string, fn: (payload: unknown) => void) {
          const list = listeners.get(event) ?? [];
          list.push(fn);
          listeners.set(event, list);
        },
      },
      registerCommand(name: string) {
        commands.push(name);
      },
      on(event: string, fn: () => void) {
        const list = hooks.get(event) ?? [];
        list.push(fn);
        hooks.set(event, list);
      },
    } as unknown as ExtensionAPI;

    piFabricCaptainExtension(fakePi);

    expect(commands).toContain("captain");
    expect(emitted.some((e) => e.event === FABRIC_PROVIDER_REGISTER_EVENT)).toBe(true);

    let discovered: FabricProvider | null = null;
    for (const fn of listeners.get(FABRIC_PROVIDER_DISCOVER_EVENT) ?? []) {
      fn({
        version: 1,
        register(p: FabricProvider) {
          discovered = p;
        },
      });
    }
    expect(discovered?.name).toBe("captain");

    for (const fn of hooks.get("session_shutdown") ?? []) fn();
    expect(emitted.some((e) => e.event === FABRIC_PROVIDER_WITHDRAW_EVENT)).toBe(true);
  });
});
