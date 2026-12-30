import { describe, expect, it, vi } from "vitest";
import { resolveCreateSelection } from "../client/create-logic.js";
import { buildSiteSaveValues } from "../shared/site-change.js";
import {
  applyPageDesignPreset,
  createEmptyShortcutDraft,
  createSlashCommandSync,
  removeShortcut,
  toggleShortcutEnabled,
  upsertShortcut,
  type SlashCommandContribution,
} from "../client/template-shortcuts-logic.js";
import { folioCreatePanelParamsSchema, folioCreateTaskRpc, folioSettings } from "../shared/contract.js";
import { DEFAULT_FOLIO_CANVAS_SETTINGS } from "../shared/canvas-settings.js";
import {
  buildShortcutsSystemPrompt,
  buildSlashCommandSnapshots,
  filterValidToolShortcuts,
  FOLIO_MAX_SYSTEM_PROMPT_LENGTH,
  FOLIO_MAX_TEMPLATE_SHORTCUTS,
  PAGE_DESIGN_PRESET,
  resolvePageDesignPreset,
  type FolioTemplateShortcut,
  validateSingleTemplateShortcut,
  validateSlashCommand,
  validateTemplateShortcuts,
  validateToolName,
} from "../shared/template-shortcuts.js";

function shortcut(overrides: Partial<FolioTemplateShortcut> = {}): FolioTemplateShortcut {
  return {
    id: "sc_1",
    enabled: true,
    toolName: "folio_page_design",
    templateId: "tpl_design",
    templateName: "页面高上限设计流程",
    triggerHint: "新建独立页面时调用",
    slashCommand: "design-page",
    defaultProjectId: "prj_1",
    autoStart: true,
    ...overrides,
  };
}

describe("template shortcut schema and backward compatibility", () => {
  it("loads migrated version 1 settings without templateShortcuts", () => {
    const parsed = folioSettings.schema.parse({
      url: "https://folio.example",
      healthUrl: "",
      token: "saved",
      canvas: DEFAULT_FOLIO_CANVAS_SETTINGS,
    });
    expect(parsed.enableAgentTools).toBe(true);
    expect(parsed.templateShortcuts).toEqual([]);
    expect(folioSettings.version).toBe(1);
  });

  it("accepts empty params on create-task workspace panel so parameterless launcher stays visible", () => {
    expect(folioCreatePanelParamsSchema.parse({})).toEqual({});
    expect(folioCreatePanelParamsSchema.parse({ templateId: "tpl_1", projectId: "prj_1" })).toEqual({
      templateId: "tpl_1",
      projectId: "prj_1",
    });
  });

  it("preserves templateShortcuts and enableAgentTools when SiteForm saves site fields", () => {
    const existing = [shortcut()];
    const payload = buildSiteSaveValues({
      url: "https://new-folio.example",
      healthUrl: "",
      token: "tok",
      previous: { enableAgentTools: false, templateShortcuts: existing },
    });
    expect(payload).toEqual({
      url: "https://new-folio.example",
      healthUrl: "",
      token: "tok",
      enableAgentTools: false,
      templateShortcuts: existing,
    });
    expect(payload.templateShortcuts).not.toBe(existing);
  });
});

