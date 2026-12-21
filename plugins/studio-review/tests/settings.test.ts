import { describe, expect, it } from "vitest";
import {
  DEFAULT_DROP_BASE_URL,
  DEFAULT_DROP_ROOT,
  DEFAULT_KITS_ROOT,
  DEFAULT_MAX_BUNDLES,
  DEFAULT_STUDIO_SETTINGS,
  buildDropPreviewUrl,
  sanitizeHttpUrl,
  validateConfiguredPath,
  validateDropBaseUrl,
  validateMaxBundles,
  validateStudioSettingsDraft,
} from "../shared/settings.js";

describe("studio-review settings validation and portable defaults", () => {
  it("uses portable tilde defaults with zero hardcoded user paths", () => {
    expect(DEFAULT_DROP_ROOT).toBe("~/Public/drop");
    expect(DEFAULT_KITS_ROOT).toBe("~/paseo-scratch/content-factory/kits");
    expect(DEFAULT_DROP_BASE_URL).toBe("http://localhost");
    expect(DEFAULT_MAX_BUNDLES).toBe(40);
    expect(validateStudioSettingsDraft(DEFAULT_STUDIO_SETTINGS)).toEqual({
      ok: true,
      value: DEFAULT_STUDIO_SETTINGS,
    });
  });

  it("rejects traversal, bare root/tilde, NUL chars, leading dash, and backslashes in configured roots", () => {
    expect(validateConfiguredPath("", "Drop root").ok).toBe(false);
    expect(validateConfiguredPath("/", "Drop root").ok).toBe(false);
    expect(validateConfiguredPath("//", "Drop root").ok).toBe(false);
    expect(validateConfiguredPath("///", "Drop root").ok).toBe(false);
    expect(validateConfiguredPath("~", "Drop root").ok).toBe(false);
    expect(validateConfiguredPath("~/", "Drop root").ok).toBe(false);
    expect(validateConfiguredPath("~//", "Drop root").ok).toBe(false);
    expect(validateConfiguredPath("~///", "Drop root").ok).toBe(false);
    expect(validateConfiguredPath("relative/path", "Drop root").ok).toBe(false);
    expect(validateConfiguredPath("~/Public/../etc", "Drop root").ok).toBe(false);
    expect(validateConfiguredPath("~/Public/\u0000drop", "Drop root").ok).toBe(false);
    expect(validateConfiguredPath("/tmp/-evil", "Drop root").ok).toBe(false);
    expect(validateConfiguredPath("-/tmp/drop", "Drop root").ok).toBe(false);
    expect(validateConfiguredPath("~/Public\\drop", "Drop root").ok).toBe(false);

    expect(validateConfiguredPath("~/Public/drop/", "Drop root")).toEqual({
      ok: true,
      value: "~/Public/drop",
    });
    expect(validateConfiguredPath("/var/studio/drop/", "Drop root")).toEqual({
      ok: true,
      value: "/var/studio/drop",
    });
  });

  it("validates dropBaseUrl protocol and strips trailing slashes", () => {
    expect(validateDropBaseUrl("http://localhost/")).toEqual({ ok: true, value: "http://localhost" });
    expect(validateDropBaseUrl("https://files.private/drop///")).toEqual({
      ok: true,
      value: "https://files.private/drop",
    });
    expect(validateDropBaseUrl("javascript:alert(1)").ok).toBe(false);
    expect(validateDropBaseUrl("data:text/html,hi").ok).toBe(false);
    expect(validateDropBaseUrl("file:///tmp").ok).toBe(false);
    expect(validateDropBaseUrl("http://user:pass@localhost").ok).toBe(false);
    expect(validateDropBaseUrl("http://localhost?foo=1").ok).toBe(false);
    expect(validateDropBaseUrl("http://localhost#frag").ok).toBe(false);
  });

  it("validates maxBundles range and integers", () => {
    expect(validateMaxBundles(1)).toEqual({ ok: true, value: 1 });
    expect(validateMaxBundles("200")).toEqual({ ok: true, value: 200 });
    expect(validateMaxBundles(0).ok).toBe(false);
    expect(validateMaxBundles(201).ok).toBe(false);
    expect(validateMaxBundles(12.5).ok).toBe(false);
    expect(validateMaxBundles("abc").ok).toBe(false);
  });

  it("sanitizes HTTP(S) URLs and builds URL-encoded drop preview links", () => {
    expect(sanitizeHttpUrl("https://example.com/a/b")).toBe("https://example.com/a/b");
    expect(sanitizeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeHttpUrl("data:image/svg+xml,<svg/>")).toBeNull();
    expect(sanitizeHttpUrl("http://admin:pw@example.com")).toBeNull();

    expect(buildDropPreviewUrl("http://localhost/", "content-factory/kit 01", "cover-16x9.png")).toBe(
      "http://localhost/content-factory/kit%2001/cover-16x9.png",
    );
    expect(buildDropPreviewUrl("http://localhost", "../escape")).toBeNull();
  });
});
