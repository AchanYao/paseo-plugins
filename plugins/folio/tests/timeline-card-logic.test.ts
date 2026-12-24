import { describe, expect, it } from "vitest";
import {
  approvalEffectLabel,
  buildImageDataUri,
  canFetchAttachmentBytes,
  cardChromeForData,
  cardHeaderSubtitle,
  classifyAttachmentError,
  commentKindLabel,
  detectClientRasterMime,
  formatBytes,
  isRasterCandidateMime,
  mergeHydratedData,
  resolveSessionGuard,
  shouldCollapseBody,
  shouldTriggerHydrate,
  thumbnailGridLayout,
  uint8ArrayToBase64,
} from "../client/timeline-card-logic.js";
import type { FolioToolCardData } from "../shared/timeline-cards.js";

function makeCard(overrides: Partial<FolioToolCardData> = {}): FolioToolCardData {
  return {
    action: "add_comment",
    status: "completed",
    toolName: "add_comment",
    callId: "c1",
    taskId: "tsk_123",
    entityId: "cmt_123",
    stageRunId: "",
    commentKind: "decision",
    commentStatus: "",
    scopeLabel: "本阶段",
    title: "",
    body: "短正文",
    summary: "",
    nextAction: "",
    fromStage: "",
    toStage: "",
    briefKind: "",
    briefApprovalEffect: "",
    briefBottomLine: "",
    briefSections: [],
    briefDecisions: [],
    evidenceKind: "",
    evidenceStatus: "",
    command: "",
    commitSha: "",
    exitCode: null,
    attachmentIds: [],
    attachmentsMeta: [],
    errorText: "",
    rawPreview: "{}",
    truncated: false,
    isShellUpload: false,
    ...overrides,
  };
}

describe("timeline card microcopy and chrome", () => {
  it("translates internal enums into natural Chinese", () => {
    expect(commentKindLabel("decision")).toBe("决策定稿");
    expect(commentKindLabel("change_request")).toBe("修改意见");
    expect(commentKindLabel("handoff")).toBe("交接说明");
    expect(approvalEffectLabel("complete_stage")).toBe("审批通过后推进阶段");
    expect(approvalEffectLabel("continue_stage")).toBe("审批后留在当前阶段");
  });

  it("enables left 3px semantic bar only for deliver_stage, submit_review_brief, and reject_stage", () => {
    expect(cardChromeForData(makeCard({ action: "add_comment" })).leftBarTone).toBeNull();
    expect(cardChromeForData(makeCard({ action: "add_evidence" })).leftBarTone).toBeNull();
    expect(cardChromeForData(makeCard({ action: "shell_upload", isShellUpload: true })).leftBarTone).toBeNull();
    expect(cardChromeForData(makeCard({ action: "deliver_stage" })).leftBarTone).toBe("success");
    expect(cardChromeForData(makeCard({ action: "submit_review_brief" })).leftBarTone).toBe("accent");
    expect(cardChromeForData(makeCard({ action: "reject_stage" })).leftBarTone).toBe("danger");
  });

  it("builds concise single-line header subtitles", () => {
    expect(cardHeaderSubtitle(makeCard({ attachmentIds: ["att_1", "att_2"] }))).toBe("决策定稿 · cmt_123 · 本阶段 · 2 个附件");
    expect(
      cardHeaderSubtitle(
        makeCard({
          action: "submit_review_brief",
          briefKind: "plan",
          briefApprovalEffect: "complete_stage",
        }),
      ),
    ).toBe("方案评审 · 审批通过后推进阶段");
  });
});

