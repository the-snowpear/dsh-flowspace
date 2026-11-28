import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, readdir, realpath, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { KvTable } from "@deepseek-ai/dsh-storage-domain";
import {
  captureComposite,
  compositeDeclaration,
  compositeId,
  compositeType,
  type CompositeDefinition,
  type CompositeGraph,
  type SaveCompositeRequest,
} from "../core/composites.ts";
import { configDefaults, installDeclarations, scaffoldIdValid } from "../core/nodes/catalog.ts";
import { canonicalJson } from "../core/utils.ts";
import { assertGraphRunnable, compositeGraphSchema } from "./storage.ts";
import { resolveDshHome } from "./dshHome.ts";
import { SerialQueue } from "./serialQueue.ts";
import { watchDefinitionRoots } from "./packs/packScanner.ts";
import type { FSWatcher } from "node:fs";

const idSchema = z.string().refine(scaffoldIdValid, "Invalid composite directory ID");
const fields = {
  id: idSchema,
  title: z.string().trim().min(1),
  description: z.string(),
  ports: z.array(
    z.strictObject({
      name: z.string(),
      nodeId: z.string(),
      portId: z.string(),
      direction: z.enum(["in", "out"]),
      role: z.enum(["reference", "event", "continuation"]),
    }),
  ),
  params: z.array(z.strictObject({ name: z.string(), nodeId: z.string(), field: z.string() })),
};
const requestSchema = z.strictObject({
  ...fields,
  workspace: z.string().min(1).optional(),
  nodeIds: z.array(z.string()).min(1),
  expectedVersion: z.number().int().nonnegative(),
});
const stored = z.strictObject({ ...fields, version: z.number().int().positive(), graph: compositeGraphSchema });

async function directory(root: string, parts: string[], create: boolean) {
  let path = await realpath(root);
  for (const part of parts) {
    path = join(path, part);
    if (create)
      await mkdir(path).catch((error) => {
        if (error.code !== "EEXIST") throw error;
      });
    if (!(await lstat(path)).isDirectory()) throw new Error("Expected directory: " + path);
  }
  return path;
}

export class CompositeService {
  readonly definitions = new Map<string, CompositeDefinition>();
  private releases = new Map<string, () => void>();
  private locations = new Map<string, string>();
  private queue = new SerialQueue();
  private watching = false;
  private watchers: FSWatcher[] = [];
  private debounce?: ReturnType<typeof setTimeout>;
  constructor(
    private roots: () => string[],
    private archive: Pick<KvTable<string, string>, "entries" | "get" | "put">,
    private log: (error: unknown) => void,
  ) {}