describe("tool name and slash command validation", () => {
  it("validates tool names against format, length, and reserved names", () => {
    expect(validateToolName("folio_page_design")).toEqual({ ok: true, value: "folio_page_design" });
    expect(validateToolName("")).toMatchObject({ ok: false });
    expect(validateToolName("PageDesign")).toMatchObject({ ok: false });
    expect(validateToolName("folio-design")).toMatchObject({ ok: false });
    expect(validateToolName("1_design")).toMatchObject({ ok: false });
    expect(validateToolName(`a${"b".repeat(64)}`)).toMatchObject({ ok: false });
    expect(validateToolName("folio_list_projects")).toMatchObject({ ok: false });
    expect(validateToolName("folio_create_task")).toMatchObject({ ok: false });
  });

  it("validates optional slash commands against format, length, leading slash, and reserved /folio", () => {
    expect(validateSlashCommand("")).toEqual({ ok: true, value: "" });
    expect(validateSlashCommand("design-page")).toEqual({ ok: true, value: "design-page" });
    expect(validateSlashCommand("design_2")).toEqual({ ok: true, value: "design_2" });
    expect(validateSlashCommand("/design-page")).toMatchObject({ ok: false });
    expect(validateSlashCommand("Design")).toMatchObject({ ok: false });
    expect(validateSlashCommand("folio")).toMatchObject({ ok: false });
    expect(validateSlashCommand(`a${"b".repeat(32)}`)).toMatchObject({ ok: false });
  });

  it("detects duplicate ids, tool names, and slash commands across entries including disabled ones", () => {
    const a = shortcut({ id: "a", toolName: "folio_a", slashCommand: "cmd-a", enabled: false });
    const dupTool = shortcut({ id: "b", toolName: "folio_a", slashCommand: "cmd-b" });
    const dupSlash = shortcut({ id: "b", toolName: "folio_b", slashCommand: "cmd-a" });
    const dupId = shortcut({ id: "a", toolName: "folio_b", slashCommand: "cmd-b" });

    expect(validateTemplateShortcuts([a, dupTool]).ok).toBe(false);
    expect(validateTemplateShortcuts([a, dupSlash]).ok).toBe(false);
    expect(validateTemplateShortcuts([a, dupId]).ok).toBe(false);
    expect(validateSingleTemplateShortcut(dupTool, [a])).toContain("重复");
    expect(validateSingleTemplateShortcut(dupSlash, [a])).toContain("重复");

    const tooMany = Array.from({ length: FOLIO_MAX_TEMPLATE_SHORTCUTS + 1 }, (_, i) =>
      shortcut({ id: `sc_${i}`, toolName: `folio_t_${i}`, slashCommand: `cmd-${i}` }),
    );
    expect(validateTemplateShortcuts(tooMany).ok).toBe(false);
  });

  it("filters malformed, disabled, and colliding shortcuts safely without throwing", () => {
    const entries = [
      shortcut({ id: "1", toolName: "folio_create_task", slashCommand: "folio" }), // both reserved
      shortcut({ id: "2", toolName: "BAD", slashCommand: "good-cmd" }), // bad tool, valid slash
      shortcut({ id: "3", toolName: "folio_ok", slashCommand: "good-cmd" }), // valid tool, duplicate slash
      shortcut({ id: "4", toolName: "folio_ok", slashCommand: "other-cmd" }), // duplicate tool, valid slash
      shortcut({ id: "5", enabled: false, toolName: "folio_off", slashCommand: "off-cmd" }), // disabled
      shortcut({ id: "6", toolName: "folio_no_tpl", templateId: "" }), // missing template
    ];
    expect(filterValidToolShortcuts(entries).map((e) => e.toolName)).toEqual(["folio_ok"]);
    expect(buildSlashCommandSnapshots(entries).map((e) => e.slashCommand)).toEqual([
      "good-cmd",
      "other-cmd",
    ]);
  });
});

describe("system prompt and presets", () => {
  it("caps generated system prompt length and skips empty list", () => {
    expect(buildShortcutsSystemPrompt([])).toBeNull();
    const many = Array.from({ length: 15 }, (_, i) =>
      shortcut({
        id: `sc_${i}`,
        toolName: `folio_flow_${i}`,
        templateName: `测试流程模板编号${i}`,
        triggerHint: "触发提示".repeat(45),
      }),
    );
    const prompt = buildShortcutsSystemPrompt(many);
    expect(prompt).not.toBeNull();
    expect(prompt!.length).toBeLessThanOrEqual(FOLIO_MAX_SYSTEM_PROMPT_LENGTH);
    expect(prompt).toContain("folio_flow_0");
  });

  it("matches the page design preset from site templates or falls back safely", () => {
    expect(resolvePageDesignPreset([{ id: "tpl_real", name: PAGE_DESIGN_PRESET.templateName }])).toEqual({
      templateId: "tpl_real",
      templateName: PAGE_DESIGN_PRESET.templateName,
      matchedFromSite: true,
    });
    expect(resolvePageDesignPreset([{ id: PAGE_DESIGN_PRESET.fallbackTemplateId, name: "改名后的设计流程" }])).toEqual({
      templateId: PAGE_DESIGN_PRESET.fallbackTemplateId,
      templateName: "改名后的设计流程",
      matchedFromSite: true,
    });
    expect(resolvePageDesignPreset([])).toEqual({
      templateId: PAGE_DESIGN_PRESET.fallbackTemplateId,
      templateName: PAGE_DESIGN_PRESET.templateName,
      matchedFromSite: false,
    });
  });

  it("supports preset insertion, empty draft, upsert, toggle, and remove helpers", () => {
    const added = applyPageDesignPreset([], [{ id: "tpl_live", name: "页面高上限设计流程" }]);
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    expect(added.added.toolName).toBe("folio_page_design");
    expect(added.added.templateId).toBe("tpl_live");
    expect(added.added.slashCommand).toBe("design-page");

    const dup = applyPageDesignPreset(added.next, []);
    expect(dup.ok).toBe(false);

    const toggled = toggleShortcutEnabled(added.next, added.added.id, false);
    expect(toggled[0]?.enabled).toBe(false);

    const empty = createEmptyShortcutDraft(toggled, [{ id: "tpl_1", name: "模板一" }]);
    expect(empty.templateId).toBe("tpl_1");
    const upserted = upsertShortcut(toggled, { ...empty, toolName: "folio_custom" });
    expect(upserted).toHaveLength(2);
    expect(removeShortcut(upserted, added.added.id)).toHaveLength(1);
  });
});

