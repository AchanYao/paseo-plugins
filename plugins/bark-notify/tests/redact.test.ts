import { describe, expect, it } from "vitest";
import {
  buildBarkPushTarget,
  redactSensitiveText,
  redactUrl,
  resolveBarkEndpointConfig,
  validateBarkKey,
  validateHttpUrl,
} from "../shared/redact.js";

describe("URL validation, Bark key extraction, and SSRF/secret redaction", () => {
  it("redacts Bark keys, self-hosted subpaths, and webhook query tokens down to origin/***", () => {
    expect(redactUrl("https://api.day.app/SuperSecretBarkKey999")).toBe("https://api.day.app/***");
    expect(redactUrl("http://192.168.1.50:8080/bark/DeviceKeyAbc/")).toBe(
      "http://192.168.1.50:8080/***",
    );
    expect(redactUrl("https://oapi.dingtalk.com/robot/send?access_token=secret_tok_123")).toBe(
      "https://oapi.dingtalk.com/***",
    );
    expect(redactUrl("https://hooks.example.com")).toBe("https://hooks.example.com");
  });

  it("redacts embedded userinfo credentials and rejects non-HTTP schemes in redactUrl", () => {
    expect(redactUrl("https://user:pass@hooks.example.com/v1")).toBe("https://hooks.example.com/***");
    expect(redactUrl("file:///etc/passwd")).toBe("[redacted-url]");
    expect(redactUrl("not a url")).toBe("[invalid-url]");
  });

  it("accepts valid HTTP(S) URLs and rejects credentials, fragments, control chars, and non-HTTP schemes", () => {
    expect(validateHttpUrl("https://api.day.app/", "Bark 地址")).toEqual({
      ok: true,
      url: "https://api.day.app",
      parsed: expect.any(URL),
    });
    expect(
      validateHttpUrl("https://hooks.example.com/notify?channel=ops", "Webhook", {
        allowQuery: true,
      }).ok,
    ).toBe(true);

    expect(validateHttpUrl("javascript:alert(1)", "Webhook").ok).toBe(false);
    expect(validateHttpUrl("file:///tmp/secret", "Webhook").ok).toBe(false);
    expect(validateHttpUrl("https://admin:secret@hooks.example.com/hook", "Webhook").ok).toBe(
      false,
    );
    expect(validateHttpUrl("https://hooks.example.com/hook#frag", "Webhook").ok).toBe(false);
    expect(validateHttpUrl("https://hooks.example.com/hook\nheader:1", "Webhook").ok).toBe(false);
  });

  it("blocks AWS, GCP, Alibaba, link-local, IPv4-mapped IPv6, hex/octal IPv4, and trailing-dot cloud metadata SSRF hosts", () => {
    const awsImds = validateHttpUrl("http://169.254.169.254/latest/meta-data/", "Webhook");
    expect(awsImds.ok).toBe(false);
    if (!awsImds.ok) expect(awsImds.message).toContain("SSRF");

    expect(validateHttpUrl("http://169.254.170.2/v2/credentials", "Webhook").ok).toBe(false);
    expect(validateHttpUrl("http://[::ffff:169.254.169.254]/latest/meta-data/", "Webhook").ok).toBe(
      false,
    );
    expect(validateHttpUrl("http://[::ffff:100.100.100.200]/latest/meta-data/", "Webhook").ok).toBe(
      false,
    );
    expect(validateHttpUrl("http://0xa9fea9fe/latest/meta-data/", "Webhook").ok).toBe(false);
    expect(validateHttpUrl("http://0251.0376.0251.0376/latest/meta-data/", "Webhook").ok).toBe(
      false,
    );
    expect(validateHttpUrl("http://metadata.google.internal/computeMetadata/v1/", "Webhook").ok).toBe(
      false,
    );
    expect(
      validateHttpUrl("http://metadata.google.internal./computeMetadata/v1/", "Webhook").ok,
    ).toBe(false);
    expect(validateHttpUrl("http://metadata.goog./computeMetadata/v1/", "Webhook").ok).toBe(false);
    expect(validateHttpUrl("http://100.100.100.200/latest/meta-data/", "Webhook").ok).toBe(false);
    expect(validateHttpUrl("http://[fd00:ec2::254]/latest/meta-data/", "Webhook").ok).toBe(false);
    expect(validateHttpUrl("http://[fe80::1]:8080/hook", "Webhook").ok).toBe(false);
  });

  it("handles malformed percent-encoding without throwing URIError and normalizes api.day.app. trailing dots", () => {
    const malformedInKey = resolveBarkEndpointConfig({
      rawServerUrl: "https://api.day.app",
      previousServerUrl: "https://api.day.app",
      previousBarkKey: "",
      typedBarkKey: "https://api.day.app/100%",
    });
    expect(malformedInKey.ok).toBe(false);

    const malformedInServer = resolveBarkEndpointConfig({
      rawServerUrl: "https://api.day.app/100%",
      previousServerUrl: "https://api.day.app",
      previousBarkKey: "",
      typedBarkKey: null,
    });
    expect(malformedInServer.ok).toBe(false);

    const multiSegOfficial = resolveBarkEndpointConfig({
      rawServerUrl: "https://api.day.app/v1/MyKey",
      previousServerUrl: "https://api.day.app",
      previousBarkKey: "",
      typedBarkKey: null,
    });
    expect(multiSegOfficial.ok).toBe(false);

    const trailingDotOfficial = resolveBarkEndpointConfig({
      rawServerUrl: "https://api.day.app./DotKey123",
      previousServerUrl: "https://api.day.app",
      previousBarkKey: "",
      typedBarkKey: null,
    });
    expect(trailingDotOfficial).toEqual({
      ok: true,
      barkServerUrl: "https://api.day.app",
      barkKey: "DotKey123",
      clearedPreviousKeyOnServerChange: false,
      extractedFromFullUrl: true,
    });
  });

  it("extracts serverUrl and barkKey from pasted official and self-hosted Bark URLs", () => {
    const pastedOfficial = resolveBarkEndpointConfig({
      rawServerUrl: "https://api.day.app",
      previousServerUrl: "https://api.day.app",
      previousBarkKey: "",
      typedBarkKey: "https://api.day.app/MyDeviceKey777",
    });
    expect(pastedOfficial).toEqual({
      ok: true,
      barkServerUrl: "https://api.day.app",
      barkKey: "MyDeviceKey777",
      clearedPreviousKeyOnServerChange: false,
      extractedFromFullUrl: true,
    });

    const pastedSelfHosted = resolveBarkEndpointConfig({
      rawServerUrl: "https://api.day.app",
      previousServerUrl: "https://api.day.app",
      previousBarkKey: "OldKey",
      typedBarkKey: "https://bark.mycorp.example:8443/subpath/NewCorpKey888",
    });
    expect(pastedSelfHosted).toEqual({
      ok: true,
      barkServerUrl: "https://bark.mycorp.example:8443/subpath",
      barkKey: "NewCorpKey888",
      clearedPreviousKeyOnServerChange: false,
      extractedFromFullUrl: true,
    });
  });

  it("clears previous Bark key automatically when server URL changes without typing a new key", () => {
    const changedHost = resolveBarkEndpointConfig({
      rawServerUrl: "https://other-bark.example.com",
      previousServerUrl: "https://api.day.app",
      previousBarkKey: "MyDeviceKey777",
      typedBarkKey: null,
    });
    expect(changedHost).toEqual({
      ok: true,
      barkServerUrl: "https://other-bark.example.com",
      barkKey: "",
      clearedPreviousKeyOnServerChange: true,
      extractedFromFullUrl: false,
    });
  });

  it("builds Bark target with redacted endpoint and scrubs raw/encoded secrets + URLs from error text", () => {
    expect(validateBarkKey("bad/key").ok).toBe(false);
    const target = buildBarkPushTarget("https://api.day.app", "SecretBarkKeyXYZ");
    expect(target).toEqual({
      ok: true,
      requestUrl: "https://api.day.app/SecretBarkKeyXYZ",
      redactedTarget: "https://api.day.app/***",
    });

    const rawErr =
      "FetchError: request to https://api.day.app/SecretBarkKeyXYZ failed (token=HookSecret987, webhook=https://hooks.slack.com/services/T1/B2/HookSecret987)";
    const scrubbed = redactSensitiveText(rawErr, ["SecretBarkKeyXYZ", "HookSecret987"]);
    expect(scrubbed).not.toContain("SecretBarkKeyXYZ");
    expect(scrubbed).not.toContain("HookSecret987");
    expect(scrubbed).not.toContain("/services/T1/B2");
    expect(scrubbed).toContain("https://api.day.app/***");
    expect(scrubbed).toContain("https://hooks.slack.com/***");
  });
});
