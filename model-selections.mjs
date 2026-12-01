import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export function modelSelections(directory) {
  const path = (sessionId) => join(directory, createHash("sha256").update(sessionId).digest("hex"));
  return {
    async read(sessionId) {
      try {
        const text = await readFile(path(sessionId), "utf8");
        // Selections saved before context tiers were stored hold the bare model ID.
        return text.startsWith("{") ? JSON.parse(text) : { model: text };
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    },
    async write(sessionId, selection) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const target = path(sessionId);
      const temporary = `${target}.${randomUUID()}`;
      try {
        await writeFile(temporary, JSON.stringify(selection), { flag: "wx", mode: 0o600 });
        await rename(temporary, target);
      } finally {
        await rm(temporary, { force: true });
      }
    },
  };
}
