import { build, context } from "esbuild";
import { existsSync } from "node:fs";
import { glob, mkdir, writeFile, readFile, stat, rename } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { adaptPublishedTypert } from "./typert-compat.mjs";

export const root = resolve(import.meta.dirname, "..");
export const pkg = resolve(root, "packages/flowspace");
const toolingDir = resolve(root, ".local/build-tools");
const require = createRequire(import.meta.url);
const generatorEntry = require.resolve("@deepseek-ai/dsh-typert-generator");
const generatorVersion = require("@deepseek-ai/dsh-typert-generator/package.json").version;
const typertBundlePath = resolve(toolingDir, `typert-${generatorVersion}.mjs`);
const cachePath = resolve(toolingDir, "build-cache.json");
const contractInputs = [
  ...["src/index.ts", "src/types.ts", "src/sdk/index.ts", "src/sdk.ts", "package.json", "tsconfig.host.json"].map(file => resolve(pkg, file)),
  generatorEntry, resolve(root, "tsconfig.base.json"), resolve(root, "scripts/typert-compat.mjs"),
];
const contractOutputs = ["typert.host.js", "typert.host.d.ts", "typert.remote-client.js", "typert.remote-client.d.ts"]
  .map(file => resolve(pkg, "lib", file));

async function fingerprint(files) {
  const digests = await Promise.all(files.map(async file => {
    const hash = createHash("sha256").update(await readFile(file)).digest("hex");
    return [file, hash];
  }));
  return createHash("sha256").update(JSON.stringify(digests)).digest("hex");
}

const CLIENT_EXTERNALS = [
  "react",
  "react/jsx-runtime",
  "react-dom",
  "react-dom/client",
  "@deepseek-ai/cordis",
  "@deepseek-ai/dsh-client-store",
  "@deepseek-ai/dsh-client-ui-slots",
  "@deepseek-ai/dsh-client-ui-primitives",
  "zod",
];

let cachedTypertMod = null;

async function readOptional(path) {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

async function writeIfChanged(path, contents) {
  const prev = await readOptional(path);
  if (prev === contents) return false;
  await writeFile(path, contents);
  return true;
}

// Typert recognizes Remote decorators only when protocol is a workspace package.
// Extend its package-identity check for the published npm .d.ts, in a local build
// artifact; no installed DSH file or runtime behavior is patched.
export async function ensureTypertTooling({ force = false } = {}) {
  if (cachedTypertMod && !force) return cachedTypertMod;
  await mkdir(toolingDir, { recursive: true });
  let needsRebuild = force;
  if (!needsRebuild) {
    try {
      const [srcStat, compatibilityStat, outStat] = await Promise.all([
        stat(generatorEntry),
        stat(resolve(root, "scripts/typert-compat.mjs")),
        stat(typertBundlePath),
      ]);
      if (Math.max(srcStat.mtimeMs, compatibilityStat.mtimeMs) > outStat.mtimeMs) needsRebuild = true;
    } catch {
      needsRebuild = true;
    }
  }

  if (needsRebuild) {
    await build({
      entryPoints: [generatorEntry],
      outfile: typertBundlePath,
      platform: "node",
      format: "esm",
      bundle: true,
      external: ["typescript"],
      plugins: [
        {
          name: "published-protocol-identity",
          setup(b) {
            b.onLoad(
              { filter: /dsh-typert-generator[\\/]lib[\\/]index\.js$/ },
              async ({ path }) => ({
                loader: "js",
                contents: adaptPublishedTypert(await readFile(path, "utf8")),
              }),
            );
          },
        },
      ],
    });
  }

  cachedTypertMod = await import(
    `${pathToFileURL(typertBundlePath).href}?v=${needsRebuild ? Date.now() : "cached"}`
  );
  return cachedTypertMod;
}

export async function generateTypert({ force = false } = {}) {
  await mkdir(resolve(pkg, "lib"), { recursive: true });
  const hostPath = resolve(pkg, "lib/typert.host.js");
  const clientPath = resolve(pkg, "lib/typert.remote-client.js");
  const [prevHost, prevClient] = await Promise.all([
    readOptional(hostPath),
    readOptional(clientPath),
  ]);

  const { WorkspaceTypertGenerator, writePackageArtifacts } =
    await ensureTypertTooling({ force });
  const generated = new WorkspaceTypertGenerator(root).generate(
    ["dsh-flowspace"],
    ["host"],
  );
  writePackageArtifacts(pkg, generated);

  const [nextHost, nextClient] = await Promise.all([
    readOptional(hostPath),
    readOptional(clientPath),
  ]);

  return {
    hostChanged: prevHost !== nextHost,
    clientChanged: prevClient !== nextClient,
  };
}

export function hostEsbuildOptions() {
  return {
    entryPoints: [resolve(pkg, "src/index.ts")],
    outfile: resolve(pkg, "lib/index.js"),
    platform: "node",
    format: "esm",
    bundle: true,
    packages: "external",
    target: "node24",
    sourcemap: true,
    logLevel: "silent",
  };
}


export function nodePackEsbuildOptions() {
  return { entryPoints:[resolve(pkg,"src/host/packs/node-pack-runner.ts")],outfile:resolve(pkg,"lib/node-pack-runner.js"),
    platform:"node",format:"esm",bundle:true,packages:"external",target:"node24",logLevel:"silent" };
}

export function sandboxEsbuildOptions() {
  return {
    entryPoints: [resolve(pkg, "src/host/packs/sandbox-worker.ts")],
    outfile: resolve(pkg, "lib/sandbox-worker.js"), platform: "node", format: "esm",
    bundle: true, packages: "external", target: "node24", logLevel: "silent",
  };
}

export function sdkEsbuildOptions() {
  return {
    entryPoints: [resolve(pkg, "src/sdk/index.ts")],
    outfile: resolve(pkg, "lib/sdk.js"),
    platform: "neutral",
    format: "esm",
    bundle: true,
    target: "es2022",
    logLevel: "silent",
  };
}

async function emitSdkDeclarations() {
  const { default: ts } = await import("typescript");
  const entry = resolve(pkg, "src/sdk/index.ts");
  const program = ts.createProgram([entry], {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    declaration: true,
    emitDeclarationOnly: true,
    strict: true,
    skipLibCheck: true,
    noEmitOnError: true,
    types: [],
    lib: ["lib.es2023.d.ts", "lib.dom.d.ts", "lib.esnext.disposable.d.ts"],
    rootDir: resolve(pkg, "src/sdk"),
    outDir: resolve(pkg, "lib"),
  });
  let declaration;
  const emitted = program.emit(undefined, (fileName, text) => {
    if (fileName.endsWith("index.d.ts")) declaration = text;
  });
  const diagnostics = [...ts.getPreEmitDiagnostics(program), ...emitted.diagnostics];
  if (emitted.emitSkipped || diagnostics.some(item => item.category === ts.DiagnosticCategory.Error)) {
    throw new Error(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
      getCurrentDirectory: () => root,
      getCanonicalFileName: fileName => fileName,
      getNewLine: () => "\n",
    }));
  }
  if (!declaration) throw new Error("SDK declaration output is missing");
  await writeIfChanged(resolve(pkg, "lib/sdk.d.ts"), declaration);
}

