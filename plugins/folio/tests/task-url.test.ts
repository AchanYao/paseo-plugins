import { describe, expect, it } from "vitest";
import { buildFolioTaskUrl, resolveFolioTaskLink } from "../shared/url.js";

describe("buildFolioTaskUrl", () => {
  it("builds a normalized task detail URL", () => {
    expect(buildFolioTaskUrl("http://127.0.0.1:47321/", "tsk_b_HCtrvD0RkU")).toEqual({
      ok: true,
      url: "http://127.0.0.1:47321/tasks/tsk_b_HCtrvD0RkU",
    });
    expect(buildFolioTaskUrl("https://folio.example.com/app///", "  tsk_abc-123  ")).toEqual({
      ok: true,
      url: "https://folio.example.com/app/tasks/tsk_abc-123",
    });
  });

  it("encodes safe special characters in a single segment task id", () => {
    expect(buildFolioTaskUrl("https://folio.example.com", "tsk:1+2")).toEqual({
      ok: true,
      url: "https://folio.example.com/tasks/tsk%3A1%2B2",
    });
  });

  it("rejects empty or invalid folio URLs", () => {
    expect(buildFolioTaskUrl("", "tsk_1")).toEqual({
      ok: false,
      message: "Folio 地址不能为空。",
    });
    expect(buildFolioTaskUrl("ftp://folio.example.com", "tsk_1").ok).toBe(false);
    expect(buildFolioTaskUrl("http://user:pw@folio.example.com", "tsk_1").ok).toBe(false);
    expect(buildFolioTaskUrl("http://folio.example.com?a=1", "tsk_1").ok).toBe(false);
    expect(buildFolioTaskUrl("http://folio.example.com#hash", "tsk_1").ok).toBe(false);
  });

  it("rejects empty, multi-segment, traversal, and control-character task ids", () => {
    expect(buildFolioTaskUrl("http://127.0.0.1:47321", "   ").ok).toBe(false);
    expect(buildFolioTaskUrl("http://127.0.0.1:47321", "tsk/1").ok).toBe(false);
    expect(buildFolioTaskUrl("http://127.0.0.1:47321", "tsk\\1").ok).toBe(false);
    expect(buildFolioTaskUrl("http://127.0.0.1:47321", "..").ok).toBe(false);
    expect(buildFolioTaskUrl("http://127.0.0.1:47321", ".").ok).toBe(false);
    expect(buildFolioTaskUrl("http://127.0.0.1:47321", "a..b").ok).toBe(false);
    expect(buildFolioTaskUrl("http://127.0.0.1:47321", "tsk_1?x=1").ok).toBe(false);
    expect(buildFolioTaskUrl("http://127.0.0.1:47321", "tsk_1#frag").ok).toBe(false);
    expect(buildFolioTaskUrl("http://127.0.0.1:47321", "tsk_1\n").ok).toBe(false);
    expect(buildFolioTaskUrl("http://127.0.0.1:47321", "tsk_\u0000").ok).toBe(false);
  });
});

describe("resolveFolioTaskLink", () => {
  it("returns a task detail target when both site URL and taskId are valid", () => {
    expect(resolveFolioTaskLink("https://folio.example.com/", "tsk_1")).toEqual({
      ok: true,
      url: "https://folio.example.com/tasks/tsk_1",
      kind: "task",
    });
  });

  it("falls back to the site root when taskId is missing or unsafe while site URL is valid", () => {
    expect(resolveFolioTaskLink("https://folio.example.com/", "")).toEqual({
      ok: true,
      url: "https://folio.example.com",
      kind: "site",
    });
    expect(resolveFolioTaskLink("https://folio.example.com/", "bad/id")).toEqual({
      ok: true,
      url: "https://folio.example.com",
      kind: "site",
    });
  });

  it("fails cleanly when the site URL is empty or invalid", () => {
    expect(resolveFolioTaskLink("", "tsk_1")).toEqual({
      ok: false,
      reason: "unconfigured",
      message: "Folio 地址不能为空。",
    });
    expect(resolveFolioTaskLink("javascript:alert(1)", "tsk_1")).toEqual({
      ok: false,
      reason: "invalid",
      message: "Folio 地址必须使用 http:// 或 https://。",
    });
  });
});
