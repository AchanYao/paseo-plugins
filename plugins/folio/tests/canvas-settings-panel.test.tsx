// @vitest-environment happy-dom
import type { Document as HappyDocument, HTMLElement as HappyHtmlElement } from "happy-dom";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanvasState, FolioCanvasSettings } from "../shared/canvas-settings.js";
import type { CanvasStorageValidationResult } from "../client/canvas-settings-logic.js";

function testDocument(): HappyDocument {
  return (globalThis as unknown as { document: HappyDocument }).document;
}

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const ui = vi.hoisted(() => ({
  switchHandlers: new Map<string, (value: boolean) => void>(),
  inputHandlers: new Map<string, (value: string) => void>(),
}));
const validateMock = vi.hoisted(() =>
  vi.fn<(input: { candidateStorageDir: string }) => Promise<CanvasStorageValidationResult>>(),
);
const save = vi.hoisted(() =>
  vi.fn<(values: unknown, revision: string) => Promise<boolean>>(),
);

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (contract: unknown) => {
    if (contract && typeof contract === "object" && "name" in contract) {
      if ((contract as { name: string }).name === "canvas.storage.validate") return validateMock;
    }
    return vi.fn();
  },
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  SettingsSection: ({ title, info, children }: { title: string; info?: ReactNode; children?: ReactNode }) =>
    React.createElement("section", null, React.createElement("h1", null, title), React.createElement("p", null, info), children),
  SettingsCard: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
  SettingsSwitch: ({
    label,
    hint,
    value,
    disabled,
    onValueChange,
  }: {
    label: string;
    hint?: string;
    value: boolean;
    disabled?: boolean;
    onValueChange: (value: boolean) => void;
  }) => {
    ui.switchHandlers.set(label, onValueChange);
    return React.createElement(
      "button",
      {
        role: "switch",
        "aria-label": label,
        "aria-checked": String(value),
        disabled: Boolean(disabled),
        onClick: () => onValueChange(!value),
      },
      `${label}|${hint ?? ""}`,
    );
  },
  SettingsInput: ({
    label,
    hint,
    error,
    initialValue,
    placeholder,
    disabled,
    onChangeText,
  }: {
    label: string;
    hint?: string;
    error?: string;
    initialValue?: string;
    placeholder?: string;
    disabled?: boolean;
    onChangeText: (value: string) => void;
  }) => {
    ui.inputHandlers.set(label, onChangeText);
    return React.createElement(
      "div",
      { "data-label": label },
      React.createElement("label", null, label),
      React.createElement("input", {
        "aria-label": label,
        value: initialValue ?? "",
        placeholder,
        disabled: Boolean(disabled),
        readOnly: true,
      }),
      hint ? React.createElement("span", null, hint) : null,
      error ? React.createElement("span", { role: "alert" }, error) : null,
    );
  },
}));
vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
  Text: ({ children }: { children?: ReactNode }) => React.createElement("span", null, children),
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
  }) =>
    React.createElement(
      "button",
      {
        type: "button",
        "aria-label": accessibilityLabel,
        disabled: Boolean(disabled),
        onClick: onPress,
      },
      children,
    ),
}));

import { CanvasLocalSettingsSection } from "../client/canvas-settings.js";
import { setCanvasState } from "../client/canvas/storage-generation.js";

const canvas: FolioCanvasSettings = {
  enabled: true,
  enableAgentTools: false,
  allowFolioStageAgents: false,
  storageDir: "",
};
const values = {
  url: "https://folio.example",
  healthUrl: "https://health.example",
  token: "token_1",
  enableAgentTools: true,
  templateShortcuts: [
    { id: "old", toolName: "folio_page_design", templateId: "tpl_1", templateName: "页面改版", slashCommand: "design", enabled: true, autoStart: true, triggerHint: "", defaultProjectId: "" },
  ],
  canvas,
};
const theme = {
  colors: {
    surface0: "#121212",
    surface1: "#222",
    surface2: "#333",
    border: "#444",
    foreground: "#fff",
    foregroundMuted: "#ddd",
    accent: "#68c",
    accentForeground: "#111",
    statusSuccess: "#6b6",
    statusWarning: "#da4",
    statusDanger: "#d66",
  },
  fontSize: { sm: 12, base: 14 },
};
const layout = { compact: false, platform: "web" as const };

