import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CanvasSnapshotError,
  MAX_ASSET_BYTES,
  MAX_HTML_BYTES,
  MAX_SNAPSHOT_BYTES,
  MAX_SNAPSHOT_CARDS,
  freezeCanvasSelection,
  freezeSingleCardSelection,
  type CanvasSelection,
  type CanvasSnapshotAnnotation,
  type CanvasSnapshotCardMeta,
  type CanvasSnapshotStore,
  type CanvasSnapshotAssetMimeType,
} from "../server/canvas-snapshot.js";

const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54,
  0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01,
  0x0d, 0x0a, 0x2d, 0xb4,
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
  0xae, 0x42, 0x60, 0x82,
]);
const PNG_B64 = Buffer.from(PNG_BYTES).toString("base64");
const PNG_DATA_URI = `data:image/png;base64,${PNG_B64}`;

const CARD_ID = "crd_abcdefgh";
const CARD_ID_2 = "crd_abcdefgi";
const ASSET_A = "ast_0123456789ab";
const ASSET_B = "ast_aaaaaaaaaaaa";
const ASSET_C = "ast_bbbbbbbbbbbb";
const WS = "ws_1";
const AGENT = "agent_1";

interface StoreCard {
  meta: CanvasSnapshotCardMeta;
  versions: Map<number, Uint8Array>;
  assets: Map<string, Uint8Array>;
}

class MemoryStore implements CanvasSnapshotStore {
  readonly cards = new Map<string, StoreCard>();
  readonly assetReads: Array<{ cardId: string; assetId: string }> = [];
  readonly versionReads: Array<{ cardId: string; version: number; maxBytes: number }> = [];
  forceAssetBytes: (() => Uint8Array) | null = null;

  putCard(input: {
    cardId?: string;
    workspaceId?: string;
    agentId?: string;
    title?: string;
    folioTaskId?: string;
    versions: Record<number, string | Uint8Array>;
    assets?: Array<{ assetId: string; mimeType: CanvasSnapshotAssetMimeType; bytes: Uint8Array; byteLength?: number }>;
    annotations?: CanvasSnapshotAnnotation[];
  }): void {
    const cardId = input.cardId ?? CARD_ID;
    const versions = new Map<number, Uint8Array>();
    const versionSummaries = [];
    for (const [versionRaw, content] of Object.entries(input.versions)) {
      const version = Number(versionRaw);
      const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
      versions.set(version, bytes);
      versionSummaries.push({
        version,
        summary: `v${version}`,
        createdAt: "2026-01-01T00:00:00.000Z",
        byteLength: bytes.byteLength,
      });
    }
    const assets = new Map<string, Uint8Array>();
    const assetMetas = (input.assets ?? []).map((asset) => {
      assets.set(asset.assetId, Buffer.from(asset.bytes));
      return {
        assetId: asset.assetId,
        mimeType: asset.mimeType,
        byteLength: asset.byteLength ?? asset.bytes.byteLength,
      };
    });
    const meta: CanvasSnapshotCardMeta = {
      cardId,
      workspaceId: input.workspaceId ?? WS,
      agentId: input.agentId ?? AGENT,
      title: input.title ?? "原型稿",
      ...(input.folioTaskId ? { folioTaskId: input.folioTaskId } : {}),
      latestVersion: Math.max(...versionSummaries.map((v) => v.version)),
      versions: versionSummaries,
      ...(assetMetas.length > 0 ? { assets: assetMetas } : {}),
      annotations: input.annotations ?? [],
    };
    this.cards.set(cardId, { meta, versions, assets });
  }

  async readCardMeta(input: { workspaceId: string; cardId: string }) {
    const card = this.cards.get(input.cardId);
    if (!card) return { ok: false as const, error: { code: "missing" as const } };
    return { ok: true as const, value: card.meta };
  }

  async readVersionBytes(input: {
    workspaceId: string;
    cardId: string;
    version: number;
    maxBytes: number;
  }) {
    this.versionReads.push({ cardId: input.cardId, version: input.version, maxBytes: input.maxBytes });
    const card = this.cards.get(input.cardId);
    if (!card) return { ok: false as const, error: { code: "missing" as const } };
    const bytes = card.versions.get(input.version);
    if (!bytes) return { ok: false as const, error: { code: "missing" as const } };
    if (bytes.byteLength > input.maxBytes) {
      return { ok: false as const, error: { code: "too_large" as const } };
    }
    return { ok: true as const, value: { bytes } };
  }

  async readAssetBytes(input: {
    workspaceId: string;
    cardId: string;
    assetId: string;
    mimeType: CanvasSnapshotAssetMimeType;
    maxBytes: number;
  }) {
    this.assetReads.push({ cardId: input.cardId, assetId: input.assetId });
    if (this.forceAssetBytes) return { ok: true as const, value: { bytes: this.forceAssetBytes() } };
    const card = this.cards.get(input.cardId);
    if (!card) return { ok: false as const, error: { code: "missing" as const } };
    const bytes = card.assets.get(input.assetId);
    if (!bytes) return { ok: false as const, error: { code: "missing" as const } };
    if (bytes.byteLength > input.maxBytes) {
      return { ok: false as const, error: { code: "too_large" as const } };
    }
    return { ok: true as const, value: { bytes } };
  }
}

