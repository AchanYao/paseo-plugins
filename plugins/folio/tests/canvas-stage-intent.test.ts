import { describe, expect, it } from "vitest";
import { canvasExportFolioAttachmentRpc } from "../shared/canvas/contract.js";

describe("stage Canvas upload consent", () => {
  const card = { workspaceId: "wks_team", cardId: "crd_design", version: 2, storageGeneration: "fixture:1" };

  it("does not let a request without its seen round follow a rebound bearer", () => {
    expect(canvasExportFolioAttachmentRpc.input.safeParse(card).success).toBe(false);
    expect(canvasExportFolioAttachmentRpc.input.parse({ ...card, expectedRunId: "run_original" })).toMatchObject({
      version: 2,
      expectedRunId: "run_original",
    });
  });

  it("does not let an explicit round upload whichever version is now latest", () => {
    const { version: _version, ...rest } = card;
    expect(canvasExportFolioAttachmentRpc.input.safeParse({ ...rest, expectedRunId: "run_original" }).success).toBe(false);
  });
});
