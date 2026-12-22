import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import contribute from "../index.server.js";
import {
  PROMPT_ROLES_METADATA_KEY,
  promptRolesDeletePromptRpc,
  promptRolesGetStateRpc,
  promptRolesResetDefaultsRpc,
  promptRolesSearchAttachmentsRpc,
  promptRolesSetSessionRoleRpc,
  promptRolesTogglePinPromptRpc,
  promptRolesUpsertPromptRpc,
  promptRolesUpsertRoleRpc,
  promptRolesWatchSub,
  promptUpsertInputSchema,
  roleUpsertInputSchema,
} from "../shared/contract.js";

describe("index.server.ts RPCs, Zod validation, live subscriptions, and agent.open.before hook", () => {
  let tmpDir = "";

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-prompt-roles-server-"));
  });

  afterEach(async () => {
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("validates prompt and role schemas strictly with Zod", () => {
    expect(
      promptUpsertInputSchema.safeParse({
        slug: "bad slug with spaces",
        title: "T",
        tags: ["代码审查"],
        body: "hi",
      }).success,
    ).toBe(false);

    expect(
      promptUpsertInputSchema.safeParse({
        slug: "valid_slug-1",
        title: "有效模板",
        tags: [],
        body: "hi",
      }).success,
    ).toBe(false);

    expect(
      roleUpsertInputSchema.safeParse({
        slug: "sec-lead",
        name: "安全负责人",
        summary: "把控安全边界",
        instructions: "聚焦越权与注入",
        focusAreas: ["越权"],
      }).success,
    ).toBe(true);
  });

  it("serves CRUD RPCs, emits live watch events, and injects <active-role> on interactive open", async () => {
    let settingsValues = { enableSystemPromptInjection: true, storageDir: tmpDir };
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    let openHook:
      | ((
          input: { request: Record<string, unknown> },
          context?: { signal?: AbortSignal },
        ) => Promise<Record<string, unknown> | undefined>)
      | null = null;

    const fakeServer = {
      registerSettings: () => ({
        read: async () => ({ status: "ready", values: settingsValues, revision: "1" }),
      }),
      handle: (contract: { name: string }, handler: (...args: unknown[]) => unknown) => {
        handlers.set(contract.name, handler);
      },
      addHook: (name: string, handler: (...args: unknown[]) => unknown) => {
        if (name === "agent.open.before") {
          openHook = handler as typeof openHook;
        }
        return () => {
          openHook = null;
        };
      },
    } as unknown as PluginServerContext;

    const cleanup = contribute(fakeServer);
    expect(openHook).not.toBeNull();

    // Subscribe to watch events for agent_1
    const watchEvents: Array<{ type: string; agentId?: string }> = [];
    const watchHandler = handlers.get(promptRolesWatchSub.name)!;
    const unsub = watchHandler(
      { agentId: "agent_1" },
      {
        push: async (ev: { type: string; agentId?: string }) => {
          watchEvents.push(ev);
        },
        signal: new AbortController().signal,
      },
    ) as () => void;

    // 1. Upsert + pin + delete prompt
    const createdPrompt = (await handlers.get(promptRolesUpsertPromptRpc.name)!({
      slug: "incident-postmortem",
      title: "事故复盘模板",
      description: "无指责事故复盘",
      tags: ["排障根因"],
      body: "复盘事件 {{topic}}",
      defaultValues: {},
    })) as { prompt: { id: string } };

    await handlers.get(promptRolesTogglePinPromptRpc.name)!({
      id: createdPrompt.prompt.id,
      pinned: true,
    });

    // 2. Search attachments returns matching prompt & roles
    const attachments = (await handlers.get(promptRolesSearchAttachmentsRpc.name)!({
      query: "复盘",
    })) as { items: Array<{ id: string }> };
    expect(attachments.items.some((item) => item.id === `prompt:${createdPrompt.prompt.id}`)).toBe(
      true,
    );

    // 3. Upsert role + bind to agent_1
    const createdRole = (await handlers.get(promptRolesUpsertRoleRpc.name)!({
      slug: "release-captain",
      name: "发布总控",
      summary: "盯紧回滚与灰度放量",
      instructions: "每次变更必须确认回滚开关与监控指标。",
      focusAreas: ["灰度", "回滚"],
      tone: "稳健",
    })) as { role: { id: string } };

    const setMetadataCalls: Array<{ agentId: string; patch: Record<string, unknown> }> = [];
    const mockHandlerContext = {
      paseo: {
        agents: {
          ref: (agentId: string) => ({
            setMetadata: async (patch: Record<string, unknown>) => {
              setMetadataCalls.push({ agentId, patch });
            },
          }),
        },
      },
    };

    await handlers.get(promptRolesSetSessionRoleRpc.name)!(
      {
        agentId: "agent_1",
        roleId: createdRole.role.id,
      },
      mockHandlerContext,
    );
    expect(setMetadataCalls).toEqual([
      {
        agentId: "agent_1",
        patch: { [PROMPT_ROLES_METADATA_KEY]: createdRole.role.id },
      },
    ]);

    // Session role update for a different agent should not notify agent_1 watcher
    await handlers.get(promptRolesSetSessionRoleRpc.name)!(
      {
        agentId: "agent_other",
        roleId: "strict-architect",
      },
      mockHandlerContext,
    );

    const state = (await handlers.get(promptRolesGetStateRpc.name)!({
      agentId: "agent_1",
    })) as { activeRoleId: string | null };
    expect(state.activeRoleId).toBe(createdRole.role.id);

    // 4. agent.open.before injects <active-role> for bound session
    const opened = await openHook!({
      request: {
        agentId: "agent_1",
        purpose: "interactive",
        background: false,
        labels: {},
        metadata: {},
        capabilities: { appendSystemPrompt: true },
        appendSystemPrompt: ["existing-system-note"],
      },
    });
    expect(opened).toBeDefined();
    const prompts = opened!.appendSystemPrompt as string[];
    expect(prompts.length).toBe(2);
    expect(prompts[0]).toBe("existing-system-note");
    expect(prompts[1]).toContain("<active-role");
    expect(prompts[1]).toContain("发布总控");

    // 5. Draft agent with metadata role fallback also gets injected on first open
    const openedFromMeta = await openHook!({
      request: {
        agentId: "agent_brand_new",
        purpose: "interactive",
        background: false,
        labels: {},
        metadata: { [PROMPT_ROLES_METADATA_KEY]: "sharp-pm" },
        capabilities: { appendSystemPrompt: true },
        appendSystemPrompt: [],
      },
    });
    expect(openedFromMeta).toBeDefined();
    expect((openedFromMeta!.appendSystemPrompt as string[])[0]).toContain("毒舌产品经理");

    // 5b. Explicit metadata override or clear sentinel ("") from RoleQuickSelect overrides stale store binding
    const openedMetaOverride = await openHook!({
      request: {
        agentId: "agent_1",
        purpose: "interactive",
        background: false,
        labels: {},
        metadata: { [PROMPT_ROLES_METADATA_KEY]: "red-team-auditor" },
        capabilities: { appendSystemPrompt: true },
        appendSystemPrompt: [],
      },
    });
    expect((openedMetaOverride!.appendSystemPrompt as string[])[0]).toContain("红队安全审计");

    const openedMetaCleared = await openHook!({
      request: {
        agentId: "agent_1",
        purpose: "interactive",
        background: false,
        labels: {},
        metadata: { [PROMPT_ROLES_METADATA_KEY]: "" },
        capabilities: { appendSystemPrompt: true },
        appendSystemPrompt: [],
      },
    });
    expect(openedMetaCleared).toBeUndefined();

    // 6. Disabling setting stops injection (fail closed)
    settingsValues = { ...settingsValues, enableSystemPromptInjection: false };
    const openedDisabled = await openHook!({
      request: {
        agentId: "agent_1",
        purpose: "interactive",
        background: false,
        labels: {},
        metadata: {},
        capabilities: { appendSystemPrompt: true },
        appendSystemPrompt: [],
      },
    });
    expect(openedDisabled).toBeUndefined();

    // 7. Delete prompt & reset defaults
    await handlers.get(promptRolesDeletePromptRpc.name)!({ id: createdPrompt.prompt.id });
    const resetRes = (await handlers.get(promptRolesResetDefaultsRpc.name)!({
      scope: "all",
    })) as { resetScope: string };
    expect(resetRes.resetScope).toBe("all");

    expect(watchEvents.map((e) => e.type)).toEqual([
      "prompts-updated",
      "prompts-updated",
      "roles-updated",
      "session-role-updated",
      "prompts-updated",
      "reset",
    ]);

    unsub();
    cleanup();
  });
});
