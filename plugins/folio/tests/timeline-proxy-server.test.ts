import { describe, expect, it, vi } from "vitest";
import { validateRasterImageBytes } from "../server/image-sniff.js";
import {
  fetchFolioAttachmentBytes,
  hydrateFolioTimelineItem,
} from "../server/timeline-proxy.js";
import { ATTACHMENT_ERROR_PREFIXES } from "../shared/timeline-cards.js";

const SECRET_TOKEN = "desk_super_secret_token_999";

// Minimal structurally valid 1x1 PNG.
const VALID_PNG = Uint8Array.from([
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

function healthOk() {
  return new Response(JSON.stringify({ ok: true, demo: false, sdk: "1.0" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function makeBaseInput(fetchImpl: typeof fetch) {
  return {
    savedUrl: "https://folio.example",
    savedHealthUrl: "https://folio.example",
    savedToken: SECRET_TOKEN,
    env: {},
    fetchImpl,
  };
}

describe("validateRasterImageBytes", () => {
  it("accepts a real PNG and rejects SVG, HTML, and truncated PNG fakes", () => {
    expect(validateRasterImageBytes(VALID_PNG)).toEqual({
      valid: true,
      mimeType: "image/png",
      width: 1,
      height: 1,
    });
    expect(validateRasterImageBytes(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'></svg>")).valid).toBe(false);
    expect(validateRasterImageBytes(new TextEncoder().encode("<html><script>alert(1)</script></html>")).valid).toBe(false);
    // Signature-only fake PNG
    expect(validateRasterImageBytes(VALID_PNG.slice(0, 12)).valid).toBe(false);

    // Valid minimal JPEG (SOI + SOF0 1x1 + SOS + 1 byte + EOI)
    const validJpeg = Uint8Array.from([
      0xff, 0xd8,
      0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
      0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
      0x7f,
      0xff, 0xd9,
    ]);
    expect(validateRasterImageBytes(validJpeg)).toEqual({
      valid: true,
      mimeType: "image/jpeg",
      width: 1,
      height: 1,
    });

    // Valid minimal GIF89a 1x1
    const validGif = Uint8Array.from([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
      0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00,
      0x00, 0x00, 0x00, 0xff, 0xff, 0xff,
      0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
      0x02, 0x02, 0x44, 0x01, 0x00,
      0x3b,
    ]);
    expect(validateRasterImageBytes(validGif)).toEqual({
      valid: true,
      mimeType: "image/gif",
      width: 1,
      height: 1,
    });

    // WebP with VP8X only (no VP8 /VP8L/ANMF frame chunk) must be rejected [I1]
    const vp8xOnlyWebp = Uint8Array.from([
      0x52, 0x49, 0x46, 0x46, 0x16, 0x00, 0x00, 0x00,
      0x57, 0x45, 0x42, 0x50,
      0x56, 0x50, 0x38, 0x58, 0x0a, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    ]);
    expect(validateRasterImageBytes(vp8xOnlyWebp).valid).toBe(false);

    // Valid minimal WebP containing VP8 frame chunk
    const validWebp = Uint8Array.from([
      0x52, 0x49, 0x46, 0x46, 0x18, 0x00, 0x00, 0x00,
      0x57, 0x45, 0x42, 0x50,
      0x56, 0x50, 0x38, 0x20, 0x0c, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x9d, 0x01, 0x2a, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00,
    ]);
    expect(validateRasterImageBytes(validWebp)).toEqual({ valid: true, mimeType: "image/webp" });

    // Valid minimal AVIF container (ftyp + data box)
    const validAvif = Uint8Array.from([
      0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x08, 0x6d, 0x64, 0x61, 0x74,
    ]);
    expect(validateRasterImageBytes(validAvif)).toEqual({ valid: true, mimeType: "image/avif" });
  });
});

describe("fetchFolioAttachmentBytes security proxy", () => {
  it("does not send a saved preview bearer to a different health override", async () => {
    const visited: string[] = [];
    await expect(fetchFolioAttachmentBytes({
      savedUrl: "https://folio.example",
      savedHealthUrl: "https://another.example",
      savedToken: "desk_fixture",
      taskId: "tsk_fixture",
      attachmentId: "att_fixture",
      fetchImpl: async (url, init) => {
        visited.push(url);
        expect(Object.keys(init.headers ?? {}).map((header) => header.toLowerCase())).not.toContain("authorization");
        return Response.json({ ok: true, demo: false, sdk: "test", siteId: "another-site" });
      },
    })).rejects.toThrow(/实际 API 地址不匹配/);
    expect(visited).toEqual(["https://another.example/health"]);
  });
  it("returns valid raster bytes and sends Bearer token with manual redirect & omit credentials", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith("/health")) return healthOk();
      return new Response(VALID_PNG, { status: 200, headers: { "content-type": "image/png" } });
    }) as unknown as typeof fetch;

    const bytes = await fetchFolioAttachmentBytes({
      ...makeBaseInput(fetchMock),
      taskId: "tsk_Azv1",
      attachmentId: "att_Img1",
    });
    expect(bytes).toEqual(VALID_PNG);
    const attCall = calls.find((c) => c.url.includes("/attachments/att_Img1"));
    expect(attCall?.init?.redirect).toBe("manual");
    expect(attCall?.init?.credentials).toBe("omit");
  });

  it("rejects redirects and never leaks the Folio token in error messages", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith("/health")) return healthOk();
      return new Response("", { status: 302, headers: { location: "https://evil.example/steal" } });
    }) as unknown as typeof fetch;

    await expect(
      fetchFolioAttachmentBytes({
        ...makeBaseInput(fetchMock),
        taskId: "tsk_Azv1",
        attachmentId: "att_Img1",
      }),
    ).rejects.toThrow(ATTACHMENT_ERROR_PREFIXES.redirect);

    const fetch401 = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith("/health")) return healthOk();
      return new Response(`bad token ${SECRET_TOKEN}`, { status: 401 });
    }) as unknown as typeof fetch;

    let errMsg = "";
    try {
      await fetchFolioAttachmentBytes({
        ...makeBaseInput(fetch401),
        taskId: "tsk_Azv1",
        attachmentId: "att_Img1",
      });
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    expect(errMsg).toContain(ATTACHMENT_ERROR_PREFIXES.unauthorized);
    expect(errMsg).not.toContain(SECRET_TOKEN);
  });

  it("enforces streaming byte limit ignoring spoofed Content-Length and cancels reader", async () => {
    let canceled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64));
      },
      cancel() {
        canceled = true;
      },
    });
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith("/health")) return healthOk();
      return new Response(stream as unknown as ConstructorParameters<typeof Response>[0], {
        status: 200,
        headers: {
          "content-type": "image/png",
          "content-length": "10", // Spoofed tiny header
        },
      });
    }) as unknown as typeof fetch;

    await expect(
      fetchFolioAttachmentBytes({
        ...makeBaseInput(fetchMock),
        taskId: "tsk_Azv1",
        attachmentId: "att_Big1",
        maxBytes: 128,
      }),
    ).rejects.toThrow(ATTACHMENT_ERROR_PREFIXES.tooLarge);
    expect(canceled).toBe(true);
  });

  it("rejects SVG disguised with image/png Content-Type", async () => {
    const svg = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith("/health")) return healthOk();
      return new Response(svg, { status: 200, headers: { "content-type": "image/png" } });
    }) as unknown as typeof fetch;

    await expect(
      fetchFolioAttachmentBytes({
        ...makeBaseInput(fetchMock),
        taskId: "tsk_Azv1",
        attachmentId: "att_Fake1",
      }),
    ).rejects.toThrow(ATTACHMENT_ERROR_PREFIXES.notRaster);
  });

  it("rejects path traversal and invalid IDs before issuing network calls", async () => {
    const fetchMock = vi.fn() as unknown as typeof fetch;
    await expect(
      fetchFolioAttachmentBytes({
        ...makeBaseInput(fetchMock),
        taskId: "../etc/passwd",
        attachmentId: "att_1",
      }),
    ).rejects.toThrow(ATTACHMENT_ERROR_PREFIXES.invalidInput);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("hydrateFolioTimelineItem REST mappings", () => {
  it("falls back to /comments?full=true when single comment GET returns 404", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/health")) return healthOk();
      if (url.endsWith("/comments/cmt_1")) {
        return new Response(JSON.stringify({ error: { code: "not_found" } }), { status: 404 });
      }
      if (url.endsWith("/comments?full=true&limit=100")) {
        return new Response(
          JSON.stringify({
            comments: [
              { id: "cmt_1", body: "完整评论正文", kind: "decision", scope: "stage", attachmentIds: ["att_1"] },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/tasks/tsk_1")) {
        return new Response(
          JSON.stringify({
            attachments: [{ id: "att_1", filename: "snap.png", mimeType: "image/png", sizeBytes: 1200 }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const res = await hydrateFolioTimelineItem({
      ...makeBaseInput(fetchMock),
      taskId: "tsk_1",
      action: "add_comment",
      entityId: "cmt_1",
    });
    expect(res.result.state).toBe("ready");
    if (res.result.state === "ready") {
      expect(res.result.data.body).toBe("完整评论正文");
      expect(res.result.data.scopeLabel).toBe("本阶段");
      expect(res.result.data.attachments[0]?.filename).toBe("snap.png");
    }
  });

  it("maps submit_review_brief to activeBrief only when id matches or entityId is omitted [B3]", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/health")) return healthOk();
      if (url.endsWith("/briefs/brf_OLD")) return new Response("{}", { status: 404 });
      if (url.endsWith("/tasks/tsk_1")) {
        return new Response(
          JSON.stringify({
            activeBrief: {
              id: "brf_NEW",
              kind: "plan",
              approvalEffect: "complete_stage",
              bottomLine: "新简报内容",
              sections: [{ id: "s1", heading: "新分节", body: "不应顶替旧卡片" }],
            },
            briefs: [],
            attachments: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    // Historical brf_OLD must NOT be overwritten by brf_NEW activeBrief!
    const oldRes = await hydrateFolioTimelineItem({
      ...makeBaseInput(fetchMock),
      taskId: "tsk_1",
      action: "submit_review_brief",
      entityId: "brf_OLD",
    });
    expect(oldRes.result.state).toBe("not_found");

    // When no entityId is provided, activeBrief is allowed.
    const anyRes = await hydrateFolioTimelineItem({
      ...makeBaseInput(fetchMock),
      taskId: "tsk_1",
      action: "submit_review_brief",
    });
    expect(anyRes.result.state).toBe("ready");
    if (anyRes.result.state === "ready") {
      expect(anyRes.result.data.briefBottomLine).toBe("新简报内容");
    }
  });

  it("paginates comments with limit=100 and returns not_found when missing [B3]", async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.endsWith("/health")) return healthOk();
      if (url.includes("/comments/cmt_old25")) return new Response("{}", { status: 404 });
      if (url.includes("comments?full=true&limit=100") && !url.includes("beforeId=")) {
        return new Response(
          JSON.stringify({
            comments: [{ id: "cmt_recent", body: "recent" }],
            hasMore: true,
            nextBeforeId: "cmt_cursor2",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("beforeId=cmt_cursor2")) {
        return new Response(
          JSON.stringify({
            comments: [{ id: "cmt_old25", body: "找到了第 25 条旧评论", kind: "review" }],
            hasMore: false,
            nextBeforeId: null,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    const found = await hydrateFolioTimelineItem({
      ...makeBaseInput(fetchMock),
      taskId: "tsk_1",
      action: "add_comment",
      entityId: "cmt_old25",
    });
    expect(requestedUrls.some((u) => u.includes("limit=100"))).toBe(true);
    expect(found.result.state).toBe("ready");
    if (found.result.state === "ready") {
      expect(found.result.data.body).toBe("找到了第 25 条旧评论");
    }

    // Missing entityId on add_comment returns not_found (never grabs unrelated comments[last])
    const noId = await hydrateFolioTimelineItem({
      ...makeBaseInput(fetchMock),
      taskId: "tsk_1",
      action: "add_comment",
    });
    expect(noId.result.state).toBe("not_found");
  });

  it("matches taskBody.runs on /runs/:runId 404 and never leaks current task.nextAction [B3]", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/health")) return healthOk();
      if (url.includes("/runs/")) return new Response("{}", { status: 404 });
      if (url.endsWith("/tasks/tsk_1")) {
        return new Response(
          JSON.stringify({
            task: { id: "tsk_1", nextAction: "当前任务最新下一步（不应泄漏到历史 run）" },
            stages: [{ id: "stg_1", name: "实现与自测" }],
            runs: [{ id: "run_hist", taskStageId: "stg_1", deliverySummary: "历史交付摘要", nextAction: "进入审查" }],
            attachments: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;

    const hit = await hydrateFolioTimelineItem({
      ...makeBaseInput(fetchMock),
      taskId: "tsk_1",
      action: "deliver_stage",
      stageRunId: "run_hist",
    });
    expect(hit.result.state).toBe("ready");
    if (hit.result.state === "ready") {
      expect(hit.result.data.summary).toBe("历史交付摘要");
      expect(hit.result.data.fromStage).toBe("实现与自测");
      expect(hit.result.data.nextAction).toBe("进入审查");
    }

    const miss = await hydrateFolioTimelineItem({
      ...makeBaseInput(fetchMock),
      taskId: "tsk_1",
      action: "reject_stage",
      stageRunId: "run_missing",
    });
    expect(miss.result.state).toBe("not_found");
  });

  it("handles add_evidence, 403/404, missing_token, and fast-rejects PDF Content-Type [I3][I4]", async () => {
    const evFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/health")) return healthOk();
      if (url.endsWith("/evidences")) {
        return new Response(
          JSON.stringify({ evidences: [{ id: "evd_1", kind: "test", status: "pass", title: "单测", command: "npm test", body: "all green" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 403, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    const evRes = await hydrateFolioTimelineItem({
      ...makeBaseInput(evFetch),
      taskId: "tsk_1",
      action: "add_evidence",
      entityId: "evd_1",
    });
    expect(evRes.result.state).toBe("ready");

    const noTokenRes = await hydrateFolioTimelineItem({
      savedUrl: "https://folio.example",
      savedHealthUrl: "https://folio.example",
      savedToken: "",
      env: { FOLIO_CONFIG_PATH: "/nonexistent/folio.json" },
      fetchImpl: evFetch,
      taskId: "tsk_1",
      action: "add_comment",
      entityId: "cmt_1",
    });
    expect(noTokenRes.result.state).toBe("missing_token");

    let pdfCanceled = false;
    const pdfFetch = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith("/health")) return healthOk();
      const stream = new ReadableStream<Uint8Array>({
        cancel() {
          pdfCanceled = true;
        },
      });
      return new Response(stream as unknown as ConstructorParameters<typeof Response>[0], {
        status: 200,
        headers: { "content-type": "application/pdf" },
      });
    }) as unknown as typeof fetch;

    await expect(
      fetchFolioAttachmentBytes({
        ...makeBaseInput(pdfFetch),
        taskId: "tsk_1",
        attachmentId: "att_pdf1",
      }),
    ).rejects.toThrow(ATTACHMENT_ERROR_PREFIXES.notRaster);
    expect(pdfCanceled).toBe(true);
  });
});
