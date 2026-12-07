import { describe, expect, it } from "vitest";
import { openEnabledForStatus, siteModeLabel, statusColor, statusLabel } from "../client/presentation.js";

describe("status presentation", () => {
  it("names the three states and their theme colors", () => {
    expect(statusLabel("online")).toBe("在线");
    expect(statusLabel("offline")).toBe("离线");
    expect(statusLabel("error")).toBe("异常");
    expect(statusColor("online")).toBe("statusSuccess");
    expect(statusColor("offline")).toBe("statusWarning");
    expect(statusColor("error")).toBe("statusDanger");
    expect(siteModeLabel(false)).toBe("日常");
    expect(siteModeLabel(true)).toBe("示例");
  });

  it("keeps Open Folio available when the probe is offline but the URL is legal", () => {
    expect(openEnabledForStatus({ url: "http://127.0.0.1:47321" })).toBe(true);
    expect(openEnabledForStatus({ url: "" })).toBe(false);
    expect(openEnabledForStatus({ url: "ftp://example.com" })).toBe(false);
  });
});
