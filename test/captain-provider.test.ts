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
  test("Pi plans missions; loop actions refuse and name the Captain service", async () => {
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
    const loopActions = ["slice_claim", "slice_update", "verify", "integrate"];

    try {
      const names = (await provider.list({}, ctx)).map((a) => a.name);
      expect(names).toEqual(
        expect.arrayContaining(["init", "status", "slice_add", "decision_record", "herdr_keep"]),
      );
      for (const action of loopActions) {
        expect(names).not.toContain(action);
        expect(await provider.describe(action, ctx)).toBeUndefined();
        expect(provider.notPermitted(action)).toContain("only by the Captain service");
      }
      expect(provider.notPermitted("status")).toBeUndefined();
      expect(provider.notPermitted("no_such_action")).toBeUndefined();

      const init = (await provider.invoke(
        "init",
        { slug: "m1", goal: "Build v1", tokenCap: 50000, minuteCap: 120, dollarCap: 2.5, gracePercent: 5 },
        ctx,
      )) as {
        mission: { integrationBranch: string; caps: Record<string, number | null> };
        worktree: { integrationBranch: string };
      };
      expect(init.mission.integrationBranch).toBe("captain/m1/integration");
      expect(init.worktree.integrationBranch).toBe("captain/m1/integration");
      expect(init.mission.caps).toEqual({
        tokens: 50000,
        minutes: 120,
        dollarCents: 250,
        gracePercent: 5,
        maxRetries: 2,
        maxSplitDepth: 2,
      });
      await provider.invoke(
        "slice_add",
        { slug: "m1", id: "s1", title: "Add file", scopeGlobs: ["foo.txt"] },
        ctx,
      );

      for (const action of loopActions) {
        await expect(provider.invoke(action, { slug: "m1", sliceId: "s1" }, ctx)).rejects.toThrow(
          "only by the Captain service",
        );
      }

      const status = (await provider.invoke("status", { slug: "m1" }, ctx)) as {
        found: boolean;
        readySlices: string[];
        slices: Array<{ status: string; worktreePath: string | null }>;
      };
      expect(status.found).toBe(true);
      expect(status.readySlices).toEqual(["s1"]);
      expect(status.slices[0]).toMatchObject({ status: "pending", worktreePath: null });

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
