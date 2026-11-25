import {
  mkdir,
  readFile,
  writeFile,
  symlink,
  readdir,
  realpath,
} from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { dirname, resolve, relative, isAbsolute, join } from "node:path";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { root, boot } from "./environment.mjs";
const output = resolve(root, ".local/package-smoke-" + Date.now());
await mkdir(output, { recursive: true });
const pkgMeta = JSON.parse(
  await readFile(resolve(root, "packages/flowspace/package.json"), "utf8"),
);
const bytes = gunzipSync(
  await readFile(
    resolve(root, `artifacts/dsh-flowspace-${pkgMeta.version}.tgz`),
  ),
);
for (let offset = 0; offset + 512 <= bytes.length; ) {
  const name = bytes
    .subarray(offset, offset + 100)
    .toString()
    .split("\0")[0];
  if (!name) break;
  const length =
    parseInt(
      bytes
        .subarray(offset + 124, offset + 136)
        .toString()
        .replace(/\0/g, "")
        .trim(),
      8,
    ) || 0;
  const type = bytes[offset + 156],
    target = resolve(output, name),
    local = relative(output, target);
  if (local.startsWith("..") || isAbsolute(local))
    throw new Error("Archive path outside extraction root");
  if (type === 0 || type === 48) {
    await mkdir(dirname(target), { recursive: true });
    await writeFile(
      target,
      bytes.subarray(offset + 512, offset + 512 + length),
    );
  }
  offset += 512 + Math.ceil(length / 512) * 512;
}
const pkg = join(output, "package");
// Use the exact locked dependencies, but load every plugin file from the archive.
await mkdir(join(pkg, "node_modules"), { recursive: true });
const sourceModules = resolve(root, "packages/flowspace/node_modules");
for (const name of await readdir(sourceModules)) {
  if (name.startsWith(".")) continue;
  if (name.startsWith("@")) {
    await mkdir(join(pkg, "node_modules", name), { recursive: true });
    for (const child of await readdir(join(sourceModules, name)))
      await symlink(
        await realpath(join(sourceModules, name, child)),
        join(pkg, "node_modules", name, child),
        "junction",
      );
  } else
    await symlink(
      await realpath(join(sourceModules, name)),
      join(pkg, "node_modules", name),
      "junction",
    );
}

// Consumers resolve the SDK from the packed package without loading the DSH Host.
const packageRequire = createRequire(join(pkg, "package.json"));
const sdk = await import(pathToFileURL(packageRequire.resolve("dsh-flowspace/sdk")).href);
const nodeDefinition = { run: async () => ({ outputs: { out: "hello" } }) };
assert.equal(sdk.defineNode(nodeDefinition), nodeDefinition);
const packDefinition = { "smoke/example": nodeDefinition };
assert.equal(sdk.definePack(packDefinition), packDefinition);
const sdkSmokePath = join(pkg, "sdk-consumer-smoke.ts");
await writeFile(sdkSmokePath, [
  'import { defineNode, definePack, type PackManifest, type PortTemplate } from "dsh-flowspace/sdk";',
  'const port: PortTemplate = { kind: "fixed", id: "in", role: "continuation", direction: "in", dataType: "any" };',
  'const manifest: PackManifest = { protocol: 1, id: "smoke", version: "0.1.0", title: "Smoke", runtime: "sandbox", permissions: {}, contributes: { nodes: [] } };',
  'const implementation = definePack({ "smoke/example": defineNode({ run: async () => ({ outputs: { out: "hello" } }) }) });',
  'void [port, manifest, implementation];',
].join("\n"));
const sdkProgram = ts.createProgram([sdkSmokePath], {
  strict: true, skipLibCheck: true, noEmit: true, types: [],
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
});
assert.deepEqual(ts.getPreEmitDiagnostics(sdkProgram).map(item =>
  ts.flattenDiagnosticMessageText(item.messageText, "\n")), [], "Packed SDK type declarations resolve for authors");

const { ctx, shutdown } = await boot({
  name: "package-smoke-host-" + Date.now(),
  mock: true,
  port: 3194,
  packageDir: pkg,
});
try {
  assert.equal(ctx.flowspace.snapshot().document.version, 1);
  assert.ok(ctx.typert.local.get("flowspace/start"));
  assert.ok(ctx.typert.local.get("flowspace/gitInspect"));
  assert.ok(ctx.typert.local.get("flowspace/rerunFailed"));
  console.log(
    "PASS: packed plugin loads Host service and generated Remote contracts in rc.3.",
  );
} finally {
  await shutdown.shutdown(0);
}
