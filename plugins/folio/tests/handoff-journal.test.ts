import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createHandoffJournalStore,
  deriveHandoffState,
  isHandoffExpired,
  validateOperationId,
  type HandoffJournalRecord,
} from "../server/handoff-journal.js";

const dirs: string[] = [];
const HEX = "a".repeat(64);

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "folio-handoff-journal-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

function baseRecord(operationId: string, overrides: Partial<HandoffJournalRecord> = {}): HandoffJournalRecord {
  return {
    version: 1,
    operationId,
    handoffId: operationId,
    createdAt: "2026-12-28T00:00:00.000Z",
    updatedAt: "2026-12-28T00:00:00.000Z",
    closedAt: null,
    expiresAt: null,
    planDigest: HEX,
    snapshotDigest: HEX,
    source: { hostId: "host_1", workspaceId: "ws_1", agentId: "agent_1" },
    selections: [{ cardId: "card_1", version: 2 }],
    pinned: {
      apiUrl: "https://folio.example",
      displayUrl: "https://folio.example/",
      siteId: "site_1",
      tokenKind: "client",
      tokenId: "tok_1",
      authGeneration: 1,
    },
    startIntent: { mode: "default" },
    createState: "created",
    taskId: "tsk_1",
    baselineAttachmentIds: ["att_base"],
    items: [
      {
        index: 0,
        filename: "design-card_1-v2.html",
        mimeType: "text/html",
        byteLength: 123,
        contentSha256: HEX,
        status: "uploaded",
        attempts: 1,
        attachmentId: "att_1",
        uploadedAt: "2026-12-28T00:00:00.000Z",
      },
    ],
    startState: "pending",
    ...overrides,
  };
}

