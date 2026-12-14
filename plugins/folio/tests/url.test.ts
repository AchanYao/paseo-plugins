import { describe, expect, it } from "vitest";
import {
  DEFAULT_FOLIO_URL,
  canOpenFolio,
  normalizeFolioUrl,
  resolveEndpoints,
  validateSettingsDraft,
} from "../shared/url.js";

describe("normalizeFolioUrl", () => {
  it("strips trailing slashes and keeps a non-root path", () => {
    expect(normalizeFolioUrl("http://127.0.0.1:47321/", "Folio 地址")).toEqual({
      ok: true,
      url: "http://127.0.0.1:47321",
    });
    expect(normalizeFolioUrl("https://example.com/folio///", "Folio 地址")).toEqual({
      ok: true,
      url: "https://example.com/folio",
    });
  });

  it("rejects protocols other than http and https", () => {
    expect(normalizeFolioUrl("ftp://example.com", "Folio 地址")).toEqual({
      ok: false,
      message: "Folio 地址必须使用 http:// 或 https://。",
    });
    expect(normalizeFolioUrl("javascript:alert(1)", "Folio 地址").ok).toBe(false);
  });

  it("rejects userinfo, query, and fragment", () => {
    expect(normalizeFolioUrl("http://user:secret@127.0.0.1:47321", "Folio 地址").ok).toBe(false);
    expect(normalizeFolioUrl("http://127.0.0.1:47321/folio?x=1", "Folio 地址").ok).toBe(false);
    expect(normalizeFolioUrl("http://127.0.0.1:47321/folio#panel", "Folio 地址").ok).toBe(false);
  });

  it("rejects an empty query or fragment separator instead of stripping it", () => {
    expect(normalizeFolioUrl("http://127.0.0.1:47824/?", "Folio 地址")).toEqual({
      ok: false,
      message: "Folio 地址不能包含查询参数。",
    });
    expect(normalizeFolioUrl("http://127.0.0.1:47824/#", "健康检查地址")).toEqual({
      ok: false,
      message: "健康检查地址不能包含片段。",
    });
  });
});

describe("resolveEndpoints", () => {
  it("uses the default address when saved values are blank", () => {
    expect(resolveEndpoints({ savedUrl: "  ", savedHealthUrl: "" })).toEqual({
      ok: true,
      url: DEFAULT_FOLIO_URL,
      healthUrl: DEFAULT_FOLIO_URL,
      urlSource: "default",
    });
  });

  it("prefers env over saved over default and does not invent a health URL from a rejected value", () => {
    expect(resolveEndpoints({
      savedUrl: "http://example.com/app/",
      savedHealthUrl: "",
      envUrl: "http://10.1.2.3:47321/",
      envHealthUrl: "   ",
    })).toEqual({
      ok: true,
      url: "http://10.1.2.3:47321",
      healthUrl: "http://10.1.2.3:47321",
      urlSource: "plugin_env",
    });
    expect(resolveEndpoints({
      savedUrl: "http://example.com/app/",
      savedHealthUrl: "http://127.0.0.1:9/",
      envHealthUrl: "http://127.0.0.1:47321/",
    })).toEqual({
      ok: true,
      url: "http://example.com/app",
      healthUrl: "http://127.0.0.1:47321",
      urlSource: "settings",
    });
  });

  it("fails closed when either address is illegal", () => {
    expect(resolveEndpoints({ savedUrl: "ftp://example.com", savedHealthUrl: "" }).ok).toBe(false);
    expect(resolveEndpoints({
      savedUrl: "http://example.com",
      savedHealthUrl: "http://user:secret@127.0.0.1",
    }).ok).toBe(false);
  });
});

describe("settings draft and open gate", () => {
  it("stores a blank address as empty and normalizes a filled one", () => {
    expect(validateSettingsDraft({ url: "  ", healthUrl: " " })).toEqual({ ok: true, url: "", healthUrl: "", token: "" });
    expect(validateSettingsDraft({ url: "http://example.com/", healthUrl: "http://127.0.0.1:47321/" })).toEqual({
      ok: true,
      url: "http://example.com",
      healthUrl: "http://127.0.0.1:47321",
      token: "",
    });
    expect(validateSettingsDraft({ url: "http://example.com?x=1", healthUrl: "" }).ok).toBe(false);
  });

  it("does not accept an empty query or fragment separator for either field", () => {
    expect(validateSettingsDraft({ url: "http://127.0.0.1:47824/?", healthUrl: "" }).ok).toBe(false);
    expect(validateSettingsDraft({ url: "http://127.0.0.1:47321", healthUrl: "http://127.0.0.1:47824/#" }).ok).toBe(false);
  });

  it("allows opening only a non-empty legal URL", () => {
    expect(canOpenFolio("http://127.0.0.1:47321")).toBe(true);
    expect(canOpenFolio("")).toBe(false);
    expect(canOpenFolio("javascript:alert(1)")).toBe(false);
  });
});
