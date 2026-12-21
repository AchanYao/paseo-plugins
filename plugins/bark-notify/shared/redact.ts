import { DEFAULT_BARK_SERVER_URL } from "./contract.js";

const CONTROL_CHARS_REGEX = /[\u0000-\u001F\u007F]/;
const URL_IN_TEXT_REGEX = /https?:\/\/[^\s"'<>)\]]+/gi;
const IPV4_MAPPED_HEX_REGEX = /^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i;
const IPV4_MAPPED_DOTTED_REGEX = /^::(?:ffff:)?(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i;
const IPV6_LINK_LOCAL_REGEX = /^fe[89ab][0-9a-f]:/i;

const BLOCKED_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
  "100.100.100.200",
  "fd00:ec2::254",
  "fd00:ec2:0:0:0:0:0:254",
]);

export type ValidatedUrlResult =
  | { ok: true; url: string; parsed: URL }
  | { ok: false; message: string };

export function bareHostname(hostname: string): string {
  const lower = hostname.trim().toLowerCase();
  const unbracketed =
    lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
  return unbracketed.replace(/\.+$/, "");
}

function extractMappedIpv4(host: string): string | null {
  const dotted = IPV4_MAPPED_DOTTED_REGEX.exec(host);
  if (dotted?.[1]) {
    return dotted[1];
  }
  const hex = IPV4_MAPPED_HEX_REGEX.exec(host);
  if (hex?.[1] && hex?.[2]) {
    const hi = Number.parseInt(hex[1], 16);
    const lo = Number.parseInt(hex[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

function isBlockedIpv4OrHost(host: string): boolean {
  if (BLOCKED_METADATA_HOSTS.has(host)) return true;
  if (host.startsWith("169.254.")) return true;
  return false;
}

export function isBlockedMetadataHost(hostname: string): boolean {
  const host = bareHostname(hostname);
  if (!host) return false;
  if (isBlockedIpv4OrHost(host)) return true;
  if (IPV6_LINK_LOCAL_REGEX.test(host)) return true;
  const mappedIpv4 = extractMappedIpv4(host);
  if (mappedIpv4 && isBlockedIpv4OrHost(mappedIpv4)) return true;
  return false;
}

function safeDecodeURIComponent(
  segment: string,
): { ok: true; value: string } | { ok: false; message: string } {
  try {
    return { ok: true, value: decodeURIComponent(segment) };
  } catch {
    return { ok: false, message: "Bark URL 包含非法的百分号编码。" };
  }
}

export function validateHttpUrl(
  raw: string,
  label: string,
  options?: { allowQuery?: boolean },
): ValidatedUrlResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, message: `${label}不能为空。` };
  }
  if (CONTROL_CHARS_REGEX.test(trimmed)) {
    return { ok: false, message: `${label}不能包含控制字符或换行。` };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, message: `${label}不是合法的 URL。` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, message: `${label}必须使用 http:// 或 https:// 协议。` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, message: `${label}不能在 URL 中包含用户名或密码。` };
  }
  if (parsed.hash || trimmed.includes("#")) {
    return { ok: false, message: `${label}不能包含 # 片段。` };
  }
  if (!options?.allowQuery && (parsed.search || trimmed.includes("?"))) {
    return { ok: false, message: `${label}不能包含查询参数。` };
  }
  if (isBlockedMetadataHost(parsed.hostname)) {
    return { ok: false, message: `已拦截链路本地或云元数据地址（SSRF 防护）。` };
  }
  const cleanHost = bareHostname(parsed.hostname);
  const formattedHost = cleanHost.includes(":") ? `[${cleanHost}]` : cleanHost;
  const portPart = parsed.port ? `:${parsed.port}` : "";
  const normalizedOrigin = `${parsed.protocol}//${formattedHost}${portPart}`;
  const cleanPathname =
    parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
  const normalized = `${normalizedOrigin}${cleanPathname}${options?.allowQuery ? parsed.search : ""}`;
  return { ok: true, url: normalized, parsed };
}

/**
 * Redacts any HTTP(S) URL down to `origin/***` when any path, query, fragment, or userinfo exists,
 * so Bark device keys and webhook path/query secrets never leak into logs or UI readbacks.
 */