describe("Layer 2 session guard and lazy hydration", () => {
  it("forces shell uploads into zero-RPC fallback in ordinary non-Folio sessions", () => {
    const shellCard = makeCard({ action: "shell_upload", isShellUpload: true, taskId: "tsk_Target", attachmentIds: ["att_1"] });
    const ordinary = resolveSessionGuard({ data: shellCard, agentTaskId: "" });
    expect(ordinary.showShellFallbackOnly).toBe(true);
    expect(ordinary.effectiveTaskId).toBe("");
    expect(shouldTriggerHydrate({ data: shellCard, ...ordinary }).needed).toBe(false);

    const folioSession = resolveSessionGuard({ data: shellCard, agentTaskId: "tsk_Target" });
    expect(folioSession.showShellFallbackOnly).toBe(false);
    expect(folioSession.effectiveTaskId).toBe("tsk_Target");
    expect(shouldTriggerHydrate({ data: shellCard, ...folioSession })).toEqual({ needed: true, needContent: false });
  });

  it("prefers explicit data.taskId over parent session agentTaskId for cross-task MCP and shell upload cards [B2]", () => {
    const childMcp = makeCard({ action: "add_comment", taskId: "tsk_Child", entityId: "cmt_1" });
    const mcpGuard = resolveSessionGuard({ data: childMcp, agentTaskId: "tsk_Parent" });
    expect(mcpGuard.showShellFallbackOnly).toBe(false);
    expect(mcpGuard.effectiveTaskId).toBe("tsk_Child");

    const childShell = makeCard({ action: "shell_upload", isShellUpload: true, taskId: "tsk_Child", attachmentIds: ["att_1"] });
    const shellGuard = resolveSessionGuard({ data: childShell, agentTaskId: "tsk_Parent" });
    expect(shellGuard.showShellFallbackOnly).toBe(false);
    expect(shellGuard.effectiveTaskId).toBe("tsk_Child");

    const noExplicit = makeCard({ action: "add_comment", taskId: "" });
    expect(resolveSessionGuard({ data: noExplicit, agentTaskId: "tsk_Parent" }).effectiveTaskId).toBe("tsk_Parent");
  });

  it("allows archived MCP cards to fall back to parsed data.taskId when useAgent returns null", () => {
    const card = makeCard({ truncated: true, taskId: "tsk_archived" });
    const guard = resolveSessionGuard({ data: card, agentTaskId: "" });
    expect(guard.showShellFallbackOnly).toBe(false);
    expect(guard.effectiveTaskId).toBe("tsk_archived");
    expect(shouldTriggerHydrate({ data: card, ...guard })).toEqual({ needed: true, needContent: true });
  });

  it("fires zero extra content RPCs for complete cards with known attachment metadata", () => {
    const card = makeCard({
      truncated: false,
      attachmentIds: ["att_1"],
      attachmentsMeta: [{ id: "att_1", filename: "a.png", mimeType: "image/png", sizeBytes: 1234 }],
    });
    const guard = resolveSessionGuard({ data: card, agentTaskId: "tsk_123" });
    expect(shouldTriggerHydrate({ data: card, ...guard })).toEqual({ needed: false, needContent: false });
  });
});