describe("handoff journal store", () => {
  it("persists metadata with private permissions, strict shape, and zero secrets/payload", async () => {
    const base = await tempDir();
    const dir = path.join(base, "handoffs");
    const store = createHandoffJournalStore({ dir });
    await store.init();
    const record = baseRecord("op_journal_1");
    const created = await store.create(record);
    expect(created.ok).toBe(true);
    const file = path.join(dir, "op_journal_1.json");
    const stat = await fs.stat(file);
    if (process.platform !== "win32") {
      expect(stat.mode & 0o777).toBe(0o600);
      const dirStat = await fs.stat(dir);
      expect(dirStat.mode & 0o777).toBe(0o700);
    }
    const text = await fs.readFile(file, "utf8");
    expect(text).not.toContain('"token"');
    expect(text).not.toContain("folio_secret");
    expect(text).not.toContain("authorization");
    expect(text).not.toContain("createBody");
    expect(text).not.toContain("selections[0].bytes");
    const reloaded = await store.get("op_journal_1");
    expect(reloaded).toEqual(record);
    expect(await store.count()).toBe(1);

    // Returned records are cloned; mutating a copy cannot mutate the stored record.
    reloaded!.taskId = "tsk_mutated";
    expect((await store.get("op_journal_1"))!.taskId).toBe("tsk_1");

    // Unknown top-level fields are rejected by the strict schema.
    await expect(
      store.create({ ...baseRecord("op_journal_2"), token: "should_not_persist" } as unknown as HandoffJournalRecord),
    ).rejects.toThrow();
  });

  it("normalizes in-flight creating/uploading/starting states to unknown on init", async () => {
    const base = await tempDir();
    const dir = path.join(base, "handoffs");
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const stale = baseRecord("op_stale_1", {
      createState: "creating",
      taskId: null,
      baselineAttachmentIds: [],
      items: [
        {
          index: 0,
          filename: "a.html",
          mimeType: "text/html",
          byteLength: 10,
          contentSha256: HEX,
          status: "uploading",
          attempts: 1,
        },
        {
          index: 1,
          filename: "b.txt",
          mimeType: "text/plain",
          byteLength: 20,
          contentSha256: HEX,
          status: "uploaded",
          attempts: 1,
          attachmentId: "att_b",
        },
      ],
      startState: "starting",
    });
    await fs.writeFile(path.join(dir, "op_stale_1.json"), JSON.stringify(stale), { mode: 0o600 });
    const store = createHandoffJournalStore({ dir });
    await store.init();
    const normalized = await store.get("op_stale_1");
    expect(normalized).not.toBeNull();
    expect(normalized!.createState).toBe("create_unknown");
    expect(normalized!.createFailure).toMatchObject({ code: "process_restarted" });
    expect(normalized!.items[0]).toMatchObject({ status: "unknown", failure: { code: "process_restarted" } });
    expect(normalized!.items[1]).toMatchObject({ status: "uploaded", attachmentId: "att_b" });
    expect(normalized!.startState).toBe("start_unknown");
    expect(normalized!.startFailure).toMatchObject({ code: "process_restarted" });
    const onDisk = JSON.parse(await fs.readFile(path.join(dir, "op_stale_1.json"), "utf8")) as HandoffJournalRecord;
    expect(onDisk.createState).toBe("create_unknown");
    expect(onDisk.items[0]!.status).toBe("unknown");
    expect(onDisk.startState).toBe("start_unknown");
  });

  it("prunes only expired closed records at capacity and rejects new unresolved records before any write", async () => {
    const base = await tempDir();
    const dir = path.join(base, "handoffs");
    let current = Date.parse("2026-12-28T00:00:00.000Z");
    const store = createHandoffJournalStore({ dir, maxEntries: 2, ttlMs: 1000, now: () => new Date(current) });
    await store.init();
    const expiredClosed = baseRecord("op_closed_expired", {
      closedAt: "2026-12-28T00:00:00.000Z",
      expiresAt: "2026-12-28T00:00:01.000Z",
      createState: "create_failed",
      taskId: null,
      startState: "pending",
    });
    expect((await store.create(expiredClosed)).ok).toBe(true);
    const openUnknown = baseRecord("op_open_unknown", {
      createState: "create_unknown",
      taskId: null,
      startState: "pending",
      items: [
        {
          index: 0,
          filename: "a.html",
          mimeType: "text/html",
          byteLength: 10,
          contentSha256: HEX,
          status: "unknown",
          attempts: 1,
        },
      ],
    });
    expect((await store.create(openUnknown)).ok).toBe(true);
    current += 5000;
    // Capacity is full with one expired closed + one unresolved record: unresolved is never pruned,
    // but the expired closed record is pruned to free exactly one slot.
    const third = baseRecord("op_third", { closedAt: null, expiresAt: null });
    expect((await store.create(third)).ok).toBe(true);
    expect(await store.get("op_closed_expired")).toBeNull();
    expect(await store.isTombstoned("op_closed_expired")).toBe(true);
    expect(await store.get("op_open_unknown")).not.toBeNull();
    expect(await store.count()).toBe(2);
    await expect(fs.stat(path.join(dir, "op_closed_expired.json"))).rejects.toThrow();

    const fourth = baseRecord("op_fourth");
    const full = await store.create(fourth);
    expect(full).toMatchObject({ ok: false, reason: "full" });
    expect(await store.get("op_fourth")).toBeNull();
    expect(await store.count()).toBe(2);
  });

  it("ignores corrupted files, rejects unsafe ids, and only updates existing records", async () => {
    const base = await tempDir();
    const dir = path.join(base, "handoffs");
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(dir, "op_corrupt_1.json"), "{not json", { mode: 0o600 });
    await fs.writeFile(path.join(dir, "op_badshape_1.json"), JSON.stringify({ hello: "world" }), { mode: 0o600 });
    const logs: string[] = [];
    const store = createHandoffJournalStore({ dir, log: (line) => logs.push(line) });
    await store.init();
    expect(await store.get("op_corrupt_1")).toBeNull();
    expect(await store.get("op_badshape_1")).toBeNull();
    expect(logs.length).toBeGreaterThanOrEqual(2);

    expect(validateOperationId("op_good-1")).toBe(true);
    expect(validateOperationId("../escape")).toBe(false);
    expect(validateOperationId("op/escape")).toBe(false);
    expect(validateOperationId("")).toBe(false);
    expect(await store.get("../escape")).toBeNull();
    await expect(store.create(baseRecord("../escape"))).rejects.toThrow();

    const good = await store.create(baseRecord("op_good_1"));
    expect(good.ok).toBe(true);
    await expect(store.write(baseRecord("op_missing_1"))).rejects.toThrow();
  });

  it("derives overall states and expiry semantics without treating unresolved as expired", () => {
    const closedExpired = baseRecord("op_state_1", {
      closedAt: "2026-12-28T00:00:00.000Z",
      expiresAt: "2026-12-28T00:00:01.000Z",
    });
    expect(isHandoffExpired(closedExpired, Date.parse("2026-12-28T00:00:01.000Z"))).toBe(true);
    expect(isHandoffExpired(baseRecord("op_state_2"), Date.parse("2030-01-01T00:00:00.000Z"))).toBe(false);
    expect(
      isHandoffExpired(
        baseRecord("op_state_3", {
          createState: "create_unknown",
          closedAt: null,
          expiresAt: "2026-12-28T00:00:01.000Z",
        }),
        Date.parse("2030-01-01T00:00:00.000Z"),
      ),
    ).toBe(false);

    expect(deriveHandoffState(baseRecord("op_a", { createState: "abandoned" }))).toBe("abandoned");
    expect(deriveHandoffState(baseRecord("op_b", { createState: "create_unknown" }))).toBe("create_unknown");
    expect(deriveHandoffState(baseRecord("op_c", { createState: "create_failed" }))).toBe("create_failed");
    expect(
      deriveHandoffState(
        baseRecord("op_d", {
          items: [
            {
              index: 0,
              filename: "a.html",
              mimeType: "text/html",
              byteLength: 10,
              contentSha256: HEX,
              status: "unknown",
              attempts: 1,
            },
          ],
        }),
      ),
    ).toBe("needs_reconcile");
    expect(
      deriveHandoffState(
        baseRecord("op_e", {
          items: [
            {
              index: 0,
              filename: "a.html",
              mimeType: "text/html",
              byteLength: 10,
              contentSha256: HEX,
              status: "failed",
              attempts: 1,
            },
          ],
        }),
      ),
    ).toBe("needs_retry");
    expect(deriveHandoffState(baseRecord("op_f", { startState: "pending" }))).toBe("ready_to_start");
    expect(deriveHandoffState(baseRecord("op_g", { startState: "started" }))).toBe("started");
    expect(deriveHandoffState(baseRecord("op_h", { startState: "start_unknown" }))).toBe("start_unknown");
    expect(deriveHandoffState(baseRecord("op_i", { startState: "skipped_todo" }))).toBe("uploaded_no_start");
  });
});
