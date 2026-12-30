import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MigrationError,
  migrateCanvasSettings,
  rollbackOldWritable,
  rollbackTrial,
  runCli,
  validateStorageDirSyntax,
  validateWindowsAclResult,
} from "../scripts/migrate-canvas-settings.mjs";

const homes = [];
const SECRET = "folio_secret_token_must_not_leak_918273";
const NOW = () => new Date("2026-12-30T08:00:00.000Z");
const ARTIFACT = "synthetic archive of a previously installed package";
const ARTIFACT_SHA256 = createHash("sha256").update(ARTIFACT).digest("hex");
const LEGACY_FOLIO_REV = "5d35b83b377c3b9bf71360a2b802415a67b2c941";

afterEach(async () => {
  while (homes.length > 0) {
    const home = homes.pop();
    if (home) {
      await chmodRecursive(home, 0o700);
      await fs.rm(home, { recursive: true, force: true });
    }
  }
});

async function chmodRecursive(target, mode) {
  let stat;
  try {
    stat = await fs.lstat(target);
  } catch {
    return;
  }
  if (stat.isDirectory()) {
    await fs.chmod(target, mode).catch(() => {});
    for (const entry of await fs.readdir(target)) {
      await chmodRecursive(path.join(target, entry), mode);
    }
  }
}

async function makeHome() {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "canvas-mig-"));
  homes.push(root);
  await fs.chmod(root, 0o700);
  await fs.mkdir(path.join(root, "plugin-settings"), { mode: 0o755 });
  await fs.mkdir(path.join(root, "plugin-settings", "folio"), { mode: 0o755 });
  await fs.mkdir(path.join(root, "plugin-settings", "canvas"), { mode: 0o755 });
  for (const id of ["canvas", "folio"]) await fs.writeFile(path.join(root, `${id}.bundle`), ARTIFACT, { mode: 0o600 });
  return root;
}

async function writeSettings(home, id, raw, mode = 0o600) {
  await fs.mkdir(path.join(home, "plugin-settings", id), { recursive: true, mode: 0o755 });
  const target = path.join(home, "plugin-settings", id, `${id}.json`);
  await fs.writeFile(target, raw, { mode });
  await fs.chmod(target, mode);
  return target;
}

function folioRaw(values, pretty = false) {
  return pretty
    ? `${JSON.stringify({ version: 1, values }, null, 2)}\n`
    : JSON.stringify({ version: 1, values });
}

function canvasRaw(values) {
  return JSON.stringify({ version: 1, values });
}

function makeRecord(home, overrides = {}) {
  const storageDir = overrides.storageDir ?? "";
  const equivalentRoot = overrides.equivalentRoot ?? (storageDir || path.join(home, "canvas-data"));
  const runtimes = overrides.runtimes ?? [
    {
      id: "canvas",
      legacyAliases: [],
      role: "canvas-writer",
      source: "git:AchanYao/paseo-plugins:plugins/canvas",
      revision: "9142b0d1232da04f3ccd5d7929532dcfb1438c07",
      enabledBeforeDisable: overrides.canvasEnabled ?? true,
      requiredBeforeDisable: false,
      storageDir,
      equivalentRoot,
    },
    {
      id: "folio",
      legacyAliases: [],
      role: "folio",
      source: "git:AchanYao/paseo-plugins:plugins/folio",
      revision: "a14e7194ad565b6783c7b4429b6faf775d2ce129",
      enabledBeforeDisable: true,
      requiredBeforeDisable: overrides.folioRequired ?? false,
    },
  ];
  const rollback = overrides.rollback ?? [
    {
      id: "folio",
      kind: "git-ref",
      source: "git:AchanYao/paseo-plugins:plugins/folio",
      revision: "a14e7194ad565b6783c7b4429b6faf775d2ce129",
      channel: "paseo plugin update folio --ref a14e7194",
      available: true,
      artifactPath: path.join(home, "folio.bundle"),
      artifactSha256: ARTIFACT_SHA256,
      canvasWriter: false,
    },
    {
      id: "canvas",
      kind: "git-ref",
      source: "git:AchanYao/paseo-plugins:plugins/canvas",
      revision: "9142b0d1232da04f3ccd5d7929532dcfb1438c07",
      channel: "paseo plugin update canvas --ref 9142b0d1",
      available: true,
      artifactPath: path.join(home, "canvas.bundle"),
      artifactSha256: ARTIFACT_SHA256,
      canvasWriter: true,
    },
  ];
  const stop = overrides.stop ?? {
    confirmed: true,
    confirmedAt: "2026-12-30T07:59:00.000Z",
    phase: overrides.phase ?? "migration",
    method: "verified-exit-and-settled-writes",
    exited: { canvas: true, folio: true, ...Object.fromEntries(runtimes.map(({ id }) => [id, true])) },
    settledWrites: true,
  };
  return {
    version: 1,
    paseoHome: home,
    recordedAt: "2026-12-30T07:58:00.000Z",
    runtimes,
    rollback,
    stop,
  };
}

function runtimeFor(home, extra = {}) {
  return {
    platform: "posix",
    uid: typeof process.getuid === "function" ? process.getuid() : 0,
    homedir: home,
    now: NOW,
    ...extra,
  };
}

async function migrate(home, options = {}) {
  return migrateCanvasSettings({
    paseoHome: home,
    record: options.record ?? makeRecord(home, options),
    confirmStopped: options.confirmStopped ?? true,
    runtime: runtimeFor(home, options.runtime),
  });
}

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, "utf8"));
}