describe("layout, folding, raster checks, and base64 helpers", () => {
  it("folds bodies longer than 360 chars or 8 lines", () => {
    expect(shouldCollapseBody("短文")).toBe(false);
    expect(shouldCollapseBody("a".repeat(360))).toBe(false);
    expect(shouldCollapseBody("a".repeat(361))).toBe(true);
    expect(shouldCollapseBody("1\n2\n3\n4\n5\n6\n7\n8")).toBe(false);
    expect(shouldCollapseBody("1\n2\n3\n4\n5\n6\n7\n8\n9")).toBe(true);
  });

  it("computes responsive thumbnail grids with +N overflow beyond 4 images", () => {
    expect(thumbnailGridLayout(1, false)).toEqual({ columns: 1, visibleCount: 1, overflowCount: 0 });
    expect(thumbnailGridLayout(3, false)).toEqual({ columns: 3, visibleCount: 3, overflowCount: 0 });
    expect(thumbnailGridLayout(3, true)).toEqual({ columns: 2, visibleCount: 3, overflowCount: 0 });
    expect(thumbnailGridLayout(6, false)).toEqual({ columns: 2, visibleCount: 4, overflowCount: 3 });
  });

  it("filters known non-raster MIME types and extensions and gates unknown bytes while hydrate is pending [B1][I5]", () => {
    expect(isRasterCandidateMime({ mimeType: "image/png", filename: "a.png" })).toBe(true);
    expect(isRasterCandidateMime({ mimeType: "image/svg+xml", filename: "a.svg" })).toBe(false);
    expect(isRasterCandidateMime({ mimeType: "", filename: "report.pdf" })).toBe(false);
    expect(isRasterCandidateMime({ mimeType: "", filename: "icon.svg" })).toBe(false);
    expect(isRasterCandidateMime({ mimeType: "", filename: "setup.exe" })).toBe(false);
    expect(isRasterCandidateMime({ mimeType: "", filename: "slides.pptx" })).toBe(false);
    expect(isRasterCandidateMime({ mimeType: "", filename: "archive.7z" })).toBe(false);
    expect(isRasterCandidateMime({ mimeType: "", filename: "att_unknown" })).toBe(true);

    // [B1]: do NOT fetch unknown-MIME attachment bytes while metadata hydration is still pending.
    expect(
      canFetchAttachmentBytes({
        meta: { mimeType: "", filename: "att_pdf1" },
        hasConfirmedMeta: false,
        hydratePending: true,
      }),
    ).toBe(false);
    // Confirmed raster image may fetch immediately.
    expect(
      canFetchAttachmentBytes({
        meta: { mimeType: "image/png", filename: "shot.png" },
        hasConfirmedMeta: true,
        hydratePending: true,
      }),
    ).toBe(true);
    // Confirmed non-raster PDF never fetches bytes.
    expect(
      canFetchAttachmentBytes({
        meta: { mimeType: "application/pdf", filename: "doc.pdf" },
        hasConfirmedMeta: true,
        hydratePending: false,
      }),
    ).toBe(false);
    // Evidence skipped status maps cleanly [I5].
    expect(cardChromeForData(makeCard({ action: "add_evidence", evidenceStatus: "skipped" })).statusLabel).toBe("已跳过");
    expect(cardChromeForData(makeCard({ action: "add_evidence", evidenceStatus: "skipped" })).statusTone).toBe("muted");
  });

  it("classifies proxy error prefixes cleanly", () => {
    expect(classifyAttachmentError(new Error("[TOO_LARGE] 超过 8 MiB")).kind).toBe("too_large");
    expect(classifyAttachmentError(new Error("[NOT_RASTER] SVG")).kind).toBe("not_raster");
    expect(classifyAttachmentError(new Error("[TIMEOUT] 15s")).kind).toBe("timeout");
    expect(classifyAttachmentError(new Error("[UNAUTHORIZED] 401")).kind).toBe("unauthorized");
    expect(classifyAttachmentError(new Error("[OFFLINE] down")).kind).toBe("offline");
  });

  it("encodes base64 without Buffer and builds safe data URIs", () => {
    const sample = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(uint8ArrayToBase64(sample)).toBe(Buffer.from(sample).toString("base64"));
    expect(detectClientRasterMime(sample)).toBe("image/png");
    expect(buildImageDataUri(sample)?.startsWith("data:image/png;base64,")).toBe(true);
    expect(buildImageDataUri(new TextEncoder().encode("<svg></svg>"))).toBeNull();
    // MP4 ftyp box must NOT be classified as AVIF [I1].
    const mp4Ftyp = Uint8Array.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
      0x69, 0x73, 0x6f, 0x6d, // "isom"
      0x00, 0x00, 0x02, 0x00,
      0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
    ]);
    expect(detectClientRasterMime(mp4Ftyp)).toBeNull();
    // Real AVIF ftyp box IS recognized [I1].
    const avifFtyp = Uint8Array.from([
      0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70,
      0x61, 0x76, 0x69, 0x66, // "avif"
      0x00, 0x00, 0x00, 0x00,
      0x6d, 0x69, 0x66, 0x31, 0x61, 0x76, 0x69, 0x66,
      0x00, 0x00, 0x00, 0x08, 0x6d, 0x64, 0x61, 0x74,
    ]);
    expect(detectClientRasterMime(avifFtyp)).toBe("image/avif");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2 KB");
    expect(formatBytes(11.4 * 1024 * 1024)).toBe("11.4 MB");
  });

  it("merges hydrated fields without losing existing metadata", () => {
    const base = makeCard({ truncated: true, summary: "摘要", attachmentIds: ["att_1"] });
    const merged = mergeHydratedData(base, {
      folioUrl: "https://folio.example",
      body: "完整正文",
      attachments: [{ id: "att_1", filename: "shot.png", mimeType: "image/png", sizeBytes: 4200 }],
    });
    expect(merged.truncated).toBe(false);
    expect(merged.body).toBe("完整正文");
    expect(merged.summary).toBe("摘要");
    expect(merged.attachmentsMeta[0]?.filename).toBe("shot.png");
  });
});