function ann(
  number: number,
  version: number,
  status: "open" | "resolved",
  extra: Partial<CanvasSnapshotAnnotation> = {},
): CanvasSnapshotAnnotation {
  return {
    id: `ann_${number}`,
    number,
    version,
    status,
    comment: `批注正文 ${number}`,
    target: {
      kind: "box",
      label: `目标 ${number}`,
      rect: { x: 1, y: 2, width: 30, height: 40 },
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...extra,
  };
}

function htmlCard(text: string): string {
  return `<!doctype html><html><body><p>${text}</p></body></html>`;
}

async function expectSnapshotError(
  promise: Promise<unknown>,
  code: CanvasSnapshotError["code"],
): Promise<CanvasSnapshotError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CanvasSnapshotError);
  const error = caught as CanvasSnapshotError;
  expect(error.code).toBe(code);
  return error;
}

describe("freezeCanvasSelection INV-2/3/4", () => {
  it("inlines real managed <img> bytes, strips BOM, and bundles version-scoped open annotations only", async () => {
    const store = new MemoryStore();
    const sourceHtml =
      `<!doctype html><html><body><p>v2</p><img data-canvas-asset="${ASSET_A}" src="placeholder.png" alt="图"></body></html>`;
    store.putCard({
      title: "评审 <稿>/v1",
      versions: {
        1: htmlCard("v1"),
        2: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(sourceHtml, "utf8")]),
      },
      assets: [{ assetId: ASSET_A, mimeType: "image/png", bytes: PNG_BYTES }],
      annotations: [
        ann(2, 2, "open", {
          comment: "第二条语义批注",
          target: {
            kind: "semantic",
            label: "主视觉",
            semanticId: "hero",
            semanticRole: "banner",
            semanticMeta: { weight: 2 },
            rect: { x: 5, y: 6, width: 100, height: 50 },
          },
          tag: "构图/裁剪",
        }),
        ann(1, 2, "open", {
          comment: "第一条框选批注",
          timecodeSec: 12.5,
          timecodeLabel: "00:12.5",
        }),
        ann(3, 2, "resolved", { comment: "已解决" }),
        ann(4, 1, "open", { comment: "旧版批注" }),
        ann(5, 2, "open", { comment: "已被用户写掉的文字" }),
      ],
    });
    // Replace #5 to not match? keep it and expect ordering 1,2,5 (all open v2).
    const result = await freezeCanvasSelection({
      store,
      workspaceId: WS,
      agentId: AGENT,
      selections: [{ cardId: CARD_ID, version: 2, includeAnnotations: true }],
    });

    expect(result.manifests).toHaveLength(2);
    expect(result.bytes).toHaveLength(2);
    const [htmlManifest, annManifest] = result.manifests;
    expect(htmlManifest?.kind).toBe("html");
    expect(htmlManifest?.mimeType).toBe("text/html");
    expect(htmlManifest?.includesHtml).toBe(true);
    expect(htmlManifest?.assetId).toBeUndefined();
    expect(htmlManifest?.inlinedAssetIds).toEqual([ASSET_A]);
    expect(htmlManifest?.filename.endsWith(`-${CARD_ID}-v2.html`)).toBe(true);
    expect(htmlManifest?.filename).not.toContain("<");
    expect(htmlManifest?.filename).not.toContain("/");
    expect(Array.from(htmlManifest?.filename ?? "").length).toBeLessThanOrEqual(150);

    const htmlBytes = result.bytes[0]!;
    expect(Buffer.isBuffer(htmlBytes)).toBe(true);
    expect(htmlBytes.byteLength).toBe(htmlManifest?.byteLength);
    expect(htmlManifest?.sha256).toBe(crypto.createHash("sha256").update(htmlBytes).digest("hex"));
    const html = htmlBytes.toString("utf8");
    expect(html.startsWith("\uFEFF")).toBe(false);
    expect(html).toContain(`src="${PNG_DATA_URI}"`);
    expect(html).not.toContain("placeholder.png");

    expect(annManifest?.kind).toBe("annotations");
    expect(annManifest?.mimeType).toBe("text/plain");
    expect(annManifest?.includesHtml).toBe(false);
    expect(annManifest?.filename.endsWith(`-${CARD_ID}-v2-annotations.txt`)).toBe(true);
    expect(annManifest?.annotationCount).toBe(3);
    const txt = result.bytes[1]!.toString("utf8");
    expect(txt).not.toContain("\u0000");
    expect(txt.indexOf("#1")).toBeGreaterThan(-1);
    expect(txt.indexOf("#1")).toBeLessThan(txt.indexOf("#2"));
    expect(txt.indexOf("#2")).toBeLessThan(txt.indexOf("#5"));
    expect(txt).toContain("第一条框选批注");
    expect(txt).toContain("00:12.5");
    expect(txt).toContain("第二条语义批注");
    expect(txt).toContain('data-canvas-id="hero"');
    expect(txt).toContain('role="banner"');
    expect(txt).toContain("区域=");
    expect(txt).not.toContain("已解决");
    expect(txt).not.toContain("旧版批注");

    expect(result.totalBytes).toBe(htmlBytes.byteLength + result.bytes[1]!.byteLength);
    expect(result.snapshotDigest).toMatch(/^[a-f0-9]{64}$/);

    // Same snapshot is deterministic; changing open annotation text changes digest.
    const repeat = await freezeCanvasSelection({
      store,
      workspaceId: WS,
      agentId: AGENT,
      selections: [{ cardId: CARD_ID, version: 2, includeAnnotations: true }],
    });
    expect(repeat.snapshotDigest).toBe(result.snapshotDigest);
    const store2 = new MemoryStore();
    store2.putCard({
      title: "评审 <稿>/v1",
      versions: { 2: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(sourceHtml, "utf8")]) },
      assets: [{ assetId: ASSET_A, mimeType: "image/png", bytes: PNG_BYTES }],
      annotations: [ann(1, 2, "open", { comment: "改写批注" })],
    });
    const changed = await freezeCanvasSelection({
      store: store2,
      workspaceId: WS,
      agentId: AGENT,
      selections: [{ cardId: CARD_ID, version: 2, includeAnnotations: true }],
    });
    expect(changed.snapshotDigest).not.toBe(result.snapshotDigest);
  });

  it("leaves annotations out when unchecked or when the selected version has no open annotations", async () => {
    const store = new MemoryStore();
    store.putCard({
      versions: { 1: htmlCard("v1") },
      annotations: [ann(1, 1, "open")],
    });
    const unchecked = await freezeCanvasSelection({
      store,
      workspaceId: WS,
      agentId: AGENT,
      selections: [{ cardId: CARD_ID, version: 1, includeAnnotations: false }],
    });
    expect(unchecked.manifests.map((m) => m.kind)).toEqual(["html"]);

    store.putCard({
      versions: { 1: htmlCard("v1"), 2: htmlCard("v2") },
      annotations: [ann(1, 1, "open"), ann(2, 2, "resolved")],
    });
    const empty = await freezeCanvasSelection({
      store,
      workspaceId: WS,
      agentId: AGENT,
      selections: [{ cardId: CARD_ID, version: 2, includeAnnotations: true }],
    });
    expect(empty.manifests.map((m) => m.kind)).toEqual(["html"]);
  });

  it("parses only real managed <img> elements, never script strings or comments", async () => {
    const store = new MemoryStore();
    const html =
      `<html><body><script>const s = '<img data-canvas-asset="${ASSET_A}" src="x">';</script>` +
      `<!-- <img data-canvas-asset="${ASSET_A}"> --><p>ok</p></body></html>`;
    store.putCard({ versions: { 1: html }, assets: [{ assetId: ASSET_A, mimeType: "image/png", bytes: PNG_BYTES }] });
    const result = await freezeCanvasSelection({
      store,
      workspaceId: WS,
      agentId: AGENT,
      selections: [{ cardId: CARD_ID, version: 1, includeAnnotations: false }],
    });
    expect(store.assetReads).toHaveLength(0);
    expect(result.bytes[0]!.toString("utf8")).toBe(html);
    expect(result.manifests[0]?.inlinedAssetIds).toEqual([]);
  });

  it("rewrites srcset and picture <source> overrides so the inlined data raster is the actual source", async () => {
    const store = new MemoryStore();
    const html =
      `<html><body><picture><source srcset="https://evil.example/a.png 1x" media="(min-width: 1px)">` +
      `<img data-canvas-asset="${ASSET_A}" src="old.png" srcset="https://evil.example/b.png 2x"></picture>` +
      `<img data-canvas-asset="${ASSET_A}" alt="无 src"></body></html>`;
    store.putCard({ versions: { 1: html }, assets: [{ assetId: ASSET_A, mimeType: "image/png", bytes: PNG_BYTES }] });
    const result = await freezeCanvasSelection({
      store,
      workspaceId: WS,
      agentId: AGENT,
      selections: [{ cardId: CARD_ID, version: 1, includeAnnotations: false }],
    });
    const out = result.bytes[0]!.toString("utf8");
    expect(out).not.toContain("<source");
    expect(out.toLowerCase()).not.toContain("srcset");
    expect(out).not.toContain("evil.example");
    expect(out).not.toContain("old.png");
    expect(out.match(new RegExp(PNG_DATA_URI.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"))?.length).toBe(2);
    expect(out).toContain(`<img data-canvas-asset="${ASSET_A}" alt="无 src" src="${PNG_DATA_URI}">`);
    // Same asset referenced twice loads once.
    expect(store.assetReads).toHaveLength(1);
  });

  it("accepts exactly 2 MiB final HTML (subtracting the replaced src) and rejects 2 MiB + 1 with compliant asset alternatives", async () => {
    const store = new MemoryStore();
    const finalPrefix = `<html><body><img data-canvas-asset="${ASSET_A}" src="${PNG_DATA_URI}"><p>`;
    const finalSuffix = "</p></body></html>";
    const padLen = MAX_HTML_BYTES - Buffer.byteLength(finalPrefix + finalSuffix);
    const finalExpected = `${finalPrefix}${"x".repeat(padLen)}${finalSuffix}`;
    expect(Buffer.byteLength(finalExpected)).toBe(MAX_HTML_BYTES);
    const sourceHtml = `<html><body><img data-canvas-asset="${ASSET_A}" src="placeholder.png"><p>${"x".repeat(padLen)}${finalSuffix}`;
    store.putCard({ versions: { 1: sourceHtml }, assets: [{ assetId: ASSET_A, mimeType: "image/png", bytes: PNG_BYTES }] });
    const ok = await freezeCanvasSelection({
      store,
      workspaceId: WS,
      agentId: AGENT,
      selections: [{ cardId: CARD_ID, version: 1, includeAnnotations: false }],
    });
    expect(ok.manifests[0]?.byteLength).toBe(MAX_HTML_BYTES);
    expect(ok.bytes[0]!.toString("utf8")).toBe(finalExpected);

    // +1 byte over the limit fails closed and lists compliant referenced originals.
    const overPad = padLen + 1;
    const overPrefix = `<html><body><img data-canvas-asset="${ASSET_A}" src="${PNG_DATA_URI}"><p>`;
    const overExpected = `${overPrefix}${"x".repeat(overPad)}${finalSuffix}`;
    expect(Buffer.byteLength(overExpected)).toBe(MAX_HTML_BYTES + 1);
    const overSource = `<html><body><img data-canvas-asset="${ASSET_A}" src="placeholder.png"><p>${"x".repeat(overPad)}${finalSuffix}`;
    store.putCard({ versions: { 1: overSource }, assets: [{ assetId: ASSET_A, mimeType: "image/png", bytes: PNG_BYTES }] });
    const error = await expectSnapshotError(
      freezeCanvasSelection({
        store,
        workspaceId: WS,
        agentId: AGENT,
        selections: [{ cardId: CARD_ID, version: 1, includeAnnotations: false }],
      }),
      "too_large",
    );
    expect(error.alternatives).toHaveLength(1);
    expect(error.alternatives?.[0]).toMatchObject({
      cardId: CARD_ID,
      version: 1,
      assetId: ASSET_A,
      mimeType: "image/png",
      byteLength: PNG_BYTES.byteLength,
      includesHtml: false,
      index: 1,
    });
    expect(error.alternatives?.[0]?.filename.endsWith(`-${CARD_ID}-v1-1-${ASSET_A}.png`)).toBe(true);

    // Pure HTML without images obeys the same exact byte boundary.
    const noImgPrefix = "<html><body><p>";
    const noImgSuffix = "</p></body></html>";
    const noImgPad = MAX_HTML_BYTES - Buffer.byteLength(noImgPrefix + noImgSuffix);
    store.putCard({ cardId: CARD_ID_2, versions: { 1: `${noImgPrefix}${"y".repeat(noImgPad)}${noImgSuffix}` } });
    const noImgOk = await freezeCanvasSelection({
      store,
      workspaceId: WS,
      agentId: AGENT,
      selections: [{ cardId: CARD_ID_2, version: 1, includeAnnotations: false }],
    });
    expect(noImgOk.manifests[0]?.byteLength).toBe(MAX_HTML_BYTES);
    store.putCard({ cardId: CARD_ID_2, versions: { 1: `${noImgPrefix}${"y".repeat(noImgPad + 1)}${noImgSuffix}` } });
    const noImgErr = await expectSnapshotError(
      freezeCanvasSelection({
        store,
        workspaceId: WS,
        agentId: AGENT,
        selections: [{ cardId: CARD_ID_2, version: 1, includeAnnotations: false }],
      }),
      "too_large",
    );
    expect(noImgErr.alternatives).toEqual([]);
  });

  it("computes exact UTF-8 final bytes for replaced src, removed srcset/source spans, and inserted src at the 2 MiB boundary", async () => {
    const store = new MemoryStore();
    const finalPrefix = `<html><body><picture><img data-canvas-asset="${ASSET_A}" src="${PNG_DATA_URI}"  alt="中"></picture><p>`;
    const finalSuffix = "</p></body></html>";
    const targetPadBytes = MAX_HTML_BYTES - Buffer.byteLength(finalPrefix + finalSuffix);
    expect(targetPadBytes).toBeGreaterThan(0);
    const pad = `${"验".repeat(Math.floor(targetPadBytes / 3))}${"x".repeat(targetPadBytes % 3)}`;
    expect(Buffer.byteLength(pad)).toBe(targetPadBytes);
    const finalExpected = `${finalPrefix}${pad}${finalSuffix}`;
    expect(Buffer.byteLength(finalExpected)).toBe(MAX_HTML_BYTES);
    const source =
      `<html><body><picture><source srcset="旧 1x">` +
      `<img data-canvas-asset="${ASSET_A}" src="旧&amp;.png" srcset="旧 2x" alt="中"></picture><p>${pad}</p></body></html>`;
    store.putCard({ versions: { 1: source }, assets: [{ assetId: ASSET_A, mimeType: "image/png", bytes: PNG_BYTES }] });
    const ok = await freezeCanvasSelection({
      store,
      workspaceId: WS,
      agentId: AGENT,
      selections: [{ cardId: CARD_ID, version: 1, includeAnnotations: false }],
    });
    expect(ok.manifests[0]?.byteLength).toBe(MAX_HTML_BYTES);
    expect(ok.bytes[0]!.toString("utf8")).toBe(finalExpected);

    const overSource =
      `<html><body><picture><source srcset="旧 1x">` +
      `<img data-canvas-asset="${ASSET_A}" src="旧&amp;.png" srcset="旧 2x" alt="中"></picture><p>${pad}x</p></body></html>`;
    store.putCard({ versions: { 1: overSource }, assets: [{ assetId: ASSET_A, mimeType: "image/png", bytes: PNG_BYTES }] });
    const error = await expectSnapshotError(
      freezeCanvasSelection({
        store,
        workspaceId: WS,
        agentId: AGENT,
        selections: [{ cardId: CARD_ID, version: 1, includeAnnotations: false }],
      }),
      "too_large",
    );
    expect(error.alternatives).toHaveLength(1);
    expect(error.alternatives?.[0]).toMatchObject({
      cardId: CARD_ID,
      version: 1,
      assetId: ASSET_A,
      mimeType: "image/png",
      byteLength: PNG_BYTES.byteLength,
      includesHtml: false,
      index: 1,
    });

    const insertPrefix = `<html><body><img data-canvas-asset="${ASSET_A}" alt="中" src="${PNG_DATA_URI}"><p>`;
    const insertTarget = MAX_HTML_BYTES - Buffer.byteLength(insertPrefix + finalSuffix);
    const insertPad = `${"验".repeat(Math.floor(insertTarget / 3))}${"x".repeat(insertTarget % 3)}`;
    const insertExpected = `${insertPrefix}${insertPad}${finalSuffix}`;
    expect(Buffer.byteLength(insertExpected)).toBe(MAX_HTML_BYTES);
    store.putCard({
      versions: { 1: `<html><body><img data-canvas-asset="${ASSET_A}" alt="中"><p>${insertPad}</p></body></html>` },
      assets: [{ assetId: ASSET_A, mimeType: "image/png", bytes: PNG_BYTES }],
    });
    const inserted = await freezeCanvasSelection({
      store,
      workspaceId: WS,
      agentId: AGENT,
      selections: [{ cardId: CARD_ID, version: 1, includeAnnotations: false }],
    });
    expect(inserted.manifests[0]?.byteLength).toBe(MAX_HTML_BYTES);
    expect(inserted.bytes[0]!.toString("utf8")).toBe(insertExpected);
  });

  it("fails fast with compliant alternatives when small HTML repeats an 8 MiB managed image", async () => {
    const store = new MemoryStore();
    const exact8 = Buffer.concat([Buffer.from(PNG_BYTES), Buffer.alloc(MAX_ASSET_BYTES - PNG_BYTES.byteLength)]);
    const refs = `<img data-canvas-asset="${ASSET_A}" src="p.png" alt="">`.repeat(48);
    store.putCard({
      versions: { 1: `<html><body>${refs}</body></html>` },
      assets: [{ assetId: ASSET_A, mimeType: "image/png", bytes: exact8 }],
    });
    const error = await expectSnapshotError(
      freezeCanvasSelection({
        store,
        workspaceId: WS,
        agentId: AGENT,
        selections: [{ cardId: CARD_ID, version: 1, includeAnnotations: false }],
      }),
      "too_large",
    );
    expect(error.alternatives).toHaveLength(1);
    expect(error.alternatives?.[0]).toMatchObject({
      cardId: CARD_ID,
      version: 1,
      assetId: ASSET_A,
      mimeType: "image/png",
      byteLength: MAX_ASSET_BYTES,
      includesHtml: false,
      index: 1,
    });
    expect(store.assetReads).toHaveLength(1);
  });

  it("supports multi-image original fallback on one card/version and single-card stage helper", async () => {
    const store = new MemoryStore();
    const html =
      `<html><body><img data-canvas-asset="${ASSET_A}" src="a"><img data-canvas-asset="${ASSET_B}" src="b"></body></html>`;
    store.putCard({
      versions: { 1: html },
      assets: [
        { assetId: ASSET_A, mimeType: "image/png", bytes: PNG_BYTES },
        { assetId: ASSET_B, mimeType: "image/png", bytes: PNG_BYTES },
      ],
      annotations: [ann(1, 1, "open")],
    });
    const multi = await freezeCanvasSelection({
      store,
      workspaceId: WS,
      agentId: AGENT,
      selections: [{ cardId: CARD_ID, version: 1, assetIds: [ASSET_B, ASSET_A], includeAnnotations: true }],
    });
    expect(multi.manifests.map((m) => m.kind)).toEqual(["image", "image", "annotations"]);
    expect(multi.manifests[0]).toMatchObject({
      assetId: ASSET_B,
      mimeType: "image/png",
      includesHtml: false,
      cardId: CARD_ID,
      version: 1,
    });
    expect(multi.manifests[0]?.filename.endsWith(`-${CARD_ID}-v1-1-${ASSET_B}.png`)).toBe(true);
    expect(multi.manifests[1]?.filename.endsWith(`-${CARD_ID}-v1-2-${ASSET_A}.png`)).toBe(true);
    expect(multi.bytes[0]!.equals(Buffer.from(PNG_BYTES))).toBe(true);
    expect(multi.bytes[1]!.equals(Buffer.from(PNG_BYTES))).toBe(true);
    expect(multi.manifests[2]?.kind).toBe("annotations");

    const stageCard = "crd_stagecard";
    store.putCard({
      cardId: stageCard,
      folioTaskId: "tsk_stage",
      versions: { 1: html },
      assets: [
        { assetId: ASSET_A, mimeType: "image/png", bytes: PNG_BYTES },
        { assetId: ASSET_B, mimeType: "image/png", bytes: PNG_BYTES },
      ],
    });
    await expectSnapshotError(
      freezeCanvasSelection({
        store,
        workspaceId: WS,
        agentId: AGENT,
        selections: [{ cardId: stageCard, version: 1, includeAnnotations: false }],
      }),
      "stage_bound_card",
    );
    const single = await freezeSingleCardSelection({
      store,
      workspaceId: WS,
      agentId: AGENT,
      cardId: stageCard,
      version: 1,
      includeAnnotations: false,
    });
    expect(single.manifests).toHaveLength(1);
    const singleImg = await freezeSingleCardSelection({
      store,
      workspaceId: WS,
      agentId: AGENT,
      cardId: stageCard,
      version: 1,
      assetId: ASSET_A,
      includeAnnotations: false,
    });
    expect(singleImg.manifests).toHaveLength(1);
    expect(singleImg.manifests[0]).toMatchObject({ kind: "image", assetId: ASSET_A, includesHtml: false });
  });

  it("rejects exact 8 MiB + 1 asset bytes while accepting exactly 8 MiB, and requires referenced assets", async () => {
    const store = new MemoryStore();
    const exact8 = Buffer.concat([Buffer.from(PNG_BYTES), Buffer.alloc(MAX_ASSET_BYTES - PNG_BYTES.byteLength)]);
    const html = `<html><body><img data-canvas-asset="${ASSET_A}"></body></html>`;
    store.putCard({
      versions: { 1: html },
      assets: [{ assetId: ASSET_A, mimeType: "image/png", bytes: exact8 }],
    });
    const ok = await freezeCanvasSelection({
      store,
      workspaceId: WS,
      agentId: AGENT,
      selections: [{ cardId: CARD_ID, version: 1, assetIds: [ASSET_A], includeAnnotations: false }],
    });
    expect(ok.manifests[0]?.byteLength).toBe(MAX_ASSET_BYTES);
    expect(ok.bytes[0]!.equals(exact8)).toBe(true);

    store.putCard({
      versions: { 1: html },
      assets: [{ assetId: ASSET_A, mimeType: "image/png", bytes: exact8, byteLength: MAX_ASSET_BYTES }],
    });
    store.forceAssetBytes = () => Buffer.concat([exact8, Buffer.from([0])]);
    await expectSnapshotError(
      freezeCanvasSelection({
        store,
        workspaceId: WS,
        agentId: AGENT,
        selections: [{ cardId: CARD_ID, version: 1, assetIds: [ASSET_A], includeAnnotations: false }],
      }),
      "invalid_asset",
    );
    store.forceAssetBytes = null;

    // Asset must actually be referenced by the selected version.
    store.putCard({
      versions: { 1: html },
      assets: [
        { assetId: ASSET_A, mimeType: "image/png", bytes: PNG_BYTES },
        { assetId: ASSET_C, mimeType: "image/png", bytes: PNG_BYTES },
      ],
    });
    await expectSnapshotError(
      freezeCanvasSelection({
        store,
        workspaceId: WS,
        agentId: AGENT,
        selections: [{ cardId: CARD_ID, version: 1, assetIds: [ASSET_C], includeAnnotations: false }],
      }),
      "invalid_reference",
    );
  });

  it("fails closed for bad UTF-8, NUL, empty HTML, invalid refs, missing/forged assets, scope/version errors, and duplicate attrs", async () => {
    const store = new MemoryStore();
    store.putCard({ versions: { 1: Uint8Array.from([0xff, 0xfe, 0xfd]) } });
    await expectSnapshotError(
      freezeCanvasSelection({
        store,
        workspaceId: WS,
        agentId: AGENT,
        selections: [{ cardId: CARD_ID, version: 1, includeAnnotations: false }],
      }),
      "invalid_utf8",
    );
    store.putCard({ versions: { 1: "<html><body>a\u0000b</body></html>" } });
    await expectSnapshotError(
      freezeCanvasSelection({
        store,
        workspaceId: WS,
        agentId: AGENT,
        selections: [{ cardId: CARD_ID, version: 1, includeAnnotations: false }],
      }),
      "invalid_utf8",
    );
    store.putCard({ versions: { 1: "  \n\t " } });
    await expectSnapshotError(
      freezeCanvasSelection({
        store,
        workspaceId: WS,
        agentId: AGENT,
        selections: [{ cardId: CARD_ID, version: 1, includeAnnotations: false }],
      }),
      "empty_html",
    );

    store.putCard({
      versions: { 1: `<img data-canvas-asset="" src="x">` },
      assets: [{ assetId: ASSET_A, mimeType: "image/png", bytes: PNG_BYTES }],
    });
    await expectSnapshotError(
      freezeCanvasSelection({
        store,
        workspaceId: WS,
        agentId: AGENT,
        selections: [{ cardId: CARD_ID, version: 1, includeAnnotations: false }],
      }),
      "invalid_reference",
    );
    store.putCard({
      versions: { 1: `<img data-canvas-asset="ast_BAD" src="x">` },
      assets: [{ assetId: ASSET_A, mimeType: "image/png", bytes: PNG_BYTES }],
    });
    await expectSnapshotError(
      freezeCanvasSelection({
        store,
        workspaceId: WS,
        agentId: AGENT,
        selections: [{ cardId: CARD_ID, version: 1, includeAnnotations: false }],
      }),
      "invalid_reference",
    );
    store.putCard({
      versions: { 1: `<img data-canvas-asset="${ASSET_A}" src="a" src="b">` },
      assets: [{ assetId: ASSET_A, mimeType: "image/png", bytes: PNG_BYTES }],
    });
    await expectSnapshotError(
      freezeCanvasSelection({
        store,
        workspaceId: WS,
        agentId: AGENT,
        selections: [{ cardId: CARD_ID, version: 1, includeAnnotations: false }],
      }),
      "invalid_markup",
    );

    // Missing declared asset file / undeclared asset reference.
    store.putCard({ versions: { 1: `<img data-canvas-asset="${ASSET_A}">` }, assets: [] });
    await expectSnapshotError(
      freezeCanvasSelection({
        store,
        workspaceId: WS,
        agentId: AGENT,
        selections: [{ cardId: CARD_ID, version: 1, includeAnnotations: false }],
      }),
      "missing_asset",
    );
    store.putCard({
      versions: { 1: `<img data-canvas-asset="${ASSET_A}" src="x">` },
      assets: [{ assetId: ASSET_B, mimeType: "image/png", bytes: PNG_BYTES }],
    });
    await expectSnapshotError(
      freezeCanvasSelection({
        store,
        workspaceId: WS,
        agentId: AGENT,
        selections: [{ cardId: CARD_ID, version: 1, includeAnnotations: false }],
      }),
      "missing_asset",
    );

    // Forged/truncated/MIME-mismatched asset bytes.
    const svgBytes = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>");
    store.putCard({
      versions: { 1: `<img data-canvas-asset="${ASSET_A}" src="x">` },
      assets: [{ assetId: ASSET_A, mimeType: "image/png", bytes: svgBytes }],
    });
    await expectSnapshotError(
      freezeCanvasSelection({
        store,
        workspaceId: WS,
        agentId: AGENT,
        selections: [{ cardId: CARD_ID, version: 1, includeAnnotations: false }],
      }),
      "invalid_asset",
    );
    store.putCard({
      versions: { 1: `<img data-canvas-asset="${ASSET_A}" src="x">` },
      assets: [{ assetId: ASSET_A, mimeType: "image/png", bytes: PNG_BYTES.slice(0, 12) }],
    });
    await expectSnapshotError(
      freezeCanvasSelection({
        store,
        workspaceId: WS,
        agentId: AGENT,
        selections: [{ cardId: CARD_ID, version: 1, includeAnnotations: false }],
      }),
      "invalid_asset",
    );
    store.putCard({
      versions: { 1: `<img data-canvas-asset="${ASSET_A}" src="x">` },
      assets: [{ assetId: ASSET_A, mimeType: "image/jpeg", bytes: PNG_BYTES }],
    });
    await expectSnapshotError(
      freezeCanvasSelection({
        store,
        workspaceId: WS,
        agentId: AGENT,
        selections: [{ cardId: CARD_ID, version: 1, includeAnnotations: false }],
      }),
      "invalid_asset",
    );

    // Scope / version errors.
    store.putCard({ versions: { 1: htmlCard("ok") }, agentId: "other_agent" });
    await expectSnapshotError(
      freezeCanvasSelection({
        store,
        workspaceId: WS,
        agentId: AGENT,
        selections: [{ cardId: CARD_ID, version: 1, includeAnnotations: false }],
      }),
      "card_scope_mismatch",
    );
    store.putCard({ versions: { 1: htmlCard("ok") } });
    await expectSnapshotError(
      freezeCanvasSelection({
        store,
        workspaceId: "ws_other",
        agentId: AGENT,
        selections: [{ cardId: CARD_ID, version: 1, includeAnnotations: false }],
      }),
      "card_scope_mismatch",
    );
    await expectSnapshotError(
      freezeCanvasSelection({
        store,
        workspaceId: WS,
        agentId: AGENT,
        selections: [{ cardId: "crd_missing1", version: 1, includeAnnotations: false }],
      }),
      "card_not_found",
    );
    await expectSnapshotError(
      freezeCanvasSelection({
        store,
        workspaceId: WS,
        agentId: AGENT,
        selections: [{ cardId: CARD_ID, version: 9, includeAnnotations: false }],
      }),
      "version_not_found",
    );
  });

  it("enforces explicit input bounds, item count and the 24 MiB frozen-byte cap", async () => {
    const store = new MemoryStore();
    store.putCard({ versions: { 1: htmlCard("ok") } });
    const base: CanvasSelection = { cardId: CARD_ID, version: 1, includeAnnotations: false };
    await expectSnapshotError(
      freezeCanvasSelection({ store, workspaceId: WS, agentId: AGENT, selections: [] }),
      "invalid_input",
    );
    await expectSnapshotError(
      freezeCanvasSelection({ store, workspaceId: WS, agentId: AGENT, selections: [{ ...base, version: 0 }] }),
      "invalid_input",
    );
    await expectSnapshotError(
      freezeCanvasSelection({
        store,
        workspaceId: WS,
        agentId: AGENT,
        selections: [base, base],
      }),
      "invalid_input",
    );
    await expectSnapshotError(
      freezeCanvasSelection({
        store,
        workspaceId: WS,
        agentId: AGENT,
        selections: [{ ...base, assetIds: [] }],
      }),
      "invalid_input",
    );
    await expectSnapshotError(
      freezeCanvasSelection({
        store,
        workspaceId: WS,
        agentId: AGENT,
        selections: [{ ...base, assetIds: [ASSET_A, ASSET_A] }],
      }),
      "invalid_input",
    );
    await expectSnapshotError(
      freezeCanvasSelection({
        store,
        workspaceId: WS,
        agentId: AGENT,
        selections: Array.from({ length: MAX_SNAPSHOT_CARDS + 1 }, (_, i) => ({
          cardId: `crd_card${String(i).padStart(4, "0")}`,
          version: 1,
          includeAnnotations: false,
        })),
      }),
      "snapshot_too_large",
    );

    // 3 × 8 MiB = 24 MiB exactly passes; a 4th 8 MiB selection exceeds the batch cap.
    const exact8 = Buffer.concat([Buffer.from(PNG_BYTES), Buffer.alloc(MAX_ASSET_BYTES - PNG_BYTES.byteLength)]);
    const cardIds = ["crd_bigcard1", "crd_bigcard2", "crd_bigcard3", "crd_bigcard4"];
    for (const cardId of cardIds) {
      store.putCard({
        cardId,
        versions: { 1: `<img data-canvas-asset="${ASSET_A}">` },
        assets: [{ assetId: ASSET_A, mimeType: "image/png", bytes: exact8 }],
      });
    }
    expect(MAX_SNAPSHOT_BYTES).toBe(24 * 1024 * 1024);
    const three = await freezeCanvasSelection({
      store,
      workspaceId: WS,
      agentId: AGENT,
      selections: cardIds.slice(0, 3).map((cardId) => ({
        cardId,
        version: 1,
        assetIds: [ASSET_A],
        includeAnnotations: false,
      })),
    });
    expect(three.totalBytes).toBe(MAX_SNAPSHOT_BYTES);
    await expectSnapshotError(
      freezeCanvasSelection({
        store,
        workspaceId: WS,
        agentId: AGENT,
        selections: cardIds.map((cardId) => ({
          cardId,
          version: 1,
          assetIds: [ASSET_A],
          includeAnnotations: false,
        })),
      }),
      "snapshot_too_large",
    );
  });

  it("bounds filenames to <=150 code points with distinct card/version suffixes", async () => {
    const store = new MemoryStore();
    const longTitle = `${"长标题".repeat(120)}/v<1>`;
    store.putCard({ cardId: CARD_ID, title: longTitle, versions: { 1: htmlCard("a") } });
    store.putCard({ cardId: CARD_ID_2, title: longTitle, versions: { 1: htmlCard("b") } });
    const result = await freezeCanvasSelection({
      store,
      workspaceId: WS,
      agentId: AGENT,
      selections: [
        { cardId: CARD_ID, version: 1, includeAnnotations: false },
        { cardId: CARD_ID_2, version: 1, includeAnnotations: false },
      ],
    });
    const [first, second] = result.manifests;
    expect(Array.from(first?.filename ?? "").length).toBeLessThanOrEqual(150);
    expect(Array.from(second?.filename ?? "").length).toBeLessThanOrEqual(150);
    expect(first?.filename).not.toBe(second?.filename);
    expect(first?.filename.endsWith(`-${CARD_ID}-v1.html`)).toBe(true);
    expect(second?.filename.endsWith(`-${CARD_ID_2}-v1.html`)).toBe(true);
  });
});
