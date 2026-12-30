import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { folioSettings } from "../shared/contract.js";
import { migrateCanvasSettings, validateFolioSettingsValues } from "../scripts/migrate-canvas-settings.mjs";

const clean = { enabled: true, enableAgentTools: false, allowFolioStageAgents: true, storageDir: "" };
const homes = [];

afterEach(async () => {
  while (homes.length > 0) await fs.rm(homes.pop(), { recursive: true, force: true });
});

async function hostAccepts(values) {
  const parsed = await folioSettings.schema.safeParseAsync(values);
  if (!parsed.success) return false;
  return z.json().safeParse(parsed.data).success;
}

describe("Canvas migration validator equivalence with actual folioSettings schema", () => {
  const fixtures = [
    {},
    { canvas: clean },
    {
      url: "https://folio.example",
      healthUrl: "",
      token: "tok",
      enableAgentTools: false,
      templateShortcuts: [
        { id: "s1", enabled: false, toolName: "folio_page_design", templateId: "tpl_1", templateName: "", triggerHint: "", slashCommand: "design", defaultProjectId: "", autoStart: false },
      ],
      canvas: clean,
    },
    {
      url: "https://folio.example",
      templateShortcuts: [{ id: "s1", toolName: "t", templateId: "tpl" }],
      canvas: clean,
    },
    { canvas: clean, extraTopLevel: { nested: [1, true, null, "x"] } },
    { url: "https://folio.example" },
    { canvas: {} },
    { canvas: { enabled: true, enableAgentTools: true, allowFolioStageAgents: true } },
    { canvas: { ...clean, mode: "active" } },
    { canvas: { mode: "unconfigured", enableAgentTools: false, allowFolioStageAgents: true, storageDir: "" } },
    { canvas: { ...clean, enabled: "true" } },
    { canvas: { ...clean, storageDir: 7 } },
    { canvas: null },
    { canvas: { ...clean }, url: 7 },
    { canvas: { ...clean }, templateShortcuts: [{ id: "missing-template" }] },
    { canvas: { ...clean }, templateShortcuts: "not-an-array" },
  ];

  it("accepts and rejects the same ordinary settings documents", async () => {
    for (const fixture of fixtures) {
      const host = await hostAccepts(fixture);
      const local = validateFolioSettingsValues(fixture).ok;
      expect({ fixture, local }).toEqual({ fixture, local: host });
    }
  });

  it("produces migrated documents accepted by the actual host schema and pure-JSON boundary", async () => {
    const home = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "canvas-mig-schema-"));
    homes.push(home);
    await fs.chmod(home, 0o700);
    await fs.mkdir(path.join(home, "plugin-settings", "folio"), { recursive: true, mode: 0o755 });
    await fs.mkdir(path.join(home, "plugin-settings", "canvas"), { recursive: true, mode: 0o755 });
    const folioPath = path.join(home, "plugin-settings", "folio", "folio.json");
    const raw = JSON.stringify({
      version: 1,
      values: {
        url: "https://folio.example",
        token: "tok_preserved",
        templateShortcuts: [],
        canvas: { mode: "active", enableAgentTools: false, allowFolioStageAgents: true, storageDir: "" },
      },
    });
    await fs.writeFile(folioPath, raw, { mode: 0o600 });
    await fs.chmod(folioPath, 0o600);
    const record = {
      version: 1,
      paseoHome: home,
      recordedAt: "2026-12-30T08:00:00.000Z",
      runtimes: [],
      rollback: [],
      stop: {
        confirmed: true,
        confirmedAt: "2026-12-30T08:00:00.000Z",
        phase: "migration",
        method: "verified-exit-and-settled-writes",
        exited: { canvas: true, folio: true },
        settledWrites: true,
      },
    };
    const result = await migrateCanvasSettings({
      paseoHome: home,
      record,
      confirmStopped: true,
      runtime: {
        platform: "posix",
        uid: typeof process.getuid === "function" ? process.getuid() : 0,
        homedir: home,
        now: () => new Date("2026-12-30T08:00:00.000Z"),
      },
    });
    expect(result.changed).toBe(true);
    const migrated = JSON.parse(await fs.readFile(folioPath, "utf8"));
    expect(migrated.values.canvas).toEqual(result.canvas);
    expect(migrated.values.canvas).toEqual({
      enabled: true,
      enableAgentTools: false,
      allowFolioStageAgents: true,
      storageDir: "",
    });
    const parsed = await folioSettings.schema.parseAsync(migrated.values);
    expect(z.json().parse(parsed)).toMatchObject({ url: "https://folio.example", token: "tok_preserved", canvas: result.canvas });
    // The exact empty-object reset form remains the host defaults.
    const defaults = z.json().parse(await folioSettings.schema.parseAsync({}));
    expect(defaults).toMatchObject({
      canvas: { enabled: true, enableAgentTools: true, allowFolioStageAgents: true, storageDir: "" },
    });
  });
});
