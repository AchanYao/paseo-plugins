import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createHandoffExecutor } from "../server/handoff-executor.js";
import { createHandoffJournalStore } from "../server/handoff-journal.js";

it.each([true, false])("reconciles a remote receipt after the upload journal write failed (visible: %s)", async (visible) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "handoff-receipt-"));
  try {
    const store = createHandoffJournalStore({ dir });
    let failOnce = true;
    let postCount = 0;
    const taskId = "tsk_original";
    const source = { hostId: "host", workspaceId: "workspace", agentId: "agent" };
    const file = { filename: "canvas-selected-v2-test-1.html", mimeType: "text/html", bytes: Buffer.from("<p>v2</p>") };
    const attachment = { id: "att_committed", taskId, filename: file.filename, mimeType: file.mimeType,
      sizeBytes: file.bytes.length, sha256: createHash("sha256").update(file.bytes).digest("hex") };
    const executor = createHandoffExecutor({
      journal: { ...store, async write(record) {
        if (failOnce && record.items[0]?.status === "uploaded") { failOnce = false; throw new Error("simulated disk full"); }
        return store.write(record);
      } },
      validateSource: () => ({ ok: true, source }),
      resolveAuth: async () => ({ ok: true, apiUrl: "https://folio.test", token: "desk_fixture", authGeneration: 1 }),
      reconstructSnapshot: async () => ({ ok: true, files: [file] }),
      fetchImpl: async (url, init) => {
        const endpoint = new URL(String(url)).pathname;
        const task = { id: taskId, status: "open", workflowState: "idle" };
        if (endpoint === "/health") return Response.json({ ok: true, siteId: "site_test" });
        if (endpoint.endsWith("/token")) return Response.json({ kind: "client", id: "tok_test", permissions: ["tasks:read", "tasks:write"] });
        if (endpoint.endsWith("/tasks")) return Response.json({ task, started: false }, { status: 201 });
        if (endpoint.endsWith("/attachments") && init.method === "POST") {
          postCount += 1;
          return Response.json({ attachment }, { status: 201 });
        }
        if (endpoint.endsWith(taskId)) return Response.json({ task, stages: [], runs: [], attachments: postCount && visible ? [attachment] : [] });
        throw new Error(`Unexpected fixture route ${endpoint}`);
      },
    });
    const operationId = "sub_receipt_journal";
    const prepared = await executor.prepareHandoff({ operationId, source,
      create: { title: "Handoff", projectId: "prj_test", autoStart: false }, selections: [{ cardId: "crd_selected", version: 2 }] });
    if (!prepared.ok) throw new Error(prepared.message);
    expect(await executor.confirmHandoff(prepared.prepared)).toMatchObject({ ok: false, code: "journal_io",
      handoff: { create: { taskId }, items: [{ status: "uploading" }] } });
    expect(await executor.retryUploadsHandoff(operationId)).toMatchObject({ ok: false, code: "unknown_items" });
    const reconciled = await executor.reconcileHandoff(operationId);
    expect(reconciled).toMatchObject({ ok: true, handoff: { create: { taskId }, items: [visible
      ? { attachmentId: attachment.id, status: "uploaded" } : { status: "uploading" }] } });
    expect(postCount).toBe(1);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
