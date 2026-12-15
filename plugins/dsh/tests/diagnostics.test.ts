import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { dshStatus, describeDshLaunch, inspectDshInstallation } from "../server/diagnostics.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const signal = new AbortController().signal;

describe("DSH diagnostics", () => {
  it("reports the DSH home, profile, and key presence without echoing secrets", () => {
    const diagnostic = describeDshLaunch({
      command: "/usr/local/bin/dsh",
      args: ["--profile", "acp"],
      env: { DSH_HOME: "/tmp/dsh-home", DEEPSEEK_API_KEY: "sk-do-not-print" },
    });

    expect(diagnostic).toBe(
      [
        "DSH_HOME: /tmp/dsh-home",
        "Profile: acp",
        "API key: DEEPSEEK_API_KEY is set",
      ].join("\n"),
    );
    expect(diagnostic).not.toContain("sk-do-not-print");
  });

  it("names the defaults that apply when a host sets nothing", () => {
    const diagnostic = describeDshLaunch({
      command: "node",
      args: ["--import", "tsx/esm", "apps/cli/src/bin.ts"],
      env: {},
    });

    expect(diagnostic).toContain("DSH_HOME: not set (DSH uses its own default home)");
    expect(diagnostic).toContain("Profile: --profile acp is missing from the command");
    expect(diagnostic).toContain("API key: DEEPSEEK_API_KEY is not set");
  });

  it("marks the provider unavailable when no command is configured", async () => {
    await expect(dshStatus({})).resolves.toMatchObject({
      available: false,
      diagnostic: expect.stringContaining("agents.providers.dsh.command"),
    });
  });

  it("reports not installed when the executable does not resolve", async () => {
    await expect(
      inspectDshInstallation({
        launch: { command: "dsh", args: ["--profile", "acp"], env: {}, resolved: false },
        signal,
      }),
    ).resolves.toEqual({ status: "not_installed" });
  });

  it("skips the version probe for a source launcher", async () => {
    await expect(
      inspectDshInstallation({
        launch: { command: process.execPath, args: ["--import", "tsx/esm", "bin.ts"], env: {}, resolved: true },
        signal,
      }),
    ).resolves.toEqual({ status: "installed" });
  });

  it.skipIf(process.platform === "win32")("reads the version of a packaged dsh binary", async () => {
    const directory = await mkdtemp(join(tmpdir(), "dsh-provider-"));
    directories.push(directory);
    const binary = join(directory, "dsh");
    await writeFile(binary, "#!/bin/sh\necho 0.3.0-alpha.3\n", "utf8");
    await chmod(binary, 0o755);

    await expect(
      inspectDshInstallation({
        launch: { command: binary, args: ["--profile", "acp"], env: {}, resolved: true },
        signal,
      }),
    ).resolves.toEqual({ status: "installed", version: "0.3.0-alpha.3" });
  });

  it.skipIf(process.platform === "win32")("still counts a broken version probe as installed", async () => {
    const directory = await mkdtemp(join(tmpdir(), "dsh-provider-"));
    directories.push(directory);
    const binary = join(directory, "dsh");
    await writeFile(binary, "#!/bin/sh\nexit 3\n", "utf8");
    await chmod(binary, 0o755);

    await expect(
      inspectDshInstallation({
        launch: { command: binary, args: ["--profile", "acp"], env: {}, resolved: true },
        signal,
      }),
    ).resolves.toEqual({ status: "installed" });
  });
});