import type { PluginServerContext } from "@getpaseo/plugin/server";
import { describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import {
  CANVAS_SYSTEM_PROMPT,
  FOLIO_STAGE_CANVAS_SYSTEM_PROMPT,
  FOLIO_STAGE_LABELS,
  buildCanvasTools,
  isFolioStageSession,
  shouldAttachCanvasTools,
  toolsAndPromptForSession,
} from "../server/agent-tools.js";
import { CanvasEventBus } from "../server/events.js";
import type { CanvasStore } from "../server/storage.js";
import { canvasSettings } from "../shared/contract.js";

describe("canvasSettings backward compatibility", () => {
  it("defaults allowFolioStageAgents to true for legacy saved settings", () => {
    const parsedLegacy = canvasSettings.schema.parse({
      enableAgentTools: true,
      storageDir: "",
    });
    expect(parsedLegacy.allowFolioStageAgents).toBe(true);

    const parsedEmpty = canvasSettings.schema.parse({});
    expect(parsedEmpty).toEqual({
      enableAgentTools: true,
      allowFolioStageAgents: true,
      storageDir: "",
    });

    const parsedExplicitFalse = canvasSettings.schema.parse({
      enableAgentTools: true,
      allowFolioStageAgents: false,
      storageDir: "",
    });
    expect(parsedExplicitFalse.allowFolioStageAgents).toBe(false);
  });
});

describe("Folio stage agent gating matrix", () => {
  const emptyTools = () =>
    buildCanvasTools({
      store: {} as CanvasStore,
      events: new CanvasEventBus(),
    });

  it("detects non-empty Folio stage labels accurately", () => {
    expect(isFolioStageSession({ labels: {} })).toBe(false);
    expect(isFolioStageSession({ labels: { "folio.task_id": "   " } })).toBe(false);
    expect(isFolioStageSession({ labels: { "team.env": "staging" } })).toBe(false);
    for (const label of FOLIO_STAGE_LABELS) {
      expect(
        isFolioStageSession({ labels: { [label]: "val_1" } }),
        label,
      ).toBe(true);
    }
  });

  it("fails closed when allowFolioStageAgents is omitted and allows when explicitly true", () => {
    for (const label of FOLIO_STAGE_LABELS) {
      const req = { purpose: "interactive", background: false, labels: { [label]: "x" } };
      expect(shouldAttachCanvasTools(req), `${label} default`).toBe(false);
      expect(shouldAttachCanvasTools(req, { allowFolioStageAgents: false }), `${label} false`).toBe(false);
      expect(shouldAttachCanvasTools(req, { allowFolioStageAgents: true }), `${label} true`).toBe(true);
    }
  });

  it("always blocks background, non-interactive, history, and tools-disabled sessions even when allowFolioStageAgents=true", () => {
    const blockedCases: Array<{
      purpose: string;
      background: boolean;
      labels: Record<string, string>;
      capabilities?: { tools?: boolean };
    }> = [
      { purpose: "interactive", background: true, labels: { "folio.task_id": "tsk_1" } },
      { purpose: "interactive", background: true, labels: {} },
      { purpose: "history", background: false, labels: { "folio.task_id": "tsk_1" } },
      { purpose: "background", background: false, labels: { "folio.stage_id": "stg_1" } },
      { purpose: "interactive", background: false, labels: { "folio.task_id": "tsk_1" }, capabilities: { tools: false } },
    ];
    for (const req of blockedCases) {
      expect(shouldAttachCanvasTools(req, { allowFolioStageAgents: true })).toBe(false);
    }
  });

  it("respects enableAgentTools, allowFolioStageAgents, disabledTools, and appendSystemPrompt capabilities", async () => {
    const tools = emptyTools();
    const folioReq = {
      purpose: "interactive",
      background: false,
      labels: { "folio.task_id": "tsk_demo", "folio.stage_id": "stg_1" },
    };

    const allowed = await toolsAndPromptForSession({
      request: folioReq,
      readPolicy: async () => ({ enableAgentTools: true, allowFolioStageAgents: true }),
      tools,
    });
    expect(allowed?.tools.map((t) => t.name)).toEqual([
      "canvas_create",
      "canvas_read",
      "canvas_patch",
      "canvas_get_annotations",
      "canvas_export_folio_attachment",
    ]);
    expect(allowed?.systemPrompt).toBe(FOLIO_STAGE_CANVAS_SYSTEM_PROMPT);
    expect(FOLIO_STAGE_CANVAS_SYSTEM_PROMPT).toContain("submit_review_brief");
    expect(FOLIO_STAGE_CANVAS_SYSTEM_PROMPT).toContain("canvas_export_folio_attachment");
    expect(allowed?.tools.map((t) => t.name)).not.toContain("canvas_create_review");

    const folioOff = await toolsAndPromptForSession({
      request: folioReq,
      readPolicy: async () => ({ enableAgentTools: true, allowFolioStageAgents: false }),
      tools,
    });
    expect(folioOff).toBeNull();

    const masterOff = await toolsAndPromptForSession({
      request: folioReq,
      readPolicy: async () => ({ enableAgentTools: false, allowFolioStageAgents: true }),
      tools,
    });
    expect(masterOff).toBeNull();

    const ordinaryStillAllowedWhenFolioOff = await toolsAndPromptForSession({
      request: { purpose: "interactive", background: false, labels: {} },
      readPolicy: async () => ({ enableAgentTools: true, allowFolioStageAgents: false }),
      tools,
    });
    expect(ordinaryStillAllowedWhenFolioOff?.tools.map((t) => t.name)).toEqual([
      "canvas_create",
      "canvas_create_review",
      "canvas_read",
      "canvas_patch",
      "canvas_get_annotations",
    ]);
    expect(ordinaryStillAllowedWhenFolioOff?.systemPrompt).toBe(CANVAS_SYSTEM_PROMPT);
    expect(ordinaryStillAllowedWhenFolioOff?.tools.map((t) => t.name)).not.toContain("canvas_export_folio_attachment");

    const respectCaps = await toolsAndPromptForSession({
      request: {
        ...folioReq,
        capabilities: {
          tools: true,
          disabledTools: ["canvas_patch"],
          appendSystemPrompt: false,
        },
      },
      readPolicy: async () => ({ enableAgentTools: true, allowFolioStageAgents: true }),
      tools,
    });
    expect(respectCaps?.tools.map((t) => t.name)).not.toContain("canvas_patch");
    expect(respectCaps?.tools).toHaveLength(4);
    expect(respectCaps?.systemPrompt).toBeNull();
  });

  it("enforces dual-switch policy and fail-closed settings read inside index.server.ts agent.open.before", async () => {
    let settingsMode: "ready" | "invalid" | "throw" = "ready";
    let settingsValues = { enableAgentTools: true, allowFolioStageAgents: true, storageDir: "" };
    let openHook:
      | ((
          input: { request: Record<string, unknown> },
          context?: { signal?: AbortSignal },
        ) => Promise<Record<string, unknown> | undefined>)
      | null = null;
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const fakeServer = {
      registerSettings: () => ({
        read: async () => {
          if (settingsMode === "throw") throw new Error("settings boom");
          if (settingsMode === "invalid") return { status: "invalid", error: "bad schema" };
          return { status: "ready", values: settingsValues, revision: "1" };
        },
      }),
      handle: () => () => undefined,
      addHook: (name: string, handler: (...args: unknown[]) => unknown) => {
        if (name === "agent.open.before") openHook = handler as typeof openHook;
        return () => {
          openHook = null;
        };
      },
    } as unknown as PluginServerContext;

    const cleanup = contribute(fakeServer);
    try {
      const folioReq = {
        purpose: "interactive",
        background: false,
        labels: { "folio.task_id": "tsk_1", "folio.run_id": "run_1" },
        tools: [],
        appendSystemPrompt: [],
      };

      // Default both on -> injected (Folio-scoped toolset & prompt, no canvas_create_review)
      const ok = await openHook!({ request: folioReq }, { signal: new AbortController().signal });
      expect((ok?.tools as Array<{ name: string }>)?.map((t) => t.name)).toEqual([
        "canvas_create",
        "canvas_read",
        "canvas_patch",
        "canvas_get_annotations",
        "canvas_export_folio_attachment",
      ]);
      expect(ok?.appendSystemPrompt).toEqual([FOLIO_STAGE_CANVAS_SYSTEM_PROMPT]);

      // Folio switch off -> blocked for Folio, allowed for ordinary (full 5 tools + original prompt)
      settingsValues = { enableAgentTools: true, allowFolioStageAgents: false, storageDir: "" };
      expect(await openHook!({ request: folioReq }, { signal: new AbortController().signal })).toBeUndefined();
      const ordinary = await openHook!(
        { request: { ...folioReq, labels: {} } },
        { signal: new AbortController().signal },
      );
      expect((ordinary?.tools as Array<{ name: string }>)?.map((t) => t.name)).toEqual([
        "canvas_create",
        "canvas_create_review",
        "canvas_read",
        "canvas_patch",
        "canvas_get_annotations",
      ]);
      expect(ordinary?.appendSystemPrompt).toEqual([CANVAS_SYSTEM_PROMPT]);

      // Master off -> blocked even with allowFolioStageAgents: true
      settingsValues = { enableAgentTools: false, allowFolioStageAgents: true, storageDir: "" };
      expect(await openHook!({ request: folioReq }, { signal: new AbortController().signal })).toBeUndefined();

      // Aborted signal -> fail closed
      settingsValues = { enableAgentTools: true, allowFolioStageAgents: true, storageDir: "" };
      const aborted = new AbortController();
      aborted.abort();
      expect(await openHook!({ request: folioReq }, { signal: aborted.signal })).toBeUndefined();

      // Invalid / throw -> fail closed
      settingsMode = "invalid";
      expect(await openHook!({ request: folioReq }, { signal: new AbortController().signal })).toBeUndefined();
      settingsMode = "throw";
      expect(await openHook!({ request: folioReq }, { signal: new AbortController().signal })).toBeUndefined();
    } finally {
      errSpy.mockRestore();
      cleanup();
    }
  });

  it("returns undefined when context.signal aborts while settings.read() is in flight", async () => {
    let resolveRead!: (v: unknown) => void;
    let openHook:
      | ((
          input: { request: Record<string, unknown> },
          context?: { signal?: AbortSignal },
        ) => Promise<Record<string, unknown> | undefined>)
      | null = null;

    const fakeServer = {
      registerSettings: () => ({
        read: () =>
          new Promise((resolve) => {
            resolveRead = resolve;
          }),
      }),
      handle: () => () => undefined,
      addHook: (name: string, handler: (...args: unknown[]) => unknown) => {
        if (name === "agent.open.before") openHook = handler as typeof openHook;
        return () => {
          openHook = null;
        };
      },
    } as unknown as PluginServerContext;

    const cleanup = contribute(fakeServer);
    try {
      const ac = new AbortController();
      const pending = openHook!(
        {
          request: {
            purpose: "interactive",
            background: false,
            labels: { "folio.task_id": "tsk_abort" },
            tools: [],
            appendSystemPrompt: [],
          },
        },
        { signal: ac.signal },
      );
      ac.abort();
      resolveRead({
        status: "ready",
        values: { enableAgentTools: true, allowFolioStageAgents: true, storageDir: "" },
        revision: "1",
      });
      expect(await pending).toBeUndefined();
    } finally {
      cleanup();
    }
  });
});
