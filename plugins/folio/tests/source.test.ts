import { describe, expect, it } from "vitest";
import {
  composeTaskDescription,
  FOLIO_DESCRIPTION_MAX_LENGTH,
  formatTaskSource,
  sourceFromCreateInput,
  type FolioTaskSource,
} from "../shared/source.js";

const FULL: FolioTaskSource = {
  agentId: "agent-1",
  agentTitle: "聊天",
  hostId: "host-1",
  hostLabel: "Mac",
  workspaceId: "wks-1",
  workspaceName: "paseo-plugins",
  workspaceBranch: "main",
  workspaceDirectory: "/work/repo",
};

const FULL_BLOCK = [
  "Paseo 来源会话",
  "AgentId：agent-1",
  "会话标题：聊天",
  "主机：Mac（host-1）",
  "工作区：paseo-plugins（wks-1）",
  "分支：main",
  "工作区目录：/work/repo",
].join("\n");

describe("task source formatting", () => {
  it("formats every source field as a single block", () => {
    expect(formatTaskSource(FULL)).toBe(FULL_BLOCK);
  });

  it("keeps workspace and host when there is no active conversation", () => {
    const source = sourceFromCreateInput({
      title: "标题",
      workspacePath: "C:\\work\\repo",
      hostId: "host-2",
      hostLabel: "Windows",
      workspaceId: "wks-2",
      workspaceName: "repo",
    });
    expect(formatTaskSource(source)).toBe(
      [
        "Paseo 来源会话",
        "主机：Windows（host-2）",
        "工作区：repo（wks-2）",
        "工作区目录：C:\\work\\repo",
      ].join("\n"),
    );
  });

  it("skips empty fields and keeps each value on one sanitized line", () => {
    const block = formatTaskSource({
      agentId: "  agent-2  ",
      agentTitle: " 第一行\n第二行 ",
      hostId: "host-3",
      workspaceDirectory: "   ",
    });
    expect(block).toBe(["Paseo 来源会话", "AgentId：agent-2", "会话标题：第一行 第二行", "主机：host-3"].join("\n"));
    expect(formatTaskSource({ agentTitle: "  ", workspaceBranch: "" })).toBe("");
    expect(formatTaskSource({ agentId: "x".repeat(300) })).toContain(`AgentId：${"x".repeat(199)}…`);
    expect(formatTaskSource({ workspaceDirectory: "d".repeat(1200) })).toContain(`工作区目录：${"d".repeat(999)}…`);
  });
});

describe("task description composition", () => {
  it("appends the source block after a user description and keeps the title separate", () => {
    expect(composeTaskDescription(" 用户说明 ", FULL)).toBe(`用户说明\n\n${FULL_BLOCK}`);
    expect(composeTaskDescription("", FULL)).toBe(FULL_BLOCK);
    expect(composeTaskDescription(" 用户说明 ", {})).toBe("用户说明");
  });

  it("does not append the same source twice", () => {
    const once = composeTaskDescription("用户说明", FULL);
    expect(composeTaskDescription(once, FULL)).toBe(once);
    const changed = formatTaskSource({ ...FULL, workspaceName: "renamed", workspaceBranch: "dev" });
    expect(composeTaskDescription(`用户说明\n\n${changed}`, FULL)).toBe(`用户说明\n\n${changed}`);
  });

  it("keeps the combined description within the Folio field limit", () => {
    const description = "x".repeat(25_000);
    const combined = composeTaskDescription(description, FULL);
    expect(combined.length).toBeLessThanOrEqual(FOLIO_DESCRIPTION_MAX_LENGTH);
    expect(combined).toContain(`…\n\n${FULL_BLOCK}`);
    expect(combined.endsWith(FULL_BLOCK)).toBe(true);

    const exact = "y".repeat(FOLIO_DESCRIPTION_MAX_LENGTH - FULL_BLOCK.length - 2);
    expect(composeTaskDescription(exact, FULL)).toBe(`${exact}\n\n${FULL_BLOCK}`);
    expect(composeTaskDescription("z".repeat(30_000), {})).toHaveLength(FOLIO_DESCRIPTION_MAX_LENGTH);
  });
});

