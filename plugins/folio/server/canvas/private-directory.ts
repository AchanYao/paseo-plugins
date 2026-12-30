import fs from "node:fs/promises";
import path from "node:path";

/** Check every component before accessing a private directory; never create through an alias. */
export async function checkPrivateDirectory(directory: string, create: boolean, allowMissing = false): Promise<string> {
  const absolute = path.resolve(directory);
  const { root } = path.parse(absolute);
  const segments = absolute.slice(root.length).split(path.sep).filter(Boolean);
  if (segments.some((segment) => segment.toLowerCase() === ".git")) throw new Error("画布私有数据不能位于 Git 检出目录。");
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat = await fs.lstat(current).catch((error: NodeJS.ErrnoException) => {
      if ((create || allowMissing) && error.code === "ENOENT") return null;
      throw error;
    });
    if (!stat) {
      if (!create) return absolute;
      await fs.mkdir(current, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      stat = await fs.lstat(current);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error("画布私有目录不允许符号链接或非目录路径。");
    }
    await fs.lstat(path.join(current, ".git")).then(() => {
      throw new Error("画布私有数据不能位于 Git 检出目录。");
    }, (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
  const real = await fs.realpath(absolute);
  if (path.relative(real, absolute) !== "") throw new Error("画布私有目录真实路径与配置不一致。");
  return real;
}
