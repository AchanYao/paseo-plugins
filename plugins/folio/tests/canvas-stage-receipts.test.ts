import { expect, it } from "vitest";
import { createStageReceiptStore } from "../client/canvas/stage-receipts.js";

it("retains the old version and exact item receipt without locking a different image or version", () => {
  const store = createStageReceiptStore();
  const sameCard = "this-task/card";
  const v2 = "this-task/card/run-v2";
  const v3 = "this-task/card/run-v3";
  const late = store.begin(sameCard, v2, "html")!;
  expect(store.pending(sameCard)).toBe(true);
  late({ state: "unknown", taskId: "tsk_one", taskUrl: "https://folio.test/tasks/tsk_one", message: "await verification" });
  expect(store.pending(sameCard)).toBe(false);
  expect(store.byVersion(v3)).toEqual([]);
  expect(store.byVersion(v2)).toMatchObject([{ item: "html", receipt: { state: "unknown" } }]);
  expect(store.begin(sameCard, v2, "html")).toBeNull();
  expect(store.begin(sameCard, v2, "ast_b")).not.toBeNull();
});

it("keeps unknown items protected when confirmed receipt capacity turns over", () => {
  const store = createStageReceiptStore();
  const taskUrl = "https://folio.test/tasks/tsk_one";
  store.begin("scope", "v2", "unknown")!({ state: "unknown", taskId: "tsk_one", taskUrl, message: "await verification" });
  for (let i = 0; i < 256; i += 1) {
    store.begin("scope", "v2", `image${i}`)!({ state: "uploaded", taskId: "tsk_one", taskUrl,
      attachmentId: `att_${i}`, filename: `image${i}.png`, mimeType: "image/png", byteLength: 10,
      expectedRunId: "run_one", stageRunId: "run_one" });
  }
  expect(store.begin("scope", "v2", "unknown")).toBeNull();
  expect(store.byVersion("v2").some((item) => item.item === "image255")).toBe(true);
  expect(store.byVersion("v2").some((item) => item.item === "image0")).toBe(false);
});