describe("create panel selection resolution", () => {
  const projects = [
    { id: "prj_1", name: "P1", summary: "", isDefault: true, defaultTemplateId: "tpl_default", defaultCwd: "/a" },
    { id: "prj_2", name: "P2", summary: "", isDefault: false, defaultTemplateId: null, defaultCwd: "/b" },
  ];
  const templates = [
    { id: "tpl_default", name: "默认" },
    { id: "tpl_design", name: "设计" },
  ];

  it("preselects valid template and flags missing preselected template without falling back silently", () => {
    expect(
      resolveCreateSelection({
        projects,
        templates,
        workspacePath: "/a",
        projectIdDraft: "prj_2",
        templateChoiceDraft: "tpl_design",
      }),
    ).toEqual({
      selectedProjectId: "prj_2",
      defaultTemplateId: "",
      selectedTemplateId: "tpl_design",
      missingPreselectedTemplateId: "",
    });

    expect(
      resolveCreateSelection({
        projects,
        templates,
        workspacePath: "/a",
        projectIdDraft: "",
        templateChoiceDraft: "tpl_missing",
      }),
    ).toEqual({
      selectedProjectId: "prj_1",
      defaultTemplateId: "tpl_default",
      selectedTemplateId: "",
      missingPreselectedTemplateId: "tpl_missing",
    });

    expect(
      resolveCreateSelection({
        projects,
        templates,
        workspacePath: "/a",
        projectIdDraft: "",
        templateChoiceDraft: null,
      }).selectedTemplateId,
    ).toBe("tpl_default");
  });
});

describe("dynamic slash command sync", () => {
  it("registers, deduplicates, updates, disposes, and executes both empty and titled invocations", async () => {
    const registered = new Map<string, { command: SlashCommandContribution; cleanup: ReturnType<typeof vi.fn> }>();
    const sync = createSlashCommandSync({
      addSlashCommand: (command) => {
        const cleanup = vi.fn();
        registered.set(command.name, { command, cleanup });
        return () => {
          cleanup();
          if (registered.get(command.name)?.command === command) {
            registered.delete(command.name);
          }
        };
      },
    });

    const snap = buildSlashCommandSnapshots([shortcut({ slashCommand: "design-page", defaultProjectId: "prj_9" })]);
    sync.apply(snap);
    expect(sync.activeCommands()).toEqual(["design-page"]);

    // Applying identical snapshot should not churn cleanups
    const firstCleanup = registered.get("design-page")!.cleanup;
    sync.apply(snap);
    expect(firstCleanup).not.toHaveBeenCalled();

    // Empty args opens create-task panel with preselected params
    const open = vi.fn();
    const rpc = vi.fn().mockResolvedValue({
      site: { url: "https://folio.example" },
      result: { state: "created", task: { id: "tsk_1" }, started: true, startError: "", autoStart: true, timelineWarning: "" },
    });
    const command = registered.get("design-page")!.command;
    await command.onSubmit({
      args: "   ",
      agent: { id: "agt_1", hostId: "h_1", title: "讨论" } as never,
      workspace: { id: "wks_1", directory: "/repo", name: "repo", branch: "main" } as never,
      workspaceLayout: { open } as never,
      rpc: rpc as never,
    } as never);
    expect(open).toHaveBeenCalledWith(
      { panelId: "create-task", params: { templateId: "tpl_design", projectId: "prj_9" } },
      { placement: { type: "beside" } },
    );
    expect(rpc).not.toHaveBeenCalled();

    // Titled args calls folioCreateTaskRpc with fixed templateId and verifyTemplateExists
    await command.onSubmit({
      args: "  新版首页改版  ",
      agent: { id: "agt_1", hostId: "h_1", title: "讨论" } as never,
      workspace: { id: "wks_1", directory: "/repo", name: "repo", branch: "main" } as never,
      workspaceLayout: { open } as never,
      rpc: rpc as never,
    } as never);
    expect(rpc).toHaveBeenCalledWith(
      folioCreateTaskRpc,
      expect.objectContaining({
        title: "新版首页改版",
        templateId: "tpl_design",
        projectId: "prj_9",
        autoStart: true,
        verifyTemplateExists: true,
        shortcutLabel: "/design-page",
        agentId: "agt_1",
        workspacePath: "/repo",
      }),
    );

    // Failed RPC throws clear Chinese error message
    const failRpc = vi.fn().mockResolvedValue({
      site: { url: "https://folio.example" },
      result: { state: "invalid_input", message: "流程模板不存在" },
    });
    await expect(
      command.onSubmit({
        args: "测试失败",
        agent: { id: "agt_1" } as never,
        workspace: { id: "wks_1", directory: "/repo" } as never,
        workspaceLayout: { open } as never,
        rpc: failRpc as never,
      } as never),
    ).rejects.toThrow("流程模板不存在");

    // Replacing snapshot unregisters old command and registers new command
    sync.apply(buildSlashCommandSnapshots([shortcut({ id: "2", toolName: "folio_b", slashCommand: "review-ui" })]));
    expect(firstCleanup).toHaveBeenCalledTimes(1);
    expect(sync.activeCommands()).toEqual(["review-ui"]);

    // Disposing clears remaining commands
    sync.dispose();
    expect(sync.activeCommands()).toEqual([]);
    expect(registered.size).toBe(0);
  });
});