export function redactUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "[redacted-url]";
    }
    const cleanHost = bareHostname(parsed.hostname);
    const formattedHost = cleanHost.includes(":") ? `[${cleanHost}]` : cleanHost;
    const portPart = parsed.port ? `:${parsed.port}` : "";
    const normalizedOrigin = `${parsed.protocol}//${formattedHost}${portPart}`;
    const hasPath = parsed.pathname !== "" && parsed.pathname !== "/";
    const hasSecretPart =
      hasPath ||
      Boolean(parsed.search) ||
      Boolean(parsed.hash) ||
      Boolean(parsed.username) ||
      Boolean(parsed.password) ||
      trimmed.includes("?") ||
      trimmed.includes("#");
    return hasSecretPart ? `${normalizedOrigin}/***` : normalizedOrigin;
  } catch {
    return "[invalid-url]";
  }
}

export function validateBarkKey(rawKey: string): { ok: true; key: string } | { ok: false; message: string } {
  const trimmed = rawKey.trim();
  if (!trimmed) {
    return { ok: true, key: "" };
  }
  if (CONTROL_CHARS_REGEX.test(trimmed)) {
    return { ok: false, message: "Bark Key 不能包含控制字符或换行。" };
  }
  if (/[/?#\s\\]/.test(trimmed)) {
    return { ok: false, message: "Bark Key 格式无效（不能包含空格、斜杠或查询符号）。" };
  }
  if (trimmed.length > 256) {
    return { ok: false, message: "Bark Key 长度超出上限。" };
  }
  return { ok: true, key: trimmed };
}

/**
 * Resolves a Bark server URL + Bark key input where the user may either:
 * 1) enter `barkServerUrl` (e.g. `https://api.day.app` or `https://bark.example.com/subpath`) and a bare `barkKey`, OR
 * 2) paste a full Bark push URL `http(s)://host[:port]/[prefix/]<deviceKey>` into the masked Bark Key input
 *    (or `https://api.day.app/<deviceKey>` into `barkServerUrl`).
 *
 * Returns normalized `{ barkServerUrl, barkKey }` with the device key stripped out of `barkServerUrl`.
 */
export function resolveBarkEndpointConfig(input: {
  rawServerUrl: string;
  previousServerUrl: string;
  previousBarkKey: string;
  typedBarkKey: string | null;
}):
  | {
      ok: true;
      barkServerUrl: string;
      barkKey: string;
      clearedPreviousKeyOnServerChange: boolean;
      extractedFromFullUrl: boolean;
    }
  | { ok: false; message: string } {
  let candidateServer = input.rawServerUrl.trim() || DEFAULT_BARK_SERVER_URL;
  let extractedKeyFromUrl: string | null = null;

  // Case A: User pasted a full `http(s)://host[:port]/[prefix/]<key>` into the masked Bark Key field.
  if (input.typedBarkKey !== null && /^https?:\/\//i.test(input.typedBarkKey.trim())) {
    const check = validateHttpUrl(input.typedBarkKey, "Bark 推送地址", { allowQuery: false });
    if (!check.ok) return check;
    const segments = check.parsed.pathname.split("/").filter(Boolean);
    if (segments.length === 0) {
      return {
        ok: false,
        message: "粘贴的 Bark URL 未包含设备 Key（示例：https://api.day.app/<你的Key>）。",
      };
    }
    if (bareHostname(check.parsed.hostname) === "api.day.app" && segments.length > 1) {
      return {
        ok: false,
        message: "官方 api.day.app 推送地址应仅包含单段设备 Key（https://api.day.app/<Key>）。",
      };
    }
    const decoded = safeDecodeURIComponent(segments[segments.length - 1]!);
    if (!decoded.ok) return decoded;
    const keyCheck = validateBarkKey(decoded.value);
    if (!keyCheck.ok) return keyCheck;
    const prefixSegments = segments.slice(0, -1);
    const prefixPath = prefixSegments.length > 0 ? `/${prefixSegments.join("/")}` : "";
    const cleanHost = bareHostname(check.parsed.hostname);
    const formattedHost = cleanHost.includes(":") ? `[${cleanHost}]` : cleanHost;
    const portPart = check.parsed.port ? `:${check.parsed.port}` : "";
    candidateServer = `${check.parsed.protocol}//${formattedHost}${portPart}${prefixPath}`;
    extractedKeyFromUrl = keyCheck.key;
  }

  const serverCheck = validateHttpUrl(candidateServer, "Bark 服务器地址", { allowQuery: false });
  if (!serverCheck.ok) return serverCheck;

  let normalizedServerUrl = serverCheck.url;
  const serverHost = bareHostname(serverCheck.parsed.hostname);
  const serverSegments = serverCheck.parsed.pathname.split("/").filter(Boolean);

  // Case B: Official api.day.app never has a server subpath — 1 segment is a pasted key, >1 is invalid.
  if (serverHost === "api.day.app" && serverSegments.length > 0) {
    if (serverSegments.length > 1) {
      return {
        ok: false,
        message: "官方 api.day.app 服务器地址不应包含多级路径（请填写 https://api.day.app）。",
      };
    }
    if (extractedKeyFromUrl === null) {
      const decoded = safeDecodeURIComponent(serverSegments[0]!);
      if (!decoded.ok) return decoded;
      const keyCheck = validateBarkKey(decoded.value);
      if (!keyCheck.ok) return keyCheck;
      extractedKeyFromUrl = keyCheck.key;
    }
    normalizedServerUrl = "https://api.day.app";
  }

  const prevServerCheck = validateHttpUrl(
    input.previousServerUrl.trim() || DEFAULT_BARK_SERVER_URL,
    "旧 Bark 服务器地址",
    { allowQuery: false },
  );
  const normalizedPrevServer = prevServerCheck.ok
    ? prevServerCheck.url
    : input.previousServerUrl.trim();
  const serverChanged = normalizedServerUrl !== normalizedPrevServer;

  if (extractedKeyFromUrl !== null) {
    return {
      ok: true,
      barkServerUrl: normalizedServerUrl,
      barkKey: extractedKeyFromUrl,
      clearedPreviousKeyOnServerChange: false,
      extractedFromFullUrl: true,
    };
  }

  if (input.typedBarkKey !== null) {
    const keyCheck = validateBarkKey(input.typedBarkKey);
    if (!keyCheck.ok) return keyCheck;
    return {
      ok: true,
      barkServerUrl: normalizedServerUrl,
      barkKey: keyCheck.key,
      clearedPreviousKeyOnServerChange: false,
      extractedFromFullUrl: false,
    };
  }

  if (serverChanged && input.previousBarkKey) {
    return {
      ok: true,
      barkServerUrl: normalizedServerUrl,
      barkKey: "",
      clearedPreviousKeyOnServerChange: true,
      extractedFromFullUrl: false,
    };
  }

  return {
    ok: true,
    barkServerUrl: normalizedServerUrl,
    barkKey: input.previousBarkKey.trim(),
    clearedPreviousKeyOnServerChange: false,
    extractedFromFullUrl: false,
  };
}

export function buildBarkPushTarget(
  barkServerUrl: string,
  barkKey: string,
): { ok: true; requestUrl: string; redactedTarget: string } | { ok: false; message: string } {
  const keyCheck = validateBarkKey(barkKey);
  if (!keyCheck.ok) return keyCheck;
  if (!keyCheck.key) {
    return { ok: false, message: "尚未配置 Bark Key。" };
  }
  const serverCheck = validateHttpUrl(
    barkServerUrl.trim() || DEFAULT_BARK_SERVER_URL,
    "Bark 服务器地址",
    { allowQuery: false },
  );
  if (!serverCheck.ok) return serverCheck;

  const base = serverCheck.url.replace(/\/+$/, "");
  const requestUrl = `${base}/${encodeURIComponent(keyCheck.key)}`;
  return {
    ok: true,
    requestUrl,
    redactedTarget: redactUrl(requestUrl),
  };
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Strips known secrets (raw and URL-encoded), redacts any embedded http(s) URLs down to `origin/***`,
 * removes control characters, and caps length so error logs and UI readbacks never leak keys or SSRF bodies.
 */
export function redactSensitiveText(
  rawText: string,
  secrets: readonly (string | undefined | null)[] = [],
  options?: number | { maxLength?: number; preserveNewlines?: boolean },
): string {
  if (!rawText) return "";
  const maxLength =
    typeof options === "number" ? options : (options?.maxLength ?? 220);
  const preserveNewlines =
    typeof options === "object" && options?.preserveNewlines === true;

  let sanitized = preserveNewlines
    ? rawText
        .replace(/\r\n?/g, "\n")
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]+/g, " ")
        .trim()
    : rawText.replace(/[\u0000-\u001F\u007F]+/g, " ").trim();

  sanitized = sanitized.replace(URL_IN_TEXT_REGEX, (matched) => redactUrl(matched));

  const variants = new Set<string>();
  for (const item of secrets) {
    const trimmed = typeof item === "string" ? item.trim() : "";
    if (trimmed.length >= 3) {
      variants.add(trimmed);
      const encoded = encodeURIComponent(trimmed);
      if (encoded.length >= 3) variants.add(encoded);
    }
  }

  const ordered = [...variants].sort((a, b) => b.length - a.length);
  for (const secret of ordered) {
    sanitized = sanitized.replace(new RegExp(escapeRegExp(secret), "g"), "***");
  }

  if (sanitized.length > maxLength) {
    return `${sanitized.slice(0, maxLength)}…`;
  }
  return sanitized;
}
