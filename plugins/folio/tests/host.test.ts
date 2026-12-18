import { describe, expect, it } from "vitest";
import { applyHostIdentity, readHostIdentity } from "../server/host.js";

describe("host identity", () => {
  it("reads the self identity from the daemon host directory", async () => {
    const identity = await readHostIdentity({
      hosts: {
        list: async () => ({ self: { serverId: " host-1 ", label: " Mac " } }),
      },
    });
    expect(identity).toEqual({ hostId: "host-1", hostLabel: "Mac" });
  });

  it("returns nothing when the directory is missing or fails", async () => {
    expect(await readHostIdentity(undefined)).toEqual({});
    expect(await readHostIdentity({})).toEqual({});
    expect(await readHostIdentity({ hosts: { list: async () => null } })).toEqual({});
    expect(
      await readHostIdentity({
        hosts: {
          list: async () => {
            throw new Error("daemon offline");
          },
        },
      }),
    ).toEqual({});
  });

  it("fills a missing host id and label only from the matching host", () => {
    expect(applyHostIdentity({}, { hostId: "host-1", hostLabel: "Mac" })).toEqual({
      hostId: "host-1",
      hostLabel: "Mac",
    });
    expect(applyHostIdentity({ hostId: "host-1" }, { hostId: "host-1", hostLabel: "Mac" })).toEqual({
      hostId: "host-1",
      hostLabel: "Mac",
    });
    expect(
      applyHostIdentity({ hostId: "host-1", hostLabel: "自定义" }, { hostId: "host-1", hostLabel: "Mac" }),
    ).toEqual({ hostId: "host-1", hostLabel: "自定义" });
    const other = { hostId: "host-2", hostLabel: "Other" };
    expect(applyHostIdentity(other, { hostId: "host-1", hostLabel: "Mac" })).toBe(other);
    const unknown = { hostId: "host-9" };
    expect(applyHostIdentity(unknown, { hostLabel: "Mac" })).toBe(unknown);
    const untouched = { hostId: "host-9", hostLabel: "Other" };
    expect(applyHostIdentity(untouched, {})).toBe(untouched);
  });
});