const readyState = (overrides: Partial<CanvasState> = {}): CanvasState => ({
  state: "ready",
  enabled: true,
  enableAgentTools: false,
  allowFolioStageAgents: false,
  storageDir: "",
  storageRoot: "/Volumes/Studio/Canvas",
  defaultBaseDir: "/Volumes/Studio/Canvas",
  isCustom: false,
  storageError: null,
  hostPlatform: "posix",
  storageGeneration: "gen_1",
  ...overrides,
});
const validResult: CanvasStorageValidationResult = {
  ok: true,
  normalized: "/Volumes/Studio/Canvas",
  resolvedRoot: "/Volumes/Studio/Canvas",
  error: null,
  activeBaseDir: "/Volumes/Studio/Canvas",
  isCustom: true,
  hostPlatform: "posix" as const,
};

function deferred<T>() {
  const { promise, resolve } = Promise.withResolvers<T>();
  return { promise, resolve };
}

function queryButton(container: HappyHtmlElement, label: string): HappyHtmlElement {
  const found = container.querySelector(`button[aria-label="${label}"]`) as unknown as HappyHtmlElement | null;
  if (!found) throw new Error(`未找到控件：${label}`);
  return found;
}

describe("CanvasLocalSettingsSection", () => {
  let container: HappyHtmlElement;
  let root: Root;

  beforeEach(() => {
    ui.switchHandlers.clear();
    ui.inputHandlers.clear();
    validateMock.mockReset();
    validateMock.mockResolvedValue(validResult);
    save.mockReset();
    save.mockResolvedValue(true);
    setCanvasState(readyState());
    const doc = testDocument();
    container = doc.createElement("div") as unknown as HappyHtmlElement;
    doc.body.appendChild(container as never);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    setCanvasState(null);
  });

  const render = async (overrides: Partial<Parameters<typeof CanvasLocalSettingsSection>[0]> = {}) => {
    await act(async () => {
      root.render(
        <CanvasLocalSettingsSection
          values={values}
          revision="rev_1"
          save={save}
          saveError={null}
          saving={false}
          theme={theme as never}
          layout={layout as never}
          {...overrides}
        />,
      );
    });
  };

  const setStoredPath = async (value: string) => {
    validateMock.mockResolvedValueOnce(validResult);
    await act(async () => {
      ui.inputHandlers.get("画布存储目录")?.(value);
    });
    await act(async () => {
      await Promise.resolve();
    });
  };

  it("renders the approved local-canvas settings content and dependent controls", async () => {
    await render();
    expect(container.textContent).toContain("本地画布");
    expect(container.textContent).toContain("无需连接 Folio 站点。画布和批注保存在这台主机上。");
    expect(container.textContent).toContain("启用画布|关闭后保留原稿、图片和批注。");
    expect(container.textContent).toContain("允许 Agent 使用画布工具|在交互对话中创建和修改画布。");
    expect(container.textContent).toContain("允许 Folio 阶段 Agent 使用画布工具|需先开启 Agent 画布工具。");
    const stage = queryButton(container, "允许 Folio 阶段 Agent 使用画布工具");
    expect(stage.getAttribute("disabled")).not.toBeNull();
    const saveButton = queryButton(container, "保存本地画布设置");
    const cancelButton = queryButton(container, "取消本地画布设置");
    expect(saveButton.getAttribute("disabled")).not.toBeNull();
    expect(cancelButton.getAttribute("disabled")).not.toBeNull();
    expect(validateMock).not.toHaveBeenCalled();

    await act(async () => {
      ui.switchHandlers.get("允许 Agent 使用画布工具")?.(true);
    });
    await render({
      values: { ...values, canvas: { ...canvas, enableAgentTools: true } },
    });
    expect(container.textContent).toContain("允许 Folio 阶段 Agent 使用画布工具|仅限交互式阶段会话。");
  });

  it("discards stale host path checks on candidate, cancel, and revision changes, and shows the in-use root", async () => {
    await render();
    const first = deferred<typeof validResult>();
    const second = deferred<typeof validResult>();
    validateMock.mockImplementationOnce(() => first.promise);
    validateMock.mockImplementationOnce(() => second.promise);

    await act(async () => {
      ui.inputHandlers.get("画布存储目录")?.("Studio/Canvas");
    });
    await act(async () => {
      ui.inputHandlers.get("画布存储目录")?.("Studio/Other");
    });
    await act(async () => {
      first.resolve({ ...validResult, ok: false, error: "stale error", normalized: "", resolvedRoot: null });
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain("stale error");
    await act(async () => {
      second.resolve({
        ...validResult,
        ok: false,
        error: "请输入以 / 开头的本机绝对路径。",
        normalized: "",
        resolvedRoot: null,
        activeBaseDir: "/Volumes/Studio/Canvas",
      });
      await Promise.resolve();
    });
    await act(async () => {});
    expect(container.textContent).toContain("请输入以 / 开头的本机绝对路径。");
    expect(container.textContent).toContain("仍在使用：/Volumes/Studio/Canvas");

    // Cancel invalidates an in-flight check and restores the saved draft.
    const cancelled = deferred<typeof validResult>();
    validateMock.mockImplementationOnce(() => cancelled.promise);
    await act(async () => {
      ui.inputHandlers.get("画布存储目录")?.("Studio/Cancelled");
    });
    await act(async () => {
      queryButton(container, "取消本地画布设置").click();
    });
    await act(async () => {
      cancelled.resolve({ ...validResult, ok: false, error: "late error", normalized: "", resolvedRoot: null });
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain("late error");
    expect(save).not.toHaveBeenCalled();

    // Baseline revision changes without a canvas edit also invalidates old results.
    const revisionPending = deferred<typeof validResult>();
    validateMock.mockImplementationOnce(() => revisionPending.promise);
    await act(async () => {
      ui.inputHandlers.get("画布存储目录")?.("Studio/Revision");
    });
    await render({ revision: "rev_2" });
    await act(async () => {
      revisionPending.resolve({ ...validResult, ok: false, error: "old revision error", normalized: "", resolvedRoot: null });
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain("old revision error");
  });

  it("saves the full JSON payload with normalized canvas fields, blocks invalid directories, and wires saveError", async () => {
    await render();
    await setStoredPath("/Volumes/Studio/Canvas/");
    await act(async () => {
      ui.switchHandlers.get("启用画布")?.(false);
    });
    await act(async () => {
      ui.switchHandlers.get("启用画布")?.(true);
    });
    validateMock.mockResolvedValueOnce(validResult);
    await act(async () => {
      queryButton(container, "保存本地画布设置").click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(save).toHaveBeenCalledTimes(1);
    const [payload, revision] = save.mock.calls[0] as [Record<string, unknown>, string];
    expect(revision).toBe("rev_1");
    expect(payload).toMatchObject({
      url: "https://folio.example",
      healthUrl: "https://health.example",
      token: "token_1",
      enableAgentTools: true,
      templateShortcuts: values.templateShortcuts,
      canvas: {
        enabled: true,
        enableAgentTools: false,
        allowFolioStageAgents: false,
        storageDir: "/Volumes/Studio/Canvas",
      },
    });
    const savedValues = {
      ...values,
      canvas: {
        enabled: true,
        enableAgentTools: false,
        allowFolioStageAgents: false,
        storageDir: "/Volumes/Studio/Canvas",
      },
    };
    await render({ values: savedValues });
    expect(container.textContent).toContain("已保存到本机");

    // Invalid directory: no save, error next to field with still-used root.
    save.mockClear();
    validateMock.mockResolvedValue({
      ...validResult,
      ok: false,
      error: "存储目录不能包含 `..` 路径穿越段。",
      normalized: "",
      resolvedRoot: null,
      activeBaseDir: "/Volumes/Studio/Canvas",
    });
    await act(async () => {
      ui.inputHandlers.get("画布存储目录")?.("/Volumes/../bad");
    });
    await act(async () => {
      queryButton(container, "保存本地画布设置").click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(save).not.toHaveBeenCalled();
    expect(container.textContent).toContain("存储目录不能包含 `..` 路径穿越段。");
    expect(container.textContent).toContain("仍在使用：/Volumes/Studio/Canvas");

    await render({ values: savedValues, saveError: "Invalid input" });
    expect(container.textContent).toContain("保存失败：Invalid input");
  });
});
