import { describe, expect, it } from "vitest";
import {
  buildCreateAttachPayload,
  eligibleAttachStages,
  isStandaloneAttachCandidate,
  resolveAttachTargetState,
  skippedStagesBefore,
  validateAttachDraft,
} from "../client/attach-logic.js";
import type { FolioStageSummary } from "../shared/contract.js";

const STAGES: FolioStageSummary[] = [
  { id: "stg_dispatch", position: 0, name: "分发", kind: "agent", isolateWorkspace: false, autoAdvance: true, allowAgentDispatch: true },
  { id: "stg_scope", position: 1, name: "立项与定稿", kind: "agent", isolateWorkspace: false, autoAdvance: true, allowAgentDispatch: false },
  { id: "stg_impl", position: 2, name: "实现与自测", kind: "agent", isolateWorkspace: true, autoAdvance: true, allowAgentDispatch: false },
  { id: "stg_review", position: 3, name: "人工审查", kind: "human", isolateWorkspace: false, autoAdvance: false, allowAgentDispatch: false },
];

describe("client attach logic", () => {
  it("filters out dispatch and non-agent stages while preserving order", () => {
    expect(eligibleAttachStages(STAGES).map((stage) => stage.id)).toEqual(["stg_scope", "stg_impl"]);
    expect(skippedStagesBefore(STAGES, "stg_scope")).toBe(1);
    expect(skippedStagesBefore(STAGES, "stg_impl")).toBe(2);
    expect(skippedStagesBefore(STAGES, "stg_missing")).toBe(0);
  });

  it("checks standalone session eligibility", () => {
    expect(isStandaloneAttachCandidate({ id: "a1", background: false, archivedAt: null, labels: {} })).toBe(true);
    expect(isStandaloneAttachCandidate({ id: "a2", background: true, archivedAt: null, labels: {} })).toBe(false);
    expect(isStandaloneAttachCandidate({ id: "a3", background: false, archivedAt: "2026-12-24T00:00:00Z", labels: {} })).toBe(false);
    expect(isStandaloneAttachCandidate({ id: "a4", background: false, archivedAt: null, labels: { "folio.task_id": "tsk_1" } })).toBe(false);
  });

  it("resolves disabled reasons, default stage, self-attach wake lock, and manual agent override", () => {
    const oldSite = resolveAttachTargetState({
      supportsAttachSession: false,
      templateId: "tpl_std",
      templateStages: STAGES,
      enabledDraft: true,
      conversationAgentId: "agt-current",
      conversationAgentEligible: true,
      selectedAgentIdDraft: "",
      manualAgentIdDraft: "",
      selectedStageIdDraft: "",
    });
    expect(oldSite.canEnable).toBe(false);
    expect(oldSite.disabledReason).toContain("升级");
    expect(oldSite.enabled).toBe(false);

    const noTemplate = resolveAttachTargetState({
      supportsAttachSession: true,
      templateId: "",
      templateStages: [],
      enabledDraft: true,
      conversationAgentId: "agt-current",
      conversationAgentEligible: true,
      selectedAgentIdDraft: "",
      manualAgentIdDraft: "",
      selectedStageIdDraft: "",
    });
    expect(noTemplate.canEnable).toBe(false);
    expect(noTemplate.disabledReason).toContain("模板");

    const selfAttached = resolveAttachTargetState({
      supportsAttachSession: true,
      templateId: "tpl_std",
      templateStages: STAGES,
      enabledDraft: true,
      conversationAgentId: "agt-current",
      conversationAgentEligible: true,
      selectedAgentIdDraft: "",
      manualAgentIdDraft: "",
      selectedStageIdDraft: "",
    });
    expect(selfAttached.enabled).toBe(true);
    expect(selfAttached.effectiveAgentId).toBe("agt-current");
    expect(selfAttached.effectiveStageId).toBe("stg_scope");
    expect(selfAttached.skippedCount).toBe(1);
    expect(selfAttached.isSelfAttach).toBe(true);

    const manualChild = resolveAttachTargetState({
      supportsAttachSession: true,
      templateId: "tpl_std",
      templateStages: STAGES,
      enabledDraft: true,
      conversationAgentId: "agt-current",
      conversationAgentEligible: true,
      selectedAgentIdDraft: "",
      manualAgentIdDraft: " agt-worktree ",
      selectedStageIdDraft: "stg_impl",
    });
    expect(manualChild.effectiveAgentId).toBe("agt-worktree");
    expect(manualChild.effectiveStageId).toBe("stg_impl");
    expect(manualChild.skippedCount).toBe(2);
    expect(manualChild.isSelfAttach).toBe(false);

    const staleCandidate = resolveAttachTargetState({
      supportsAttachSession: true,
      templateId: "tpl_std",
      templateStages: STAGES,
      enabledDraft: true,
      conversationAgentId: "agt-current",
      conversationAgentEligible: true,
      selectedAgentIdDraft: "agt-gone",
      candidateAgentIds: ["agt-current", "agt-other"],
      manualAgentIdDraft: "",
      selectedStageIdDraft: "stg_impl",
    });
    expect(staleCandidate.effectiveAgentId).toBe("agt-current");
    expect(staleCandidate.isSelfAttach).toBe(true);
  });

  it("validates attach draft and omits summary in adopt mode", () => {
    expect(
      validateAttachDraft({
        enabled: true,
        supportsAttachSession: true,
        templateId: "tpl_std",
        effectiveAgentId: "",
        effectiveStageId: "stg_impl",
        mode: "deliver",
        summary: "done",
      }).ok,
    ).toBe(false);

    expect(
      validateAttachDraft({
        enabled: true,
        supportsAttachSession: true,
        templateId: "tpl_std",
        effectiveAgentId: "agt-1",
        effectiveStageId: "stg_impl",
        mode: "deliver",
        summary: "x".repeat(20_001),
      }).ok,
    ).toBe(false);

    expect(
      buildCreateAttachPayload({
        agentId: "agt-1",
        templateStageId: "stg_impl",
        mode: "adopt",
        summary: "should be omitted",
      }),
    ).toEqual({
      agentId: "agt-1",
      templateStageId: "stg_impl",
      mode: "adopt",
    });

    expect(
      buildCreateAttachPayload({
        agentId: "agt-1",
        templateStageId: "stg_impl",
        mode: "deliver",
        summary: "  已完成开发与自测  ",
      }),
    ).toEqual({
      agentId: "agt-1",
      templateStageId: "stg_impl",
      mode: "deliver",
      summary: "已完成开发与自测",
    });
  });
});
