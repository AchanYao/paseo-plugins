import { describe, expect, it } from "vitest";
import { z } from "zod";
import { folioSettings } from "../shared/contract.js";
import { registerFolioSettings } from "../server/settings.js";

describe("Folio host settings JSON boundary", () => {
  it("defaults only a missing or explicitly reset document", async () => {
    const fresh = await folioSettings.schema.parseAsync({});
    expect(z.json().parse(fresh)).toMatchObject({ canvas: {
      enabled: true, enableAgentTools: true, allowFolioStageAgents: true, storageDir: "",
    } });
    for (const old of [{ url: "https://folio.example" }, { canvas: {} }, {
      canvas: { mode: "unconfigured", enableAgentTools: false, allowFolioStageAgents: true, storageDir: "" },
    }, { canvas: { ...fresh.canvas, mode: "active" } }]) {
      expect((await folioSettings.schema.safeParseAsync(old)).success).toBe(false);
    }
  });

  it("round-trips a complete form without dropping explicit empty strings, false or old shortcuts", async () => {
    const values = {
      url: "https://folio.example", healthUrl: "", token: "", enableAgentTools: false,
      canvas: { enabled: false, enableAgentTools: false, allowFolioStageAgents: false, storageDir: "" },
      templateShortcuts: [{ id: "old", toolName: "canvas_create_review", templateId: "tpl_old", slashCommand: "old" }],
    };
    const parsed = z.json().parse(await folioSettings.schema.parseAsync(z.json().parse(values)));
    expect(parsed).toMatchObject(values);
    expect(z.json().parse(await folioSettings.schema.parseAsync(parsed))).toEqual(parsed);
  });

  it("does not treat the host's null-to-empty stored-document projection as a fresh install", async () => {
    let raw: unknown = null;
    let revision = "stored";
    const settings = registerFolioSettings({
      registerSettings: (definition) => ({
        read: async () => ({ status: "ready", revision, values: await definition.schema.parseAsync(raw ?? {}) }),
        subscribe: () => () => {},
      }),
    });
    expect(await settings.read()).toMatchObject({ status: "invalid", revision: "stored" });
    revision = "missing";
    expect(await settings.read()).toMatchObject({ status: "ready", values: { canvas: { enabled: true } } });
    raw = { canvas: { enabled: false, enableAgentTools: false, allowFolioStageAgents: false, storageDir: "" } };
    revision = "saved";
    expect(await settings.read()).toMatchObject({ status: "ready", values: raw });
  });
});
