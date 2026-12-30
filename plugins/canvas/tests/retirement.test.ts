import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import retireCanvas from "../index.server.js";

it("is a literal zero-contribution package: no server API access, no filesystem writes", async () => {
  const home = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "canvas-retirement-"));
  const previousPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = path.join(home, "paseo");
  try {
    const touched: string[] = [];
    const server = new Proxy({}, {
      get(_target, property) {
        touched.push(String(property));
        throw new Error(`unexpected server access: ${String(property)}`);
      },
    });
    const cleanup = retireCanvas(server as never);
    expect(touched).toEqual([]);
    expect(typeof cleanup).toBe("function");
    cleanup();
    expect(await fs.readdir(home)).toEqual([]);
  } finally {
    if (previousPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousPaseoHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});
