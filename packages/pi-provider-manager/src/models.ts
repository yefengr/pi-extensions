import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { stripJsonComments } from "./jsonc.ts";
import type { ModelsJsonDocument } from "./types.ts";

export interface ModelsJsonSnapshot {
  document: ModelsJsonDocument;
}

/** 只允许缺失文件或缺失 providers，不修复损坏的手工配置。 */
export async function loadModelsJsonSnapshot(file: string): Promise<ModelsJsonSnapshot> {
  let content: string;
  try {
    content = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { document: { providers: {} } };
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(stripJsonComments(content));
  } catch {
    throw new Error("models.json 不是有效 JSON");
  }
  if (!isRecord(value)) throw new Error("models.json 根节点必须是对象");
  if (value.providers === undefined) value.providers = {};
  if (!isRecord(value.providers) || !Object.values(value.providers).every(isRecord)) {
    throw new Error("models.json 的 providers 配置无效");
  }
  return { document: value as ModelsJsonDocument };
}

export async function writeModelsJsonAtomic(file: string, document: ModelsJsonDocument): Promise<void> {
  await writePrivateContentAtomic(file, `${JSON.stringify(document, null, 2)}\n`);
}

export async function writePrivateContentAtomic(file: string, content: string, mode = 0o600): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}-${randomUUID()}`;
  const handle = await open(temporary, "wx", mode);
  try {
    try {
      await handle.writeFile(content, "utf8");
      await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
