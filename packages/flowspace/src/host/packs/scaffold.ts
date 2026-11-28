import { lstat, mkdir, open, readFile, realpath, rmdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { parsePackManifest, scaffoldIdValid, scaffoldTemplates } from "../../core/nodes/catalog.ts";
import type { CreatePackRequest } from "../../sdk/index.ts";
import { scanPackRoots, type ScannedPack } from "./packScanner.ts";

const requestSchema = z.strictObject({ workspace: z.string().min(1), template: z.enum(scaffoldTemplates),
  id: z.string().refine(scaffoldIdValid, "Invalid or reserved pack directory ID"),
  title: z.string().trim().min(1), description: z.string().optional() });

async function templateFiles({ template, id, title, description }: Omit<CreatePackRequest, "workspace">) {
  const assets = new URL(`./scaffolds/${template}/`, import.meta.resolve("dsh-flowspace/package.json"));
  const manifest = parsePackManifest(JSON.parse(await readFile(new URL("pack.json", assets), "utf8")));
  manifest.id = id;
  manifest.title = title;
  if (description) manifest.description = description;
  const node = manifest.contributes.nodes![0];
  node.title = title;
  node.flowType = `${id}/${node.flowType.split("/")[1]}`;
  const files: Record<string, string> = {};
  for (const name of [manifest.entry!.slice(2), template === "python-process" ? "test_nodes.py" : "self.test.mjs"]) {
    const text = await readFile(new URL(name, assets), "utf8");
    files[name] = text.replaceAll("\r\n", "\n").replaceAll(template + "/", id + "/");
  }
  files["pack.json"] = JSON.stringify(parsePackManifest(manifest), null, 2) + "\n";
  return files;
}

/** A review default only. Discovery never grants trust or writes a trust record. */
export async function isStockScaffold(pack: ScannedPack): Promise<boolean> {
  const { id, title, description, runtime, contributes } = pack.manifest;
  if (pack.location !== "workspace" || pack.files.length !== 3 || typeof title !== "string" ||
      (description !== undefined && typeof description !== "string") || contributes.nodes?.length !== 1) return false;
  const template = runtime === "python" ? "python-process" : contributes.nodes[0].faces.includes("poll") ? "sandbox-poll-trigger" : "sandbox-step";
  const files = await templateFiles({ template, id, title, description });
  return Object.entries(files).every(([name, text]) => pack.filesContent[name] === Buffer.from(text).toString("base64"));
}

/** Only create descendants of an existing workspace. Never traverse a redirected packs parent. */
export async function scaffoldPack(input: CreatePackRequest, workspaceRoots: readonly string[]): Promise<string> {
  const request = requestSchema.parse(input);
  return writeWorkspacePack(request, workspaceRoots, await templateFiles(request));
}

export async function writeWorkspacePack(request: Pick<CreatePackRequest, "workspace" | "id">, workspaceRoots: readonly string[], files: Record<string, string>): Promise<string> {
  if (!scaffoldIdValid(request.id)) throw new Error("Invalid or reserved pack directory ID");
  if (!workspaceRoots.some(root => resolve(root) === resolve(request.workspace))) throw new Error("Unknown workspace");
  const root = await realpath(request.workspace);
  let parent = root;
  for (const component of [".flowspace", "packs"]) {
    parent = join(parent, component);
    try { await mkdir(parent); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    if (!(await lstat(parent)).isDirectory()) throw new Error("Expected a workspace directory: " + parent);
  }
  const scan = await scanPackRoots({ workspaceRoots, readOnly: true });
  if (scan.packs.some(pack => pack.manifest.id === request.id) || scan.errors.some(error => error.packId === request.id))
    throw new Error("Pack ID already exists: " + request.id);
  const directory = join(parent, request.id);
  await mkdir(directory); // Exclusive even when two creators race or an empty directory already exists.
  const written: string[] = [];
  try {
    for (const [name, contents] of Object.entries(files)) {
      const path = join(directory, name);
      const file = await open(path, "wx");
      written.push(path);
      try { await file.writeFile(contents); } finally { await file.close(); }
    }
  } catch (error) {
    await Promise.all(written.map(path => unlink(path)));
    await rmdir(directory);
    throw error;
  }
  return directory;
}