describe("Canvas settings migration", () => {
  it("is a zero-write no-op for an already complete valid four-field Canvas block", async () => {
    const home = await makeHome();
    const custom = path.join(home, "custom-root");
    await fs.mkdir(custom, { mode: 0o700 });
    const oldRaw = folioRaw({
      url: "https://folio.example",
      token: SECRET,
      enableAgentTools: false,
      templateShortcuts: [],
      canvas: { enabled: false, enableAgentTools: false, allowFolioStageAgents: true, storageDir: custom },
    }, true);
    const folioPath = await writeSettings(home, "folio", oldRaw);
    // A clean block is preserved without even consulting the old Canvas settings document.
    await writeSettings(home, "canvas", "{broken");
    const result = await migrate(home);
    expect(result).toMatchObject({ ok: true, action: "already-migrated", changed: false });
    expect(await fs.readFile(folioPath, "utf8")).toBe(oldRaw);
    await expect(fs.lstat(path.join(home, "folio-data"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["{}", "{ \n  }"])("migrates a v1 document with empty values %s", async (values) => {
    const home = await makeHome();
    const target = await writeSettings(home, "folio", `{"version":1,"values":${values}}`);
    await writeSettings(home, "canvas", canvasRaw({ enableAgentTools: false }));
    const result = await migrate(home);
    expect((await readJson(target)).values.canvas).toEqual({ enabled: true, enableAgentTools: false, allowFolioStageAgents: true, storageDir: "" });
    expect(result.action).toBe("migrated");
  });

  it.each(["/", "relative/not-created"])("rejects a complete four-field block with invalid path %s", async (storageDir) => {
    const home = await makeHome();
    const original = folioRaw({ canvas: { enabled: true, enableAgentTools: true, allowFolioStageAgents: true, storageDir } });
    const file = await writeSettings(home, "folio", original);
    await expect(migrate(home)).rejects.toMatchObject({ code: "invalid_storage_dir" });
    expect(await fs.readFile(file, "utf8")).toBe(original);
  });

  it("creates Folio settings before host install from legal old Canvas values while preserving false", async () => {
    const home = await makeHome();
    await fs.rm(path.join(home, "plugin-settings", "folio"), { recursive: true, force: true });
    const custom = path.join(home, "custom-canvas-root");
    await fs.mkdir(custom, { mode: 0o700 });
    await writeSettings(home, "canvas", canvasRaw({
      enableAgentTools: false,
      allowFolioStageAgents: false,
      storageDir: `${custom}/`,
    }));
    const result = await migrate(home, { storageDir: `${custom}/`, equivalentRoot: custom });
    expect(result).toMatchObject({
      ok: true,
      action: "migrated",
      changed: true,
      canvas: {
        enabled: true,
        enableAgentTools: false,
        allowFolioStageAgents: false,
        storageDir: custom,
      },
    });
    const folioPath = path.join(home, "plugin-settings", "folio", "folio.json");
    const doc = await readJson(folioPath);
    expect(doc.version).toBe(1);
    expect(doc.values.canvas).toEqual(result.canvas);
    expect(doc.values).not.toHaveProperty("url");
    expect((await fs.lstat(folioPath)).mode & 0o777).toBe(0o600);
    expect((await fs.lstat(path.join(home, "plugin-settings", "folio"))).mode & 0o777).toBe(0o700);
    const manifest = await readJson(result.manifestPath);
    expect(manifest.beforeExists).toBe(false);
    expect(manifest.legacyBackups).toEqual([{ id: "canvas", file: "canvas.before.json", digest: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
    expect(manifest.afterDigest).toBe(result.afterDigest);
    expect(manifest.status).toBe("migrated");
  });

  it("migrates a recorded legacy runtime alias from its own setting without rewriting it", async () => {
    const home = await makeHome();
    const custom = path.join(home, "old-canvas-data");
    const aliasPath = path.join(home, "plugin-settings", "canvas-old", "canvas.json");
    await fs.mkdir(path.dirname(aliasPath));
    const legacy = canvasRaw({ storageDir: custom, enableAgentTools: false, allowFolioStageAgents: false });
    await fs.writeFile(aliasPath, legacy, { mode: 0o600 });
    const record = makeRecord(home, { storageDir: custom, equivalentRoot: custom });
    record.runtimes[0].id = "canvas-old";
    record.rollback[1].id = "canvas-old";
    record.stop.exited["canvas-old"] = true;
    const result = await migrate(home, { record });
    expect(result.canvas).toEqual({ enabled: true, enableAgentTools: false, allowFolioStageAgents: false, storageDir: custom });
    expect(await fs.readFile(aliasPath, "utf8")).toBe(legacy);
    expect((await readJson(result.manifestPath)).legacyBackups).toMatchObject([
      { id: "canvas", file: null, digest: null }, { id: "canvas-old", file: "canvas-canvas-old.before.json" },
    ]);
  });

  it("blocks migration when a recorded rollback artifact no longer matches its offline digest", async () => {
    const home = await makeHome();
    const original = folioRaw({ url: "https://folio.example" });
    const file = await writeSettings(home, "folio", original);
    await fs.writeFile(path.join(home, "folio.bundle"), "changed artifact");
    await expect(migrate(home)).rejects.toMatchObject({ code: "rollback_unavailable" });
    expect(await fs.readFile(file, "utf8")).toBe(original);
  });

  it("keeps an already disabled merged writer off even without any settings files or standalone slot", async () => {
    const home = await makeHome();
    const record = makeRecord(home);
    record.runtimes = [{ ...record.runtimes[1], canvasWriter: true, enabledBeforeDisable: false,
      storageDir: "", equivalentRoot: path.join(home, "canvas-data") }];
    record.rollback = record.rollback.slice(0, 1);
    expect(await migrate(home, { record })).toMatchObject({ action: "migrated", canvas: { enabled: false, storageDir: "" } });
  });

  it("prefers explicit old Folio booleans and a real empty directory choice over old Canvas values", async () => {
    const home = await makeHome();
    const custom = path.join(home, "old-custom");
    await fs.mkdir(custom, { mode: 0o700 });
    const oldFolioRaw = folioRaw({
      url: "https://folio.example",
      healthUrl: "https://folio.example/health",
      token: SECRET,
      enableAgentTools: false,
      templateShortcuts: [{ id: "shortcut", toolName: "folio_page_design", templateId: "tpl_1", slashCommand: "design-page" }],
      canvas: {
        mode: "active",
        enableAgentTools: false,
        allowFolioStageAgents: true,
        storageDir: "",
      },
    }, true);
    const folioPath = await writeSettings(home, "folio", oldFolioRaw);
    await writeSettings(home, "canvas", canvasRaw({
      enableAgentTools: true,
      allowFolioStageAgents: false,
      storageDir: custom,
    }));
    const result = await migrate(home, { storageDir: custom, equivalentRoot: custom });
    expect(result.canvas).toEqual({
      enabled: true,
      enableAgentTools: false,
      allowFolioStageAgents: true,
      storageDir: "",
    });
    const newRaw = await fs.readFile(folioPath, "utf8");
    expect(newRaw).toContain(`"token": "${SECRET}"`);
    expect(newRaw).toContain(`"templateShortcuts": [`);
    expect(newRaw).toContain(`"slashCommand": "design-page"`);
    const doc = JSON.parse(newRaw);
    expect(doc.values.url).toBe("https://folio.example");
    expect(doc.values.healthUrl).toBe("https://folio.example/health");
    expect(doc.values.token).toBe(SECRET);
    expect(doc.values.enableAgentTools).toBe(false);
    expect(doc.values.templateShortcuts).toEqual([
      { id: "shortcut", toolName: "folio_page_design", templateId: "tpl_1", slashCommand: "design-page" },
    ]);
    expect(doc.values.canvas).toEqual(result.canvas);
  });

  it("keeps an explicit old disabled total even when the recorded old Canvas writer was enabled", async () => {
    const home = await makeHome();
    await writeSettings(home, "folio", folioRaw({
      url: "https://folio.example",
      canvas: { mode: "disabled", enableAgentTools: true, allowFolioStageAgents: false, storageDir: "" },
    }));
    await writeSettings(home, "canvas", canvasRaw({
      enableAgentTools: false,
      allowFolioStageAgents: true,
      storageDir: "",
    }));
    const result = await migrate(home, { canvasEnabled: true });
    expect(result.canvas).toEqual({
      enabled: false,
      enableAgentTools: true,
      allowFolioStageAgents: false,
      storageDir: "",
    });
  });

  it("treats an unconfigured empty directory as a placeholder and fills from legal old values", async () => {
    const home = await makeHome();
    const custom = path.join(home, "legacy-custom");
    await fs.mkdir(custom, { mode: 0o700 });
    await writeSettings(home, "folio", folioRaw({
      url: "https://folio.example",
      canvas: { mode: "unconfigured", storageDir: "" },
    }));
    await writeSettings(home, "canvas", canvasRaw({
      enableAgentTools: false,
      allowFolioStageAgents: true,
      storageDir: custom,
    }));
    const result = await migrate(home, { storageDir: custom, equivalentRoot: custom, canvasEnabled: false });
    expect(result.canvas).toEqual({
      enabled: false,
      enableAgentTools: false,
      allowFolioStageAgents: true,
      storageDir: custom,
    });
  });

  it("does not treat a disabled transition/retirement slot as a user choice", async () => {
    const home = await makeHome();
    await writeSettings(home, "folio", folioRaw({
      url: "https://folio.example",
      canvas: { mode: "unconfigured", storageDir: "" },
    }));
    const record = makeRecord(home, {
      runtimes: [
        {
          id: "canvas",
          legacyAliases: ["canvas-legacy"],
          role: "canvas-retirement",
          source: "git:AchanYao/paseo-plugins:plugins/canvas",
          revision: "5d35b83b377c3b9bf71360a2b802415a67b2c941",
          enabledBeforeDisable: false,
          requiredBeforeDisable: false,
          storageDir: "",
          equivalentRoot: path.join(home, "canvas-data"),
        },
      ],
      rollback: [
        {
          id: "canvas",
          kind: "git-ref",
          source: "git:AchanYao/paseo-plugins:plugins/canvas",
          revision: "9142b0d1232da04f3ccd5d7929532dcfb1438c07",
          channel: "paseo plugin update canvas --ref 9142b0d1",
          artifactPath: path.join(home, "canvas.bundle"),
          artifactSha256: ARTIFACT_SHA256,
          available: true,
          canvasWriter: true,
        },
      ],
    });
    const result = await migrate(home, { record });
    expect(result.canvas).toEqual({
      enabled: true,
      enableAgentTools: true,
      allowFolioStageAgents: true,
      storageDir: "",
    });
  });

  it("turns Canvas off when every identified original writer was disabled before the stop", async () => {
    const home = await makeHome();
    await writeSettings(home, "folio", folioRaw({ url: "https://folio.example" }));
    const record = makeRecord(home, {
      canvasEnabled: false,
      runtimes: [
        {
          id: "canvas",
          legacyAliases: [],
          role: "canvas-writer",
          source: "git:AchanYao/paseo-plugins:plugins/canvas",
          revision: "9142b0d1232da04f3ccd5d7929532dcfb1438c07",
          enabledBeforeDisable: false,
          requiredBeforeDisable: false,
          storageDir: "",
          equivalentRoot: path.join(home, "canvas-data"),
        },
      ],
    });
    const result = await migrate(home, { record });
    expect(result.canvas.enabled).toBe(false);
  });

  it("adds a missing Canvas block to an existing nonempty Folio document without rewriting other fields", async () => {
    const home = await makeHome();
    const original = "{\n  \"version\": 1,\n  \"values\": {\n    \"url\": \"https://folio.example\",\n    \"token\": \"" + SECRET + "\",\n    \"healthUrl\": \"\",\n    \"enableAgentTools\": false,\n    \"templateShortcuts\": [\n      {\n        \"id\": \"one\",\n        \"toolName\": \"folio_one\",\n        \"templateId\": \"tpl_one\"\n      }\n    ]\n  }\n}\n";
    const folioPath = await writeSettings(home, "folio", original);
    const result = await migrate(home, { runtimes: [], rollback: [] });
    const newRaw = await fs.readFile(folioPath, "utf8");
    expect(newRaw).toContain(`"token": "${SECRET}"`);
    expect(newRaw).toContain('    "enableAgentTools": false,');
    expect(newRaw).toContain('        "templateId": "tpl_one"');
    const parsed = JSON.parse(newRaw);
    expect(parsed.values.canvas).toEqual(result.canvas);
    expect(parsed.values.templateShortcuts).toEqual([{ id: "one", toolName: "folio_one", templateId: "tpl_one" }]);
  });

  it("fails closed on missing confirmation, weak stop evidence, bad records and unavailable rollback", async () => {
    const home = await makeHome();
    await writeSettings(home, "folio", folioRaw({ url: "https://folio.example" }));
    const original = await fs.readFile(path.join(home, "plugin-settings", "folio", "folio.json"), "utf8");
    await expect(migrate(home, { confirmStopped: false })).rejects.toMatchObject({ code: "stop_not_confirmed" });
    for (const method of ["disabled", "pid", "kill", "timeout"]) {
      const record = makeRecord(home);
      record.stop.method = method;
      await expect(migrate(home, { record })).rejects.toMatchObject({ code: "stop_not_confirmed" });
    }
    const unsettled = makeRecord(home);
    unsettled.stop.settledWrites = false;
    await expect(migrate(home, { record: unsettled })).rejects.toMatchObject({ code: "stop_not_confirmed" });
    const notExited = makeRecord(home);
    notExited.stop.exited.folio = false;
    await expect(migrate(home, { record: notExited })).rejects.toMatchObject({ code: "stop_not_confirmed" });
    const noRollback = makeRecord(home);
    noRollback.rollback = noRollback.rollback.map((entry) => ({ ...entry, available: false }));
    await expect(migrate(home, { record: noRollback })).rejects.toMatchObject({ code: "rollback_unavailable" });
    const wrongHome = makeRecord(home);
    wrongHome.paseoHome = path.join(home, "other");
    await expect(migrate(home, { record: wrongHome })).rejects.toMatchObject({ code: "record_home_mismatch" });
    const inequivalent = makeRecord(home, {
      runtimes: [
        {
          id: "canvas",
          legacyAliases: [],
          role: "canvas-writer",
          source: "git:x",
          revision: "9142b0d1",
          enabledBeforeDisable: true,
          requiredBeforeDisable: false,
          storageDir: "",
          equivalentRoot: path.join(home, "canvas-data"),
        },
        {
          id: "canvas-2",
          legacyAliases: [],
          role: "canvas-writer",
          source: "git:y",
          revision: "9142b0d1",
          enabledBeforeDisable: true,
          requiredBeforeDisable: false,
          storageDir: path.join(home, "other-root"),
          equivalentRoot: path.join(home, "other-root"),
        },
      ],
    });
    await expect(migrate(home, { record: inequivalent })).rejects.toMatchObject({ code: "inequivalent_old_roots" });
    expect(await fs.readFile(path.join(home, "plugin-settings", "folio", "folio.json"), "utf8")).toBe(original);
  });

  it("fails closed on malformed, unsafe or oversized settings without writing", async () => {
    const cases = [
      { name: "malformed json", raw: "{not-json" },
      { name: "wrong envelope version", raw: JSON.stringify({ version: 2, values: { url: "https://folio.example" } }) },
      { name: "null canvas", raw: folioRaw({ url: "https://folio.example", canvas: null }) },
      { name: "unknown mode", raw: folioRaw({ url: "https://folio.example", canvas: { mode: "paused", storageDir: "" } }) },
      { name: "invalid legacy canvas field", raw: folioRaw({ url: "https://folio.example", canvas: { mode: "active", storageDir: 5 } }) },
      { name: "invalid shortcut", raw: folioRaw({ url: "https://folio.example", canvas: { mode: "active", storageDir: "" }, templateShortcuts: [{ id: "x" }] }) },
    ];
    for (const entry of cases) {
      const home = await makeHome();
      const folioPath = await writeSettings(home, "folio", entry.raw);
      await expect(migrate(home, { runtimes: [], rollback: [] })).rejects.toBeInstanceOf(MigrationError);
      expect(await fs.readFile(folioPath, "utf8")).toBe(entry.raw);
      await expect(fs.lstat(path.join(home, "folio-data"))).rejects.toMatchObject({ code: "ENOENT" });
    }
    const badCanvasHome = await makeHome();
    const canvasPath = await writeSettings(badCanvasHome, "canvas", canvasRaw({
      enableAgentTools: "false",
      allowFolioStageAgents: true,
      storageDir: "",
    }));
    await expect(migrate(badCanvasHome)).rejects.toMatchObject({ code: "invalid_canvas_settings" });
    expect(await fs.readFile(canvasPath, "utf8")).toContain('"enableAgentTools":"false"');
  });

  it("rejects invalid storage directories: relative, traversal, root, UNC, symlink, .git, non-directory", async () => {
    const home = await makeHome();
    const real = path.join(home, "real");
    await fs.mkdir(real, { mode: 0o700 });
    const alias = path.join(home, "alias");
    await fs.symlink(real, alias, "dir");
    const checkoutDir = path.join(home, "checkout");
    await fs.mkdir(checkoutDir, { mode: 0o700 });
    await fs.mkdir(path.join(checkoutDir, ".git"), { mode: 0o700 });
    const checkoutFile = path.join(home, "worktree");
    await fs.mkdir(checkoutFile, { mode: 0o700 });
    await fs.writeFile(path.join(checkoutFile, ".git"), "gitdir: /tmp/example\n", { mode: 0o600 });
    const fileTarget = path.join(home, "not-a-dir");
    await fs.writeFile(fileTarget, "x", { mode: 0o600 });
    const invalid = [
      "relative/path",
      "../escape",
      `${home}/../escape`,
      "/",
      "//server/share",
      "\\\\server\\share",
      `${home}/bad\0path`,
      path.join(home, ".git"),
      path.join(checkoutDir, "nested"),
      path.join(checkoutFile, "nested"),
      path.join(alias, "nested"),
      fileTarget,
    ];
    for (const storageDir of invalid) {
      const testHome = await makeHome();
      await writeSettings(testHome, "folio", folioRaw({
        url: "https://folio.example",
        canvas: { mode: "active", enableAgentTools: true, allowFolioStageAgents: true, storageDir },
      }));
      // Already-migrated clean blocks are still path-validated and fail closed when invalid.
      await expect(migrate(testHome, { runtimes: [], rollback: [] })).rejects.toBeInstanceOf(MigrationError);
    }
    expect(validateStorageDirSyntax("/opt/canvas-root/", "posix")).toMatchObject({ ok: true, normalized: "/opt/canvas-root" });
    expect(validateStorageDirSyntax("C:\\Users\\me\\Canvas", "win32")).toMatchObject({ ok: true, normalized: "C:\\Users\\me\\Canvas" });
    for (const bad of ["C:", "C:\\", "C:relative", "\\\\server\\share", "C:\\a\\..\\b", "C:\\a\\.git\\b", "C:\\a:stream"]) {
      expect(validateStorageDirSyntax(bad, "win32").ok).toBe(false);
    }
  });

  it("enforces protected file bounds, modes, regular files, no symlinks and no hardlinks", async () => {
    const home = await makeHome();
    await writeSettings(home, "canvas", canvasRaw({ storageDir: "", enableAgentTools: false, allowFolioStageAgents: false }));
    const folioPath = await writeSettings(home, "folio", folioRaw({ url: "https://folio.example" }));
    // 0644 is not a private 0600 settings file.
    await fs.chmod(folioPath, 0o644);
    await expect(migrate(home)).rejects.toMatchObject({ code: "unsafe_mode" });
    await fs.chmod(folioPath, 0o600);
    // Hardlinked settings file.
    const hardlink = path.join(home, "plugin-settings", "folio", "copy.json");
    await fs.link(folioPath, hardlink);
    await expect(migrate(home)).rejects.toMatchObject({ code: "unsafe_settings_file" });
    await fs.unlink(hardlink);
    // Symlinked settings file.
    const realPath = path.join(home, "plugin-settings", "folio", "real.json");
    await fs.rename(folioPath, realPath);
    await fs.symlink(realPath, folioPath);
    await expect(migrate(home)).rejects.toMatchObject({ code: "unsafe_settings_file" });
    await fs.unlink(folioPath);
    await fs.rename(realPath, folioPath);
    // Symlinked parent/ancestor.
    const aliasRoot = path.join(home, "home-alias");
    await fs.symlink(home, aliasRoot, "dir");
    await expect(migrate(aliasRoot)).rejects.toMatchObject({ code: "invalid_home" });
    // Oversized document.
    const large = JSON.stringify({ version: 1, values: { url: "https://folio.example", token: "x".repeat(300 * 1024) } });
    await fs.chmod(folioPath, 0o600);
    await fs.writeFile(folioPath, large, { mode: 0o600 });
    await fs.chmod(folioPath, 0o600);
    await expect(migrate(home, { runtimes: [], rollback: [] })).rejects.toMatchObject({ code: "settings_too_large" });
  });

  it("rejects concurrent changes before writing and never overwrites the newer content", async () => {
    const home = await makeHome();
    const folioPath = await writeSettings(home, "folio", folioRaw({ url: "https://before.example" }));
    const changedRaw = folioRaw({ url: "https://concurrent.example" });
    let triggered = false;
    await expect(migrate(home, {
      runtimes: [],
      rollback: [],
      runtime: {
        beforeCommit: async (filePath) => {
          if (!triggered && path.basename(filePath) === "folio.json") {
            triggered = true;
            await fs.writeFile(folioPath, changedRaw, { mode: 0o600 });
            await fs.chmod(folioPath, 0o600);
          }
        },
      },
    })).rejects.toMatchObject({ code: "concurrent_change" });
    expect(await fs.readFile(folioPath, "utf8")).toBe(changedRaw);
  });

  it("keeps tokens out of stdout, stderr and the nonsecret manifest while backing up protected files", async () => {
    const home = await makeHome();
    await writeSettings(home, "folio", folioRaw({
      url: "https://folio.example",
      token: SECRET,
    }));
    const recordPath = path.join(home, "record.json");
    await fs.writeFile(recordPath, JSON.stringify(makeRecord(home)), { mode: 0o600 });
    let stdout = "";
    let stderr = "";
    const code = await runCli(["migrate", "--home", home, "--record", recordPath, "--confirm-stopped"], {
      stdout: (line) => { stdout += line; },
      stderr: (line) => { stderr += line; },
      runtime: runtimeFor(home),
    });
    expect(code).toBe(0);
    expect(stdout).not.toContain(SECRET);
    expect(stderr).not.toContain(SECRET);
    const result = JSON.parse(stdout);
    expect(result.ok).toBe(true);
    const files = await fs.readdir(result.backupDir);
    for (const name of files) {
      const full = path.join(result.backupDir, name);
      const stat = await fs.lstat(full);
      expect(stat.mode & 0o777).toBe(0o600);
      if (name !== "folio.before.json") {
        expect(await fs.readFile(full, "utf8")).not.toContain(SECRET);
      }
    }
    const dirStat = await fs.lstat(result.backupDir);
    expect(dirStat.mode & 0o777).toBe(0o700);
    expect(await fs.readFile(path.join(result.backupDir, "folio.before.json"), "utf8")).toContain(SECRET);
    // Idempotent rerun does not overwrite.
    const beforeRaw = await fs.readFile(path.join(home, "plugin-settings", "folio", "folio.json"), "utf8");
    const second = await migrate(home);
    expect(second).toMatchObject({ action: "already-migrated", changed: false });
    expect(await fs.readFile(path.join(home, "plugin-settings", "folio", "folio.json"), "utf8")).toBe(beforeRaw);
  });

  it("verifies Windows ACL principals and local paths without consulting Node POSIX modes", () => {
    const target = "C:\\Users\\daemon\\AppData\\Roaming\\paseo\\plugin-settings\\folio\\folio.json";
    expect(() => validateWindowsAclResult(target, {
      owner: "DOMAIN\\daemon",
      currentUser: "DOMAIN\\daemon",
      rules: [
        { identity: "DOMAIN\\daemon", type: "Allow", rights: "FullControl", inherited: false },
        { identity: "NT AUTHORITY\\SYSTEM", type: "Allow", rights: "FullControl", inherited: true },
        { identity: "BUILTIN\\Administrators", type: "Allow", rights: "FullControl", inherited: true },
      ],
    })).not.toThrow();
    for (const bad of [
      { owner: "DOMAIN\\daemon", currentUser: "DOMAIN\\daemon", rules: [{ identity: "BUILTIN\\Users", type: "Allow", rights: "ReadAndExecute", inherited: true }] },
      { owner: "DOMAIN\\daemon", currentUser: "DOMAIN\\daemon", rules: [{ identity: "Everyone", type: "Allow", rights: "FullControl", inherited: false }] },
      { owner: "DOMAIN\\daemon", currentUser: "DOMAIN\\daemon", rules: [{ identity: "DOMAIN\\daemon", type: "Allow", rights: "FullControl" }, { identity: "DOMAIN\\other", type: "Deny", rights: "Read" }] },
      { owner: "Everyone", currentUser: "DOMAIN\\daemon", rules: [{ identity: "DOMAIN\\daemon", type: "Allow", rights: "FullControl" }] },
    ]) {
      expect(() => validateWindowsAclResult(target, bad)).toThrow();
    }
    expect(() => validateWindowsAclResult("relative\\path", { owner: "x", currentUser: "x", rules: [] })).toThrow();
    expect(() => validateWindowsAclResult("\\\\server\\share\\file", { owner: "x", currentUser: "x", rules: [] })).toThrow();
  });
});

describe("Canvas settings rollback", () => {
  it.each([false, true])("keeps settings unchanged when rolling back a previously absent Folio slot (later edit: %s)", async (laterEdit) => {
    const home = await makeHome();
    const record = makeRecord(home);
    record.runtimes = record.runtimes.filter(({ role }) => role !== "folio");
    record.rollback = record.rollback.filter(({ id }) => id !== "folio");
    await writeSettings(home, "canvas", canvasRaw({ enableAgentTools: false }));
    const migrated = await migrate(home, { record });
    const folioPath = path.join(home, "plugin-settings", "folio", "folio.json");
    if (laterEdit) await writeSettings(home, "folio", folioRaw({ url: "https://new.example", canvas: { ...migrated.canvas, enabled: false } }));
    const current = await fs.readFile(folioPath, "utf8");
    const before = await fs.readdir(migrated.backupDir);
    const stopping = { ...record, runtimes: makeRecord(home).runtimes, stop: { ...record.stop, phase: "rollback-trial" } };
    const result = await rollbackTrial({
      paseoHome: home, record: stopping, confirmStopped: true, manifestPath: migrated.manifestPath, runtime: runtimeFor(home),
    });
    expect(result).toMatchObject({ action: "keep-stopped-folio", changed: false });
    expect(await fs.readFile(folioPath, "utf8")).toBe(current);
    expect(await fs.readdir(migrated.backupDir)).toEqual(before);
  });

  it("restores an existing Folio slot without pre-trial settings instead of treating it as absent", async () => {
    const home = await makeHome();
    const record = makeRecord(home);
    const migrated = await migrate(home, { record });
    const folioPath = path.join(home, "plugin-settings", "folio", "folio.json");
    expect((await readJson(migrated.manifestPath)).beforeExists).toBe(false);
    await writeSettings(home, "folio", folioRaw({ url: "https://new.example", canvas: migrated.canvas }));
    const result = await rollbackTrial({ paseoHome: home, record: makeRecord(home, { phase: "rollback-trial" }), confirmStopped: true,
      manifestPath: migrated.manifestPath, targetSchema: "premerge-folio", runtime: runtimeFor(home) });
    expect(result).toMatchObject({ action: "adapted-canvas" });
    expect((await readJson(folioPath)).values).toEqual({ url: "https://new.example" });
  });

  it("restores the exact pre-trial backup when no post-migration user save happened", async () => {
    const home = await makeHome();
    const original = "{\n  \"version\": 1,\n  \"values\": {\n    \"url\": \"https://old.example\",\n    \"token\": \"" + SECRET + "\",\n    \"templateShortcuts\": []\n  }\n}\n";
    const folioPath = await writeSettings(home, "folio", original);
    const migrated = await migrate(home);
    expect(migrated.changed).toBe(true);
    const record = makeRecord(home, { phase: "rollback-trial" });
    const rolled = await rollbackTrial({
      paseoHome: home,
      record,
      confirmStopped: true,
      manifestPath: migrated.manifestPath,
      targetSchema: "premerge-folio",
      runtime: runtimeFor(home),
    });
    expect(rolled).toMatchObject({ ok: true, action: "restored-backup", changed: true });
    expect(await fs.readFile(folioPath, "utf8")).toBe(original);
    expect(rolled.newerCanvasCopy.path).toBeTruthy();
    const copy = await readJson(rolled.newerCanvasCopy.path);
    expect(copy.canvas).toEqual(migrated.canvas);
    expect((await fs.lstat(folioPath)).mode & 0o777).toBe(0o600);
  });

  it("trial rollback never clobbers newer non-Canvas values and adapts to the premerge schema", async () => {
    const home = await makeHome();
    const oldRaw = folioRaw({ url: "https://before.example", token: "old_token", templateShortcuts: [] }, true);
    const folioPath = await writeSettings(home, "folio", oldRaw);
    const migrated = await migrate(home);
    // User saves later settings with a new site/token and an updated four-field Canvas block.
    const laterRaw = folioRaw({
      url: "https://later.example",
      healthUrl: "https://later.example/health",
      token: "later_token",
      enableAgentTools: false,
      templateShortcuts: [{ id: "later", toolName: "later_tool", templateId: "tpl_later" }],
      canvas: { enabled: false, enableAgentTools: false, allowFolioStageAgents: false, storageDir: "" },
    }, true);
    await fs.writeFile(folioPath, laterRaw, { mode: 0o600 });
    await fs.chmod(folioPath, 0o600);
    const rolled = await rollbackTrial({
      paseoHome: home,
      record: makeRecord(home, { phase: "rollback-trial" }),
      confirmStopped: true,
      manifestPath: migrated.manifestPath,
      targetSchema: "premerge-folio",
      runtime: runtimeFor(home),
    });
    expect(rolled).toMatchObject({ ok: true, action: "adapted-canvas", changed: true });
    const doc = await readJson(folioPath);
    expect(doc.values.url).toBe("https://later.example");
    expect(doc.values.healthUrl).toBe("https://later.example/health");
    expect(doc.values.token).toBe("later_token");
    expect(doc.values.enableAgentTools).toBe(false);
    expect(doc.values.templateShortcuts).toEqual([{ id: "later", toolName: "later_tool", templateId: "tpl_later" }]);
    expect(doc.values).not.toHaveProperty("canvas");
    const copy = await readJson(rolled.newerCanvasCopy.path);
    expect(copy.canvas).toEqual({ enabled: false, enableAgentTools: false, allowFolioStageAgents: false, storageDir: "" });
  });

  it("trial rollback preserves the original proof, root and mode while keeping newer site and Canvas settings", async () => {
    const home = await makeHome();
    const original = { mode: "active", enableAgentTools: false, allowFolioStageAgents: true, storageDir: "",
      takeoverOperatorChecked: true, takeoverChallengeId: "challenge_fixture",
      takeoverSourceKind: "managed", takeoverSourceRevision: "old_revision", takeoverSourcePath: path.join(home, "original-package") };
    const folioPath = await writeSettings(home, "folio", folioRaw({ url: "https://before.example", templateShortcuts: [], canvas: original }));
    const legacyRecord = makeRecord(home);
    Object.assign(legacyRecord.runtimes.find(({ role }) => role === "folio"), {
      revision: LEGACY_FOLIO_REV, canvasWriter: true, storageDir: "", equivalentRoot: path.join(home, "canvas-data"),
    });
    Object.assign(legacyRecord.rollback.find(({ id }) => id === "folio"), { revision: LEGACY_FOLIO_REV, canvasWriter: true });
    const migrated = await migrate(home, { record: legacyRecord });
    const laterValues = {
      url: "https://later.example",
      token: "later_token",
      templateShortcuts: [{ id: "s", toolName: "t", templateId: "tpl" }],
      canvas: { enabled: false, enableAgentTools: false, allowFolioStageAgents: true, storageDir: "" },
    };
    await fs.writeFile(folioPath, folioRaw(laterValues, true), { mode: 0o600 });
    await fs.chmod(folioPath, 0o600);
    const rolled = await rollbackTrial({
      paseoHome: home,
      record: { ...legacyRecord, stop: { ...legacyRecord.stop, phase: "rollback-trial" } },
      confirmStopped: true,
      manifestPath: migrated.manifestPath,
      targetSchema: "legacy-takeover",
      runtime: runtimeFor(home),
    });
    expect(rolled).toMatchObject({ ok: true, action: "adapted-canvas", changed: true });
    const doc = await readJson(folioPath);
    expect(doc.values.url).toBe("https://later.example");
    expect(doc.values.token).toBe("later_token");
    expect(doc.values.templateShortcuts).toEqual([{ id: "s", toolName: "t", templateId: "tpl" }]);
    expect(doc.values.canvas).toEqual(original);
    expect((await readJson(rolled.newerCanvasCopy.path)).canvas).toEqual(laterValues.canvas);
  });

  it.each([null, { mode: "invalid" }, { enabled: true }, { enabled: "false", enableAgentTools: true, allowFolioStageAgents: true, storageDir: "" }])(
    "trial rollback never fills malformed current Canvas values: %o", async (canvas) => {
      const home = await makeHome();
      const folioPath = await writeSettings(home, "folio", folioRaw({ url: "https://before.example" }));
      const migrated = await migrate(home);
      const raw = folioRaw({ url: "https://later.example", canvas });
      await fs.writeFile(folioPath, raw);
      const before = await fs.readdir(migrated.backupDir);
      await expect(rollbackTrial({ paseoHome: home, record: makeRecord(home, { phase: "rollback-trial" }),
        confirmStopped: true, manifestPath: migrated.manifestPath, targetSchema: "premerge-folio", runtime: runtimeFor(home),
      })).rejects.toMatchObject({ code: "rollback_blocked" });
      expect(await fs.readFile(folioPath, "utf8")).toBe(raw);
      expect(await fs.readdir(migrated.backupDir)).toEqual(before);
    },
  );

  it.each(["original changed", "original missing", "backup changed", "previously missing"])(
    "refuses writable rollback when a legacy snapshot drifts: %s", async (scenario) => {
      const home = await makeHome();
      const canvasPath = path.join(home, "plugin-settings", "canvas", "canvas.json");
      if (scenario !== "previously missing") await writeSettings(home, "canvas", canvasRaw({ enableAgentTools: false }));
      const folioPath = await writeSettings(home, "folio", folioRaw({ url: "https://folio.example" }));
      const migrated = await migrate(home);
      if (scenario === "original missing") await fs.unlink(canvasPath);
      else if (scenario === "backup changed") await fs.writeFile(path.join(migrated.backupDir, "canvas.before.json"), "different");
      else await writeSettings(home, "canvas", canvasRaw({ enableAgentTools: true }));
      const current = await fs.readFile(folioPath, "utf8");
      await expect(rollbackOldWritable({ paseoHome: home, record: makeRecord(home, { phase: "rollback-old-writable" }),
        confirmStopped: true, manifestPath: migrated.manifestPath, runtime: runtimeFor(home),
      })).rejects.toMatchObject({ code: "backup_drift" });
      expect(await fs.readFile(folioPath, "utf8")).toBe(current);
    },
  );

  it("restores the true writable legacy combination: premerge Folio with old canvas.json untouched", async () => {
    const home = await makeHome();
    const oldCanvasRaw = canvasRaw({
      enableAgentTools: false,
      allowFolioStageAgents: true,
      storageDir: "",
    });
    const canvasPath = await writeSettings(home, "canvas", oldCanvasRaw);
    const folioPath = await writeSettings(home, "folio", folioRaw({ url: "https://before.example", token: "old_token" }));
    const migrated = await migrate(home);
    expect(migrated.changed).toBe(true);
    // Later user save keeps the new four-field block and changes non-Canvas values.
    const laterValues = {
      url: "https://later.example",
      healthUrl: "https://later.example/health",
      token: "later_token",
      enableAgentTools: true,
      templateShortcuts: [{ id: "s", toolName: "t", templateId: "tpl" }],
      canvas: { enabled: true, enableAgentTools: false, allowFolioStageAgents: true, storageDir: "" },
    };
    await fs.writeFile(folioPath, folioRaw(laterValues, true), { mode: 0o600 });
    await fs.chmod(folioPath, 0o600);
    const record = makeRecord(home, { phase: "rollback-old-writable" });
    const rolled = await rollbackOldWritable({
      paseoHome: home,
      record,
      confirmStopped: true,
      manifestPath: migrated.manifestPath,
      runtime: runtimeFor(home),
    });
    expect(rolled).toMatchObject({
      ok: true,
      action: "restored-premerge-folio",
      changed: true,
      canvasSettingsPreserved: true,
    });
    const doc = await readJson(folioPath);
    expect(doc.values.url).toBe("https://later.example");
    expect(doc.values.token).toBe("later_token");
    expect(doc.values.templateShortcuts).toEqual([{ id: "s", toolName: "t", templateId: "tpl" }]);
    expect(doc.values).not.toHaveProperty("canvas");
    expect(await fs.readFile(canvasPath, "utf8")).toBe(oldCanvasRaw);
    const copy = await readJson(rolled.newerCanvasCopy.path);
    expect(copy.canvas).toEqual(laterValues.canvas);
    // Requires a premerge (non-writer) Folio rollback target and a writable Canvas target.
    const wrong = makeRecord(home, { phase: "rollback-old-writable" });
    wrong.rollback = wrong.rollback.map((entry) =>
      entry.id === "folio" ? { ...entry, canvasWriter: true } : entry,
    );
    await expect(rollbackOldWritable({
      paseoHome: home,
      record: wrong,
      confirmStopped: true,
      manifestPath: migrated.manifestPath,
      runtime: runtimeFor(home),
    })).rejects.toMatchObject({ code: "rollback_unavailable" });
  });

  it("rejects rollback without a verified stop confirmation", async () => {
    const home = await makeHome();
    await writeSettings(home, "folio", folioRaw({ url: "https://folio.example" }));
    const migrated = await migrate(home, { runtimes: [], rollback: [] });
    await expect(rollbackTrial({
      paseoHome: home,
      record: makeRecord(home, { phase: "rollback-trial" }),
      confirmStopped: false,
      manifestPath: migrated.manifestPath,
      targetSchema: "premerge-folio",
      runtime: runtimeFor(home),
    })).rejects.toMatchObject({ code: "stop_not_confirmed" });
  });
});
