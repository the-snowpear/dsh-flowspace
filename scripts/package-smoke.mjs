import {
  mkdir,
  mkdtemp,
  rm,
  readFile,
  writeFile,
  symlink,
  readdir,
  realpath,
} from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { gunzipSync } from "node:zlib";
import { basename, dirname, resolve, relative, isAbsolute, join } from "node:path";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { root, boot, canBindPort } from "./environment.mjs";

const dshVersion = createRequire(import.meta.url)("@deepseek-ai/dsh/package.json").version;

async function verifyPackage(output) {
  const { default: ts } = await import("typescript");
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
  assert.equal(packageRequire("dsh-flowspace/package.json").engines.dsh, dshVersion);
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

  const address = await canBindPort(0);
  assert.ok(address.ok && address.port);
  const { ctx, shutdown } = await boot({
    name: join(basename(output), "host"),
    mock: true,
    port: address.port,
    packageDir: pkg,
  });
  let exitCode = 1;
  try {
    assert.equal(ctx.flowspace.snapshot().document.version, 1);
    assert.ok(ctx.typert.local.get("flowspace/start"));
    assert.ok(ctx.typert.local.get("flowspace/gitInspect"));
    assert.ok(ctx.typert.local.get("flowspace/rerunFailed"));
    console.log(
      `PASS: packed plugin loads Host service and generated Remote contracts in DSH ${dshVersion}.`,
    );
    await writeFile(join(output, "verified"), dshVersion);
    exitCode = 0;
  } finally {
    await shutdown.shutdown(exitCode);
  }
}

const local = join(root, ".local");
if (process.argv[2] === "--verify") {
  await verifyPackage(join(local, process.argv[3]));
} else {
  await mkdir(local, { recursive: true });
  const output = await mkdtemp(join(local, "package-smoke-"));
  try {
    // The DSH Host exits on shutdown. Its parent owns both the extraction and profile directories.
    const child = spawnSync(process.execPath, [import.meta.filename, "--verify", basename(output)], {stdio: "inherit", windowsHide: true});
    if (child.error) throw child.error;
    assert.equal(child.status, 0, `Packed Host exited with ${child.signal ?? child.status}`);
    assert.equal(await readFile(join(output,"verified"), "utf8"), dshVersion);
    await rm(output, { recursive:true, force:true });
  } catch (error) { console.error(`Package smoke retained at ${output}`); throw error; }
}
