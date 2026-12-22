export const DEFAULT_DROP_ROOT = "~/Public/drop";
export const DEFAULT_KITS_ROOT = "~/paseo-scratch/content-factory/kits";
export const DEFAULT_DROP_BASE_URL = "http://localhost";
export const DEFAULT_MAX_BUNDLES = 40;
export const MIN_MAX_BUNDLES = 1;
export const MAX_MAX_BUNDLES = 200;

export interface StudioReviewSettingsValues {
  dropRoot: string;
  kitsRoot: string;
  dropBaseUrl: string;
  maxBundles: number;
  enableAgentTools: boolean;
}

export const DEFAULT_STUDIO_SETTINGS: StudioReviewSettingsValues = {
  dropRoot: DEFAULT_DROP_ROOT,
  kitsRoot: DEFAULT_KITS_ROOT,
  dropBaseUrl: DEFAULT_DROP_BASE_URL,
  maxBundles: DEFAULT_MAX_BUNDLES,
  enableAgentTools: true,
};

export interface StudioSettingsDraft {
  dropRoot: string;
  kitsRoot: string;
  dropBaseUrl: string;
  maxBundles: string | number;
  enableAgentTools: boolean;
}

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; message: string };

const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F]/;

export function validateConfiguredPath(raw: string, fieldLabel: string): ValidationResult<string> {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, message: `${fieldLabel} cannot be empty.` };
  }
  if (CONTROL_CHAR_REGEX.test(trimmed)) {
    return { ok: false, message: `${fieldLabel} contains invalid control or NUL characters.` };
  }
  if (trimmed.startsWith("-")) {
    return { ok: false, message: `${fieldLabel} must not start with '-'.` };
  }
  if (trimmed.includes("\\")) {
    return { ok: false, message: `${fieldLabel} must use forward slashes ('/').` };
  }

  const isTilde = trimmed === "~" || trimmed.startsWith("~/");
  const isPosixAbsolute = trimmed.startsWith("/");
  if (!isTilde && !isPosixAbsolute) {
    return {
      ok: false,
      message: `${fieldLabel} must be an absolute path ('/...') or start with '~/'.`,
    };
  }

  const normalized = trimmed.replace(/\/+$/, "");
  if (!normalized || normalized === "/" || normalized === "~") {
    return {
      ok: false,
      message: `${fieldLabel} must point to a dedicated subdirectory rather than '/' or '~'.`,
    };
  }

  const segments = normalized.split("/").filter((seg) => seg.length > 0);
  if (segments.length === 0 || (isTilde && segments.length <= 1)) {
    return {
      ok: false,
      message: `${fieldLabel} must point to a dedicated subdirectory rather than '/' or '~'.`,
    };
  }
  if (segments.some((seg) => seg === "." || seg === "..")) {
    return { ok: false, message: `${fieldLabel} must not contain '.' or '..' traversal segments.` };
  }
  if (segments.some((seg) => seg.startsWith("-"))) {
    return { ok: false, message: `${fieldLabel} path segments must not start with '-'.` };
  }

  return { ok: true, value: normalized };
}

export function validateDropBaseUrl(raw: string): ValidationResult<string> {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, message: "Drop preview base URL cannot be empty." };
  }
  if (CONTROL_CHAR_REGEX.test(trimmed)) {
    return { ok: false, message: "Drop preview base URL contains invalid control characters." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, message: "Drop preview base URL must be a valid http:// or https:// URL." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, message: "Drop preview base URL must use http:// or https://." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, message: "Drop preview base URL must not contain embedded credentials." };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, message: "Drop preview base URL must not contain query parameters or hash fragments." };
  }

  const pathname = parsed.pathname.replace(/\/+$/, "");
  const normalized = `${parsed.origin}${pathname}`;
  return { ok: true, value: normalized };
}

export function validateMaxBundles(raw: string | number): ValidationResult<number> {
  const num = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isFinite(num) || !Number.isInteger(num)) {
    return { ok: false, message: `Max bundles must be an integer between ${MIN_MAX_BUNDLES} and ${MAX_MAX_BUNDLES}.` };
  }
  if (num < MIN_MAX_BUNDLES || num > MAX_MAX_BUNDLES) {
    return { ok: false, message: `Max bundles must be between ${MIN_MAX_BUNDLES} and ${MAX_MAX_BUNDLES}.` };
  }
  return { ok: true, value: num };
}

export function validateStudioSettingsDraft(
  draft: StudioSettingsDraft,
): ValidationResult<StudioReviewSettingsValues> {
  const dropRoot = validateConfiguredPath(draft.dropRoot, "Drop root");
  if (!dropRoot.ok) return dropRoot;

  const kitsRoot = validateConfiguredPath(draft.kitsRoot, "Kits root");
  if (!kitsRoot.ok) return kitsRoot;

  const dropBaseUrl = validateDropBaseUrl(draft.dropBaseUrl);
  if (!dropBaseUrl.ok) return dropBaseUrl;

  const maxBundles = validateMaxBundles(draft.maxBundles);
  if (!maxBundles.ok) return maxBundles;

  return {
    ok: true,
    value: {
      dropRoot: dropRoot.value,
      kitsRoot: kitsRoot.value,
      dropBaseUrl: dropBaseUrl.value,
      maxBundles: maxBundles.value,
      enableAgentTools: Boolean(draft.enableAgentTools),
    },
  };
}

export function sanitizeHttpUrl(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_REGEX.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  return parsed.toString();
}

export function buildDropPreviewUrl(baseUrl: string, relativePath: string, fileName?: string): string | null {
  const checkedBase = validateDropBaseUrl(baseUrl);
  if (!checkedBase.ok) return null;
  const cleanRel = relativePath.trim().replace(/^\/+|\/+$/g, "");
  if (!cleanRel) return null;
  const relSegments = cleanRel.split("/").filter(Boolean);
  if (relSegments.some((seg) => seg === "." || seg === ".." || CONTROL_CHAR_REGEX.test(seg))) {
    return null;
  }
  const encodedRel = relSegments.map((seg) => encodeURIComponent(seg)).join("/");
  if (fileName && fileName.trim()) {
    const fileSegments = fileName.trim().replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    if (fileSegments.some((seg) => seg === "." || seg === ".." || CONTROL_CHAR_REGEX.test(seg))) {
      return null;
    }
    const encodedFile = fileSegments.map((seg) => encodeURIComponent(seg)).join("/");
    return sanitizeHttpUrl(`${checkedBase.value}/${encodedRel}/${encodedFile}`);
  }
  return sanitizeHttpUrl(`${checkedBase.value}/${encodedRel}/`);
}