  private async scan() {
    const found = new Map<string, CompositeDefinition>(),
      locations = new Map<string, string>();
    const conflicts = new Set<string>();
    for (const [, json] of this.archive.entries()) {
      const d = stored.parse(JSON.parse(json));
      found.set(compositeType(d.id, d.version), d);
    }
    for (const workspace of [undefined, ...new Set(this.roots())]) {
      let parent: string;
      try {
        parent = await directory(
          workspace ?? resolveDshHome(),
          [workspace ? ".flowspace" : "flowspace", "composites"],
          false,
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.log(error);
        continue;
      }
      for (const entry of await readdir(parent, { withFileTypes: true })) {
        if (!entry.isDirectory() || !scaffoldIdValid(entry.name)) continue;
        const path = join(parent, entry.name);
        if (locations.has(entry.name)) {
          conflicts.add(entry.name);
          this.log(new Error("组合 ID 在多个目录重复 / Duplicate composite: " + entry.name));
          continue;
        }
        locations.set(entry.name, path);
        for (const file of await readdir(path, { withFileTypes: true })) {
          if (!file.isFile() || !/^[1-9]\d*\.json$/.test(file.name)) continue;
          try {
            const d = stored.parse(JSON.parse(await readFile(join(path, file.name), "utf8")));
            if (d.id !== entry.name || `${d.version}.json` !== file.name)
              throw new Error("Definition identity mismatch: " + path);
            const type = compositeType(d.id, d.version),
              frozen = found.get(type);
            if (frozen && canonicalJson(d) !== canonicalJson(frozen))
              throw new Error("已有版本不可覆盖 / Immutable composite version: " + type);
            found.set(type, d);
          } catch (error) {
            this.log(error);
          }
        }
      }
    }
    this.locations = locations;
    this.conflicts = conflicts;
    for (const [type, definition] of found) {
      if (conflicts.has(definition.id) && !this.archive.get(type)) found.delete(type);
    }
    const latest = new Map<string, number>();
    for (const d of found.values()) latest.set(d.id, Math.max(latest.get(d.id) ?? 0, d.version));
    const installed = new Set<string>();
    const install = async (d: CompositeDefinition, path: string[]) => {
      if (path.includes(d.id)) throw new Error("循环组合定义 / Recursive composite: " + [...path, d.id].join(" → "));
      const type = compositeType(d.id, d.version);
      if (installed.has(type)) return;
      for (const node of d.graph.nodes)
        if (compositeId(node.flowType)) {
          const child = found.get(node.flowType!);
          if (!child) throw new Error("Missing frozen composite: " + node.flowType);
          await install(child, [...path, d.id]);
        }
      const active = locations.has(d.id) && !conflicts.has(d.id) && latest.get(d.id) === d.version;
      const prior = this.definitions.get(type);
      if (!prior || active !== this.visible.has(type)) {
        const safe = captureComposite(
          d.graph,
          { ...d, nodeIds: d.graph.nodes.map((n) => n.id), expectedVersion: d.version - 1 },
          true,
        );
        const declaration = compositeDeclaration(safe, active);
        this.releases.get(type)?.();
        this.releases.set(type, installDeclarations([declaration], []));
        this.definitions.set(type, safe);
        if (active) this.visible.add(type);
        else this.visible.delete(type);
        if (!this.archive.get(type)) await this.archive.put(type, JSON.stringify(d));
      }
      installed.add(type);
    };
    for (const d of found.values())
      try {
        await install(d, []);
      } catch (error) {
        this.log(error);
      }
    if (this.watching) {
      const roots = [
        join(resolveDshHome(), "flowspace", "composites"),
        ...this.roots().map((root) => join(root, ".flowspace", "composites")),
      ];
      const next = await watchDefinitionRoots(
        roots,
        [...locations.values()],
        () => {
          clearTimeout(this.debounce);
          this.debounce = setTimeout(() => {
            void this.reload().catch(this.log);
          }, 250);
          this.debounce.unref();
        },
        this.log,
      );
      this.watchers.forEach((w) => w.close());
      this.watchers = next;
    }
  }
  private visible = new Set<string>();
  private conflicts = new Set<string>();
  start() {
    this.watching = true;
    return this.reload();
  }
  reload() {
    return this.queue.run(() => this.scan());
  }
  save(graph: CompositeGraph, input: SaveCompositeRequest) {
    const request = requestSchema.parse(input);
    return this.queue.run(async () => {
      await this.scan();
      const { id, workspace } = request;
      if (this.conflicts.has(id)) throw new Error("组合 ID 在多个目录重复 / Duplicate composite: " + id);
      if (workspace && !this.roots().some((root) => resolve(root) === resolve(workspace)))
        throw new Error("Unknown workspace");
      const root = workspace ?? resolveDshHome();
      const components = [workspace ? ".flowspace" : "flowspace", "composites", id];
      const latest = Math.max(0, ...[...this.definitions.values()].filter((d) => d.id === id).map((d) => d.version));
      if (latest !== request.expectedVersion) throw new Error("版本已变化 / Review the latest version");
      const d = captureComposite(graph, request);
      const visit = (def: CompositeDefinition, path: string[]) => {
        if (path.includes(def.id))
          throw new Error("循环组合定义 / Recursive composite: " + [...path, def.id].join(" → "));
        for (const node of def.graph.nodes)
          if (compositeId(node.flowType)) visit(this.definitions.get(node.flowType!)!, [...path, def.id]);
      };
      visit(d, []);
      assertGraphRunnable(
        d.graph,
        d.graph.nodes.map((n) => n.id),
      );
      const declaration = compositeDeclaration(d, true);
      z.fromJSONSchema(declaration.configSchema).parse(configDefaults(declaration.configSchema));
      const expected = join(await realpath(root), ...components);
      if (this.locations.has(id) && this.locations.get(id) !== expected)
        throw new Error("同 ID 已在其他目录 / ID exists in another directory");
      const path = await directory(root, components, true);
      const temp = join(path, randomUUID() + ".tmp");
      await writeFile(temp, JSON.stringify(d, null, 2) + "\n", { flag: "wx" });
      try {
        await link(temp, join(path, `${d.version}.json`));
      } finally {
        await unlink(temp);
      }
      await this.scan();
      return compositeType(id, d.version);
    });
  }
  async dispose() {
    this.watching = false;
    clearTimeout(this.debounce);
    await this.queue.run(async () => {});
    this.watchers.forEach((w) => w.close());
    this.watchers = [];
    for (const release of this.releases.values()) release();
    this.releases.clear();
  }
}