export function clientEsbuildOptions({ dev = false } = {}) {
  return {
    entryPoints: [resolve(pkg, "src/client/index.tsx")],
    outdir: resolve(pkg, "lib"),
    entryNames: "client",
    platform: "browser",
    format: "cjs",
    bundle: true,
    write: false,
    target: "es2022",
    jsx: "automatic",
    minify: !dev,
    sourcemap: dev ? "inline" : false,
    external: CLIENT_EXTERNALS,
    plugins: [{
      name: "inline-worker",
      setup(plugin) {
        plugin.onResolve({ filter: /\.worker\.ts\?source$/ }, ({ path, resolveDir }) => ({
          path: resolve(resolveDir, path.slice(0, -"?source".length)),
          namespace: "flowspace-worker",
        }));
        plugin.onLoad({ filter: /./, namespace: "flowspace-worker" }, async ({ path }) => {
          const result = await build({
            absWorkingDir: root,
            entryPoints: [path],
            bundle: true,
            platform: "browser",
            target: "es2022",
            format: "iife",
            minify: !dev,
            sourcemap: dev ? "inline" : false,
            write: false,
            metafile: true,
          });
          return {
            contents: result.outputFiles[0].text,
            loader: "text",
            watchFiles: Object.keys(result.metafile.inputs).map(file => resolve(root, file)),
          };
        });
      },
    }],
    define: {
      "process.env.NODE_ENV": JSON.stringify(dev ? "development" : "production"),
    },
    logLevel: "silent",
  };
}

export function wrapClientModule(js, css) {
  return `window.__ModuleLoader__.load({id:"dsh-flowspace",factory(require){const module={exports:{}};const exports=module.exports;\n${js}\nconst flowspaceApply=module.exports.apply;return {...module.exports,apply(ctx){ctx.effect(()=>{const style=document.createElement('style');style.dataset.plugin='dsh-flowspace';style.textContent=${JSON.stringify(css)};document.head.appendChild(style);return ()=>style.remove()});return flowspaceApply(ctx)}};}});\n`;
}

async function emitClientOutput(result) {
  const js = result.outputFiles.find((f) => f.path.endsWith(".js"))?.text ?? "";
  const css = result.outputFiles.find((f) => f.path.endsWith(".css"))?.text ?? "";
  const wrapped = wrapClientModule(js, css);
  return writeIfChanged(resolve(pkg, "lib/client.js"), wrapped);
}

export async function buildAll({ forceTypert = false, withLicenses = false } = {}) {
  await mkdir(resolve(pkg, "lib"), { recursive: true });
  const previous = JSON.parse(await readOptional(cachePath) ?? "{}");
  const sdkFiles = await Array.fromAsync(glob("src/sdk/**/*.ts", { cwd: pkg }));
  const [contracts, sdk, outputs] = await Promise.all([
    fingerprint(contractInputs), fingerprint(sdkFiles.sort().map(file => resolve(pkg, file))),
    fingerprint(contractOutputs).catch(error => { if (error.code === "ENOENT") return null; throw error; }),
  ]);
  const cache = { contracts, sdk, outputs };
  if (!forceTypert && outputs && contracts === previous.contracts && outputs === previous.outputs) {
    console.log("Skipped Typert (contracts unchanged)");
  } else {
    console.log("Generating Typert");
    await generateTypert({ force: forceTypert });
    cache.outputs = await fingerprint(contractOutputs);
  }
  const emitSdk = forceTypert || sdk !== previous.sdk || !existsSync(resolve(pkg, "lib/sdk.d.ts"));
  await Promise.all([
    build(hostEsbuildOptions()), build(sdkEsbuildOptions()), build(sandboxEsbuildOptions()), build(nodePackEsbuildOptions()),
    build(clientEsbuildOptions()).then(emitClientOutput), emitSdk && emitSdkDeclarations(),
  ]);
  if (JSON.stringify(previous) !== JSON.stringify(cache)) {
    const temp = `${cachePath}.${randomUUID()}`;
    await writeFile(temp, JSON.stringify(cache) + "\n");
    await rename(temp, cachePath);
  }
  console.log("Built dsh-flowspace Host, SDK, typed Remote, and DSH client bundle.");
  if (withLicenses) {
    await import(`./licenses.mjs?t=${Date.now()}`);
  }
}

export async function createIncrementalBuilder({ dev = true } = {}) {
  await mkdir(resolve(pkg, "lib"), { recursive: true });
  const typertReady =
    (await readOptional(resolve(pkg, "lib/typert.host.js"))) !== null &&
    (await readOptional(resolve(pkg, "lib/typert.remote-client.js"))) !== null;

  if (!typertReady) {
    await generateTypert({ force: false });
  }

  const [hostCtx, clientCtx, sdkCtx, sandboxCtx, nodePackCtx] = await Promise.all([
    context(hostEsbuildOptions()),
    context(clientEsbuildOptions({ dev })),
    context(sdkEsbuildOptions()),
    context(sandboxEsbuildOptions()),
    context(nodePackEsbuildOptions()),
  ]);

  return {
    async initialBuild({ checkContracts = true } = {}) {
      const started = performance.now();
      if (checkContracts) {
        await generateTypert({ force: false });
      }
      const [, clientResult] = await Promise.all([
        hostCtx.rebuild(),
        clientCtx.rebuild(),
        sdkCtx.rebuild(),
        sandboxCtx.rebuild(),
        nodePackCtx.rebuild(),
        emitSdkDeclarations(),
      ]);
      await emitClientOutput(clientResult);
      return { durationMs: Math.round(performance.now() - started) };
    },

    async rebuildClient() {
      const started = performance.now();
      const clientResult = await clientCtx.rebuild();
      const changed = await emitClientOutput(clientResult);
      return {
        changed,
        durationMs: Math.round(performance.now() - started),
      };
    },

    async rebuildHost({ checkContracts = false, alsoClient = false } = {}) {
      const started = performance.now();
      let typert = { hostChanged: false, clientChanged: false };
      if (checkContracts) {
        typert = await generateTypert({ force: false });
      }
      const prevHost = await readOptional(resolve(pkg, "lib/index.js"));
      await Promise.all([hostCtx.rebuild(), sdkCtx.rebuild(), sandboxCtx.rebuild(), nodePackCtx.rebuild(), emitSdkDeclarations()]);
      const nextHost = await readOptional(resolve(pkg, "lib/index.js"));
      const hostChanged = prevHost !== nextHost || typert.hostChanged;

      let clientChanged = false;
      if (alsoClient || typert.clientChanged) {
        const clientResult = await clientCtx.rebuild();
        clientChanged = await emitClientOutput(clientResult);
      }

      return {
        hostChanged,
        clientChanged,
        typertChanged: typert.hostChanged || typert.clientChanged,
        durationMs: Math.round(performance.now() - started),
      };
    },

    async dispose() {
      await Promise.allSettled([hostCtx.dispose(), clientCtx.dispose(), sdkCtx.dispose(), sandboxCtx.dispose(), nodePackCtx.dispose()]);
    },
  };
}
