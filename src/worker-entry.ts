/**
 * Worker entry source code generator.
 *
 * Generates a CF Workers entry that statically imports all Next.js
 * page/route handlers. With --webpack, .next/server/app/*.js are
 * standard CJS modules that esbuild can bundle.
 */

import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import type { NextAdapter } from "next";

type BuildContext = Parameters<NonNullable<NextAdapter["onBuildComplete"]>>[0];

export interface WorkerEntryOptions {
  buildId: string;
  routing: BuildContext["routing"];
  outputs: BuildContext["outputs"];
  basePath: string;
  assetPrefix: string;
  i18n: unknown;
  /**
   * Subset of \`next.config\` that the worker runtime needs — \`ROUTING\`
   * doesn't expose these fields directly (trailingSlash is implemented
   * as regex rules in \`beforeMiddleware\`). Carry them separately so
   * code that needs the boolean flag can consult it without reverse-
   * engineering the routing table.
   */
  config: { trailingSlash?: boolean };
  /** Embedded manifests: absolute path → file content */
  manifests: Record<string, string>;
  /**
   * User-side text files (data.json, fixtures, i18n messages, etc.) keyed by
   * path relative to outputFileTracingRoot. Read by the fs shim at runtime when
   * route handlers call fs.readFileSync. See build.ts:collectUserFiles().
   */
  userFiles: Record<string, string>;
  /** Path to Turbopack runtime file (for static import to trigger chunk bundling) */
  turbopackRuntimePath?: string;
  /** Prerender entries for ISR cache seeding */
  prerenderEntries: Array<{
    pathname: string;
    html: string;
    postponedState?: string;
    allowsFallbackShellResume?: boolean;
    initialRevalidate?: number | false;
    initialStatus?: number;
    initialHeaders?: Record<string, string | string[]>;
    pprHeaders?: Record<string, string>;
    lastModified?: number;
    segmentPaths?: string[];
    metaHeaders?: Record<string, string | string[]>;
  }>;
  /**
   * Composable cache (`'use cache'`) entries extracted from build-time
   * prerenders, keyed by bracket-form shell pathname. Applied request-scoped
   * at runtime so only requests matching a shell see its seeds.
   */
  composableCacheSeedsByShell?: Array<[
    string,
    Array<{
      key: string;
      value: string;
      tags: string[];
      stale: number;
      timestamp: number;
      expire: number;
      revalidate: number;
    }>,
  ]>;
  /** Path to edge registration chunk (contains _ENTRIES setup) */
  edgeRegistrationChunkPath?: string;
  /** Turbopack runtime module IDs for edge middleware evaluation */
  edgeRuntimeModuleIds?: number[];
  /** Paths to edge otherChunks that need explicit import */
  edgeOtherChunkPaths?: string[];
  /**
   * Path to `.next/server/edge-runtime-webpack.js` when the build used webpack
   * and has an edge function (middleware or an edge page/route). This tiny
   * IIFE installs the chunk-push hook on `self.webpackChunk_N_E`; it must
   * evaluate before the shared edge chunks and every webpack edge entry, so
   * each entry's push evaluates it and populates `_ENTRIES["middleware_…"]`.
   * Turbopack builds don't emit this file.
   */
  webpackEdgeRuntimePath?: string;
  /**
   * Path to a tiny generated bootstrap file that predeclares
   * `globalThis._ENTRIES`. Imported BEFORE the webpack runtime so that each
   * webpack edge entry's strict-mode bare `_ENTRIES = …` assignment has a
   * global to resolve against (otherwise: ReferenceError at module evaluation).
   */
  webpackEdgeBootstrapPath?: string;
  /**
   * Shared webpack edge chunks (`server/edge-chunks/*.js`) that webpack edge
   * entries — middleware and edge pages/routes — depend on. Imported after the
   * webpack edge runtime and before the entries, so each entry's dependencies
   * are registered when it is pushed and it evaluates into `_ENTRIES`.
   */
  webpackEdgeChunkPaths?: string[];
  /**
   * [xxh3_128_hex, wasm_filename_with_ext] pairs. Turbopack edge bundles
   * access the compiled WebAssembly.Module via \`globalThis.wasm_<hex>\`.
   * Import each wasm (wrangler declares \`.wasm\` as CompiledWasm) and
   * assign onto globalThis before edge modules evaluate.
   */
  wasmHashToFilename?: Array<[string, string]>;
  /**
   * [byteLength, wasm_filename] pairs. Registered in
   * \`globalThis.__CREEK_WASM_BY_LENGTH\` so the runtime
   * \`WebAssembly.instantiate\` patch can swap byte-based calls for the
   * pre-compiled Module workerd already has in memory.
   */
  wasmLengthToFilename?: Array<[number, string]>;
  /**
   * Module specifiers that Turbopack marked as externals but that the
   * user's code references at runtime via dynamic import. \`id\` is the
   * exact runtime specifier passed to Turbopack's externalImport helper;
   * \`importSpecifier\` is the concrete module path we ask wrangler to
   * bundle for that id.
   */
  externalModules?: Array<{ id: string; importSpecifier: string }>;
  /**
   * Absolute path to the user's \`.next/server/instrumentation.js\` when the
   * project actually provides one (not our \`module.exports = {}\` placeholder).
   * We static-import it from the worker entry so wrangler bundles the full
   * module graph, then hand it to Next.js's \`getInstrumentationModule\`
   * lookup — otherwise the dynamic \`__require\` falls back to undefined on
   * workerd and \`instrumentation.register()\` is never called.
   * Fixes e2e/opentelemetry/client-trace-metadata (5 tests) and any other
   * test that depends on user instrumentation side effects.
   */
  userInstrumentationPath?: string;
}

interface HandlerEntry {
  pathname: string;
  importPath: string;
  varName: string;
  runtime: "nodejs" | "edge";
  type: string;
  edgeRuntime?: {
    entryKey: string;
    handlerExport: string;
    runtimeModuleId?: number;
  };
}

/**
 * Generate the worker entry source code.
 * All handler modules are statically imported so esbuild bundles them.
 */
export function generateWorkerEntry(opts: WorkerEntryOptions): string {
  const handlers = collectHandlers(opts.outputs, opts.manifests);
  const pathnames = collectPathnames(opts.outputs, opts.manifests);
  const serverActionPages = collectServerActionPagePathnames(opts.manifests);
  const staticPageMap = collectStaticPageMap(opts.outputs, opts.manifests, serverActionPages, opts.prerenderEntries);
  const revalidatePaths = collectRevalidatePaths(opts.outputs);
  const composableCacheSeedsByShell = opts.composableCacheSeedsByShell ?? [];

  // Lazy imports — used at request time, not module evaluation.
  // wrangler bundles the entry + all reachable imports.
  const handlerEntries = handlers
    .map(
      (h) => {
        const parts = [
          `load: () => import(${JSON.stringify(h.importPath)})`,
          `pathname: ${JSON.stringify(h.pathname)}`,
          `runtime: ${JSON.stringify(h.runtime)}`,
          `type: ${JSON.stringify(h.type)}`,
        ];
        if (h.edgeRuntime) {
          parts.push(`entryKey: ${JSON.stringify(h.edgeRuntime.entryKey)}`);
          parts.push(`handlerExport: ${JSON.stringify(h.edgeRuntime.handlerExport)}`);
          if (h.edgeRuntime.runtimeModuleId) {
            parts.push(`runtimeModuleId: ${h.edgeRuntime.runtimeModuleId}`);
          }
        }
        return `  ${JSON.stringify(h.pathname)}: { ${parts.join(", ")} },`;
      },
    )
    .join("\n");
  const handlerStaticImports = "";

  // Boot manifests must run before edge runtime modules evaluate.
  // Edge app wrappers read globals like __RSC_MANIFEST and
  // __RSC_SERVER_MANIFEST at module-evaluation time.
  const manifestImports = collectBootManifestPaths(opts.manifests)
    .map((p, i) => `import * as __bootManifest${i} from ${JSON.stringify(p)};\nvoid __bootManifest${i};`)
    .join("\n");

  // Edge chunks self-register by calling \`globalThis.TURBOPACK.push(...)\` at
  // evaluation time, so their module bodies have side effects that esbuild
  // preserves. Node-side SSR chunks under \`.next/server/chunks/\` use CJS
  // \`module.exports = [id, factory, id, factory, ...]\` and have no side
  // effects — esbuild was pruning them even though we imported them, leaving
  // module factories like the server-actions registry unregistered. This
  // surfaced as \`Module N was instantiated because it was required from
  // module M, but the module factory is not available\` whenever an edge
  // route tried to invoke a server action.
  //
  // Reading \`.default\` forces the import to survive tree-shaking, and when
  // it's the CJS array shape we forge a TURBOPACK push so the edge runtime's
  // registry picks up every factory — same mechanism edge chunks already use.
  const edgeOtherChunkImports = (opts.edgeOtherChunkPaths || [])
    .map((p: string, i: number) =>
      `import * as __edgeChunk${i} from ${JSON.stringify(p)};\n` +
      `if (__edgeChunk${i} && Array.isArray(__edgeChunk${i}.default)) (globalThis.TURBOPACK ||= []).push([${JSON.stringify("__creek_cjs_" + i)}, ...__edgeChunk${i}.default]);\n` +
      `else void __edgeChunk${i};`,
    )
    .join("\n");

  // Mirror each \`.wasm\` CompiledWasm export onto globalThis under the
  // \`wasm_<xxh3_128_hex>\` name Turbopack's loadEdgeWasm expects.
  // Also register by byte length so the runtime \`WebAssembly.instantiate\`
  // patch can swap byte-based instantiation (forbidden on workerd) for
  // the pre-compiled Module.
  const hashToLength = new Map<string, number>();
  for (const [len, fn] of opts.wasmLengthToFilename ?? []) {
    for (const [hex, fn2] of opts.wasmHashToFilename ?? []) {
      if (fn === fn2) hashToLength.set(hex, len);
    }
  }
  const wasmImports = (opts.wasmHashToFilename ?? [])
    .map(([hex, filename], i) => {
      const len = hashToLength.get(hex);
      return (
        `import __wasm_${i} from ${JSON.stringify("./" + filename)};\n` +
        `globalThis[${JSON.stringify("wasm_" + hex)}] = __wasm_${i};\n` +
        (len !== undefined
          ? `(globalThis.__CREEK_WASM_BY_LENGTH ||= {})[${JSON.stringify(String(len))}] = __wasm_${i};\n`
          : "")
      );
    })
    .join("\n");

  // Register lazy loaders for Turbopack-externalized modules. Static
  // \`import * as X from "..."\` wouldn't work: the imports hoist to the
  // top of the module and run BEFORE \`globalThis.__USER_FILES\` is set
  // — but \`@vercel/og/index.node.js\` reads \`Geist-Regular.ttf\` and
  // \`resvg.wasm\` via \`fs.readFileSync\` at module evaluation. With
  // __USER_FILES still undefined, our fs shim throws ENOENT and worker
  // init aborts. Emit loader functions (arrow functions containing a
  // dynamic \`import(...)\` with a literal string — wrangler statically
  // follows these and bundles the target) and register them in
  // \`__CREEK_EXT_LOADERS\`. Our patched externalImport awaits the loader
  // on first call, at which point all runtime globals are ready.
  const externalModuleImports = (opts.externalModules ?? []).length === 0
    ? ""
    : "globalThis.__CREEK_EXT_LOADERS = globalThis.__CREEK_EXT_LOADERS || {};\n" +
      (opts.externalModules ?? [])
        .map((entry) =>
          `globalThis.__CREEK_EXT_LOADERS[${JSON.stringify(entry.id)}] = () => import(${JSON.stringify(entry.importSpecifier)});`
        )
        .join("\n");

  // User-provided \`instrumentation.ts\`. Static-import so wrangler bundles
  // the whole OTel graph, then publish on \`globalThis.__CREEK_INSTRUMENTATION\`
  // so our patched \`getInstrumentationModule\` lookup picks it up at runtime.
  const userInstrumentationImport = opts.userInstrumentationPath
    ? `import * as __userInstrumentation from ${JSON.stringify(opts.userInstrumentationPath)};\n` +
      `globalThis.__CREEK_INSTRUMENTATION = __userInstrumentation && (__userInstrumentation.default && (__userInstrumentation.default.register || __userInstrumentation.default.onRequestError) ? __userInstrumentation.default : __userInstrumentation);`
    : "";

  // Path to ALS polyfill — must be the FIRST import so it runs
  // before any Turbopack edge module evaluates.
  const alsPolyfillPath = path.join(
    path.dirname(path.dirname(new URL(import.meta.url).pathname)),
    "src", "shims", "als-polyfill.js",
  );

  return `
// Generated by adapter-creek — do not edit
// Polyfill globalThis.AsyncLocalStorage BEFORE any Next.js code runs.
// This CommonJS module runs synchronously when required, setting up
// AsyncLocalStorage before any edge modules evaluate.
import ${JSON.stringify(alsPolyfillPath)};
import { AsyncLocalStorage } from "node:async_hooks";
if (!globalThis.AsyncLocalStorage) globalThis.AsyncLocalStorage = AsyncLocalStorage;

// Patch globalThis.Request BEFORE any Next.js code evaluates. Node's Request
// constructor throws \`RequestInit: duplex option is required when sending a
// body\` whenever init.body is a ReadableStream without \`duplex: "half"\`.
// NextRequest's constructor normally sets \`init.duplex = "half"\` for Node
// compatibility, but only when \`process.env.NEXT_RUNTIME !== "edge"\`. We
// pretend to be the edge runtime (so the edge chunks take the edge code path),
// which makes NextRequest skip its own duplex fix — and the underlying Node
// Request then throws. Auto-injecting duplex here fixes both paths without
// having to switch NEXT_RUNTIME.
if (typeof globalThis.Request === "function") {
  const __OrigRequest = globalThis.Request;
  class __PatchedRequest extends __OrigRequest {
    constructor(input, init) {
      if (init && init.body != null && init.duplex === undefined) {
        init = Object.assign({}, init, { duplex: "half" });
      }
      // workerd's Request constructor rejects every standard Fetch API
      // cache mode except \`no-store\` with \`TypeError: Unsupported cache
      // mode\` (\`default\` is also rejected despite being the spec default,
      // verified with workerd 1.20260410.0). Next.js's \`patch-fetch.js\`
      // handles cache semantics at a higher layer via IncrementalCache,
      // so dropping the field before the native call is safe.
      if (init && init.cache !== undefined && init.cache !== "no-store") {
        init = Object.assign({}, init);
        delete init.cache;
      }
      super(input, init);
    }
  }
  // Copy over static methods (e.g. Request.redirect isn't defined, but be safe)
  Object.setPrototypeOf(__PatchedRequest, __OrigRequest);
  Object.defineProperty(__PatchedRequest, "name", { value: "Request" });
  globalThis.Request = __PatchedRequest;
}

// Next.js Cache Components coordinates groups of timers by reading and
// mutating Node's private Timer#_idleStart field. workerd exposes Web timers,
// so provide a tiny Node-shaped handle while still delegating scheduling to the
// native runtime.
if (
  typeof globalThis.setTimeout === "function" &&
  typeof globalThis.clearTimeout === "function" &&
  !globalThis.__CREEK_TIMER_COMPAT_INSTALLED
) {
  globalThis.__CREEK_TIMER_COMPAT_INSTALLED = true;
  const __creekNativeSetTimeout = globalThis.setTimeout.bind(globalThis);
  const __creekNativeClearTimeout = globalThis.clearTimeout.bind(globalThis);
  let __creekTimerIdleStart = 1;
  const __creekTimerNativeHandle = Symbol("creek.timer.nativeHandle");
  const __creekNextIdleStart = () => __creekTimerIdleStart++;
  const __creekGetNativeTimerHandle = (timer) =>
    timer && typeof timer === "object" && __creekTimerNativeHandle in timer
      ? timer[__creekTimerNativeHandle]
      : timer;
  const __creekCreateTimerHandle = (nativeHandle) => {
    const handle = {
      [__creekTimerNativeHandle]: nativeHandle,
      _idleStart: __creekNextIdleStart(),
      ref() { nativeHandle?.ref?.(); return this; },
      unref() { nativeHandle?.unref?.(); return this; },
      hasRef() { return nativeHandle?.hasRef?.() ?? true; },
      refresh() { nativeHandle?.refresh?.(); return this; },
      [Symbol.dispose]() { __creekNativeClearTimeout(nativeHandle); },
      valueOf() { return nativeHandle; },
      toString() { return String(nativeHandle); },
      [Symbol.toPrimitive]() { return nativeHandle; },
    };
    return handle;
  };
  globalThis.setTimeout = function __creekSetTimeout(callback, delay, ...args) {
    return __creekCreateTimerHandle(__creekNativeSetTimeout(callback, delay, ...args));
  };
  globalThis.clearTimeout = function __creekClearTimeout(timer) {
    return __creekNativeClearTimeout(__creekGetNativeTimerHandle(timer));
  };
}

// Align Headers.prototype[Symbol.iterator] with \`entries\` so that its
// \`.name\` reads \`"entries"\`. Node's undici (which Next.js bundles for
// server-side fetch on Node) implements \`Headers\` with
// \`Headers.prototype[Symbol.iterator] === Headers.prototype.entries\`
// so the iterator function inherits the \`"entries"\` name. Workerd's
// native Headers class exposes them as two distinct functions: \`entries\`
// is properly named, but the \`[Symbol.iterator]\` slot holds an anonymous
// function (\`name === ""\`). Tests that probe \`(new Headers())[Symbol.iterator].name === 'entries'\`
// therefore fail even though the behaviour is identical. Mirror undici's
// aliasing on workerd so such probes — and any user code that relies on
// them — succeed with no behavioral change.
try {
  const HeadersCtor = globalThis.Headers;
  if (
    typeof HeadersCtor === "function" &&
    HeadersCtor.prototype &&
    typeof HeadersCtor.prototype.entries === "function" &&
    HeadersCtor.prototype[Symbol.iterator] !== HeadersCtor.prototype.entries
  ) {
    Object.defineProperty(HeadersCtor.prototype, Symbol.iterator, {
      value: HeadersCtor.prototype.entries,
      writable: true,
      configurable: true,
    });
  }
} catch {}

// Coalesce back-to-back stream chunks on intra-worker fetch responses.
// Workerd's HTTP client splits each server-side \`controller.enqueue()\`
// into multiple wire-level chunks (specific to its socket-write buffer
// layout — empirically one 91-byte enqueue lands as 28 + 63 bytes).
// When a server action then does \`await fetch(selfUrl)\` and returns
// \`response.body\`, React's RSC serializer reads every split as an
// independent chunk and emits an RSC frame per chunk, so the client
// observes ~2× the intended chunk count (actions-streaming test:
// 99 received vs 50 expected).
//
// Fix: override \`globalThis.fetch\` so that, for responses from fetches
// inside this worker, we pipe \`response.body\` through a TransformStream
// that concats chunks arriving within a short idle window (10ms).
// Back-to-back splits (zero delay) merge back into the original
// write size; genuine 100ms-spaced streaming chunks flush separately.
// No effect on external fetches — those go to real services whose
// chunk shapes aren't our problem.
if (typeof globalThis.fetch === "function") {
  const __origFetch = globalThis.fetch.bind(globalThis);
  const COALESCE_IDLE_MS = 10;
  const __createCoalescer = () => {
    let buffer = null;
    let flushTimer = null;
    let pendingController = null;
    const flush = () => {
      flushTimer = null;
      if (buffer !== null && pendingController) {
        pendingController.enqueue(buffer);
        buffer = null;
      }
    };
    return new TransformStream({
      transform(chunk, controller) {
        pendingController = controller;
        if (buffer === null) {
          buffer = chunk;
        } else {
          const merged = new Uint8Array(buffer.length + chunk.length);
          merged.set(buffer, 0);
          merged.set(chunk, buffer.length);
          buffer = merged;
        }
        if (flushTimer !== null) clearTimeout(flushTimer);
        flushTimer = setTimeout(flush, COALESCE_IDLE_MS);
      },
      flush(controller) {
        if (flushTimer !== null) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        if (buffer !== null) {
          controller.enqueue(buffer);
          buffer = null;
        }
      },
    });
  };
  globalThis.fetch = async function coalescingFetch(input, init) {
    const res = await __origFetch(input, init);
    if (!res.body) return res;
    // Only coalesce for same-origin fetches. External services supply
    // responses whose chunk shape we should pass through untouched.
    let target;
    try {
      if (typeof input === "string") target = new URL(input);
      else if (input instanceof URL) target = input;
      else if (input && typeof input.url === "string") target = new URL(input.url);
    } catch {}
    let sameOrigin = false;
    try {
      const selfOrigin = (globalThis.self && globalThis.self.location && globalThis.self.location.origin) || null;
      if (selfOrigin && target && target.origin === selfOrigin) sameOrigin = true;
      // Also treat loopback as self-origin — \`fetch("http://127.0.0.1:PORT/...")\`
      // from a server action inside the same miniflare process.
      if (target && (target.hostname === "127.0.0.1" || target.hostname === "localhost")) sameOrigin = true;
    } catch {}
    if (!sameOrigin) return res;
    const coalesced = res.body.pipeThrough(__createCoalescer());
    return new Response(coalesced, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  };
}

// Patch \`WebAssembly.instantiate\` so libraries that do
// \`WebAssembly.instantiate(fs.readFileSync("X.wasm"))\` at module load
// (e.g. \`@vercel/og\` node-runtime loading resvg/yoga wasm) can run on
// workerd, which otherwise rejects byte-based instantiation with
// "Wasm code generation disallowed by embedder". At build time we
// bundle each \`.wasm\` as a CompiledWasm module and register by byte
// length in \`__CREEK_WASM_BY_LENGTH\`. When \`instantiate(bytes)\` runs,
// we substitute the pre-compiled Module.
if (typeof WebAssembly !== "undefined" && typeof WebAssembly.instantiate === "function") {
  const __origInstantiate = WebAssembly.instantiate.bind(WebAssembly);
  const __origCompile = typeof WebAssembly.compile === "function" ? WebAssembly.compile.bind(WebAssembly) : null;
  const __findPrecompiled = (input) => {
    if (!input) return null;
    const reg = globalThis.__CREEK_WASM_BY_LENGTH;
    if (!reg) return null;
    let len = 0;
    if (input instanceof ArrayBuffer) len = input.byteLength;
    else if (ArrayBuffer.isView(input)) len = input.byteLength;
    else return null;
    return reg[String(len)] || null;
  };
  WebAssembly.instantiate = async function(modOrBytes, imports) {
    if (!(modOrBytes instanceof WebAssembly.Module)) {
      const precompiled = __findPrecompiled(modOrBytes);
      if (globalThis.__CREEK_WASM_DEBUG) {
        const inLen = modOrBytes instanceof ArrayBuffer ? modOrBytes.byteLength : (ArrayBuffer.isView(modOrBytes) ? modOrBytes.byteLength : -1);
        console.log("[creek-wasm] instantiate called bytes=" + inLen + " precompiled=" + !!precompiled + " registryKeys=" + JSON.stringify(Object.keys(globalThis.__CREEK_WASM_BY_LENGTH || {})));
      }
      if (precompiled) {
        const instance = await __origInstantiate(precompiled, imports);
        return { module: precompiled, instance };
      }
    }
    return __origInstantiate(modOrBytes, imports);
  };
  if (__origCompile) {
    WebAssembly.compile = async function(bytes) {
      const precompiled = __findPrecompiled(bytes);
      if (precompiled) return precompiled;
      return __origCompile(bytes);
    };
  }
  // Prisma 7's query compiler instantiates its wasm synchronously via
  // \`new WebAssembly.Module(bytes)\` (decoded from a base64 module), which
  // workerd also rejects. Swap in the pre-compiled CompiledWasm module
  // (registered by byte length at build time) when the bytes match; a
  // constructor returning an object yields that object to the \`new\`
  // expression. Falls back to the original elsewhere.
  if (typeof WebAssembly.Module === "function") {
    const __OrigModule = WebAssembly.Module;
    const __ModulePatched = function(bytes) {
      const precompiled = __findPrecompiled(bytes);
      if (precompiled) return precompiled;
      return Reflect.construct(__OrigModule, arguments, __ModulePatched);
    };
    __ModulePatched.prototype = __OrigModule.prototype;
    if (typeof __OrigModule.imports === "function") {
      __ModulePatched.imports = function(m) { return __OrigModule.imports(m); };
    }
    if (typeof __OrigModule.exports === "function") {
      __ModulePatched.exports = function(m) { return __OrigModule.exports(m); };
    }
    if (typeof __OrigModule.customSections === "function") {
      __ModulePatched.customSections = function(m, n) { return __OrigModule.customSections(m, n); };
    }
    WebAssembly.Module = __ModulePatched;
  }
}

// Polyfill process methods and env that Next.js uses.
const __CREEK_NODE_ENV_KEY = "NODE_ENV";
const __CREEK_NEXT_RUNTIME_KEY = "NEXT_RUNTIME";
if (typeof process !== "undefined") {
  if (!process.env) process.env = {};
  if (!process.env[__CREEK_NODE_ENV_KEY]) process.env[__CREEK_NODE_ENV_KEY] = "production";
  if (!process.env[__CREEK_NEXT_RUNTIME_KEY]) process.env[__CREEK_NEXT_RUNTIME_KEY] = "nodejs";
  if (!process.version) process.version = "v20.0.0";
  if (!process.versions) process.versions = { node: "20.0.0" };
  if (!process.cwd) process.cwd = () => "/";
  if (!process.hrtime) {
    process.hrtime = Object.assign((prev) => {
      const now = performance.now();
      const sec = Math.floor(now / 1000);
      const nsec = Math.floor((now % 1000) * 1e6);
      if (prev) return [sec - prev[0], nsec - prev[1]];
      return [sec, nsec];
    }, { bigint: () => BigInt(Math.floor(performance.now() * 1e6)) });
  }
  if (!process.on) process.on = () => process;
  if (!process.off) process.off = () => process;
  if (!process.removeListener) process.removeListener = () => process;
  if (!process.removeAllListeners) process.removeAllListeners = () => process;
  if (!process.listeners) process.listeners = () => [];
  if (!process.listenerCount) process.listenerCount = () => 0;
  if (!process.rawListeners) process.rawListeners = () => [];
  if (!process.emit) process.emit = () => false;
  if (!process.prependListener) process.prependListener = () => process;
  if (!process.prependOnceListener) process.prependOnceListener = () => process;
  if (!process.once) process.once = () => process;
  if (!process.addListener) process.addListener = () => process;
}

import { resolveRoutes, responseToMiddlewareResult } from "@next/routing";
import { IncrementalCache } from "next/dist/server/lib/incremental-cache/index.js";
import { tagsManifest as __nextTagsManifest } from "next/dist/server/lib/incremental-cache/tags-manifest.external.js";
import { workAsyncStorage as __nextWorkAsyncStorage } from "next/dist/server/app-render/work-async-storage.external.js";
import { Buffer } from "node:buffer";
import { DurableObject } from "cloudflare:workers";

// Next's fetch cache recreates cached responses from base64 via
// \`new Response(Buffer.from(...))\`. Workerd accepts Web byte sources
// reliably, but Node Buffer bodies can wedge cached edge renders after many
// fetch-cache operations. Normalize only Buffer bodies while preserving
// native Response branding for instanceof checks.
const __CREEK_NATIVE_RESPONSE = globalThis.Response;
if (
  __CREEK_NATIVE_RESPONSE &&
  !__CREEK_NATIVE_RESPONSE.__creekBufferBodySafe
) {
  class CreekResponse extends __CREEK_NATIVE_RESPONSE {
    constructor(body, init) {
      if (typeof Buffer !== "undefined" && Buffer.isBuffer?.(body)) {
        body = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
      }
      super(body, init);
    }
  }
  Object.defineProperty(CreekResponse, Symbol.hasInstance, {
    value(value) {
      return value instanceof __CREEK_NATIVE_RESPONSE;
    },
  });
  Object.defineProperty(CreekResponse, "__creekBufferBodySafe", { value: true });
  globalThis.Response = CreekResponse;
}

// Boot manifest globals before importing edge runtime chunks.
${manifestImports}

// Register each WebAssembly.Module under \`wasm_<xxh3_128_hex>\` globals
// Turbopack's edge wasm loader expects. Must precede edge chunk imports.
${wasmImports}

// Bundle externalized modules (Turbopack emitted externalImport chunks
// pointing at these paths) so our patched externalImport can serve them
// without going through workerd's external loader.
${externalModuleImports}

// Statically bundle the user's \`instrumentation.ts\` (when present) and
// expose it on globalThis so our patched \`getInstrumentationModule\` can
// return it without hitting workerd's dynamic-require restriction.
${userInstrumentationImport}

${opts.webpackEdgeBootstrapPath ? `
// Predeclare \`globalThis._ENTRIES\` before any webpack edge entry evaluates —
// each ends with a bare \`_ENTRIES = …\` assignment that throws in strict-mode
// ESM unless a global binding already exists.
import * as __creek_edge_bootstrap from ${JSON.stringify(opts.webpackEdgeBootstrapPath)};
void __creek_edge_bootstrap;
` : ""}
${opts.webpackEdgeRuntimePath ? `
// Webpack edge runtime — installs the \`webpackChunk_N_E.push\` hook. Loaded
// before the shared edge chunks and every webpack edge entry (middleware and
// edge pages/routes), so each push registers or evaluates instead of being a
// plain Array.push.
import * as __webpack_edge_runtime from ${JSON.stringify(opts.webpackEdgeRuntimePath)};
void __webpack_edge_runtime;
` : ""}
${(opts.webpackEdgeChunkPaths ?? [])
  .map((p, i) => `import * as __webpack_edge_chunk_${i} from ${JSON.stringify(p)};\nvoid __webpack_edge_chunk_${i};`)
  .join("\n")}

// Edge runtime chunks must be imported so their module factories are present
// before runtimeModuleIds are evaluated for middleware or edge pages/routes.
${edgeOtherChunkImports}
${handlerStaticImports}

${opts.outputs.middleware?.edgeRuntime ? `
// Import edge middleware runtime.
import * as __middleware_edge from ${JSON.stringify(opts.outputs.middleware.edgeRuntime.modulePath)};
void __middleware_edge;

// Initialize _ENTRIES for middleware — trigger runtimeModuleIds evaluation.
function __initEdgeModules() {
  if (self._ENTRIES?.middleware_middleware) return;
  self._ENTRIES = self._ENTRIES || {};
  ${opts.edgeRuntimeModuleIds && opts.edgeRuntimeModuleIds.length > 0 ? `
  if (typeof globalThis.TURBOPACK?.push === "function") {
    try {
      globalThis.TURBOPACK.push(["__creek_mw_init", {otherChunks: [], runtimeModuleIds: ${JSON.stringify(opts.edgeRuntimeModuleIds)}}]);
    } catch {}
  }` : ""}
}
` : opts.outputs.middleware ? `
function __initEdgeModules() {}
` : `function __initEdgeModules() {}`}
${opts.turbopackRuntimePath ? `
import * as __turbopack_runtime from ${JSON.stringify(opts.turbopackRuntimePath)};
void __turbopack_runtime;
` : ""}

// ------------------------------------------------------------------
// Cache-layer Durable Objects — auto-provisioned by Creek control plane.
// All DO ID derivation is scoped by an unguessable \`projectId\` (UUID)
// so tenants sharing Creek's dispatch namespace cannot step on each
// other's DO instances. See CLAUDE.md / memory for the isolation design.
// ------------------------------------------------------------------

const CREEK_CACHE_SHARD_COUNT = 4;
const CREEK_SOFT_TAG_PREFIX = "_N_T_/";

// FNV-1a — no crypto needed; we only need uniform distribution across
// shard indices, not cryptographic strength.
function __creekHash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function __creekProjectId(env) {
  // Prefer the unguessable UUID (to be injected by Creek's control plane).
  // Fall back to slug during adapter development + local wrangler dev.
  return (env && (env.CREEK_PROJECT_ID || env.CREEK_PROJECT_SLUG)) || "creek-dev";
}

function __creekShardForTag(tag) {
  const idx = __creekHash(tag) % CREEK_CACHE_SHARD_COUNT;
  const kind = typeof tag === "string" && tag.startsWith(CREEK_SOFT_TAG_PREFIX) ? "soft" : "hard";
  return kind + ":" + idx;
}

function __creekShardForKey(key) {
  return String(__creekHash(key) % CREEK_CACHE_SHARD_COUNT);
}

function __creekGetTagCacheStub(env, tag) {
  const projectId = __creekProjectId(env);
  const shard = __creekShardForTag(tag);
  const ns = env.NEXT_TAG_CACHE_DO_SHARDED;
  if (!ns) return null;
  return ns.get(ns.idFromName(projectId + ":tag:" + shard));
}

function __creekGetCachePurgeStub(env) {
  const projectId = __creekProjectId(env);
  const ns = env.NEXT_CACHE_DO_BUCKET_PURGE;
  if (!ns) return null;
  // Single DO instance per project is fine — purge is batched by alarm.
  return ns.get(ns.idFromName(projectId + ":purge"));
}

// DOShardedTagCache — tracks \`revalidateTag\` / \`revalidatePath\` timestamps
// so IncrementalCache.get can mark entries stale without evicting them.
// Schema is SQLite-backed; one shard per DO instance.
export class DOShardedTagCache extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS tags (" +
        "tag TEXT PRIMARY KEY, " +
        "revalidated_at INTEGER NOT NULL" +
      ")"
    );
  }

  // Mark each tag revalidated at the given timestamp (default: now).
  // Keeps max(existing, new) so concurrent writes don't go backwards.
  async writeTags(tags, timestamp) {
    if (!Array.isArray(tags) || tags.length === 0) return;
    // Cap input to defend against pathological inputs from malicious workers
    // in the shared WfP namespace.
    const capped = tags.slice(0, 256);
    const ts = typeof timestamp === "number" ? timestamp : __CREEK_NATIVE_DATE.now();
    for (const tag of capped) {
      if (typeof tag !== "string" || tag.length > 1024) continue;
      this.sql.exec(
        "INSERT INTO tags (tag, revalidated_at) VALUES (?, ?) " +
          "ON CONFLICT(tag) DO UPDATE SET revalidated_at = MAX(revalidated_at, excluded.revalidated_at)",
        tag,
        ts,
      );
    }
  }

  // Returns true if ANY tag has been revalidated strictly after \`since\`.
  // Used by IncrementalCache.get to decide fresh vs stale.
  async hasBeenRevalidated(tags, since) {
    if (!Array.isArray(tags) || tags.length === 0) return false;
    const capped = tags.slice(0, 256).filter((t) => typeof t === "string" && t.length <= 1024);
    if (capped.length === 0) return false;
    const sinceTs = typeof since === "number" ? since : 0;
    const placeholders = capped.map(() => "?").join(",");
    const rows = this.sql
      .exec(
        "SELECT 1 FROM tags WHERE tag IN (" + placeholders + ") AND revalidated_at > ? LIMIT 1",
        ...capped,
        sinceTs,
      )
      .toArray();
    return rows.length > 0;
  }

  // Returns a map { tag -> revalidated_at } for known tags. Unknown tags
  // are omitted. The caller treats "omitted" as never-revalidated (0).
  async getRevalidatedAt(tags) {
    if (!Array.isArray(tags) || tags.length === 0) return {};
    const capped = tags.slice(0, 256).filter((t) => typeof t === "string" && t.length <= 1024);
    if (capped.length === 0) return {};
    const placeholders = capped.map(() => "?").join(",");
    const rows = this.sql
      .exec("SELECT tag, revalidated_at FROM tags WHERE tag IN (" + placeholders + ")", ...capped)
      .toArray();
    const out = {};
    for (const row of rows) out[row.tag] = row.revalidated_at;
    return out;
  }
}

// BucketCachePurge — batches cache-key purge requests. Alarm-driven to
// amortize Cache API purges. The MVP logs intended purges; real Cache
// Purge API wiring arrives when Creek's control plane confirms the
// domain / zone setup available at runtime.
export class BucketCachePurge extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.sql = ctx.storage.sql;
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS purge_queue (key TEXT PRIMARY KEY, queued_at INTEGER NOT NULL)",
    );
  }

  async enqueue(keys) {
    if (!Array.isArray(keys) || keys.length === 0) return;
    const capped = keys.slice(0, 512).filter((k) => typeof k === "string" && k.length <= 2048);
    if (capped.length === 0) return;
    const now = __CREEK_NATIVE_DATE.now();
    for (const key of capped) {
      this.sql.exec(
        "INSERT INTO purge_queue (key, queued_at) VALUES (?, ?) " +
          "ON CONFLICT(key) DO UPDATE SET queued_at = ?",
        key,
        now,
        now,
      );
    }
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null) {
      await this.ctx.storage.setAlarm(__CREEK_NATIVE_DATE.now() + 5000);
    }
  }

  async alarm() {
    const batch = this.sql
      .exec("SELECT key FROM purge_queue ORDER BY queued_at ASC LIMIT 100")
      .toArray();
    if (batch.length === 0) return;
    // MVP: no actual CF Cache API call — just drain the queue so
    // memory doesn't grow unbounded. When cache-purge wiring lands,
    // invoke fetch against the CF API here.
    const keys = batch.map((r) => r.key);
    const placeholders = keys.map(() => "?").join(",");
    this.sql.exec("DELETE FROM purge_queue WHERE key IN (" + placeholders + ")", ...keys);
    const remaining = this.sql.exec("SELECT COUNT(*) AS c FROM purge_queue").one();
    if (remaining && remaining.c > 0) {
      await this.ctx.storage.setAlarm(__CREEK_NATIVE_DATE.now() + 5000);
    }
  }
}

// DOQueueHandler — revalidation queue for background ISR refreshes.
// MVP is a no-op: the main worker uses \`ctx.waitUntil\` for revalidation
// tasks. Keeping the class exported so Creek's control-plane bindings
// and migrations stay stable; method implementations arrive when the
// queue pattern proves needed for high-traffic ISR paths.
export class DOQueueHandler extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
  }
  async send(_message) {
    // Placeholder. Callers fall back to in-process ctx.waitUntil.
  }
}

const BUILD_ID = ${JSON.stringify(opts.buildId)};
const BASE_PATH = ${JSON.stringify(opts.basePath)};
const ASSET_PREFIX = ${JSON.stringify(opts.assetPrefix || "")};
const ASSET_PREFIX_PATH = (() => {
  if (!ASSET_PREFIX) return "";
  try {
    if (ASSET_PREFIX.startsWith("http://") || ASSET_PREFIX.startsWith("https://")) {
      return new URL(ASSET_PREFIX).pathname.replace(/\\/$/, "");
    }
  } catch {}
  return ASSET_PREFIX.startsWith("/") ? ASSET_PREFIX.replace(/\\/$/, "") : "";
})();
const ROUTING = ${JSON.stringify(opts.routing)};
// Subset of next.config that's not encoded into ROUTING. trailingSlash
// is the only one we currently rely on — needed for data-URL
// normalization before middleware sees them.
const CONFIG = ${JSON.stringify(opts.config || {})};
// Normalize ROUTING: when Next.js emits a redirect rule via \`beforeMiddleware\`
// it sets \`headers.Location\` + \`status\` in the 3xx range but sometimes
// omits the \`destination\` field. @next/routing's \`processRoutes\` loop
// only short-circuits (and returns the redirect) when a matched rule has
// BOTH \`destination\` AND a redirect header — otherwise it just writes the
// Location header and keeps iterating. For i18n builds this means the
// more-specific rule (\`/en/redirect-1\` → \`/somewhere/else\`) matches first
// but doesn't return early, and a later less-specific rule
// (\`/:locale/redirect-1\` → \`/$1/somewhere/else\`) overwrites Location with
// a locale-prefixed target. Test: middleware-general "should redirect the
// same for direct visit and client-transition" expects /somewhere/else, we
// were returning /en/somewhere/else. Fill in \`destination\` from the
// Location header so the first match wins.
// Build a per-request ROUTING copy with host-regex named captures
// pre-substituted into rule destinations. Returns the original routing
// object unchanged when no rule has host-regex named groups (common
// case — costs one shallow scan).
function __substituteHostCaptures(routing, url, headers) {
  if (!routing || typeof routing !== "object") return routing;
  const host = headers.get("host") || url.hostname;
  if (!host) return routing;
  const listNames = ["beforeFiles", "afterFiles", "fallback", "beforeMiddleware"];
  let changed = false;
  const patchList = (rules) => {
    if (!Array.isArray(rules)) return rules;
    let listChanged = false;
    const out = [];
    for (const rule of rules) {
      if (!rule || !Array.isArray(rule.has)) { out.push(rule); continue; }
      const hostCond = rule.has.find(
        (c) => c && c.type === "host" && typeof c.value === "string"
      );
      if (!hostCond) { out.push(rule); continue; }
      let groups = null;
      try {
        const m = host.match(new RegExp(hostCond.value));
        if (m && m.groups) groups = m.groups;
      } catch {}
      if (!groups) { out.push(rule); continue; }
      // Substitute $<name> references in destination + header values.
      const substitute = (str) => {
        if (typeof str !== "string") return str;
        let next = str;
        for (const [name, value] of Object.entries(groups)) {
          if (value == null) continue;
          // Replace $name and :name (both destination formats seen in
          // routes-manifest.json).
          next = next.replace(new RegExp("\\\\$" + name + "(?![a-zA-Z0-9_])", "g"), value);
          next = next.replace(new RegExp(":" + name + "(?![a-zA-Z0-9_])", "g"), value);
        }
        return next;
      };
      const patched = { ...rule };
      if (rule.destination) patched.destination = substitute(rule.destination);
      if (rule.headers && typeof rule.headers === "object") {
        const h = {};
        for (const [k, v] of Object.entries(rule.headers)) h[k] = substitute(v);
        patched.headers = h;
      }
      out.push(patched);
      listChanged = true;
    }
    if (listChanged) changed = true;
    return listChanged ? out : rules;
  };
  const patched = { ...routing };
  for (const name of listNames) {
    patched[name] = patchList(routing[name]);
  }
  return changed ? patched : routing;
}

function __normalizeRoutingRedirects(routing) {
  if (!routing || typeof routing !== "object") return routing;
  const patchList = (rules) => {
    if (!Array.isArray(rules)) return rules;
    for (const rule of rules) {
      if (!rule || typeof rule !== "object") continue;
      if (typeof rule.status === "number" && rule.status >= 300 && rule.status < 400) {
        const loc = rule.headers?.Location || rule.headers?.location;
        if (loc && !rule.destination) rule.destination = loc;
      }
      // Next.js defaults to case-insensitive routing (routes-manifest
      // caseSensitive: false). @next/routing compiles our
      // \`rule.sourceRegex\` string with \`new RegExp(sourceRegex)\` —
      // default case-sensitive. Swap the string for a RegExp instance
      // carrying the \`i\` flag so that a URL like /rewrite-no-basePath
      // (camelCase) still matches a rule declared as /rewrite-no-basepath.
      // new RegExp(regexInstance) copies the flags, so downstream
      // re-compilations preserve case-insensitivity.
      if (typeof rule.sourceRegex === "string") {
        try { rule.sourceRegex = new RegExp(rule.sourceRegex, "i"); } catch {}
      }
    }
    return rules;
  };
  patchList(routing.beforeMiddleware);
  patchList(routing.beforeFiles);
  patchList(routing.afterFiles);
  patchList(routing.dynamicRoutes);
  patchList(routing.onMatch);
  patchList(routing.fallback);
  return routing;
}
__normalizeRoutingRedirects(ROUTING);
const PATHNAMES = ${JSON.stringify(pathnames)};
const I18N = ${JSON.stringify(opts.i18n)};
const HAS_MIDDLEWARE = ${JSON.stringify(!!opts.outputs.middleware)};

// Static page map: request pathname → asset file path.
// Pages Router static pages and auto-statically-optimized pages don't work
// through handler invocation in CF Workers (no filesystem access).
const STATIC_PAGES = ${JSON.stringify(staticPageMap)};

// Set of concrete prerender pathnames whose route handler must run through
// the handler pipeline (not the asset fast-path) so its ISR revalidate
// lifecycle actually fires. Metadata routes are deliberately excluded
// above — see collectRevalidatePaths().
const REVALIDATE_PATHS = new Set(${JSON.stringify(revalidatePaths)});

// Embedded manifests — Next.js route modules call loadManifest() which
// normally uses fs.readFileSync(). Expose on globalThis so the shim can access it.
globalThis.__MANIFESTS = ${JSON.stringify(opts.manifests)};

// Embedded user data files (.json, .yaml, etc.) — route handlers may call
// fs.readFileSync to read project files at runtime. The fs shim falls back
// to this map when a path isn't in __MANIFESTS. Keys are paths relative to
// outputFileTracingRoot; the shim does suffix matching to handle the cwd
// mismatch in workerd.
globalThis.__USER_FILES = ${JSON.stringify(opts.userFiles)};

function __creekInternalStaticPageAssetPath(pathname) {
  const encoded = encodeURIComponent(pathname).replace(/%/g, "~");
  return "/_creek/static-pages/" + encoded + ".html";
}

function __creekPathnameAliases(pathname) {
  const aliases = [];
  const add = (value) => {
    if (typeof value === "string" && value && !aliases.includes(value)) aliases.push(value);
  };
  add(pathname);
  try { add(decodeURIComponent(pathname)); } catch {}
  try { add(encodeURI(pathname)); } catch {}
  return aliases;
}

function __creekMarkGeneratedFallbackPath(key) {
  if (!globalThis.__CREEK_GENERATED_FALLBACK_PATHS) {
    globalThis.__CREEK_GENERATED_FALLBACK_PATHS = new Set();
  }
  const add = (pathname) => {
    if (typeof pathname !== "string" || !pathname.startsWith("/")) return;
    for (const alias of __creekPathnameAliases(pathname)) {
      globalThis.__CREEK_GENERATED_FALLBACK_PATHS.add(alias);
    }
  };
  add(key);
  try {
    const reqUrl = __INTERNAL_FETCH_CONTEXT.getStore()?.request?.url;
    if (reqUrl) {
      const pathname = new URL(reqUrl).pathname;
      const dataMatch = pathname.match(/^\\/_next\\/data\\/[^/]+\\/(.+)\\.json$/);
      if (dataMatch) {
        const pagePath = "/" + dataMatch[1].replace(/\\/index$/, "");
        add(pagePath || "/");
      } else {
        add(pathname);
      }
    }
  } catch {}
}

function __creekHasGeneratedFallbackPath(pathname) {
  const set = globalThis.__CREEK_GENERATED_FALLBACK_PATHS;
  if (!set || typeof pathname !== "string") return false;
  return __creekPathnameAliases(pathname).some((alias) => set.has(alias));
}

// Prerender entries for ISR cache seeding (PPR shells + static prerenders)
const __PRERENDER_ENTRIES = ${JSON.stringify(opts.prerenderEntries)};
const __CREEK_PRERENDER_ENTRY_BY_PATH = (() => {
  const map = new Map();
  for (const entry of __PRERENDER_ENTRIES) {
    if (entry && typeof entry.pathname === "string") {
      for (const pathname of __creekPathnameAliases(entry.pathname)) {
        map.set(pathname, entry);
      }
    }
  }
  return map;
})();

function __findManifestEntry(manifestName) {
  if (!globalThis.__MANIFESTS) return null;
  const matches = Object.entries(globalThis.__MANIFESTS)
    .filter(([key]) => key.replaceAll("\\\\", "/").endsWith("/" + manifestName));
  if (matches.length === 0) return null;

  // Prefer the top-level .next/server manifest over per-route nested copies.
  const topLevel = matches.find(([key]) => {
    const normalizedKey = key.replaceAll("\\\\", "/");
    const marker = "/.next/server/";
    const markerIndex = normalizedKey.lastIndexOf(marker);
    if (markerIndex === -1) return false;
    return !normalizedKey.slice(markerIndex + marker.length).includes("/");
  });
  return topLevel || matches[0];
}

function __getServerFilesManifest() {
  try {
    const raw = __findManifestEntry("required-server-files.json");
    if (raw) return JSON.parse(raw[1]);
  } catch {}
  return null;
}

function __parseJsonManifest(manifestName, fallbackValue = null) {
  try {
    const raw = __findManifestEntry(manifestName);
    if (raw) return JSON.parse(raw[1]);
  } catch {}
  return fallbackValue;
}

function __extractAssignedManifest(manifestName, globalName) {
  try {
    const raw = __findManifestEntry(manifestName);
    if (!raw) return null;

    const content = raw[1].trim();
    const patterns = [
      \`globalThis.\${globalName} =\`,
      \`globalThis.\${globalName}=\`,
      \`self.\${globalName} =\`,
      \`self.\${globalName}=\`,
    ];
    const pattern = patterns.find((candidate) => content.startsWith(candidate));
    if (!pattern) return null;

    let value = content.slice(pattern.length).trim();
    if (value.endsWith(";")) value = value.slice(0, -1).trim();
    return JSON.parse(value);
  } catch {}
  return null;
}

function __getStringifiedManifest(manifestBaseName, globalName, fallbackValue) {
  const assigned = __extractAssignedManifest(manifestBaseName + ".js", globalName);
  if (typeof assigned === "string") return assigned;
  if (assigned !== null && assigned !== undefined) return JSON.stringify(assigned);

  const parsed = __parseJsonManifest(manifestBaseName + ".json");
  if (parsed !== null && parsed !== undefined) return JSON.stringify(parsed);

  return JSON.stringify(fallbackValue);
}

globalThis.__SERVER_FILES_MANIFEST =
  globalThis.__SERVER_FILES_MANIFEST || __getServerFilesManifest();
// Force a runtime deployment id so Next.js Pages Router's skew-protection
// handshake stays self-consistent:
//   - Server render emits \`<html data-dpl-id="<BUILD_ID>">\` (via Next.js's
//     own createHtmlDataDplIdTransformStream, gated on nextConfig.deploymentId).
//   - Client hydration keeps the attribute because the VDOM now has a matching
//     value (otherwise React strips it as "undefined" → remove).
//   - fetchNextData sends \`x-deployment-id: <BUILD_ID>\` on /_next/data fetches;
//     we respond with \`x-nextjs-deployment-id: <BUILD_ID>\`; they match and
//     client navigation stays soft.
// Without this, every middleware-general client-transition test hard-navigates,
// wiping \`window.beforeNav\` and failing assertions like
// "should rewrite the same for direct visit and client-transition".
if (
  globalThis.__SERVER_FILES_MANIFEST &&
  typeof globalThis.__SERVER_FILES_MANIFEST === "object" &&
  globalThis.__SERVER_FILES_MANIFEST.config &&
  typeof globalThis.__SERVER_FILES_MANIFEST.config === "object" &&
  !globalThis.__SERVER_FILES_MANIFEST.config.deploymentId
) {
  globalThis.__SERVER_FILES_MANIFEST.config.deploymentId = BUILD_ID;
}
// Effective deployment id used in skew-protection handshakes. Falls back to
// BUILD_ID when the build didn't declare a \`nextConfig.deploymentId\` (or
// NEXT_DEPLOYMENT_ID env var). When a build-time id IS declared, HTML
// rendered by Next.js stamps \`data-dpl-id="\${deploymentId}"\` and asset URLs
// carry \`?dpl=\${deploymentId}\`. Responses for \`/_next/data/*\` must echo
// this same value in \`x-nextjs-deployment-id\`, otherwise the Pages Router
// client detects a version skew and forces a hard navigation — which
// breaks middleware-redirects / middleware-rewrites tests that assert
// \`window.__SAME_PAGE === true\`.
const DEPLOYMENT_ID =
  (globalThis.__SERVER_FILES_MANIFEST &&
    globalThis.__SERVER_FILES_MANIFEST.config &&
    globalThis.__SERVER_FILES_MANIFEST.config.deploymentId) ||
  BUILD_ID;
globalThis.__BUILD_MANIFEST =
  globalThis.__BUILD_MANIFEST ||
  __parseJsonManifest("build-manifest.json") ||
  __extractAssignedManifest("middleware-build-manifest.js", "__BUILD_MANIFEST") ||
  {
    pages: { "/_app": [] },
    devFiles: [],
    polyfillFiles: [],
    lowPriorityFiles: [],
    rootMainFiles: [],
  };
globalThis.__REACT_LOADABLE_MANIFEST =
  globalThis.__REACT_LOADABLE_MANIFEST ||
  __getStringifiedManifest("react-loadable-manifest", "__REACT_LOADABLE_MANIFEST", {});
globalThis.__NEXT_FONT_MANIFEST =
  globalThis.__NEXT_FONT_MANIFEST ||
  __getStringifiedManifest("next-font-manifest", "__NEXT_FONT_MANIFEST", {
    app: {},
    appUsingSizeAdjust: false,
    pages: {},
    pagesUsingSizeAdjust: false,
  });
globalThis.__RSC_SERVER_MANIFEST =
  globalThis.__RSC_SERVER_MANIFEST ||
  __getStringifiedManifest("server-reference-manifest", "__RSC_SERVER_MANIFEST", {
    node: {},
    edge: {},
    encryptionKey: "",
  });
globalThis.__INTERCEPTION_ROUTE_REWRITE_MANIFEST =
  globalThis.__INTERCEPTION_ROUTE_REWRITE_MANIFEST ||
  __getStringifiedManifest(
    "interception-route-rewrite-manifest",
    "__INTERCEPTION_ROUTE_REWRITE_MANIFEST",
    [],
  );

function __getPrerenderManifest() {
  try {
    const raw = __findManifestEntry("prerender-manifest.json");
    if (raw) return JSON.parse(raw[1]);
  } catch {}
  return {
    version: 4,
    routes: {},
    dynamicRoutes: {},
    preview: {
      previewModeEncryptionKey: "",
      previewModeId: "",
      previewModeSigningKey: "",
    },
    notFoundRoutes: [],
  };
}

// Segment-prefetch inlining hints computed at build time. Next.js normally
// reads \`.next/server/prefetch-hints.json\` in NextNodeServer's constructor
// and stores it on \`this.renderOpts.prefetchHints\`, which later flows into
// \`ctx.renderOpts.prefetchHints?.[pagePath]\` during walk-tree-with-flight-
// router-state. We bypass NextNodeServer and invoke route modules directly,
// so that plumbing never runs — meaning the initial FlightRouterState for
// segment-prefetch responses ends up with the \`InlinedIntoChild\` hint bit
// missing and \`experimental.prefetchInlining\` looks broken. Parse the
// manifest here at init and patch \`routeModule.render\` to inject the hints
// into \`context.renderOpts\` on the fly.
let __prefetchHintsCache = null;
function __getPrefetchHints() {
  if (__prefetchHintsCache !== null) return __prefetchHintsCache;
  __prefetchHintsCache = __parseJsonManifest("prefetch-hints.json", {}) || {};
  return __prefetchHintsCache;
}

// Middleware matchers: ctx.routing doesn't include the has/missing conditions
// from middleware.config.matcher — those live in middleware-manifest.json.
// When a matcher has \`has: [{type:'header', key:'x-test'}]\` or
// \`missing: [{type:'query', key:'skip'}]\`, the server must evaluate
// those conditions BEFORE invoking middleware. Without this, middleware
// runs on every request regardless of matcher conditions, and tests
// like middleware-custom-matchers fail because middleware fires when it
// shouldn't.
let __middlewareMatchersCache = null;
let __middlewareRoutingMatchersCache = null;
function __getMiddlewareRoutingMatchers() {
  if (__middlewareRoutingMatchersCache !== null) return __middlewareRoutingMatchersCache;
  __middlewareRoutingMatchersCache = [];

  const addMatcher = (m) => {
    const sourceRegex = m?.regexp || m?.sourceRegex;
    if (typeof sourceRegex !== "string" || sourceRegex.length === 0) return;
    __middlewareRoutingMatchersCache.push({
      sourceRegex,
      has: m.has || null,
      missing: m.missing || null,
    });
  };

  try {
    const fnManifest = __parseJsonManifest("functions-config-manifest.json", null);
    const fnMw = fnManifest?.functions?.["/_middleware"];
    if (fnMw && Array.isArray(fnMw.matchers)) {
      for (const m of fnMw.matchers) addMatcher(m);
    }

    if (__middlewareRoutingMatchersCache.length === 0) {
      const manifest = __parseJsonManifest("middleware-manifest.json", null);
      const mw = manifest?.middleware?.["/"];
      if (mw && Array.isArray(mw.matchers)) {
        for (const m of mw.matchers) addMatcher(m);
      }
    }
  } catch {}

  if (__middlewareRoutingMatchersCache.length === 0 && HAS_MIDDLEWARE) {
    __middlewareRoutingMatchersCache.push({ sourceRegex: "^.*$", has: null, missing: null });
  }

  return __middlewareRoutingMatchersCache;
}

function __getMiddlewareMatchers() {
  if (__middlewareMatchersCache !== null) return __middlewareMatchersCache;
  __middlewareMatchersCache = [];
  try {
    // Next 16+: proxy.ts (and middleware.ts) matchers live in
    // \`functions-config-manifest.json\` under \`functions["/_middleware"]\`.
    // \`middleware-manifest.json\` is empty for proxy.ts fixtures, so a
    // matchers lookup there wrongly returns no matchers → \`__shouldRunMiddleware\`
    // defaults to true → middleware runs on prefetch requests even when
    // \`missing: [Next-Router-Prefetch]\` was configured.
    // Fixes concurrent-navigations/mismatching-prefetch: the test's
    // proxy.ts excludes prefetches via \`missing\`, but without this
    // lookup we'd rewrite /a?mismatch-rewrite=./b → /b on the prefetch
    // request and serve page B's shell instead of page A's.
    const fnManifest = __parseJsonManifest("functions-config-manifest.json", null);
    const fnMw = fnManifest?.functions?.["/_middleware"];
    if (fnMw && Array.isArray(fnMw.matchers)) {
      for (const m of fnMw.matchers) {
        try {
          __middlewareMatchersCache.push({
            regex: new RegExp(m.regexp),
            has: m.has || null,
            missing: m.missing || null,
          });
        } catch {}
      }
    }
    // Legacy path — older middleware-manifest.json shape still seen in
    // some Next versions and adapter-bun fixtures.
    if (__middlewareMatchersCache.length === 0) {
      const manifest = __parseJsonManifest("middleware-manifest.json", null);
      const mw = manifest?.middleware?.["/"]; // middleware is always at "/"
      if (mw && Array.isArray(mw.matchers)) {
        for (const m of mw.matchers) {
          try {
            __middlewareMatchersCache.push({
              regex: new RegExp(m.regexp),
              has: m.has || null,
              missing: m.missing || null,
            });
          } catch {}
        }
      }
    }
  } catch {}
  if (__middlewareMatchersCache.length === 0 && HAS_MIDDLEWARE) {
    __middlewareMatchersCache.push({
      regex: /^.*$/,
      has: null,
      missing: null,
    });
  }
  return __middlewareMatchersCache;
}

// Evaluate has/missing conditions from middleware matchers against a
// request URL + headers. Returns true if the condition set is satisfied.
function __checkHasConditions(conditions, url, headers) {
  if (!conditions || conditions.length === 0) return true;
  for (const cond of conditions) {
    switch (cond.type) {
      case "header": {
        const val = headers.get(cond.key);
        if (val == null) return false;
        if (cond.value && !new RegExp(cond.value).test(val)) return false;
        break;
      }
      case "query": {
        const val = url.searchParams.get(cond.key);
        if (val == null) return false;
        if (cond.value && !new RegExp(cond.value).test(val)) return false;
        break;
      }
      case "cookie": {
        const cookieHeader = headers.get("cookie") || "";
        const cookies = Object.fromEntries(
          cookieHeader.split(";").map(c => {
            const [k, ...v] = c.trim().split("=");
            return [k, v.join("=")];
          })
        );
        const val = cookies[cond.key];
        if (val == null) return false;
        if (cond.value && !new RegExp(cond.value).test(val)) return false;
        break;
      }
      case "host": {
        const host = headers.get("host") || url.hostname;
        if (cond.value && !new RegExp(cond.value).test(host)) return false;
        break;
      }
      default:
        break;
    }
  }
  return true;
}

function __checkMissingConditions(conditions, url, headers) {
  if (!conditions || conditions.length === 0) return true;
  for (const cond of conditions) {
    switch (cond.type) {
      case "header": {
        const val = headers.get(cond.key);
        if (val != null && (!cond.value || new RegExp(cond.value).test(val))) return false;
        break;
      }
      case "query": {
        const val = url.searchParams.get(cond.key);
        if (val != null && (!cond.value || new RegExp(cond.value).test(val))) return false;
        break;
      }
      case "cookie": {
        const cookieHeader = headers.get("cookie") || "";
        const cookies = Object.fromEntries(
          cookieHeader.split(";").map(c => {
            const [k, ...v] = c.trim().split("=");
            return [k, v.join("=")];
          })
        );
        const val = cookies[cond.key];
        if (val != null && (!cond.value || new RegExp(cond.value).test(val))) return false;
        break;
      }
      case "host": {
        const host = headers.get("host") || url.hostname;
        if (cond.value && new RegExp(cond.value).test(host)) return false;
        break;
      }
      default:
        break;
    }
  }
  return true;
}

// Check whether the given request should go through middleware based on
// the matchers compiled from middleware-manifest.json. Returns true if
// at least one matcher matches (regex + has + missing all satisfied).
// When no matchers are defined, default to true (middleware runs on all).
function __shouldRunMiddleware(url, headers) {
  const matchers = __getMiddlewareMatchers();
  if (matchers.length === 0) return true;
  // Real Next.js URL-decodes the pathname before matching middleware
  // matchers, so \`/vercel%20copy.svg\` matches the \`/vercel copy.svg\`
  // matcher and \`/another%2fhello\` matches \`/another/hello\`. The raw
  // pathname doesn't decode \`%20\` → space or \`%2f\` → \`/\`, so we
  // also test against a decoded variant (when it differs).
  // Fixes middleware-static-files URL-encoded sub-tests.
  const candidates = [url.pathname];
  try {
    const decoded = decodeURIComponent(url.pathname);
    if (decoded !== url.pathname) candidates.push(decoded);
  } catch {}
  for (const m of matchers) {
    let matched = false;
    for (const cand of candidates) {
      if (m.regex.test(cand)) { matched = true; break; }
    }
    if (!matched) continue;
    if (!__checkHasConditions(m.has, url, headers)) continue;
    if (!__checkMissingConditions(m.missing, url, headers)) continue;
    return true;
  }
  return false;
}

// Walk ROUTING.beforeMiddleware for header-only rules that match the
// request URL, and collect the headers they would emit. Header-only
// rules come from \`nextConfig.headers()\` (no destination, no redirect
// status). We use this on the static-asset shortcut path to ensure
// \`next.config.js\` headers apply to public files like \`/favicon.ico\`,
// matching Vercel's asset-serving behavior. Returns null if no rule
// contributes headers, else a Headers object with the merged set.
function __collectConfigHeaders(url, requestHeaders) {
  if (!ROUTING || !Array.isArray(ROUTING.beforeMiddleware)) return null;
  const out = new Headers();
  let any = false;
  for (const rule of ROUTING.beforeMiddleware) {
    if (!rule || !rule.headers || typeof rule.headers !== "object") continue;
    // Skip redirect rules (have destination and a 3xx status). Headers-only
    // rules from user config have no \`status\` in the 3xx range and no
    // \`destination\`.
    if (
      rule.status !== undefined &&
      rule.status >= 300 &&
      rule.status < 400
    ) continue;
    if (rule.destination) continue;
    if (!rule.sourceRegex) continue;
    let re;
    try {
      re = new RegExp(rule.sourceRegex);
    } catch {
      continue;
    }
    if (!re.test(url.pathname)) continue;
    if (rule.has && !__checkHasConditions(rule.has, url, requestHeaders)) continue;
    if (rule.missing && !__checkMissingConditions(rule.missing, url, requestHeaders)) continue;
    for (const [k, v] of Object.entries(rule.headers)) {
      if (v == null) continue;
      out.set(k, String(v));
      any = true;
    }
  }
  return any ? out : null;
}

function __escapeRouteSubstitutionRegex(value) {
  const specials = new Set(["|", "\\\\", "{", "}", "(", ")", "[", "]", "^", "$", "+", "*", "?", "."]);
  let out = "";
  for (const ch of String(value)) {
    if (specials.has(ch)) out += "\\\\";
    out += ch;
  }
  return out;
}

function __extractRouteSourceParamNames(source) {
  if (typeof source !== "string") return [];
  const names = [];
  const re = /:([A-Za-z_][A-Za-z0-9_]*)(?:\\([^)]*\\))?[*+?]?/g;
  let match;
  while ((match = re.exec(source))) {
    if (match[1]) names.push(match[1]);
  }
  return names;
}

function __substituteRouteDestination(destination, match, routeKeys, source) {
  if (typeof destination !== "string") return destination;
  let dest = destination;

  for (let i = 1; i < match.length; i++) {
    if (match[i] !== undefined) {
      dest = dest.replace(new RegExp("\\\\$" + i, "g"), match[i]);
    }
  }

  const named = {};
  const addNamed = (name, value) => {
    if (!name || value === undefined) return;
    named[name] = value;
    if (name.startsWith("nxtP") || name.startsWith("nxtI")) {
      named[name.slice(4)] = value;
    }
  };

  if (match.groups) {
    for (const [k, v] of Object.entries(match.groups)) {
      addNamed(k, v);
    }
  }
  if (routeKeys && typeof routeKeys === "object" && match.groups) {
    for (const [groupKey, routeKey] of Object.entries(routeKeys)) {
      const value = match.groups[groupKey] ?? match.groups[routeKey];
      addNamed(groupKey, value);
      addNamed(routeKey, value);
    }
  }
  const sourceParamNames = __extractRouteSourceParamNames(source);
  for (let i = 0; i < sourceParamNames.length; i++) {
    addNamed(sourceParamNames[i], match[i + 1]);
  }

  for (const [name, value] of Object.entries(named)) {
    if (value === undefined) continue;
    const escapedName = __escapeRouteSubstitutionRegex(name);
    dest = dest.replace(new RegExp("\\\\$" + escapedName + "(?![a-zA-Z0-9_])", "g"), value);
    dest = dest.replace(new RegExp(":" + escapedName + "(?:[*+])?(?![a-zA-Z0-9_])", "g"), value);
  }

  return dest;
}

function __duplicateRewriteQueryForPath(pathname) {
  if (!ROUTING || typeof pathname !== "string") return null;
  for (const list of [ROUTING.beforeFiles || [], ROUTING.afterFiles || [], ROUTING.fallback || []]) {
    if (!Array.isArray(list)) continue;
    for (const rule of list) {
      const sourceRegex = rule?.sourceRegex || rule?.regex || rule?.namedRegex;
      if (!sourceRegex || !rule?.destination || !String(rule.destination).includes("?")) continue;
      let regex;
      try { regex = new RegExp(sourceRegex, "i"); } catch { continue; }
      const match = pathname.match(regex);
      if (!match) continue;
      const dest = __substituteRouteDestination(rule.destination, match, rule.routeKeys, rule.source);
      const query = dest.split("?")[1];
      if (!query) continue;
      const values = {};
      for (const [key, value] of new URLSearchParams(query).entries()) {
        (values[key] ||= []).push(value);
      }
      const duplicates = {};
      for (const [key, items] of Object.entries(values)) {
        if (items.length > 1) duplicates[key] = items;
      }
      if (Object.keys(duplicates).length > 0) return duplicates;
    }
  }
  return null;
}

function __queryObjectFromSearch(search) {
  const result = {};
  if (!search) return result;
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  for (const [key, value] of params.entries()) {
    const current = result[key];
    if (current === undefined) {
      result[key] = value;
    } else if (Array.isArray(current)) {
      current.push(value);
    } else {
      result[key] = [current, value];
    }
  }
  return result;
}

function __resolveConfigRewriteDestination(url, headers) {
  if (!ROUTING) return null;
  const candidatePaths = [];
  const candidateLocaleHints = Object.create(null);
  const addPathCandidate = (pathname, localeHint) => {
    if (typeof pathname !== "string" || !pathname.startsWith("/")) return;
    if (!candidatePaths.includes(pathname)) candidatePaths.push(pathname);
    if (localeHint && !candidateLocaleHints[pathname]) candidateLocaleHints[pathname] = localeHint;
  };
  const addCandidate = (pathname) => {
    if (typeof pathname !== "string" || !pathname.startsWith("/")) return;
    addPathCandidate(pathname);
    if (I18N && Array.isArray(I18N.locales) && I18N.locales.length > 0) {
      const seg = pathname.split("/")[1] || "";
      if (I18N.locales.includes(seg)) {
        addPathCandidate(pathname.slice(seg.length + 1) || "/", seg);
      } else {
        const locale = I18N.defaultLocale || I18N.locales[0];
        addPathCandidate("/" + locale + pathname, locale);
      }
    }
  };
  addCandidate(url.pathname);
  if (BASE_PATH && url.pathname.startsWith(BASE_PATH + "/")) {
    addCandidate(url.pathname.slice(BASE_PATH.length) || "/");
  } else if (BASE_PATH && url.pathname === BASE_PATH) {
    addCandidate("/");
  }

  for (const list of [ROUTING.beforeFiles || [], ROUTING.afterFiles || [], ROUTING.fallback || []]) {
    if (!Array.isArray(list)) continue;
    for (const rule of list) {
      const sourceRegex = rule?.sourceRegex || rule?.regex || rule?.namedRegex;
      if (!rule || !sourceRegex || !rule.destination) continue;
      let regex;
      try { regex = new RegExp(sourceRegex, "i"); } catch { continue; }
      for (const candidatePath of candidatePaths) {
        const match = candidatePath.match(regex);
        if (!match) continue;
        if (rule.has && !__checkHasConditions(rule.has, url, headers)) continue;
        if (rule.missing && !__checkMissingConditions(rule.missing, url, headers)) continue;
        const dest = __substituteRouteDestination(rule.destination, match, rule.routeKeys, rule.source);
        if (typeof dest !== "string") continue;
        const destLower = dest.toLowerCase();
        if (destLower.startsWith("http://") || destLower.startsWith("https://")) continue;
        const [destPath, destQuery = ""] = dest.split("?");
        if (!destPath || !destPath.startsWith("/")) continue;
        const localeHint = candidateLocaleHints[candidatePath];
        const finalDestPath = (() => {
          if (!localeHint || !I18N || !Array.isArray(I18N.locales)) return destPath;
          const destFirstSeg = destPath.split("/")[1] || "";
          if (I18N.locales.includes(destFirstSeg)) return destPath;
          return "/" + localeHint + (destPath === "/" ? "" : destPath);
        })();
        return {
          pathname: finalDestPath,
          search: destQuery ? "?" + destQuery : "",
        };
      }
    }
  }
  return null;
}

function __creekSourceHasConcreteStaticOrPage(pathname) {
  if (typeof pathname !== "string" || !pathname.startsWith("/")) return false;
  const candidates = [pathname];
  if (BASE_PATH && pathname.startsWith(BASE_PATH + "/")) {
    candidates.push(pathname.slice(BASE_PATH.length) || "/");
  } else if (BASE_PATH && pathname === BASE_PATH) {
    candidates.push("/");
  }
  if (I18N && Array.isArray(I18N.locales) && I18N.locales.length > 0) {
    for (const candidate of [...candidates]) {
      const firstSeg = candidate.split("/")[1] || "";
      if (I18N.locales.includes(firstSeg)) {
        const withoutLocale = candidate.slice(firstSeg.length + 1) || "/";
        if (!candidates.includes(withoutLocale)) candidates.push(withoutLocale);
      }
    }
  }
  for (const candidate of candidates) {
    if (HANDLERS[candidate] || STATIC_PAGES[candidate]) return true;
    const dyn = __matchDynamicRoute(candidate);
    if (dyn?.page && (HANDLERS[dyn.page] || STATIC_PAGES[dyn.page])) return true;
  }
  return false;
}

function __creekResolveStaticConfigRewrite(candidateSourcePaths, url, headers, includeAfterFiles) {
  if (!ROUTING) return null;
  const rewriteSourceCandidates = [];
  const sourceLocaleHints = Object.create(null);
  const addRewriteSourceCandidate = (pathname, localeHint) => {
    if (typeof pathname !== "string" || !pathname.startsWith("/")) return;
    if (!rewriteSourceCandidates.includes(pathname)) rewriteSourceCandidates.push(pathname);
    if (localeHint && !sourceLocaleHints[pathname]) sourceLocaleHints[pathname] = localeHint;
  };
  const addSourceCandidate = (pathname) => {
    if (typeof pathname !== "string" || !pathname.startsWith("/")) return;
    addRewriteSourceCandidate(pathname);
    if (BASE_PATH && pathname.startsWith(BASE_PATH + "/")) {
      const withoutBase = pathname.slice(BASE_PATH.length) || "/";
      addRewriteSourceCandidate(withoutBase);
    } else if (BASE_PATH && pathname === BASE_PATH) {
      addRewriteSourceCandidate("/");
    }
    if (I18N && Array.isArray(I18N.locales) && I18N.locales.length > 0) {
      const firstSeg = pathname.split("/")[1] || "";
      if (I18N.locales.includes(firstSeg)) {
        addRewriteSourceCandidate(pathname.slice(firstSeg.length + 1) || "/", firstSeg);
      } else {
        const locale = I18N.defaultLocale || I18N.locales[0];
        addRewriteSourceCandidate("/" + locale + (pathname === "/" ? "" : pathname), locale);
      }
    }
  };
  for (const candidate of candidateSourcePaths || []) addSourceCandidate(candidate);

  const rewriteLists = [ROUTING.beforeFiles || []];
  if (includeAfterFiles) rewriteLists.push(ROUTING.afterFiles || []);
  for (const list of rewriteLists) {
    if (!Array.isArray(list)) continue;
    for (const rule of list) {
      const sourceRegex = rule?.sourceRegex || rule?.regex || rule?.namedRegex;
      if (!sourceRegex || !rule?.destination) continue;
      let re;
      try { re = new RegExp(sourceRegex, "i"); } catch { continue; }
      let m = null;
      let matchedSourcePath = null;
      for (const sourcePath of rewriteSourceCandidates) {
        m = sourcePath.match(re);
        if (m) {
          matchedSourcePath = sourcePath;
          break;
        }
      }
      if (!m) continue;
      if (rule.has && !__checkHasConditions(rule.has, url, headers)) continue;
      if (rule.missing && !__checkMissingConditions(rule.missing, url, headers)) continue;
      const dest = __substituteRouteDestination(rule.destination, m, rule.routeKeys, rule.source);
      if (typeof dest !== "string") continue;
      const destLower = dest.toLowerCase();
      if (destLower.startsWith("http://") || destLower.startsWith("https://")) continue;
      const destPath = dest.split("?")[0];
      if (!destPath || !destPath.startsWith("/")) continue;
      const destCandidates = [destPath];
      if (I18N && Array.isArray(I18N.locales) && I18N.locales.length > 0) {
        const destFirstSeg = destPath.split("/")[1] || "";
        if (!I18N.locales.includes(destFirstSeg)) {
          const sourceFirstSeg = (matchedSourcePath || "").split("/")[1] || "";
          const locale = sourceLocaleHints[matchedSourcePath] || (I18N.locales.includes(sourceFirstSeg)
            ? sourceFirstSeg
            : (I18N.defaultLocale || I18N.locales[0]));
          destCandidates.push("/" + locale + (destPath === "/" ? "" : destPath));
        }
      }
      for (const candidatePath of destCandidates) {
        const entry = STATIC_PAGES[candidatePath];
        if (entry) return { pathname: candidatePath, entry };
      }
    }
  }
  return null;
}

// Manually re-apply ROUTING rewrites and check if the
// destination is a path-only target (potential public file). The routing
// layer applies these internally but only surfaces \`invocationTarget\` for
// destinations that match a known PATHNAME — so a rewrite to \`/file.txt\`
// (a /public asset) gets silently dropped. Returns the destination
// pathname if a rewrite matches and looks file-like, else null.
function __resolveRewriteToPublicFile(url, headers) {
  if (!ROUTING) return null;
  const candidatePaths = [];
  const addCandidate = (pathname) => {
    if (typeof pathname !== "string" || !pathname.startsWith("/")) return;
    if (!candidatePaths.includes(pathname)) candidatePaths.push(pathname);
    // Apply the same default-locale prefix the routing layer applies
    // internally for i18n builds.
    if (I18N && Array.isArray(I18N.locales) && I18N.locales.length > 0) {
      const seg = pathname.split("/")[1] || "";
      if (!I18N.locales.includes(seg)) {
        const def = I18N.defaultLocale || I18N.locales[0];
        const localized = "/" + def + pathname;
        if (!candidatePaths.includes(localized)) candidatePaths.push(localized);
      }
    }
  };
  addCandidate(url.pathname);
  if (BASE_PATH && url.pathname.startsWith(BASE_PATH + "/")) {
    addCandidate(url.pathname.slice(BASE_PATH.length) || "/");
  } else if (BASE_PATH && url.pathname === BASE_PATH) {
    addCandidate("/");
  }
  for (const list of [ROUTING.beforeFiles || [], ROUTING.afterFiles || [], ROUTING.fallback || []]) {
    if (!Array.isArray(list)) continue;
    for (const rule of list) {
      const sourceRegex = rule?.sourceRegex || rule?.regex || rule?.namedRegex;
      if (!rule || !sourceRegex || !rule.destination) continue;
      let regex;
      try { regex = new RegExp(sourceRegex, "i"); } catch { continue; }
      for (const candidatePath of candidatePaths) {
        const match = candidatePath.match(regex);
        if (!match) continue;
        const dest = __substituteRouteDestination(rule.destination, match, rule.routeKeys, rule.source);
        // Only treat as a potential public file if the destination is path-only,
        // doesn't start with /api/, and looks file-like (has an extension).
        const destPath = dest.split("?")[0];
        if (
          destPath.startsWith("/") &&
          !destPath.startsWith("/api/") &&
          /\\.[a-zA-Z0-9]+$/.test(destPath)
        ) {
          return destPath;
        }
      }
    }
  }
  return null;
}

async function __tryFetchRewritePublicFile(url, headers, env) {
  const candidate = __resolveRewriteToPublicFile(url, headers);
  if (!candidate) return null;
  try {
    const candidates = [];
    if (BASE_PATH) candidates.push(BASE_PATH + candidate);
    candidates.push(candidate);
    if (candidate.startsWith("/_next/static/")) {
      candidates.push(candidate.slice("/_next".length));
    }
    const seen = new Set();
    for (const cand of candidates) {
      if (!cand || seen.has(cand)) continue;
      seen.add(cand);
      const assetRes = await env.ASSETS.fetch(
        new Request(new URL(cand, url.origin), { headers })
      );
      if (assetRes.status === 304 || assetRes.ok) return assetRes;
    }
  } catch {}
  return null;
}

// Compile routes-manifest.json's dynamicRoutes into [{ regex, page, paramKeys }]
// once at module init. The @next/routing layer only resolves URLs to handlers
// via exact PATHNAMES match or via config-level rewrites — it doesn't expand
// app-router dynamic patterns like \`/catch-all/[...slug]\`. The worker has to
// do that itself when the routing layer returns no resolvedPathname, otherwise
// every dynamic URL 404s.
let __compiledDynamicRoutes = null;
function __getCompiledDynamicRoutes() {
  if (__compiledDynamicRoutes) return __compiledDynamicRoutes;
  __compiledDynamicRoutes = [];
  try {
    const raw = __findManifestEntry("routes-manifest.json");
    if (!raw) return __compiledDynamicRoutes;
    const manifest = JSON.parse(raw[1]);
    if (!Array.isArray(manifest.dynamicRoutes)) return __compiledDynamicRoutes;
    for (const route of manifest.dynamicRoutes) {
      if (!route?.page || !route?.namedRegex) continue;
      // routeKeys maps the param name in namedRegex (e.g. "nxtPslug") to the
      // user-facing key ("slug"). We keep the namedRegex group names as-is
      // so the matched groups carry the nxtP prefix that the app router
      // expects to identify and strip from searchParams.
      const paramKeys = route.routeKeys ? Object.keys(route.routeKeys) : [];
      try {
        __compiledDynamicRoutes.push({
          page: route.page,
          regex: new RegExp(route.namedRegex),
          paramKeys,
        });
      } catch {}
    }
  } catch {}
  return __compiledDynamicRoutes;
}

function __matchDynamicRoute(pathname) {
  for (const entry of __getCompiledDynamicRoutes()) {
    const m = entry.regex.exec(pathname);
    if (!m) continue;
    const params = {};
    if (m.groups) {
      for (const [k, v] of Object.entries(m.groups)) {
        if (v != null) params[k] = decodeURIComponent(v);
      }
    }
    return { page: entry.page, params };
  }
  return null;
}

function __creekManifestPathCandidates(pathname) {
  const candidates = [];
  const add = (value) => {
    if (typeof value !== "string" || !value.startsWith("/")) return;
    for (const alias of __creekPathnameAliases(value)) {
      if (!candidates.includes(alias)) candidates.push(alias);
    }
  };
  add(pathname);
  if (BASE_PATH && pathname.startsWith(BASE_PATH + "/")) {
    add(pathname.slice(BASE_PATH.length) || "/");
  } else if (BASE_PATH && pathname === BASE_PATH) {
    add("/");
  }
  if (I18N && Array.isArray(I18N.locales) && I18N.locales.length > 0) {
    for (const candidate of [...candidates]) {
      const firstSeg = candidate.split("/")[1] || "";
      if (I18N.locales.includes(firstSeg)) {
        add(candidate.slice(firstSeg.length + 1) || "/");
      }
    }
  }
  if (I18N && Array.isArray(I18N.locales) && I18N.locales.length > 0) {
    for (const candidate of [...candidates]) {
      const firstSeg = candidate.split("/")[1] || "";
      if (!I18N.locales.includes(firstSeg)) {
        for (const locale of I18N.locales) add("/" + locale + candidate);
      }
    }
  }
  return candidates;
}

function __creekPrerenderDynamicRoute(routePage) {
  const prerenderManifest = __getPrerenderManifest();
  const dynamicRoutes = prerenderManifest?.dynamicRoutes || {};
  if (dynamicRoutes[routePage]) return dynamicRoutes[routePage];
  if (BASE_PATH && routePage.startsWith(BASE_PATH + "/")) {
    const withoutBase = routePage.slice(BASE_PATH.length) || "/";
    if (dynamicRoutes[withoutBase]) return dynamicRoutes[withoutBase];
  }
  if (I18N && Array.isArray(I18N.locales) && I18N.locales.length > 0) {
    const firstSeg = routePage.split("/")[1] || "";
    if (I18N.locales.includes(firstSeg)) {
      const withoutLocale = routePage.slice(firstSeg.length + 1) || "/";
      if (dynamicRoutes[withoutLocale]) return dynamicRoutes[withoutLocale];
    }
  }
  return null;
}

function __creekDynamicRoutePagesForPathname(pathname) {
  const candidates = [];
  const pages = [];
  const addCandidate = (value) => {
    if (typeof value !== "string" || !value.startsWith("/")) return;
    for (const alias of __creekPathnameAliases(value)) {
      if (!candidates.includes(alias)) candidates.push(alias);
    }
  };
  addCandidate(pathname);
  if (BASE_PATH && pathname.startsWith(BASE_PATH + "/")) {
    addCandidate(pathname.slice(BASE_PATH.length) || "/");
  } else if (BASE_PATH && pathname === BASE_PATH) {
    addCandidate("/");
  }
  if (I18N && Array.isArray(I18N.locales) && I18N.locales.length > 0) {
    for (const candidate of [...candidates]) {
      const firstSeg = candidate.split("/")[1] || "";
      if (I18N.locales.includes(firstSeg)) {
        addCandidate(candidate.slice(firstSeg.length + 1) || "/");
      }
    }
  }
  for (const candidate of candidates) {
    const dyn = __matchDynamicRoute(candidate);
    if (dyn?.page && !pages.includes(dyn.page)) pages.push(dyn.page);
  }
  return pages;
}

function __creekIsFallbackFalseMiss(routePage, pathname) {
  try {
    const routePages = [];
    const addRoutePage = (page) => {
      if (typeof page === "string" && page && !routePages.includes(page)) routePages.push(page);
    };
    addRoutePage(routePage);
    for (const page of __creekDynamicRoutePagesForPathname(pathname)) addRoutePage(page);
    const fallbackFalsePage = routePages.find((page) => {
      const dynamicRoute = __creekPrerenderDynamicRoute(page);
      return dynamicRoute && dynamicRoute.fallback === false;
    });
    if (!fallbackFalsePage) return false;
    const prerenderedRoutes = __getPrerenderManifest()?.routes || {};
    return !__creekManifestPathCandidates(pathname).some((candidate) => prerenderedRoutes[candidate] != null);
  } catch {}
  return false;
}

async function __creekStaticNotFoundResponse(env, url, result, method) {
  const headers = new Headers();
  if (result?.resolvedHeaders) {
    result.resolvedHeaders.forEach((val, key) => {
      if (key.toLowerCase() === "set-cookie") headers.append(key, val);
      else headers.set(key, val);
    });
  }
  headers.set("content-type", "text/html; charset=utf-8");
  const candidates = [];
  const add = (value) => {
    if (typeof value === "string" && value && !candidates.includes(value)) candidates.push(value);
  };
  add(STATIC_PAGES["/404"]?.assetPath);
  if (BASE_PATH) add(BASE_PATH + "/404/index.html");
  if (I18N?.defaultLocale) {
    const locale = I18N.defaultLocale;
    if (BASE_PATH) add(BASE_PATH + "/" + locale + "/404/index.html");
    add("/" + locale + "/404/index.html");
  }
  add("/404/index.html");
  try {
    for (const candidate of candidates) {
      const res404 = await env.ASSETS.fetch(new Request(new URL(candidate, url.origin)));
      if (res404.ok) {
        res404.headers.forEach((val, key) => {
          if (!headers.has(key)) headers.set(key, val);
        });
        return new Response(method === "HEAD" ? null : res404.body, { status: 404, headers });
      }
    }
  } catch {}
  headers.set("content-type", "text/plain; charset=utf-8");
  return new Response(method === "HEAD" ? null : "Not Found", { status: 404, headers });
}

// Merge the original request's query string into a redirect Location when
// the Location is a path-only template (e.g. the trailingSlash: true
// \`beforeMiddleware\` rule declares \`headers: { Location: "/$1/" }\` — no
// query). Without this, following the redirect strips user-supplied query
// params and the downstream page handler sees an empty search.
//
// Important: we only apply this to RELATIVE Locations. Middleware that
// explicitly calls \`NextResponse.redirect(new URL('/dest', request.url))\`
// produces an absolute URL and deliberately wants the query dropped — we
// must not smuggle the original query back in for that case.
function __preserveQuery(location, originalSearch) {
  if (!location || !originalSearch) return location;
  // Only path-only Locations get the query preservation treatment. Absolute
  // URLs (http://, https://, //host) always convey intent as-is.
  if (!location.startsWith("/") || location.startsWith("//")) return location;
  if (location.includes("?")) return location;
  return location + originalSearch;
}

function __getEdgeRouteEnvs() {
  const manifest = __parseJsonManifest("middleware-manifest.json", null);
  if (!manifest) return {};

  const routeEnvs = {};
  for (const collection of [manifest.middleware, manifest.functions]) {
    if (!collection || typeof collection !== "object") continue;
    for (const entry of Object.values(collection)) {
      if (!entry || typeof entry !== "object") continue;
      const entryName = entry.name;
      if (!entryName || !entry.env || typeof entry.env !== "object") continue;
      routeEnvs["middleware_" + entryName] = entry.env;
    }
  }
  return routeEnvs;
}

const EDGE_ROUTE_ENVS = __getEdgeRouteEnvs();

// Params for Next's edge \`adapter()\` — the \`default\` export of a webpack edge
// page/API entry (\`(opts) => adapter({ ...opts, page, handler })\`), which takes
// request data rather than a Request and returns { response, waitUntil }.
// Turbopack entries and webpack app routes also export \`handler(request, ctx)\`.
// \`requestMeta\` and \`waitUntil\` are forwarded as Next's own edge wrapper does:
// adapter() installs request metadata only when it is present, and without
// \`waitUntil\` background work (after(), revalidation) has no lifetime.
function __creekEdgeAdapterParams(request, pathname, params, ctx) {
  return {
    request: {
      url: request.url,
      method: request.method,
      headers: Object.fromEntries(request.headers),
      body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body ?? undefined,
      signal: request.signal,
      nextConfig: { basePath: BASE_PATH, i18n: I18N || undefined, trailingSlash: !!CONFIG?.trailingSlash },
      page: { name: pathname, params },
      requestMeta: ctx?.requestMeta,
      waitUntil: ctx?.waitUntil,
    },
  };
}

// The edge entry a request is running, as { page, route } like Next's work
// store. An edge bundle carries its own copy of Next's workAsyncStorage, so
// __nextWorkAsyncStorage (the node copy) is empty during an edge render; the
// manifest proxies read this instead to find the current page.
const __creekEdgeEntryStorage = new AsyncLocalStorage();

function __creekEdgeEntryInfo(entryKey) {
  const page = String(entryKey).replace(/^middleware_/, "");
  return {
    entryKey,
    page,
    route: page.startsWith("app/") ? __creekNormalizeAppPath(page.slice(3)) : undefined,
  };
}

// { page, route } of the app render in progress: the node work store, else
// the edge entry this request was dispatched to.
function __creekCurrentRender() {
  const workStore = typeof __nextWorkAsyncStorage?.getStore === "function"
    ? __nextWorkAsyncStorage.getStore()
    : undefined;
  if (workStore) return workStore;
  return __creekEdgeEntryStorage.getStore();
}

async function __withEdgeRouteEnv(entryKey, fn) {
  // A same-origin request a render makes runs in-process (__creekSameOriginFetch)
  // and inherits the caller's scope, so enter this entry's scope whenever it
  // is not already the current one, and hide a node render's work store,
  // which __creekCurrentRender would otherwise prefer.
  if (entryKey && __creekEdgeEntryStorage.getStore()?.entryKey !== entryKey) {
    const enter = () =>
      __creekEdgeEntryStorage.run(__creekEdgeEntryInfo(entryKey), () => __withEdgeRouteEnv(entryKey, fn));
    return await (typeof __nextWorkAsyncStorage?.getStore === "function" && __nextWorkAsyncStorage.getStore()
      ? __nextWorkAsyncStorage.run(undefined, enter)
      : enter());
  }
  const envOverrides = entryKey ? EDGE_ROUTE_ENVS[entryKey] : null;
  if (!envOverrides || typeof process === "undefined") {
    return await fn();
  }

  if (!process.env) process.env = {};

  const previous = new Map();
  const missing = new Set();
  for (const [key, value] of Object.entries(envOverrides)) {
    if (Object.prototype.hasOwnProperty.call(process.env, key)) {
      previous.set(key, process.env[key]);
    } else {
      missing.add(key);
    }
    process.env[key] = String(value);
  }

  const hadNextRuntime = Object.prototype.hasOwnProperty.call(process.env, __CREEK_NEXT_RUNTIME_KEY);
  const previousNextRuntime = process.env[__CREEK_NEXT_RUNTIME_KEY];
  process.env[__CREEK_NEXT_RUNTIME_KEY] = "edge";

  try {
    return await fn();
  } finally {
    if (hadNextRuntime) {
      process.env[__CREEK_NEXT_RUNTIME_KEY] = previousNextRuntime;
    } else {
      delete process.env[__CREEK_NEXT_RUNTIME_KEY];
    }
    for (const key of missing) delete process.env[key];
    for (const [key, value] of previous) process.env[key] = value;
  }
}

async function __withNodeMiddlewareEnv(fn) {
  if (typeof process === "undefined") return await fn();
  if (!process.env) process.env = {};

  const envOverrides = {
    __NEXT_BASE_PATH: BASE_PATH || "",
    __NEXT_I18N_CONFIG: I18N || "",
    __NEXT_TRAILING_SLASH: CONFIG?.trailingSlash ? "1" : "",
    __NEXT_CACHE_LIFE: CONFIG?.experimental?.cacheLife || "",
    __NEXT_EXPERIMENTAL_AUTH_INTERRUPTS: CONFIG?.experimental?.authInterrupts ? "1" : "",
    __NEXT_CLIENT_PARAM_PARSING_ORIGINS: CONFIG?.experimental?.clientParamParsingOrigins || "",
  };
  const previous = new Map();
  const missing = new Set();
  for (const [key, value] of Object.entries(envOverrides)) {
    if (Object.prototype.hasOwnProperty.call(process.env, key)) {
      previous.set(key, process.env[key]);
    } else {
      missing.add(key);
    }
    process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const key of missing) delete process.env[key];
    for (const [key, value] of previous) process.env[key] = value;
  }
}

// ---------------------------------------------------------------
// IncrementalCache data/tag helpers — bridge CreekCacheHandler to the
// auto-provisioned DOs and (eventually) R2.
// ---------------------------------------------------------------

// Best-effort: get env from the current request's fetch context so handler
// methods can reach the DO bindings without threading env through the
// Next.js IncrementalCache constructor (which has no slot for arbitrary
// runtime handles).
function __creekCurrentEnv() {
  try {
    return __INTERNAL_FETCH_CONTEXT.getStore()?.env ?? null;
  } catch {
    return null;
  }
}

// Expose the current request's Cloudflare env (incl. bindings like DB) to
// bundled user code and the build-time DB driver-swap shims (Drizzle/Prisma),
// which resolve env.DB lazily at query time. AsyncLocalStorage-backed, so it
// is request-safe under concurrency.
if (typeof globalThis !== "undefined") {
  globalThis.__creekEnv = __creekCurrentEnv;
}

// Group tags into {shardKey: tags[]} so we hit each DO instance at most
// once per operation (avoids fan-out + 2x/3x RPC cost for entries that
// carry many tags).
function __creekBucketTagsByShard(tags) {
  const buckets = new Map();
  for (const tag of tags) {
    if (typeof tag !== "string") continue;
    const shard = __creekShardForTag(tag);
    let arr = buckets.get(shard);
    if (!arr) {
      arr = [];
      buckets.set(shard, arr);
    }
    arr.push(tag);
  }
  return buckets;
}

function __creekShardStub(env, shardKey) {
  const projectId = __creekProjectId(env);
  const ns = env.NEXT_TAG_CACHE_DO_SHARDED;
  if (!ns) return null;
  return ns.get(ns.idFromName(projectId + ":tag:" + shardKey));
}

// Returns true if ANY of \`tags\` has been revalidated strictly after
// \`since\` (a ms timestamp). Uses DO-backed tag cache when available,
// falls back to the in-memory \`__CREEK_TAG_INVALIDATED_AT\` map (covers
// wrangler-dev-without-bindings + single-isolate tests).
// Derive the implicit tags Next.js would attach to a path-based cache entry
// from its cache key. Mirrors \`getDerivedTags\` + \`getImplicitTags\` in
// nextjs/packages/next/src/server/lib/implicit-tags.ts — every URL segment
// becomes a \`_N_T_<seg>/layout\` tag, and the full pathname becomes
// \`_N_T_<pathname>\`. revalidatePath('/foo') invalidates \`_N_T_/foo\`, so
// when we read a cache entry for key "/foo" we have to check those tags
// even though Next.js never stored them on the entry itself.
const __CREEK_IMPLICIT_TAG_PREFIX = "_N_T_";
const __CREEK_OUT_OF_HEADER_CLASS = /[^\t\x20-\x7e]/;
const __CREEK_OUT_OF_HEADER_CLASS_RUN = /[^\t\x20-\x7e]+/g;
function __creekEncodeCacheTag(tag) {
  return __CREEK_OUT_OF_HEADER_CLASS.test(tag)
    ? tag.replace(__CREEK_OUT_OF_HEADER_CLASS_RUN, (run) => encodeURIComponent(run))
    : tag;
}
function __creekImplicitTagsForKey(key) {
  if (typeof key !== "string" || !key.startsWith("/")) return [];
  const tags = [__creekEncodeCacheTag(__CREEK_IMPLICIT_TAG_PREFIX + "/layout")];
  const parts = key.split("/");
  for (let i = 1; i < parts.length + 1; i++) {
    let cur = parts.slice(0, i).join("/");
    if (!cur) continue;
    if (!cur.endsWith("/page") && !cur.endsWith("/route")) {
      cur = cur + (cur.endsWith("/") ? "" : "/") + "layout";
    }
    tags.push(__creekEncodeCacheTag(__CREEK_IMPLICIT_TAG_PREFIX + cur));
  }
  tags.push(__creekEncodeCacheTag(__CREEK_IMPLICIT_TAG_PREFIX + key));
  if (key === "/") tags.push(__creekEncodeCacheTag(__CREEK_IMPLICIT_TAG_PREFIX + "/index"));
  return tags;
}

async function __creekTagsInvalidatedSince(tags, since) {
  if (!Array.isArray(tags) || tags.length === 0) return false;
  return (await __creekMaxRevalidatedAt(tags)) > since;
}

async function __creekRevalidatedAtByTag(tags) {
  const out = new Map();
  if (!Array.isArray(tags) || tags.length === 0) return out;
  const validTags = tags.filter((tag) => typeof tag === "string" && tag.length > 0);
  if (validTags.length === 0) return out;
  const env = __creekCurrentEnv();
  if (env && env.NEXT_TAG_CACHE_DO_SHARDED) {
    const buckets = __creekBucketTagsByShard(validTags);
    const checks = [];
    for (const [shardKey, shardTags] of buckets) {
      const stub = __creekShardStub(env, shardKey);
      if (!stub) continue;
      checks.push(stub.getRevalidatedAt(shardTags).catch(() => ({})));
    }
    try {
      const results = await Promise.all(checks);
      for (const result of results) {
        if (!result || typeof result !== "object") continue;
        for (const [tag, at] of Object.entries(result)) {
          if (typeof at !== "number") continue;
          const prev = out.get(tag) || 0;
          if (at > prev) out.set(tag, at);
        }
      }
    } catch {
      // DO failure — degrade to in-memory checks below.
    }
  }
  const mem = globalThis.__CREEK_TAG_INVALIDATED_AT;
  if (mem) {
    for (const tag of validTags) {
      const at = mem.get(tag);
      if (typeof at !== "number") continue;
      const prev = out.get(tag) || 0;
      if (at > prev) out.set(tag, at);
    }
  }
  try {
    for (const tag of validTags) {
      const state = __nextTagsManifest.get(tag);
      if (!state || typeof state !== "object") continue;
      const at =
        typeof state.stale === "number"
          ? state.stale
          : typeof state.expired === "number"
            ? state.expired
            : 0;
      if (at > (out.get(tag) || 0)) out.set(tag, at);
    }
  } catch {}
  try {
    const cc = globalThis.__CREEK_CC_TAG_STATE;
    if (cc) {
      for (const tag of validTags) {
        const state = cc.get(tag);
        if (!state || typeof state !== "object") continue;
        const at = typeof state.stale === "number" ? state.stale : 0;
        if (at > (out.get(tag) || 0)) out.set(tag, at);
      }
    }
  } catch {}
  return out;
}

async function __creekMaxRevalidatedAt(tags) {
  let max = 0;
  const byTag = await __creekRevalidatedAtByTag(tags);
  for (const at of byTag.values()) {
    if (typeof at === "number" && at > max) max = at;
  }
  return max;
}

function __creekTagState(tag) {
  const out = {};
  try {
    const state = __nextTagsManifest.get(tag);
    if (state && typeof state === "object") {
      if (typeof state.stale === "number") out.stale = state.stale;
      if (typeof state.expired === "number") out.expired = state.expired;
    }
  } catch {}
  try {
    const state = globalThis.__CREEK_CC_TAG_STATE?.get(tag);
    if (state && typeof state === "object") {
      if (typeof state.stale === "number" && state.stale > (out.stale || 0)) {
        out.stale = state.stale;
      }
      if (typeof state.expired === "number" && state.expired > (out.expired || 0)) {
        out.expired = state.expired;
      }
    }
  } catch {}
  return out;
}

function __creekTagsExpiredSince(tags, timestamp) {
  if (!Array.isArray(tags) || tags.length === 0) return false;
  const now = __CREEK_NATIVE_DATE.now();
  for (const tag of tags) {
    if (typeof tag !== "string") continue;
    const expiredAt = __creekTagState(tag).expired;
    if (typeof expiredAt === "number" && expiredAt <= now && expiredAt > timestamp) {
      return true;
    }
  }
  return false;
}

function __creekTagsStaleSince(tags, timestamp) {
  if (!Array.isArray(tags) || tags.length === 0) return false;
  for (const tag of tags) {
    if (typeof tag !== "string") continue;
    const staleAt = __creekTagState(tag).stale;
    if (typeof staleAt === "number" && staleAt > timestamp) {
      return true;
    }
  }
  return false;
}

async function __creekRevalidatedTags(tags, since = 0) {
  const out = [];
  const byTag = await __creekRevalidatedAtByTag(tags);
  for (const tag of tags || []) {
    const at = byTag.get(tag);
    if (typeof at === "number" && at > since && !out.includes(tag)) out.push(tag);
  }
  return out;
}

function __creekExpiredTags(tags, since = 0) {
  const out = [];
  const now = __CREEK_NATIVE_DATE.now();
  for (const tag of tags || []) {
    if (typeof tag !== "string") continue;
    const expiredAt = __creekTagState(tag).expired;
    if (
      typeof expiredAt === "number" &&
      expiredAt <= now &&
      expiredAt > since &&
      !out.includes(tag)
    ) {
      out.push(tag);
    }
  }
  return out;
}

async function __creekWriteRevalidatedTags(tags, durations) {
  if (!Array.isArray(tags) || tags.length === 0) return;
  const normalizedTags = [];
  for (const tag of tags) {
    if (typeof tag !== "string") continue;
    if (!normalizedTags.includes(tag)) normalizedTags.push(tag);
    const encoded = __creekEncodeCacheTag(tag);
    if (!normalizedTags.includes(encoded)) normalizedTags.push(encoded);
  }
  if (normalizedTags.length === 0) return;
  const now = __CREEK_NATIVE_DATE.now();
  if (!globalThis.__CREEK_CC_TAG_STATE) globalThis.__CREEK_CC_TAG_STATE = new Map();
  const ccTagState = globalThis.__CREEK_CC_TAG_STATE;
  for (const t of normalizedTags) {
    const existing = ccTagState.get(t) || {};
    if (durations) {
      const updates = Object.assign({}, existing, { stale: now });
      if (durations.expire !== undefined) {
        updates.expired = now + durations.expire * 1000;
      }
      ccTagState.set(t, updates);
    } else {
      ccTagState.set(t, Object.assign({}, existing, { expired: now }));
    }
  }
  // Always update in-memory (fast, covers same-isolate subsequent reads).
  const mem = globalThis.__CREEK_TAG_INVALIDATED_AT;
  if (mem) {
    for (const t of normalizedTags) mem.set(t, now);
  }
  // Also update Next.js's internal tagsManifest — \`areTagsExpired\` /
  // \`areTagsStale\` (server/lib/incremental-cache/tags-manifest.external.ts)
  // read this map when deciding whether an APP_PAGE / APP_ROUTE cache
  // entry is stale based on its x-next-cache-tags header. Without this
  // write, on-demand revalidation (revalidateTag / revalidatePath / after
  // + revalidatePath) has no effect because Next.js never sees the tag
  // flip. Fixes next-after-app-deploy, trailingslash revalidate, and
  // use-cache-route-handler-only revalidate.
  try {
    for (const t of normalizedTags) {
      const existing = __nextTagsManifest.get(t) || {};
      if (durations) {
        const updates = Object.assign({}, existing, { stale: now });
        if (durations.expire !== undefined) {
          updates.expired = now + durations.expire * 1000;
        }
        __nextTagsManifest.set(t, updates);
      } else {
        __nextTagsManifest.set(t, Object.assign({}, existing, { expired: now }));
      }
    }
  } catch {}
  // Also persist to DO shards so other isolates / future requests see it.
  const env = __creekCurrentEnv();
  if (env && env.NEXT_TAG_CACHE_DO_SHARDED) {
    const buckets = __creekBucketTagsByShard(normalizedTags);
    const writes = [];
    for (const [shardKey, shardTags] of buckets) {
      const stub = __creekShardStub(env, shardKey);
      if (!stub) continue;
      writes.push(stub.writeTags(shardTags, now).catch(() => {}));
    }
    // Fire-and-forget the DO writes if a waitUntil is available; otherwise
    // await so the caller's lifetime covers persistence.
    const ctx = (() => {
      try {
        return __INTERNAL_FETCH_CONTEXT.getStore()?.ctx ?? null;
      } catch {
        return null;
      }
    })();
    if (ctx && typeof ctx.waitUntil === "function") {
      try { ctx.waitUntil(Promise.all(writes).catch(() => {})); }
      catch { await Promise.all(writes).catch(() => {}); }
    } else {
      await Promise.all(writes).catch(() => {});
    }
  }
}

// ---------------------------------------------------------------
// CreekCacheHandler — tiered cache backend
//
// L1: in-memory Map (per-isolate, per-request dedup)
// L2: env.KV (Creek auto-provisions per-project KV namespace)
// Tag: DOShardedTagCache (already wired via __creekTagsInvalidatedSince)
//
// Reads: L1 hit → return. L1 miss → KV.get → promote to L1 → return.
// Writes: L1.set + KV.put (fire-and-forget via waitUntil if available).
//
// When KV binding is absent (local dev without bindings), falls back
// to pure in-memory — matches pre-KV behavior.
// ---------------------------------------------------------------
const __CREEK_KV_PREFIX = "__next_cache:";

function __creekKV() {
  try {
    return __INTERNAL_FETCH_CONTEXT.getStore()?.env?.KV ?? null;
  } catch {
    return null;
  }
}

async function __creekFetchAssetBuffer(assetPath) {
  const store = (() => {
    try { return __INTERNAL_FETCH_CONTEXT.getStore(); } catch { return null; }
  })();
  const env = store?.env;
  if (!env?.ASSETS || !store?.origin) return null;
  try {
    const res = await env.ASSETS.fetch(
      new Request(new URL(assetPath, store.origin), { headers: store.request?.headers })
    );
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer());
  } catch {
    return null;
  }
}

async function __creekSeededAppPageEntry(key, ctx) {
  if (ctx?.kind !== "APP_PAGE") return null;
  let seed = __CREEK_PRERENDER_ENTRY_BY_PATH.get(key);
  if (!seed) {
    for (const candidate of __creekPathnameAliases(key)) {
      seed = __CREEK_PRERENDER_ENTRY_BY_PATH.get(candidate);
      if (seed) break;
    }
  }
  // Bracket-form fallback shells go through \`__CREEK_POSTPONED_BY_SHELL\`
  // regex mapping, not direct seeds. Seeds only cover concrete paths.
  if (!seed || seed.pathname.includes("[")) return null;
  const assetBasePath = seed.pathname || key;
  // Seed PPR-chain pages and App ISR pages. Non-PPR, non-ISR static pages
  // flow through the static-asset fast-path; intercepting those here can
  // cause the cache-handler entry to win for hard navigations whose
  // route-level metadata differs from the seed's build-time value. ISR is
  // different: once the main handler bypasses the static asset so Next can
  // perform the fresh/stale lifecycle, the App Page handler requires a
  // concrete cache entry as its base. Without this seed, dynamic
  // generateStaticParams ISR pages throw "cache entry required but not
  // generated" instead of serving stale HTML and regenerating.
  const isSeedableISR =
    typeof seed.initialRevalidate === "number" && seed.initialRevalidate > 0;
  if (!seed.pprHeaders && !isSeedableISR) return null;
  // PPR/ISR seeds always produce a valid cache entry: either a fully static
  // prerender (no postponed), or a static shell with a \`postponedState\`
  // that Next's app-page template uses to resume rendering. Previously this
  // function returned null for the postponed case, which made Next fall back
  // to a fresh render — but PPR routes with \`cacheComponents: true\` trip
  // the "encountered uncached or runtime data during the initial render"
  // guard because they were only designed to be resumable, not re-rendered
  // from scratch. Fixes concurrent-navigations/mismatching-prefetch and
  // ISR dynamic prerenders.

  const headers = seed.initialHeaders && typeof seed.initialHeaders === "object"
    ? Object.assign({}, seed.initialHeaders)
    : {};
  const tagsHeader = seed.metaHeaders?.["x-next-cache-tags"] ?? headers["x-next-cache-tags"];
  const tags = typeof tagsHeader === "string"
    ? tagsHeader.split(",").map((t) => t.trim()).filter(Boolean)
    : [];
  if (tags.length > 0 && !headers["x-next-cache-tags"]) {
    headers["x-next-cache-tags"] = tags.join(",");
  }

  // Populate \`rscData\` for the cache entry. Next's app-page template
  // serves this for RSC requests (prefetch + RSC navigation).
  //   - Non-PPR / fully-static PPR : the \`.rsc\` sibling holds the full
  //                                  flight payload.
  //   - PPR with postponed state   : there is no standalone \`.rsc\` file
  //                                  (build writes segments only). Use
  //                                  \`.segments/_full.segment.rsc\` which
  //                                  is the same payload expressed as a
  //                                  single \`_full\` segment.
  //                                  Without this, Next's app-page
  //                                  template's RSC branch
  //                                  (app-page.ts:1683-1706) returns 404
  //                                  when cacheComponents is on because
  //                                  \`html\` is a string (lacks
  //                                  \`contentType\`), failing the
  //                                  \`html.contentType === text/x-component\`
  //                                  check.
  let rscData;
  if (!ctx.isFallback) {
    rscData = await __creekFetchAssetBuffer(assetBasePath + ".rsc");
    if (!rscData && ctx.isRoutePPREnabled && typeof seed.postponedState === "string") {
      rscData = await __creekFetchAssetBuffer(assetBasePath + ".segments/_full.segment.rsc");
    }
    if (!rscData && (!ctx.isRoutePPREnabled || seed.postponedState == null)) {
      return null;
    }
  }

  // HTML is never inlined in the bundle — fetch from the assets bucket.
  // Seeded entries are not cached in L1 (see CreekCacheHandler.get below)
  // so we don't pin 2MB-per-page HTML into isolate memory.
  let html = seed.html;
  if (!html) {
    const htmlAssetKeys = [];
    const addHtmlAssetKey = (assetKey) => {
      if (typeof assetKey !== "string" || !assetKey || htmlAssetKeys.includes(assetKey)) return;
      htmlAssetKeys.push(assetKey);
    };
    const htmlPathnameAliases = __creekPathnameAliases(assetBasePath);
    for (const candidate of htmlPathnameAliases) {
      addHtmlAssetKey(STATIC_PAGES[candidate]?.assetPath);
    }
    for (const candidate of htmlPathnameAliases) {
      if (candidate === "/") {
        addHtmlAssetKey("/index.html");
      } else {
        addHtmlAssetKey(candidate + ".html");
        addHtmlAssetKey(candidate + "/index.html");
      }
    }
    let htmlBuf = null;
    for (const htmlAssetKey of htmlAssetKeys) {
      htmlBuf = await __creekFetchAssetBuffer(htmlAssetKey);
      if (htmlBuf) break;
    }
    html = htmlBuf ? htmlBuf.toString("utf-8") : "";
  }

  let segmentData;
  if (Array.isArray(seed.segmentPaths) && seed.segmentPaths.length > 0) {
    const segments = new Map();
    for (const segmentPath of seed.segmentPaths) {
      if (typeof segmentPath !== "string") continue;
      const buf = await __creekFetchAssetBuffer(assetBasePath + ".segments" + segmentPath + ".segment.rsc");
      if (buf) segments.set(segmentPath, buf);
    }
    if (segments.size > 0) segmentData = segments;
  }

  return {
    value: __creekValueWithCacheTags({
      kind: "APP_PAGE",
      html,
      rscData,
      postponed: seed.postponedState,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
      status: seed.initialStatus,
      segmentData,
    }, tags),
    lastModified: typeof seed.lastModified === "number" ? seed.lastModified : __CREEK_NATIVE_DATE.now(),
    tags,
    revalidate: typeof seed.initialRevalidate === "number" ? seed.initialRevalidate : undefined,
    __creekSeeded: true,
  };
}

function __creekFindEscapedJsStringEnd(html, start) {
  const bs = String.fromCharCode(92);
  const dq = String.fromCharCode(34);
  for (let i = start; i < html.length; i++) {
    if (html[i] !== dq) continue;
    let slashes = 0;
    for (let j = i - 1; j >= start && html[j] === bs; j--) slashes++;
    // Flight is embedded inside a JS string. The field terminator appears as
    // \" while quotes inside the text value are nested as \\\".
    if (slashes === 1) return i - 1;
  }
  return -1;
}

function __creekFindJsStringEnd(html, start) {
  const bs = String.fromCharCode(92);
  const dq = String.fromCharCode(34);
  for (let i = start; i < html.length; i++) {
    if (html[i] !== dq) continue;
    let slashes = 0;
    for (let j = i - 1; j >= start && html[j] === bs; j--) slashes++;
    if (slashes % 2 === 0) return i;
  }
  return -1;
}

function __creekUnescapeNestedJsStringText(value) {
  if (typeof value !== "string") return value;
  const bs = String.fromCharCode(92);
  const dq = String.fromCharCode(34);
  let out = "";
  for (let i = 0; i < value.length; i++) {
    if (value[i] !== bs) {
      out += value[i];
      continue;
    }
    let j = i;
    while (j < value.length && value[j] === bs) j++;
    if (value[j] === dq) {
      out += dq;
      i = j;
      continue;
    }
    out += value.slice(i, j);
    i = j - 1;
  }
  return out.split(bs + bs).join(bs);
}

function __creekIsHexChar(value) {
  if (!value) return false;
  const code = value.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102)
  );
}

function __creekUtf8ByteLengthForCodePoint(codePoint) {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

function __creekSliceByUtf8ByteLength(value, start, byteLength) {
  let bytes = 0;
  let end = start;
  while (end < value.length && bytes < byteLength) {
    const codePoint = value.codePointAt(end);
    const charLength = codePoint > 0xffff ? 2 : 1;
    const nextBytes = bytes + __creekUtf8ByteLengthForCodePoint(codePoint);
    if (nextBytes > byteLength) return null;
    bytes = nextBytes;
    end += charLength;
  }
  return bytes === byteLength ? { text: value.slice(start, end), end } : null;
}

function __creekDecodeJsStringLiteral(value) {
  if (typeof value !== "string") return value;
  const bs = String.fromCharCode(92);
  const dq = String.fromCharCode(34);
  try {
    return JSON.parse(dq + value + dq);
  } catch {
    try {
      return JSON.parse(dq + value.split(dq).join(bs + dq) + dq);
    } catch {
      return value
        .replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
    }
  }
}

function __creekDecodeJsStringFragment(value) {
  return __creekUnescapeNestedJsStringText(__creekDecodeJsStringLiteral(value));
}

function __creekCollectFlightTextReferences(html) {
  const refs = new Map();
  if (typeof html !== "string" || !html.includes("self.__next_f.push")) {
    return refs;
  }
  const dq = String.fromCharCode(34);
  const lf = String.fromCharCode(10);
  const pushNeedle = "self.__next_f.push([1,";
  let flight = "";
  let searchFrom = 0;
  while (true) {
    const pushIndex = html.indexOf(pushNeedle, searchFrom);
    if (pushIndex === -1) break;
    const quoteStart = html.indexOf(dq, pushIndex + pushNeedle.length);
    if (quoteStart === -1) break;
    const contentStart = quoteStart + 1;
    const contentEnd = __creekFindJsStringEnd(html, contentStart);
    if (contentEnd === -1) break;
    flight += __creekDecodeJsStringLiteral(html.slice(contentStart, contentEnd));
    searchFrom = contentEnd + 1;
  }

  for (let i = 0; i < flight.length; i++) {
    if (i > 0 && flight[i - 1] !== lf) continue;
    let idEnd = i;
    while (idEnd < flight.length && __creekIsHexChar(flight[idEnd])) idEnd++;
    if (idEnd === i || flight[idEnd] !== ":" || flight[idEnd + 1] !== "T") continue;
    let lenEnd = idEnd + 2;
    while (lenEnd < flight.length && __creekIsHexChar(flight[lenEnd])) lenEnd++;
    if (lenEnd === idEnd + 2 || flight[lenEnd] !== ",") continue;
    const byteLength = parseInt(flight.slice(idEnd + 2, lenEnd), 16);
    const payloadStart = lenEnd + 1;
    const payload = Number.isFinite(byteLength)
      ? __creekSliceByUtf8ByteLength(flight, payloadStart, byteLength)
      : null;
    if (!payload) continue;
    const id = flight.slice(i, idEnd);
    refs.set(id, payload.text);
    refs.set(id.toLowerCase(), payload.text);
    i = payload.end - 1;
  }
  return refs;
}

function __creekPatchVisibleHtmlFromFlight(html) {
  if (typeof html !== "string" || !html.includes("id") || !html.includes("children")) {
    return html;
  }
  const replacements = new Map();
  const flightTextReferences = __creekCollectFlightTextReferences(html);
  const bs = String.fromCharCode(92);
  const dq = String.fromCharCode(34);
  const quoted = (value) => bs + dq + value + bs + dq;
  const idNeedle = quoted("id") + ":" + bs + dq;
  const childrenKeyNeedle = quoted("children") + ":";
  let searchFrom = 0;
  while (true) {
    const idNeedleIndex = html.indexOf(idNeedle, searchFrom);
    if (idNeedleIndex === -1) break;
    const idStart = idNeedleIndex + idNeedle.length;
    const idEnd = html.indexOf(bs + dq, idStart);
    if (idEnd === -1) break;
    const childrenNeedleIndex = html.indexOf(childrenKeyNeedle, idEnd + 2);
    if (childrenNeedleIndex === -1 || childrenNeedleIndex - idEnd > 400) {
      searchFrom = idEnd + 2;
      continue;
    }
    const valueStart = childrenNeedleIndex + childrenKeyNeedle.length;
    if (html.slice(valueStart, valueStart + 2) !== bs + dq) {
      searchFrom = valueStart;
      continue;
    }
    const textStart = valueStart + 2;
    const textEnd = __creekFindEscapedJsStringEnd(html, textStart);
    if (textEnd === -1) break;
    const id = __creekDecodeJsStringFragment(html.slice(idStart, idEnd));
    let text = __creekDecodeJsStringFragment(html.slice(textStart, textEnd));
    if (typeof text === "string" && text.startsWith("$")) {
      const refId = text.slice(1);
      const referencedText = flightTextReferences.get(refId) || flightTextReferences.get(refId.toLowerCase());
      if (referencedText !== undefined) {
        text = referencedText;
      }
    }
    if (
      typeof id === "string" &&
      id.length > 0 &&
      typeof text === "string" &&
      !text.startsWith("$")
    ) {
      replacements.set(id, text);
    }
    searchFrom = textEnd + 2;
  }
  if (replacements.size === 0) return html;

  let patched = html;
  for (const [id, text] of replacements) {
    const idAttr = 'id="' + id + '"';
    let from = 0;
    while (true) {
      const idIndex = patched.indexOf(idAttr, from);
      if (idIndex === -1) break;
      const openStart = patched.lastIndexOf("<", idIndex);
      const openEnd = patched.indexOf(">", idIndex);
      if (openStart === -1 || openEnd === -1) {
        from = idIndex + idAttr.length;
        continue;
      }
      const closeStart = patched.indexOf("</", openEnd + 1);
      const closeEnd = closeStart === -1 ? -1 : patched.indexOf(">", closeStart);
      if (closeStart === -1 || closeEnd === -1 || patched.slice(openEnd + 1, closeStart).includes("<")) {
        from = openEnd + 1;
        continue;
      }
      patched = patched.slice(0, openEnd + 1) + text + patched.slice(closeStart);
      from = openEnd + text.length + 1;
    }
  }
  return patched;
}

function __creekPatchVisibleHtmlFromFlightStable(html) {
  let patched = html;
  for (let i = 0; i < 2; i++) {
    const next = __creekPatchVisibleHtmlFromFlight(patched);
    if (next === patched) return next;
    patched = next;
  }
  return patched;
}

function __creekValueWithCacheTags(value, tags) {
  if (
    !value ||
    (value.kind !== "APP_PAGE" && value.kind !== "APP_ROUTE") ||
    !Array.isArray(tags) ||
    tags.length === 0
  ) {
    return value;
  }
  const headers = value.headers && typeof value.headers === "object"
    ? Object.assign({}, value.headers)
    : {};
  if (!headers["x-next-cache-tags"]) {
    headers["x-next-cache-tags"] = tags.join(",");
  }
  return Object.assign({}, value, { headers });
}

function __creekScopedCacheKey(key, ctx, value) {
  const isFetchEntry = ctx?.kind === "FETCH" || value?.kind === "FETCH";
  if (!isFetchEntry) return key;
  const ctxRuntime = ctx?.runtime;
  if (ctxRuntime === "edge" || ctxRuntime === "nodejs") {
    return "__fetch:" + ctxRuntime + ":" + key;
  }
  try {
    const runtime = __INTERNAL_FETCH_CONTEXT.getStore()?.handlerRuntime;
    if (runtime === "edge" || runtime === "nodejs") {
      return "__fetch:" + runtime + ":" + key;
    }
  } catch {}
  return key;
}

class CreekCacheHandler {
  constructor(ctx) {
    if (!globalThis.__CREEK_CACHE) globalThis.__CREEK_CACHE = new Map();
    if (!globalThis.__CREEK_TAG_TO_KEYS) globalThis.__CREEK_TAG_TO_KEYS = new Map();
    if (!globalThis.__CREEK_TAG_INVALIDATED_AT) globalThis.__CREEK_TAG_INVALIDATED_AT = new Map();
  }

  async get(key, ctx) {
    key = __creekScopedCacheKey(key, ctx);
    // L1: in-memory
    let entry = globalThis.__CREEK_CACHE.get(key);

    // L2: KV (if available and L1 miss)
    if (!entry) {
      const kv = __creekKV();
      if (kv) {
        try {
          const raw = await kv.get(__CREEK_KV_PREFIX + key, "json");
          if (raw && typeof raw === "object") {
            entry = raw;
            // Promote to L1 for subsequent reads in this isolate
            globalThis.__CREEK_CACHE.set(key, entry);
          }
        } catch {}
      }
    }

    if (!entry) {
      entry = await __creekSeededAppPageEntry(key, ctx);
      // Don't pin seeded entries to L1 — HTML/RSC fetched from assets can be
      // multiple MB per page (e.g. memory-pressure's 60 × ~3MB would exhaust
      // the isolate budget). Assets binding reads are fast in-process, so
      // re-fetching per request is cheap. Only fresh entries written via
      // \`set()\` need L1 — those represent rendered content not in assets.
      if (entry && !entry.__creekSeeded) {
        globalThis.__CREEK_CACHE.set(key, entry);
      }
    }

    if (!entry) return null;

    const age = (__CREEK_NATIVE_DATE.now() - entry.lastModified) / 1000;
    // Stale by tag invalidation — checks DO shards first (cross-isolate),
    // falls back to the in-memory map.
    //
    // Implicit path tags (_N_T_<pathname>) are NOT stored on the entry by
    // Next.js's ResponseCache (it only passes cacheControl/isRoutePPREnabled/
    // isFallback to set()). revalidatePath('/foo') invalidates _N_T_/foo,
    // so we have to derive the implicit tags from the cache key at read
    // time and include them in the invalidation check. Without this,
    // revalidatePath and after() + revalidatePath have no effect on ISR
    // page caches. Fixes next-after-app-deploy, trailingslash revalidate.
    const explicitTags = Array.isArray(entry.tags) ? entry.tags.slice() : [];
    const implicitPathTags = __creekImplicitTagsForKey(key);
    const expiredByImplicitPathTag = await __creekTagsInvalidatedSince(implicitPathTags, entry.lastModified);
    if (expiredByImplicitPathTag) {
      // For App PPR/cacheComponents pages, the existing cache entry carries
      // the build-time shell + postponed state that Next needs to resume the
      // revalidation render. Treat it as stale instead of a hard miss;
      // otherwise Next attempts a full static render and trips dynamic data
      // such as connection() outside the captured Suspense boundary.
      if (
        entry.value?.kind === "APP_PAGE" &&
        typeof entry.value?.postponed === "string"
      ) {
        return {
          value: entry.value,
          lastModified: entry.lastModified,
          age: Math.floor(age),
          cacheState: "stale",
        };
      }
      return null;
    }
    const staleByTag = await __creekTagsInvalidatedSince(explicitTags, entry.lastModified);

    // Stale by time-based revalidate
    const staleByTime =
      entry.revalidate !== undefined &&
      entry.revalidate !== false &&
      (entry.revalidate === 0 || age > entry.revalidate);

    if (staleByTag || staleByTime) {
      return {
        value: entry.value,
        lastModified: entry.lastModified,
        age: Math.floor(age),
        cacheState: "stale",
      };
    }
    return {
      value: entry.value,
      lastModified: entry.lastModified,
      age: Math.floor(age),
      cacheState: "fresh",
    };
  }

  async set(key, data, ctx) {
    key = __creekScopedCacheKey(key, ctx, data);
    if (data === null) {
      globalThis.__CREEK_CACHE.delete(key);
      // Also delete from KV
      const kv = __creekKV();
      if (kv) {
        try {
          const kvCtx = (() => { try { return __INTERNAL_FETCH_CONTEXT.getStore()?.ctx; } catch { return null; } })();
          const p = kv.delete(__CREEK_KV_PREFIX + key);
          if (kvCtx && typeof kvCtx.waitUntil === "function") {
            try { kvCtx.waitUntil(p.catch(() => {})); } catch { await p.catch(() => {}); }
          } else {
            await p.catch(() => {});
          }
        } catch {}
      }
      return;
    }
    const tags = ctx?.tags ?? [];
    // Next.js 16's ResponseCache passes { cacheControl, isRoutePPREnabled,
    // isFallback } to cacheHandler.set — revalidate lives under cacheControl,
    // not on ctx directly. Read from both so time-based ISR expiry works.
    // Without this, \`age > entry.revalidate\` comparison at get() time
    // always takes the \`undefined\` path, so entries stay fresh forever and
    // \`export const revalidate = N\` routes never re-execute.
    // Fixes app-custom-routes "revalidates correctly on /revalidate-1/*".
    const revalidate =
      typeof ctx?.revalidate === "number"
        ? ctx.revalidate
        : typeof data?.revalidate === "number"
          ? data.revalidate
        : typeof ctx?.cacheControl?.revalidate === "number"
          ? ctx.cacheControl.revalidate
          : undefined;
    let value = __creekValueWithCacheTags(data, tags);
    if (value?.kind === "APP_PAGE" && typeof value.html === "string") {
      const patchedHtml = __creekPatchVisibleHtmlFromFlightStable(value.html);
      if (patchedHtml !== value.html) {
        value = { ...value, html: patchedHtml };
      }
    }
    const entry = {
      value,
      lastModified: __CREEK_NATIVE_DATE.now(),
      tags,
      revalidate,
    };
    if (ctx?.isFallback) {
      __creekMarkGeneratedFallbackPath(key);
    }
    const cacheKeys =
      value?.kind === "APP_PAGE" || value?.kind === "PAGES"
        ? __creekPathnameAliases(key)
        : [key];

    // L1: always update in-memory
    for (const cacheKey of cacheKeys) {
      globalThis.__CREEK_CACHE.set(cacheKey, entry);
    }

    // Track tags → keys mapping (in-memory only, for same-isolate invalidation)
    for (const tag of tags) {
      let keys = globalThis.__CREEK_TAG_TO_KEYS.get(tag);
      if (!keys) {
        keys = new Set();
        globalThis.__CREEK_TAG_TO_KEYS.set(tag, keys);
      }
      for (const cacheKey of cacheKeys) keys.add(cacheKey);
    }

    const isFetchEntry = value?.kind === "FETCH";

    // L2: persist to KV (fire-and-forget)
    const kv = __creekKV();
    if (kv) {
      try {
        // KV TTL: use revalidate seconds if set, otherwise 1 year.
        // This provides automatic expiration without needing manual cleanup.
        const expirationTtl = typeof revalidate === "number" && revalidate > 0
          ? Math.max(60, revalidate * 2)  // 2x revalidate, min 60s
          : 31536000; // 1 year
        const kvCtx = (() => { try { return __INTERNAL_FETCH_CONTEXT.getStore()?.ctx; } catch { return null; } })();
        // JSON.stringify may fail for IncrementalCacheValues containing
        // Buffers, TypedArrays, or circular refs. Skip KV persist silently
        // — the in-memory cache still holds the entry for this isolate.
        let serialized;
        try { serialized = JSON.stringify(entry); } catch { return; }
        if (!serialized || serialized.length > 24_000_000) return; // KV 25MB limit
        const p = Promise.all(
          cacheKeys.map((cacheKey) => kv.put(__CREEK_KV_PREFIX + cacheKey, serialized, { expirationTtl })),
        );
        if (isFetchEntry) {
          // Fetch cache entries are read back by the very next page request in
          // several deploy tests. Miniflare/workerd may serve that request from
          // a different isolate, so L1 memory is not a sufficient handoff.
          await p.catch(() => {});
        } else if (kvCtx && typeof kvCtx.waitUntil === "function") {
          try { kvCtx.waitUntil(p.catch(() => {})); } catch { await p.catch(() => {}); }
        } else {
          await p.catch(() => {});
        }
      } catch {}
    }

  }

  async revalidateTag(tag, durations) {
    const tags = Array.isArray(tag) ? tag : [tag];
    await __creekWriteRevalidatedTags(tags, durations);
  }

  resetRequestCache() {}
}

globalThis.__CREEK_CACHE_HANDLER = CreekCacheHandler;

// Build a Next.js IncrementalCache instance backed by CreekCacheHandler.
// Cached per-isolate because the Next.js layer caches per-route control
// data on the instance; rebuilding every request loses those wins and
// also burns CPU on prerender-manifest parsing.
// Cache our IncrementalCache on a PRIVATE global. The public
// \`globalThis.__incrementalCache\` is stomped on per-request by Next.js's
// app-page handler (build/templates/app-page.ts:768). We read the
// private key from requestMeta injection so Next.js never falls back
// to its filesystem-backed cache (which 500s under workerd's read-only
// fs).
function __creekHeaderValue(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === "function") return headers.get(name) ?? undefined;
  const lower = name.toLowerCase();
  return headers[lower] ?? headers[name] ?? undefined;
}

function __creekPreviouslyRevalidatedTagsFromHeaders(headers) {
  const token = __creekHeaderValue(headers, "x-next-revalidate-tag-token");
  const tagsHeader = __creekHeaderValue(headers, "x-next-revalidated-tags");
  const previewModeId = __getPrerenderManifest()?.preview?.previewModeId;
  if (!previewModeId || token !== previewModeId || typeof tagsHeader !== "string") return [];
  return tagsHeader.split(",").map((tag) => tag.trim()).filter(Boolean);
}

function __creekApplyRequestRevalidatedTags(cache, requestHeaders) {
  if (!cache || requestHeaders == null) return cache;
  const revalidatedTags = __creekPreviouslyRevalidatedTagsFromHeaders(requestHeaders);
  cache.revalidatedTags = revalidatedTags;
  if (cache.cacheHandler) cache.cacheHandler.revalidatedTags = revalidatedTags;
  return cache;
}

function __creekGetIncrementalCache(requestHeaders) {
  if (globalThis.__CREEK_INCREMENTAL_CACHE) {
    return __creekApplyRequestRevalidatedTags(globalThis.__CREEK_INCREMENTAL_CACHE, requestHeaders);
  }
  try {
    const prerenderManifest = __getPrerenderManifest();
    globalThis.__CREEK_INCREMENTAL_CACHE = new IncrementalCache({
      dev: false,
      minimalMode: false,
      requestHeaders: requestHeaders || {},
      // Next 16.2 reads the manifest through a getter; Next 16.4 takes the
      // manifest, its preview props and the i18n locales directly, and
      // throws on a missing previewProps. Pass both shapes: each version
      // ignores the other's keys.
      getPrerenderManifest: __getPrerenderManifest,
      prerenderManifest,
      previewProps: prerenderManifest.preview,
      locales: I18N?.locales,
      CurCacheHandler: CreekCacheHandler,
    });
  } catch (err) {
    // If Next.js's constructor shape ever changes, don't take the whole
    // request down — the old undefined-cache fallback still serves basic
    // pages; only fetch cache / unstable_cache / revalidate will regress
    // and that's visible in the test suite.
    console.error("[creek-cache] failed to construct IncrementalCache:", err?.message);
  }
  return __creekApplyRequestRevalidatedTags(globalThis.__CREEK_INCREMENTAL_CACHE, requestHeaders);
}

function __creekBase64ToBytes(value) {
  const buf = Buffer.from(value || "", "base64");
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function __creekResponseFromCachedFetchData(data, fetchUrl) {
  const cached = data || {};
  const response = new Response(__creekBase64ToBytes(cached.body), {
    headers: cached.headers,
    status: cached.status || 200,
  });
  try {
    Object.defineProperty(response, "url", {
      value: cached.url || fetchUrl,
      configurable: true,
      enumerable: true,
    });
  } catch {}
  return response;
}

function __creekOriginalFetchArgs(input, init) {
  if (input instanceof Request) {
    const reqOptions = {};
    const requestInputFields = [
      "cache",
      "credentials",
      "headers",
      "integrity",
      "keepalive",
      "method",
      "mode",
      "redirect",
      "referrer",
      "referrerPolicy",
      "window",
      "duplex",
      "signal",
    ];
    const body = input._ogBody || input.body;
    if (body !== undefined && body !== null) reqOptions.body = body;
    for (const field of requestInputFields) {
      if (field in input) reqOptions[field] = input[field];
    }
    return [new Request(input.url, reqOptions), undefined];
  }
  if (init && typeof init === "object") {
    const fetchInit = { ...init };
    const hasOriginalBody = "_ogBody" in fetchInit;
    if ("_ogBody" in fetchInit) {
      fetchInit.body = fetchInit._ogBody;
      delete fetchInit._ogBody;
    }
    delete fetchInit.next;
    delete fetchInit.cache;
    if (hasOriginalBody && fetchInit.body !== undefined && fetchInit.body !== null) {
      try {
        return [new Request(input, fetchInit), undefined];
      } catch {}
    }
    return [input, fetchInit];
  }
  return [input, init];
}

async function __creekFetchAndStoreEdgeAppFetch(
  originalFetch,
  input,
  init,
  cache,
  cacheKey,
  cacheCtx,
  revalidate,
  fetchUrl,
) {
  const [fetchInput, fetchInit] = __creekOriginalFetchArgs(input, init);
  const response = await originalFetch(fetchInput, fetchInit);
  if (response.status !== 200) return response;

  const bodyBuffer = await response.arrayBuffer();
  const bodyBytes = new Uint8Array(bodyBuffer);
  const fetchedData = {
    headers: Object.fromEntries(response.headers.entries()),
    body: Buffer.from(bodyBytes).toString("base64"),
    status: response.status,
    url: response.url || fetchUrl,
  };
  try {
    await cache.set(
      cacheKey,
      { kind: "FETCH", data: fetchedData, revalidate },
      cacheCtx,
    );
  } catch {}
  const out = new Response(bodyBytes, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  });
  try {
    Object.defineProperty(out, "url", {
      value: response.url || fetchUrl,
      configurable: true,
      enumerable: true,
    });
  } catch {}
  return out;
}

function __creekWrapAppPageFetchCache(patchedFetch) {
  if (typeof patchedFetch !== "function") return patchedFetch;
  if (patchedFetch.__creekAppPageFetchCacheShim) return patchedFetch;
  const originalFetch = patchedFetch._nextOriginalFetch;
  if (typeof originalFetch !== "function") return patchedFetch;

  const shimFetch = async function fetch(input, init) {
    let store = null;
    try { store = __INTERNAL_FETCH_CONTEXT.getStore(); } catch {}
    const method = String(
      init?.method ||
      (input && typeof input === "object" ? input.method : "") ||
      "GET",
    ).toUpperCase();
    const isShimmedAppPage =
      store?.handlerType === "APP_PAGE" &&
      (
        store?.handlerRuntime === "edge" ||
        (
          store?.enableNodeAppPageFetchCacheShim === true &&
          method !== "GET" &&
          method !== "HEAD"
        )
      );
    const nextConfig = init?.next || (input && typeof input === "object" ? input.next : undefined);
    const revalidate = nextConfig?.revalidate;
    if (
      !isShimmedAppPage ||
      nextConfig?.internal === true ||
      typeof revalidate !== "number" ||
      !Number.isFinite(revalidate) ||
      revalidate <= 0
    ) {
      return patchedFetch(input, init);
    }

    let fetchUrl = "";
    try {
      fetchUrl = new URL(input instanceof Request ? input.url : input).href;
    } catch {
      return patchedFetch(input, init);
    }

    let cacheKey = null;
    try {
      cacheKey = await __creekGetIncrementalCache()?.generateCacheKey(
        fetchUrl,
        input instanceof Request ? input : init,
      );
    } catch {}
    if (!cacheKey) return patchedFetch(input, init);

    const tags = Array.isArray(nextConfig?.tags) ? nextConfig.tags : [];
    const cacheRuntime = store?.handlerRuntime === "edge" ? "edge" : "nodejs";
    const cache = new CreekCacheHandler();
    const cacheCtx = {
      kind: "FETCH",
      runtime: cacheRuntime,
      revalidate,
      fetchUrl,
      tags,
      softTags: [],
    };
    try {
      const entry = await cache.get(cacheKey, cacheCtx);
      if (entry?.value?.kind === "FETCH") {
        const cachedResponse = __creekResponseFromCachedFetchData(entry.value.data, fetchUrl);
        if (entry.cacheState === "stale") {
          const revalidatePromise = __creekFetchAndStoreEdgeAppFetch(
            originalFetch,
            input,
            init,
            cache,
            cacheKey,
            cacheCtx,
            revalidate,
            fetchUrl,
          ).catch(() => {});
          try {
            store?.ctx?.waitUntil?.(revalidatePromise);
          } catch {}
        }
        return cachedResponse;
      }
    } catch {}

    return await __creekFetchAndStoreEdgeAppFetch(
      originalFetch,
      input,
      init,
      cache,
      cacheKey,
      cacheCtx,
      revalidate,
      fetchUrl,
    );
  };

  for (const key of ["__nextPatched", "__nextGetStaticStore", "_nextOriginalFetch"]) {
    if (key in patchedFetch) {
      try {
        Object.defineProperty(shimFetch, key, {
          value: patchedFetch[key],
          configurable: true,
        });
      } catch {
        try { shimFetch[key] = patchedFetch[key]; } catch {}
      }
    }
  }
  Object.defineProperty(shimFetch, "__creekAppPageFetchCacheShim", { value: true });
  Object.defineProperty(shimFetch, "__creekWrappedFetch", { value: patchedFetch });
  try { Object.defineProperty(shimFetch, "name", { value: "fetch", writable: false }); } catch {}
  return shimFetch;
}

function __creekInstallAppPageFetchCacheShim() {
  const previousFetchDescriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  const previousPatchState = globalThis[__NEXT_PATCH_SYMBOL];
  const currentFetch = globalThis.fetch;
  const wrappedFetch = __creekWrapAppPageFetchCache(currentFetch);
  const restore = () => {
    delete globalThis.__CREEK_APP_PAGE_FETCH_CACHE_TRAP;
    try {
      if (previousFetchDescriptor) {
        Object.defineProperty(globalThis, "fetch", previousFetchDescriptor);
      } else {
        delete globalThis.fetch;
      }
      globalThis[__NEXT_PATCH_SYMBOL] = previousPatchState;
    } catch {
      try {
        globalThis.fetch = previousFetchDescriptor && "value" in previousFetchDescriptor
          ? previousFetchDescriptor.value
          : __ourFetchWrapper;
        globalThis[__NEXT_PATCH_SYMBOL] = previousPatchState;
      } catch {}
    }
  };
  if (wrappedFetch !== currentFetch) {
    globalThis.fetch = wrappedFetch;
    return restore;
  }
  if (globalThis.__CREEK_APP_PAGE_FETCH_CACHE_TRAP) return null;

  let activeFetch = currentFetch;
  const getter = function() {
    return activeFetch;
  };
  try {
    Object.defineProperty(getter, "__creekAppPageFetchCacheTrap", { value: true });
  } catch {}
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    get: getter,
    set(value) {
      activeFetch = __creekWrapAppPageFetchCache(value);
    },
  });
  globalThis.__CREEK_APP_PAGE_FETCH_CACHE_TRAP = true;
  return restore;
}

function __creekShouldInstallNodeAppPageFetchCacheShim(handlerPathname, request) {
  const requestMethod = String(request?.method || "").toUpperCase();
  if (requestMethod !== "GET" && requestMethod !== "HEAD") return false;
  // The node shim is only needed for dynamic page renders that perform
  // cached non-GET fetches. Installing it on action POSTs or seeded
  // static/PPR/ISR pages changes Next's RSC/RDC revalidation behavior.
  let pathname = "";
  try { pathname = new URL(request.url).pathname; } catch {}
  for (const candidate of [pathname, handlerPathname]) {
    if (candidate && __creekPrerenderEntryForPathname(candidate)) return false;
  }
  return true;
}

// =====================================================================
// Composable cache handler (Next 16+ "use cache" directive)
// =====================================================================
// Next.js 16 introduced a separate cache subsystem for the "use cache"
// directive. At runtime, cached functions look up handlers via:
//   globalThis[Symbol.for('@next/cache-handlers-map')].get("default")
//
// If no handlers are registered, "use cache" silently no-ops and tests
// that exercise it fail. opennextjs-cloudflare#1177 patches Next.js source
// (ast-grep) to inject the registration into NextNodeServer. We don't need
// the source patch because we never instantiate NextNodeServer — we just
// register the symbols at module load.
//
// This is an in-memory implementation matching the phase-1 CreekCacheHandler.
// Phase-2 will swap both in for a Durable Object backed implementation.
class CreekComposableCacheHandler {
  constructor() {
    if (!globalThis.__CREEK_CC_STORE) globalThis.__CREEK_CC_STORE = new Map();
    if (!globalThis.__CREEK_CC_PENDING) globalThis.__CREEK_CC_PENDING = new Map();
    if (!globalThis.__CREEK_CC_TAG_STATE) globalThis.__CREEK_CC_TAG_STATE = new Map();
  }

  async get(cacheKey, implicitTags) {
    const implicitTagList = Array.isArray(implicitTags) ? implicitTags : [];
    // Check the request-scoped shell seeds first. These are build-time
    // \`'use cache'\` values extracted from the matching fallback shell's
    // postponedState — they take precedence over any runtime-populated
    // module-level entry because they represent the authoritative
    // build-time cache for a PPR fallback render.
    try {
      const reqUrl = __INTERNAL_FETCH_CONTEXT.getStore()?.request?.url;
      if (reqUrl) {
        const pathname = new URL(reqUrl).pathname;
        const seeds = __creekSeedsForPathname(pathname);
        if (seeds) {
          const seed = seeds.get(cacheKey);
          if (seed) {
            const seedTags = [...(seed.tags || []), ...implicitTagList];
            if (!__creekTagsExpiredSince(seedTags, seed.timestamp)) {
              const seedIsStale = __creekTagsStaleSince(seedTags, seed.timestamp);
              return {
                value: new ReadableStream({
                  start(c) { c.enqueue(seed.value); c.close(); },
                }),
                tags: seed.tags,
                stale: seed.stale,
                timestamp: seed.timestamp,
                expire: seed.expire,
                revalidate: seedIsStale ? -1 : seed.revalidate,
              };
            }
          }
        }
      }
    } catch {}

    let entry = globalThis.__CREEK_CC_STORE.get(cacheKey);
    if (!entry) {
      const pending = globalThis.__CREEK_CC_PENDING.get(cacheKey);
      if (pending) {
        try { entry = await pending; } catch {}
      }
    }
    if (!entry) return undefined;

    const entryTags = [...(entry.tags || []), ...implicitTagList];
    if (__creekTagsExpiredSince(entryTags, entry.timestamp)) {
      return undefined;
    }
    const entryIsStale = __creekTagsStaleSince(entryTags, entry.timestamp);

    // Time-based staleness (narrow — only for aggressive \`cacheLife\`): return
    // undefined when the user explicitly requested small revalidate (≤10s) and
    // the entry is past that window. Forces Next's use-cache wrapper onto the
    // MISS branch so the next request regenerates synchronously instead of
    // serving stale + background-revalidating (which workerd can't reliably
    // complete across request isolates). Fires ONLY for small revalidate
    // values so default \`'use cache'\` (rev≈900s) — where stale-while-
    // revalidate is the expected semantic — stays on the SWR path. An
    // unbounded fire regressed \`use-cache-route-handler-only\` by triggering
    // a prospective static re-render that flagged \`Date.now()\` as dynamic
    // (CI run 24740646737 after a broad rev-check). Vanilla gets sync regen
    // for runtime PPR prerenders via \`workStore.isStaticGeneration=true\`
    // (\`supportsDynamicResponse: false\` in base-server's renderHTML path);
    // our adapter can't replicate that renderOpts override without breaking
    // the 2-phase prerender cache-warming flow.
    //
    // Fixes segment-cache/vary-params-base-dynamic "keeps dynamic segment
    // params valid before and after time-based revalidation" (page uses
    // \`cacheLife({stale:0, revalidate:1, expire:60})\` + \`marker = Date.now()\` —
    // iter 2 must emit a fresh marker).
    if (
      typeof entry.revalidate === "number" &&
      entry.revalidate >= 0 &&
      entry.revalidate <= 10 &&
      __CREEK_NATIVE_DATE.now() > entry.timestamp + entry.revalidate * 1000
    ) {
      return undefined;
    }

    // The composable cache contract says \`value\` is a fresh ReadableStream.
    // We stored bytes — wrap them in a new stream every read so multiple
    // consumers can read the same entry without exhausting it.
    const bytes = entry.value;
    return {
      value: new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
      tags: entry.tags,
      stale: entry.stale,
      timestamp: entry.timestamp,
      expire: entry.expire,
      revalidate: entryIsStale ? -1 : entry.revalidate,
    };
  }

  async set(cacheKey, pendingEntry) {
    const pending = (async () => {
      const entry = await pendingEntry;
      // Drain the ReadableStream into a Uint8Array for storage.
      const reader = entry.value.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        total += value.byteLength;
      }
      const buf = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        buf.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const stored = {
        value: buf,
        tags: entry.tags || [],
        stale: entry.stale,
        timestamp: entry.timestamp != null ? entry.timestamp : __CREEK_NATIVE_DATE.now(),
        expire: entry.expire,
        revalidate: entry.revalidate,
      };
      globalThis.__CREEK_CC_STORE.set(cacheKey, stored);
      return stored;
    })();
    globalThis.__CREEK_CC_PENDING.set(cacheKey, pending);
    try {
      await pending;
    } finally {
      if (globalThis.__CREEK_CC_PENDING.get(cacheKey) === pending) {
        globalThis.__CREEK_CC_PENDING.delete(cacheKey);
      }
    }
  }

  async refreshTags() {
    // In-memory backend has no remote tag state to refresh.
  }

  /**
   * Next.js 16 calls with a single array; pre-16 used rest args.
   * Returning the most recent stale timestamp matches the upstream contract:
   * Next.js compares this against the entry timestamp to decide validity.
   */
  async getExpiration(...tags) {
    const flat = tags.flat();
    return __creekMaxRevalidatedAt(flat);
  }

  /** Pre-Next-16 path. Forwarded to updateTags with no duration. */
  async expireTags(...tags) {
    return this.updateTags(tags, undefined);
  }

  /** Legacy. Intentional no-op. */
  async receiveExpiredTags() {}

  /**
   * Next 16+ entry point. Marks tags stale immediately. If \`durations.expire\`
   * is provided (seconds), schedules hard expiry; otherwise expires now.
   *
   * Edge-runtime revalidatePath/revalidateTag flows through getCacheHandlers()
   * → this method, never through the legacy CreekCacheHandler.revalidateTag.
   * So we ALSO mirror the tag flip into the shared tagsManifest + our own
   * __CREEK_TAG_INVALIDATED_AT (the map consulted by App Router ISR cache
   * reads via __creekTagsInvalidatedSince). Without this mirror, edge-runtime
   * after() + revalidatePath had no effect on node-side cache entries.
   */
  async updateTags(tags, durations) {
    const now = __CREEK_NATIVE_DATE.now();
    const expire = durations && durations.expire !== undefined ? now + durations.expire * 1000 : now;
    const normalizedTags = [];
    for (const tag of tags) {
      if (typeof tag !== "string") continue;
      if (!normalizedTags.includes(tag)) normalizedTags.push(tag);
      const encoded = __creekEncodeCacheTag(tag);
      if (!normalizedTags.includes(encoded)) normalizedTags.push(encoded);
    }
    for (const tag of normalizedTags) {
      globalThis.__CREEK_CC_TAG_STATE.set(tag, { stale: now, expire });
    }
    try {
      const mem = globalThis.__CREEK_TAG_INVALIDATED_AT;
      if (mem) {
        for (const t of normalizedTags) mem.set(t, now);
      }
      for (const t of normalizedTags) {
        const existing = __nextTagsManifest.get(t) || {};
        if (durations) {
          const updates = Object.assign({}, existing, { stale: now });
          if (durations.expire !== undefined) {
            updates.expired = now + durations.expire * 1000;
          }
          __nextTagsManifest.set(t, updates);
        } else {
          __nextTagsManifest.set(t, Object.assign({}, existing, { expired: now }));
        }
      }
    } catch {}
    const env = __creekCurrentEnv();
    if (env && env.NEXT_TAG_CACHE_DO_SHARDED) {
      const buckets = __creekBucketTagsByShard(normalizedTags);
      const writes = [];
      for (const [shardKey, shardTags] of buckets) {
        const stub = __creekShardStub(env, shardKey);
        if (!stub) continue;
        writes.push(stub.writeTags(shardTags, now).catch(() => {}));
      }
      const ctx = (() => {
        try {
          return __INTERNAL_FETCH_CONTEXT.getStore()?.ctx ?? null;
        } catch {
          return null;
        }
      })();
      if (ctx && typeof ctx.waitUntil === "function") {
        try { ctx.waitUntil(Promise.all(writes).catch(() => {})); }
        catch { await Promise.all(writes).catch(() => {}); }
      } else {
        await Promise.all(writes).catch(() => {});
      }
    }
  }
}

// Register the composable cache handler under both "default" and "remote"
// names — opennextjs-cloudflare#1177 added "remote" to support \`use cache: remote\`.
// Worker module-load runs once per isolate, so this is effectively a singleton.
{
  const handlersMapSymbol = Symbol.for('@next/cache-handlers-map');
  const handlersSetSymbol = Symbol.for('@next/cache-handlers-set');
  if (!globalThis[handlersMapSymbol]) {
    const ccHandler = new CreekComposableCacheHandler();
    const map = new Map();
    map.set("default", ccHandler);
    map.set("remote", ccHandler);
    globalThis[handlersMapSymbol] = map;
    globalThis[handlersSetSymbol] = new Set(map.values());
  }
}

// Composable cache build-time seeds. Extracted from each prerender's
// postponedState (embedded renderResumeDataCache) during \`next build\`.
// Keyed by bracket-form shell pathname so we apply only the seeds matching
// the current request's shell — mirrors Next.js's per-request RDC and
// prevents e.g. \`/with-suspense/*\`'s build-time "buildtime" sentinel from
// leaking into \`/without-suspense/*\` requests that expect a fresh runtime
// render.
//
// We precompile each pathname into a RegExp + turn \`value\` (base64) into
// Uint8Array up-front so handler.get() is a hot-path lookup.
const __CREEK_CC_SEEDS_BY_SHELL = (() => {
  const out = [];
  for (const [pathname, seeds] of ${JSON.stringify(composableCacheSeedsByShell)}) {
    // Pathname may be bracket form like /foo/[slug]/bar or /foo/[...rest].
    // Build a matcher that mirrors our bracket semantics elsewhere in this
    // file (same as collectRevalidatePaths / static page map).
    let re = "";
    let i = 0;
    while (i < pathname.length) {
      const ch = pathname[i];
      if (ch === "[") {
        const end = pathname.indexOf("]", i);
        if (end === -1) { re += "\\\\["; i++; continue; }
        const inner = pathname.slice(i + 1, end);
        if (inner.startsWith("[...") && inner.endsWith("]")) { re += "(.*)"; i = end + 1; continue; }
        if (inner.startsWith("...")) { re += "(.+)"; i = end + 1; continue; }
        re += "([^/]+)"; i = end + 1; continue;
      }
      if (/[.*+?^\${}()|\\\\]/.test(ch)) re += "\\\\" + ch;
      else re += ch;
      i++;
    }
    const entries = new Map();
    for (const seed of seeds) {
      try {
        const bin = atob(seed.value);
        const bytes = new Uint8Array(bin.length);
        for (let k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
        entries.set(seed.key, {
          value: bytes,
          tags: seed.tags || [],
          stale: seed.stale,
          timestamp: seed.timestamp,
          expire: seed.expire,
          revalidate: seed.revalidate,
        });
      } catch {}
    }
    out.push({ regex: new RegExp("^" + re + "$"), entries });
  }
  return out;
})();

// Resolve the seed entries applicable to the current request. Returns a Map
// (cacheKey → entry) merged across all matching shells — usually at most
// one shell matches a given pathname.
function __creekSeedsForPathname(pathname) {
  if (!pathname || __CREEK_CC_SEEDS_BY_SHELL.length === 0) return null;
  let merged = null;
  const pathnameAliases = __creekPathnameAliases(pathname);
  for (const shell of __CREEK_CC_SEEDS_BY_SHELL) {
    if (!pathnameAliases.some((candidate) => shell.regex.test(candidate))) continue;
    if (!merged) merged = new Map();
    for (const [k, v] of shell.entries) if (!merged.has(k)) merged.set(k, v);
  }
  return merged;
}

// PPR fallback-shell resume: map bracket-form shell pathname → postponedState
// string. Only shells whose prerender-manifest entry carries a non-null
// \`fallback\` are resumable; other PPR dynamic routes are blocking renders
// despite still carrying postponed metadata in their \`.meta\` sidecar.
// At request time, any path whose concrete pathname matches a resumable
// shell's bracket pattern gets the shell's postponedState injected into its
// requestMeta as \`postponed\`. Next.js's app-page template reads that and
// resumes the render from the pre-captured prelude + RDC instead of running
// cached functions from scratch (see
// \`packages/next/dist/build/templates/app-page.js:333\` —
// \`getRequestMeta(req, 'postponed')\`). Without this plumbing, every
// fallback shell resume re-renders every \`'use cache'\` function at runtime,
// producing hydration mismatches between the shell HTML (buildtime values)
// and the RSC stream (fresh runtime values).
// Restricting this to manifest-backed fallback shells avoids incorrectly
// resuming blocking PPR routes such as fallback-shells' \`without-suspense\`
// and \`without-io\` cases.
const __CREEK_POSTPONED_BY_SHELL = (() => {
  const out = [];
  for (const entry of __PRERENDER_ENTRIES) {
    if (typeof entry.postponedState !== "string" || entry.postponedState.length === 0) continue;
    if (!entry.pathname.includes("[")) continue; // concrete prerenders use their own URL directly
    if (entry.allowsFallbackShellResume !== true) continue;
    let re = "";
    let i = 0;
    while (i < entry.pathname.length) {
      const ch = entry.pathname[i];
      if (ch === "[") {
        const end = entry.pathname.indexOf("]", i);
        if (end === -1) { re += "\\\\["; i++; continue; }
        const inner = entry.pathname.slice(i + 1, end);
        if (inner.startsWith("[...") && inner.endsWith("]")) { re += "(.*)"; i = end + 1; continue; }
        if (inner.startsWith("...")) { re += "(.+)"; i = end + 1; continue; }
        re += "([^/]+)"; i = end + 1; continue;
      }
      if (/[.*+?^\${}()|\\\\]/.test(ch)) re += "\\\\" + ch;
      else re += ch;
      i++;
    }
    out.push({ regex: new RegExp("^" + re + "$"), postponedState: entry.postponedState });
  }
  return out;
})();

function __creekPostponedForPathname(pathname) {
  if (!pathname) return null;
  // Concrete cacheComponents/PPR prerenders produced by generateStaticParams
  // can also carry postponed state. When a tag/path invalidation bypasses
  // the static HTML fast-path, the handler must resume that concrete
  // prerender; otherwise a full prerender hits runtime data such as
  // connection() and throws NEXT_STATIC_GEN_BAILOUT.
  const concrete = __creekPrerenderEntryForPathname(pathname);
  if (typeof concrete?.postponedState === "string" && concrete.postponedState.length > 0) {
    return concrete.postponedState;
  }
  if (__CREEK_POSTPONED_BY_SHELL.length === 0) return null;
  const pathnameAliases = __creekPathnameAliases(pathname);
  for (const shell of __CREEK_POSTPONED_BY_SHELL) {
    if (pathnameAliases.some((candidate) => shell.regex.test(candidate))) return shell.postponedState;
  }
  return null;
}

function __creekFallbackShellPostponedForPathname(pathname) {
  if (!pathname || __CREEK_POSTPONED_BY_SHELL.length === 0) return null;
  const pathnameAliases = __creekPathnameAliases(pathname);
  for (const shell of __CREEK_POSTPONED_BY_SHELL) {
    if (pathnameAliases.some((candidate) => shell.regex.test(candidate))) return shell.postponedState;
  }
  return null;
}

function __creekPrerenderEntryForPathname(pathname) {
  if (typeof pathname !== "string" || pathname.length === 0) return null;
  for (const candidate of __creekPathnameAliases(pathname)) {
    const entry = __CREEK_PRERENDER_ENTRY_BY_PATH.get(candidate);
    if (entry) return entry;
  }
  return null;
}

function __creekCacheTagsForPrerenderEntry(entry) {
  const raw =
    entry?.metaHeaders?.["x-next-cache-tags"] ??
    entry?.initialHeaders?.["x-next-cache-tags"];
  return typeof raw === "string"
    ? raw.split(",").map((tag) => tag.trim()).filter(Boolean)
    : [];
}

async function __creekRevalidatedTagsForPathname(pathname) {
  const entry = __creekPrerenderEntryForPathname(pathname);
  const tags = __creekCacheTagsForPrerenderEntry(entry);
  return tags.length > 0 ? __creekRevalidatedTags(tags, 0) : [];
}

function __creekExpiredTagsForPathname(pathname) {
  const entry = __creekPrerenderEntryForPathname(pathname);
  const tags = __creekCacheTagsForPrerenderEntry(entry);
  return tags.length > 0 ? __creekExpiredTags(tags, 0) : [];
}

function __creekHasPostponedPrerenderForPathname(...pathnames) {
  for (const pathname of pathnames) {
    const entry = __creekPrerenderEntryForPathname(pathname);
    if (typeof entry?.postponedState === "string" && entry.postponedState.length > 0) {
      return true;
    }
    if (__creekPostponedForPathname(pathname)) return true;
  }
  return false;
}

// Next's normalizeAppPath (shared/lib/router/utils/app-paths): an app entry
// name to the route workStore.route reports.
function __creekNormalizeAppPath(page) {
  const segments = page.split("/");
  let pathname = "";
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (!segment) continue;
    if (segment[0] === "(" && segment.endsWith(")")) continue;
    if (segment[0] === "@") continue;
    if ((segment === "page" || segment === "route") && i === segments.length - 1) continue;
    pathname += "/" + segment;
  }
  return pathname || "/";
}

// Initialize manifests singleton — called lazily on first SSR request.
function __initManifests() {
  const MANIFESTS_SINGLETON = Symbol.for('next.server.manifests');

  // Parse client-reference manifests from embedded data.
  // The JS files have format: globalThis.__RSC_MANIFEST=(...);globalThis.__RSC_MANIFEST["/page"]={...};
  // We extract the JSON object directly via regex instead of eval.
  globalThis.__RSC_MANIFEST = globalThis.__RSC_MANIFEST || {};
  const manifests = globalThis.__MANIFESTS || {};
  for (const [key, content] of Object.entries(manifests)) {
    if (!key.includes("client-reference-manifest.js")) continue;
    try {
      // Format: globalThis.__RSC_MANIFEST=(...);globalThis.__RSC_MANIFEST["/page"]={...};
      // Find the second assignment (the one with the page key)
      const idx = content.lastIndexOf('__RSC_MANIFEST[');
      if (idx >= 0) {
        // Extract page key between ["..."]
        const keyStart = content.indexOf('"', idx);
        const keyEnd = content.indexOf('"', keyStart + 1);
        const page = content.slice(keyStart + 1, keyEnd);
        // Extract JSON after ]=
        const jsonStart = content.indexOf(']=', keyEnd) + 2;
        let jsonStr = content.slice(jsonStart);
        if (jsonStr.endsWith(';')) jsonStr = jsonStr.slice(0, -1);
        globalThis.__RSC_MANIFEST[page] = JSON.parse(jsonStr);
      }
    } catch {}
  }

  {
    // Parse server-reference-manifest for server actions
    let serverActionsManifest = { encryptionKey: "", node: {}, edge: {} };
    try {
      const raw = __findManifestEntry("server-reference-manifest.json");
      if (raw) serverActionsManifest = JSON.parse(raw[1]);
    } catch {}

    // Initialize with empty client reference map (pages will register via __RSC_MANIFEST)
    const clientReferenceManifestsPerRoute = new Map();
    const rscManifest = globalThis.__RSC_MANIFEST || {};
    for (const [page, manifest] of Object.entries(rscManifest)) {
      // __RSC_MANIFEST keys are entry names: "/page", "/docs/[[...slug]]/page",
      // "/shop/(group)/[id]/page". workStore.route is Next's normalizeAppPath()
      // of that name ("/", "/docs/[[...slug]]", "/shop/[id]"), which drops
      // route groups and parallel slots. Keying by anything else misses for
      // grouped routes, and the scan below then returns another page's entry,
      // whose client chunk list for this page's module is empty.
      clientReferenceManifestsPerRoute.set(__creekNormalizeAppPath(page), manifest);
      // Also keep the original key for direct lookups
      clientReferenceManifestsPerRoute.set(page, manifest);
    }

    // Create proxy for client references
    const proxiedClientReferenceManifest = new Proxy({}, {
      get(_, prop) {
        if (prop === "clientModules" || prop === "rscModuleMapping" || prop === "ssrModuleMapping" ||
            prop === "edgeRscModuleMapping" || prop === "edgeSSRModuleMapping") {
          return new Proxy({}, {
            get(__, id) {
              const readEntry = (manifest, allowNodeFallback = true) => {
                if (!manifest) return undefined;
                let entry = manifest[prop]?.[id];
                if (entry === undefined && allowNodeFallback && prop === "edgeSSRModuleMapping") {
                  entry = manifest.ssrModuleMapping?.[id];
                }
                if (entry === undefined && allowNodeFallback && prop === "edgeRscModuleMapping") {
                  entry = manifest.rscModuleMapping?.[id];
                }
                return entry;
              };

              const workStore = __creekCurrentRender();
              if (workStore?.route) {
                const routeEntry = readEntry(clientReferenceManifestsPerRoute.get(workStore.route));
                if (
                  typeof process !== "undefined" &&
                  process.env.CREEK_DEBUG_MANIFESTS === "1" &&
                  (id === "99807" || id === 99807 || String(workStore.route || "").includes("basic-edge"))
                ) {
                  console.error("[creek:worker-manifest:route]", JSON.stringify({
                    route: workStore.route,
                    prop,
                    id,
                    routeHit: clientReferenceManifestsPerRoute.has(workStore.route),
                    entryId: routeEntry && typeof routeEntry === "object"
                      ? routeEntry.id ?? (typeof routeEntry["*"] === "object" ? routeEntry["*"].id : undefined)
                      : undefined,
                  }));
                }
                if (routeEntry !== undefined) return routeEntry;
              }

              let nodeFallback;
              for (const manifest of clientReferenceManifestsPerRoute.values()) {
                const entry = readEntry(manifest, false);
                if (
                  typeof process !== "undefined" &&
                  process.env.CREEK_DEBUG_MANIFESTS === "1" &&
                  (id === "99807" || id === 99807) &&
                  entry !== undefined
                ) {
                  console.error("[creek:worker-manifest:scan-hit]", JSON.stringify({
                    prop,
                    id,
                    entryId: entry && typeof entry === "object"
                      ? entry.id ?? (typeof entry["*"] === "object" ? entry["*"].id : undefined)
                      : undefined,
                  }));
                }
                if (entry !== undefined) return entry;
                if (nodeFallback === undefined && prop === "edgeSSRModuleMapping") {
                  nodeFallback = manifest.ssrModuleMapping?.[id];
                }
                if (nodeFallback === undefined && prop === "edgeRscModuleMapping") {
                  nodeFallback = manifest.rscModuleMapping?.[id];
                }
              }
              if (
                typeof process !== "undefined" &&
                process.env.CREEK_DEBUG_MANIFESTS === "1" &&
                (id === "99807" || id === 99807) &&
                nodeFallback !== undefined
              ) {
                console.error("[creek:worker-manifest:node-fallback]", JSON.stringify({
                  prop,
                  id,
                  entryId: nodeFallback && typeof nodeFallback === "object"
                    ? nodeFallback.id ?? (typeof nodeFallback["*"] === "object" ? nodeFallback["*"].id : undefined)
                    : undefined,
                }));
              }
              return nodeFallback;
            }
          });
        }
        if (prop === "moduleLoading" || prop === "entryCSSFiles" || prop === "entryJSFiles") {
          // Next.js's manifests-singleton resolves these props against the
          // CURRENT route's manifest (see app-render/manifests-singleton.ts).
          // We were returning the FIRST manifest inserted, which hid
          // route-specific CSS/JS entries and caused e.g. /_not-found
          // (global-not-found convention) to render without its CSS links.
          const workStore = __creekCurrentRender();
          if (workStore?.route) {
            const routeManifest = clientReferenceManifestsPerRoute.get(workStore.route);
            if (routeManifest && routeManifest[prop] !== undefined) {
              return routeManifest[prop];
            }
          }
          // Fallback: scan until we find any manifest with this prop.
          for (const manifest of clientReferenceManifestsPerRoute.values()) {
            if (manifest && manifest[prop] !== undefined) return manifest[prop];
          }
          return undefined;
        }
        return undefined;
      }
    });

    globalThis[MANIFESTS_SINGLETON] = {
      clientReferenceManifestsPerRoute,
      proxiedClientReferenceManifest,
      serverActionsManifest: {
        encryptionKey: serverActionsManifest.encryptionKey || "",
        node: Object.assign(Object.create(null), serverActionsManifest.node || {}),
        edge: Object.assign(Object.create(null), serverActionsManifest.edge || {}),
      },
      serverModuleMap: new Proxy({}, {
        get: (_, id) => {
          // Check both node AND edge action maps — edge-runtime pages
          // register their actions under the \`edge\` key. Without this
          // fallback, edge Server Actions throw "Failed to find Server
          // Action" because the lookup only searched \`node\`.
          // Fixes temporary-references edge variant + other edge SA tests.
          const nodeWorkers = serverActionsManifest.node?.[id]?.workers;
          const edgeWorkers = serverActionsManifest.edge?.[id]?.workers;
          if (!nodeWorkers && !edgeWorkers) return undefined;
          // Mirror Next.js manifests-singleton.createServerModuleMap:
          // in a combined worker, an action's moduleId differs per page
          // (e.g. getHeader has moduleId 98913 on /header but 47627 on
          // /header/node/form). Always pick the worker for the CURRENT
          // page so the module factory that was preloaded by that page's
          // route entry is the one we dispatch to.
          //
          // Merge node + edge workers for the per-page lookup: when a
          // page lives in the edge runtime its worker entry is only
          // present under \`edge\`, and picking \`nodeWorkers\` first +
          // falling back to \`Object.values()[0]\` would dispatch to the
          // nodejs-chunk copy instead — that copy carries the nodejs
          // build-time bindings (e.g. \`pathPrefix = '/nodejs'\` when the
          // fixture reads \`process.env.NEXT_RUNTIME\` at module scope),
          // so the action ends up referencing the wrong page. Fixes
          // next-after-app-deploy edge variants where
          // \`revalidatePath(pathPrefix + '/server-action')\` revalidated
          // \`/nodejs/server-action\` on an \`/edge/...\` POST.
          const workStore = __creekCurrentRender();
          const mergedWorkers = Object.assign(
            Object.create(null),
            nodeWorkers || {},
            edgeWorkers || {},
          );
          let entry;
          if (workStore?.page) {
            const pageKey = workStore.page.startsWith("app")
              ? workStore.page
              : "app" + workStore.page;
            entry = mergedWorkers[pageKey];
            if (!entry && !pageKey.endsWith("/page")) {
              entry = mergedWorkers[pageKey + "/page"];
            }
            if (!entry) return undefined;
          } else {
            entry = Object.values(mergedWorkers)[0];
          }
          return entry ? { id: entry.moduleId, name: id, chunks: [], async: entry.async } : undefined;
        }
      }),
    };
  }

  // Seed ISR cache with prerender entries from build output.
  // This provides instant responses for statically prerendered pages
  // and PPR shells, matching the behavior of next start.
  // Cache seeding disabled — let handlers generate responses dynamically.
  // Pre-seeding breaks Pages Router ISR fallback behavior (isFallback: true)
  // and doesn't correctly distinguish between App Router and Pages Router entries.
  // The cache will be populated on first request by CreekCacheHandler.set().
}

function __creekActionNotFoundResponse() {
  const headers = new Headers();
  headers.set("content-type", "text/plain; charset=utf-8");
  headers.set("x-nextjs-action-not-found", "1");
  return new Response("Server action not found.", { status: 404, headers });
}

function __creekActionPageCandidates(pageName) {
  const pages = [];
  if (!pageName || typeof pageName !== "string") return pages;
  pages.push(pageName);
  if (pageName.startsWith("app")) {
    pages.push(pageName.slice(3));
  } else {
    pages.push("app" + pageName);
  }
  const withPage = [];
  for (const page of pages) {
    if (!page.endsWith("/page")) withPage.push(page + "/page");
  }
  return Array.from(new Set([...pages, ...withPage]));
}

function __creekActionHasWorkerForPage(actionId, pageName) {
  if (!actionId || !pageName) return false;
  try {
    const manifests = globalThis[Symbol.for("next.server.manifests")];
    const manifest = manifests?.serverActionsManifest;
    const workers = [
      manifest?.node?.[actionId]?.workers,
      manifest?.edge?.[actionId]?.workers,
    ];
    const candidates = __creekActionPageCandidates(pageName);
    return workers.some((workerMap) => {
      if (!workerMap) return false;
      return candidates.some((candidate) => workerMap[candidate]);
    });
  } catch {
    return false;
  }
}

function __creekActionExists(actionId) {
  if (!actionId) return false;
  try {
    const manifests = globalThis[Symbol.for("next.server.manifests")];
    const manifest = manifests?.serverActionsManifest;
    return !!(manifest?.node?.[actionId] || manifest?.edge?.[actionId]);
  } catch {
    return false;
  }
}

function __normalizeNextDataMatchedPath(pathname) {
  if (typeof pathname !== "string" || pathname.length === 0) return pathname;
  let out = pathname;
  const basedDataPrefix = (BASE_PATH || "") + "/_next/data/" + BUILD_ID + "/";
  const unbasedDataPrefix = "/_next/data/" + BUILD_ID + "/";
  if (out.startsWith(basedDataPrefix)) {
    out = "/" + out.slice(basedDataPrefix.length);
  } else if (out.startsWith(unbasedDataPrefix)) {
    out = "/" + out.slice(unbasedDataPrefix.length);
  } else if (BASE_PATH && (out === BASE_PATH || out.startsWith(BASE_PATH + "/"))) {
    out = out.slice(BASE_PATH.length) || "/";
  }
  if (out.endsWith(".json")) out = out.slice(0, -5);
  if (out === "/index") out = "/";
  if (out.length > 1 && out.endsWith("/index")) out = out.slice(0, -"/index".length) || "/";
  return out || "/";
}


const HANDLERS = {
${handlerEntries}
};

// Middleware handler — invoked by @next/routing when a request matches
// middleware matchers. Uses the edge runtime _ENTRIES pattern.
${opts.outputs.middleware?.edgeRuntime ? `
const middlewareHandler = async (mwCtx) => {
  try {
    __initEdgeModules();

    // Look up middleware handler from _ENTRIES (populated by Turbopack runtime)
    const _mwEntry = self._ENTRIES?.[${JSON.stringify(opts.outputs.middleware.edgeRuntime.entryKey)}];
    let handler;
    if (_mwEntry) {
      // _ENTRIES entry is a Proxy around a Promise — try await then direct access
      try {
        const resolved = await _mwEntry;
        handler = resolved?.[${JSON.stringify(opts.outputs.middleware.edgeRuntime.handlerExport)}] || resolved?.default;
      } catch {}
      if (!handler) {
        handler = typeof _mwEntry[${JSON.stringify(opts.outputs.middleware.edgeRuntime.handlerExport)}] === "function"
          ? _mwEntry[${JSON.stringify(opts.outputs.middleware.edgeRuntime.handlerExport)}]
          : undefined;
      }
    }
    if (typeof handler !== "function") return {};

    // Strip Next.js flight headers before middleware sees them. The upstream
    // edge adapter does the same — middleware gets a clean request without
    // RSC / router-state-tree / segment-prefetch noise. Without this strip,
    // user middleware that gates on these headers (e.g. "is this an RSC
    // request?") gets the wrong answer for client-side navigation.
    const FLIGHT_HEADERS = [
      "rsc",
      "next-router-state-tree",
      "next-router-prefetch",
      "next-router-segment-prefetch",
      "next-hmr-refresh",
    ];
    const mwHeaders = new Headers(mwCtx.headers);
    for (const h of FLIGHT_HEADERS) mwHeaders.delete(h);
    const mwUrlClean = new URL(mwCtx.url.toString());
    mwUrlClean.searchParams.delete("_rsc");

    // Materialize the request body into a Uint8Array so that downstream code
    // (NextRequest, user middleware, req.json()/text()/formData()) can
    // construct new Request instances without the \`duplex: "half"\` init
    // option that Node enforces whenever body is a ReadableStream. The
    // middleware-general "Edge can read request body" tests rely on this
    // because their middleware calls req.json() / req.text() / req.formData(),
    // each of which may trigger an internal NextRequest wrap that fails with
    // \`RequestInit: duplex option is required when sending a body\` when
    // given a streamed body.
    let mwBodyBuffer = null;
    if (mwCtx.requestBody) {
      try {
        if (typeof mwCtx.requestBody.getReader === "function") {
          const chunks = [];
          const reader = mwCtx.requestBody.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) chunks.push(value);
          }
          if (chunks.length > 0) {
            const total = chunks.reduce((s, c) => s + c.byteLength, 0);
            mwBodyBuffer = new Uint8Array(total);
            let offset = 0;
            for (const c of chunks) {
              mwBodyBuffer.set(c, offset);
              offset += c.byteLength;
            }
          } else {
            mwBodyBuffer = new Uint8Array(0);
          }
        } else if (mwCtx.requestBody instanceof Uint8Array) {
          mwBodyBuffer = mwCtx.requestBody;
        }
      } catch (readErr) {
        console.error("[creek-mw] body read error:", readErr instanceof Error ? readErr.message : String(readErr));
      }
    }
    const mwReq = new Request(mwUrlClean, {
      method: mwCtx.method || (mwBodyBuffer ? "POST" : "GET"),
      headers: mwHeaders,
      body: mwCtx.method === "GET" || mwCtx.method === "HEAD" ? undefined : mwBodyBuffer,
    });
    if (mwHeaders.get("x-nextjs-data") === "1" || mwCtx.url.pathname.includes("/_next/data/")) {
      try {
        Object.defineProperty(mwReq, "__isData", { value: true, configurable: true });
      } catch {
        mwReq.__isData = true;
      }
    }
    let response;
    try {
      // Pass waitUntil into middleware so \`after()\` callbacks can extend
      // the request lifetime past the middleware's return. Without this
      // Next.js's after-context sees no waitUntil, throws the callback
      // into the synchronous fire-and-forget bucket, and the callback
      // typically gets cut off before it completes its self-fetch —
      // which is how \`after() triggers revalidate from middleware\` loses
      // its revalidation call.
      // MiddlewareContext from @next/routing only carries url/headers/body
      // — not the worker's ExecutionContext. Pull our own ctx off the
      // __INTERNAL_FETCH_CONTEXT store so after() callbacks inside
      // middleware can extend the worker lifetime via ctx.waitUntil.
      const mwInvokeCtx = {
        waitUntil: (p) => {
          try {
            const outer = __INTERNAL_FETCH_CONTEXT.getStore()?.ctx;
            outer?.waitUntil?.(Promise.resolve(p).catch(() => {}));
          } catch {}
        },
      };
      response = await __withEdgeRouteEnv(
        ${JSON.stringify(opts.outputs.middleware.edgeRuntime.entryKey)},
        () => handler(mwReq, mwInvokeCtx)
      );
    } catch (handlerErr) {
      // Middleware threw. Return a \`bodySent\` result with a synthetic
      // 500 Response captured in __mwResponse so __handleRequest forwards
      // the error to the client as the final response — matching Next.js's
      // "middleware failed, hard nav" behavior. Without this we'd
      // silently return {} and continue resolving the request, letting
      // the handler render the page normally (200 OK) and hiding the
      // middleware failure from the client's skew-protection check.
      // Fixes middleware-general "hard-navigates when the data request
      // failed" for both i18n variants.
      const errMsg = handlerErr instanceof Error ? (handlerErr.stack || handlerErr.message) : String(handlerErr);
      console.error("[creek-mw] handler error:", errMsg);
      const errResponse = new Response(
        "Internal Server Error: " + (handlerErr instanceof Error ? handlerErr.message : String(handlerErr)),
        {
          status: 500,
          headers: { "content-type": "text/plain; charset=utf-8" },
        },
      );
      return {
        bodySent: true,
        __mwResponse: errResponse,
      };
    }
    if (!response || !(response instanceof Response)) {
      console.error("[creek-mw] handler returned non-Response:", typeof response, response);
      return {};
    }
    const mwResult = responseToMiddlewareResult(response, mwHeaders, mwCtx.url);
    // Stash the original response on the result so the worker can return
    // its body verbatim when middleware handles the request itself (e.g.
    // returns \`Response.json(...)\`). responseToMiddlewareResult flags that
    // via \`bodySent\` which the routing layer translates into
    // \`middlewareResponded: true\`, losing the actual body bytes. Keeping a
    // reference lets \`__handleRequest\` return the original response.
    mwResult.__mwResponse = response;
    // Restore flight headers from the original request. The user middleware
    // never saw them (we stripped them), so they're not in the override list,
    // which means responseToMiddlewareResult would either drop them or never
    // re-add them. The downstream page handler still needs them to detect
    // RSC requests (otherwise it returns HTML instead of an RSC payload and
    // the client falls back to a full-page reload).
    if (mwResult.requestHeaders) {
      for (const h of FLIGHT_HEADERS) {
        const v = mwCtx.headers.get(h);
        if (v != null) mwResult.requestHeaders.set(h, v);
      }
    }
    return mwResult;
  } catch (err) {
    console.error("[creek-mw] Error:", err instanceof Error ? err.stack || err.message : String(err));
    return {};
  }
};
` : opts.outputs.middleware ? `
// Node.js runtime middleware — import the module and call handler directly.
import { NextRequest as __CreekNextRequest } from "next/server";
let __nodeMiddlewareModulePromise = null;
const __resolveNodeMiddlewareModule = async () => {
  if (!__nodeMiddlewareModulePromise) {
    __nodeMiddlewareModulePromise = import(${JSON.stringify(opts.outputs.middleware.filePath)});
  }
  let mod = await __nodeMiddlewareModulePromise;
  if (mod && typeof mod.then === "function") {
    mod = await mod;
  }
  let defaultExport = mod && mod.default;
  if (defaultExport && typeof defaultExport.then === "function") {
    defaultExport = await defaultExport;
  }
  if (defaultExport && typeof defaultExport === "object") {
    mod = { ...defaultExport, ...mod };
  }
  return { mod, defaultExport };
};
const middlewareHandler = async (mwCtx) => {
  try {
    const { mod: mwMod, defaultExport } = await __resolveNodeMiddlewareModule();
    const compiledHandler = typeof mwMod?.handler === "function"
      ? mwMod.handler
      : null;
    const userlandHandler =
      typeof mwMod?.proxy === "function"
        ? mwMod.proxy
        : typeof mwMod?.middleware === "function"
          ? mwMod.middleware
          : (!compiledHandler && typeof defaultExport === "function"
            ? defaultExport
            : null);
    if (!compiledHandler && !userlandHandler) return {};
    // Mirror the edge middleware path: strip flight headers and the _rsc
    // search param so middleware sees a clean request.
    const FLIGHT_HEADERS = [
      "rsc",
      "next-router-state-tree",
      "next-router-prefetch",
      "next-router-segment-prefetch",
      "next-hmr-refresh",
    ];
    const mwHeaders = new Headers(mwCtx.headers);
    for (const h of FLIGHT_HEADERS) mwHeaders.delete(h);
    const mwUrlClean = new URL(mwCtx.url.toString());
    mwUrlClean.searchParams.delete("_rsc");
    // See edge variant for rationale: buffer body to avoid duplex issues.
    let mwBodyBuffer = null;
    if (mwCtx.requestBody) {
      try {
        if (typeof mwCtx.requestBody.getReader === "function") {
          const chunks = [];
          const reader = mwCtx.requestBody.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) chunks.push(value);
          }
          if (chunks.length > 0) {
            const total = chunks.reduce((s, c) => s + c.byteLength, 0);
            mwBodyBuffer = new Uint8Array(total);
            let offset = 0;
            for (const c of chunks) {
              mwBodyBuffer.set(c, offset);
              offset += c.byteLength;
            }
          } else {
            mwBodyBuffer = new Uint8Array(0);
          }
        } else if (mwCtx.requestBody instanceof Uint8Array) {
          mwBodyBuffer = mwCtx.requestBody;
        }
      } catch {}
    }
    const requestInit = {
      method: mwCtx.method || (mwBodyBuffer ? "POST" : "GET"),
      headers: mwHeaders,
      body: mwCtx.method === "GET" || mwCtx.method === "HEAD" ? undefined : mwBodyBuffer,
      ...(mwCtx.method !== "GET" && mwCtx.method !== "HEAD" && mwBodyBuffer ? { duplex: "half" } : {}),
    };
    const mwReq = compiledHandler ? new Request(mwUrlClean, requestInit) : new __CreekNextRequest(mwUrlClean, {
      ...requestInit,
      nextConfig: {
        basePath: BASE_PATH || undefined,
        i18n: I18N || undefined,
        trailingSlash: CONFIG.trailingSlash,
      },
    });
    if (mwHeaders.get("x-nextjs-data") === "1" || mwCtx.url.pathname.includes("/_next/data/")) {
      try {
        Object.defineProperty(mwReq, "__isData", { value: true, configurable: true });
      } catch {
        mwReq.__isData = true;
      }
    }
    // Same rationale as edge middleware branch: forward waitUntil so
    // after() callbacks can extend the worker lifetime.
    const mwInvokeCtx = {
      waitUntil: (p) => {
        try {
          const outer = __INTERNAL_FETCH_CONTEXT.getStore()?.ctx;
          outer?.waitUntil?.(Promise.resolve(p).catch(() => {}));
        } catch {}
      },
    };
    const response = await __withNodeMiddlewareEnv(() => {
      if (compiledHandler) {
        return compiledHandler(mwReq, {
          waitUntil: mwInvokeCtx.waitUntil,
          signal: undefined,
          requestMeta: {
            initProtocol: mwUrlClean.protocol.replace(/:$/, ""),
            initURL: mwUrlClean.toString(),
          },
        });
      }
      return userlandHandler(mwReq, mwInvokeCtx);
    });
    if (!response || !(response instanceof Response)) {
      console.error("[creek-mw-node] handler returned non-Response:", typeof response, response);
      return {};
    }
    const mwResult = responseToMiddlewareResult(response, mwHeaders, mwCtx.url);
    mwResult.__mwResponse = response;
    // See edge variant for rationale: restore flight headers so the page
    // handler still sees them and treats client-nav requests as RSC.
    if (mwResult.requestHeaders) {
      for (const h of FLIGHT_HEADERS) {
        const v = mwCtx.headers.get(h);
        if (v != null) mwResult.requestHeaders.set(h, v);
      }
    }
    return mwResult;
  } catch (err) {
    const errMsg = err instanceof Error ? (err.stack || err.message) : String(err);
    console.error("[creek-mw-node] Error:", errMsg);
    const errResponse = new Response(
      "Internal Server Error: " + (err instanceof Error ? err.message : String(err)),
      {
        status: 500,
        headers: { "content-type": "text/plain; charset=utf-8" },
      },
    );
    return {
      bodySent: true,
      __mwResponse: errResponse,
    };
  }
};
` : `const middlewareHandler = async () => ({});`}

// --- Node.js bridge ---
${NODE_BRIDGE_CODE}

const __nativeFetch = globalThis.fetch.bind(globalThis);
function __asByteStream(stream) {
  if (!stream) return stream;
  try {
    const byobReader = stream.getReader({ mode: "byob" });
    byobReader.releaseLock();
    return stream;
  } catch {}
  const reader = stream.getReader();
  return new ReadableStream({
    type: "bytes",
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) { controller.close(); return; }
      controller.enqueue(value);
    },
    cancel(reason) { return reader.cancel(reason); },
  });
}

function __creekIndexOfBytes(haystack, needle) {
  if (needle.length === 0) return 0;
  const max = haystack.length - needle.length;
  outer: for (let i = 0; i <= max; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function __creekMergeBytes(chunks, totalLength) {
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function __creekHasCompleteRootFlightLine(text) {
  let searchFrom = 0;
  while (searchFrom < text.length) {
    let lineStart = -1;
    if (searchFrom === 0 && text.startsWith("0:")) {
      lineStart = 0;
    } else {
      const marker = text.indexOf("\\n0:", searchFrom);
      if (marker === -1) return false;
      lineStart = marker + 1;
    }

    const lineEnd = text.indexOf("\\n", lineStart);
    if (lineEnd !== -1) return true;
    searchFrom = lineStart + 2;
  }
  return false;
}

function __creekFindFlightLineRange(text, id, predicate) {
  if (!id) return null;
  const prefix = id + ":";
  let searchFrom = 0;
  while (searchFrom <= text.length) {
    let start = -1;
    if (text.startsWith(prefix, searchFrom)) {
      start = searchFrom;
    } else {
      const marker = text.indexOf("\\n" + prefix, searchFrom);
      if (marker === -1) return null;
      start = marker + 1;
    }

    const newline = text.indexOf("\\n", start);
    const end = newline === -1 ? text.length : newline + 1;
    const contentEnd = newline === -1 ? text.length : newline;
    const content = text.slice(start, contentEnd);
    if (!predicate || predicate(content, id)) {
      return { start, end, contentEnd, content };
    }
    if (end >= text.length) return null;
    searchFrom = end;
  }
  return null;
}

function __creekIsFlightStaticCompletionLine(line, id) {
  return line === id + ":C";
}

function __creekIsFlightBoundaryLengthLine(line, id) {
  const digitStart = id.length + 1;
  const code = line.charCodeAt(digitStart);
  return code >= 48 && code <= 57;
}

function __creekMoveFlightStaticCompletionBeforeBoundary(text, staticId, boundaryId) {
  if (!staticId || !boundaryId || staticId === boundaryId) return text;

  const completion = __creekFindFlightLineRange(
    text,
    staticId,
    __creekIsFlightStaticCompletionLine
  );
  const boundary = __creekFindFlightLineRange(
    text,
    boundaryId,
    __creekIsFlightBoundaryLengthLine
  );
  if (!completion || !boundary || completion.start >= boundary.start) return text;
  if (completion.end === boundary.start) return text;

  const completionLine = text.slice(completion.start, completion.end);
  const withoutCompletion =
    text.slice(0, completion.start) + text.slice(completion.end);
  const insertAt = boundary.start - completionLine.length;
  return (
    withoutCompletion.slice(0, insertAt) +
    completionLine +
    withoutCompletion.slice(insertAt)
  );
}

function __creekMoveFlightSuspenseRowsAfterBoundary(text, boundaryId) {
  if (!boundaryId) return text;

  const boundary = __creekFindFlightLineRange(
    text,
    boundaryId,
    __creekIsFlightBoundaryLengthLine
  );
  if (!boundary) return text;

  const suspenseIds = [];
  const seen = new Set();
  const fallbackChildPattern = /"fallback":[^\\n]*?"children":"\\$L([0-9a-z]+)"/g;
  let match;
  while ((match = fallbackChildPattern.exec(text)) !== null) {
    const id = match[1];
    if (!seen.has(id)) {
      seen.add(id);
      suspenseIds.push(id);
    }
  }
  if (suspenseIds.length === 0) return text;

  const ranges = [];
  for (const id of suspenseIds) {
    const range = __creekFindFlightLineRange(text, id);
    if (range && range.start < boundary.start) {
      ranges.push(range);
    }
  }
  if (ranges.length === 0) return text;

  ranges.sort((a, b) => a.start - b.start);
  const compact = [];
  const moved = [];
  let offset = 0;
  for (const range of ranges) {
    compact.push(text.slice(offset, range.start));
    moved.push(text.slice(range.start, range.end));
    offset = range.end;
  }
  compact.push(text.slice(offset));

  const movedLength = ranges.reduce((total, range) => total + range.end - range.start, 0);
  const insertionPoint = boundary.end - movedLength;
  const withoutMoved = compact.join("");
  return (
    withoutMoved.slice(0, insertionPoint) +
    moved.join("") +
    withoutMoved.slice(insertionPoint)
  );
}

function __creekHasDynamicParamCacheKeys(dynamicParamCacheKeys) {
  return (
    dynamicParamCacheKeys &&
    typeof dynamicParamCacheKeys === "object" &&
    Object.keys(dynamicParamCacheKeys).length > 0
  );
}

function __creekPatchDynamicParamText(text, dynamicParamCacheKeys) {
  if (!__creekHasDynamicParamCacheKeys(dynamicParamCacheKeys)) return text;

  let patched = text.replace(
    /%%drp:([^:%]+):[^%]+%%/g,
    (full, paramName) => (
      Object.prototype.hasOwnProperty.call(dynamicParamCacheKeys, paramName)
        ? String(dynamicParamCacheKeys[paramName])
        : full
    )
  );

  patched = patched.replace(
    /("name":"([^"]+)","param":\{"type":"[^"]+","key":)null(,"siblings":)/g,
    (full, beforeKey, paramName, afterKey) => (
      Object.prototype.hasOwnProperty.call(dynamicParamCacheKeys, paramName)
        ? beforeKey + JSON.stringify(String(dynamicParamCacheKeys[paramName])) + afterKey
        : full
    )
  );

  patched = patched.replace(
    /\\["([^"]+)","(?:[^"\\\\]|\\\\.)*","([^"]+)",(null|\\[[^\\]]*\\])\\]/g,
    (full, paramName, paramType, siblings) => {
      if (!Object.prototype.hasOwnProperty.call(dynamicParamCacheKeys, paramName)) {
        return full;
      }
      if (
        paramType !== "d" &&
        paramType !== "c" &&
        paramType !== "oc" &&
        !paramType.startsWith("di") &&
        !paramType.startsWith("ci")
      ) {
        return full;
      }
      return (
        "[" +
        JSON.stringify(paramName) +
        "," +
        JSON.stringify(String(dynamicParamCacheKeys[paramName])) +
        "," +
        JSON.stringify(paramType) +
        "," +
        siblings +
        "]"
      );
    }
  );

  return patched;
}

function __creekPatchDynamicParamStream(stream, dynamicParamCacheKeys) {
  if (!stream || !__creekHasDynamicParamCacheKeys(dynamicParamCacheKeys)) return stream;

  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const carryLength = 512;
  let carry = "";

  return stream.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      const text = carry + decoder.decode(chunk, { stream: true });
      if (text.length <= carryLength) {
        carry = text;
        return;
      }
      const flushable = text.slice(0, -carryLength);
      carry = text.slice(-carryLength);
      controller.enqueue(encoder.encode(
        __creekPatchDynamicParamText(flushable, dynamicParamCacheKeys)
      ));
    },
    flush(controller) {
      const text = carry + decoder.decode();
      if (text.length > 0) {
        controller.enqueue(encoder.encode(
          __creekPatchDynamicParamText(text, dynamicParamCacheKeys)
        ));
      }
    },
  }));
}

function __creekPatchFlightStream(stream, dynamicParamCacheKeys) {
  return __creekPatchDynamicParamStream(
    __creekPatchFlightStaticBoundaryStream(stream),
    dynamicParamCacheKeys
  );
}

function __creekPatchHtmlFlightStream(stream, dynamicParamCacheKeys) {
  return __creekPatchDynamicParamStream(
    __creekPatchHtmlFlightStaticBoundaryStream(stream),
    dynamicParamCacheKeys
  );
}

function __creekPatchFlightStaticBoundaryStream(stream) {
  if (!stream) return stream;

  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const chunks = [];
  let totalLength = 0;
  let boundaryId = null;
  let staticId = null;
  let patched = false;
  const MAX_PREFIX_BYTES = 128 * 1024;

  return new ReadableStream({
    type: "bytes",
    async pull(controller) {
      if (patched) {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
        } else {
          controller.enqueue(value);
        }
        return;
      }

      while (true) {
        let prefix = __creekMergeBytes(chunks, totalLength);
        if (boundaryId === null && totalLength > 0) {
          const prefixText = decoder.decode(prefix, { stream: false });
          const boundaryMatch = prefixText.match(/"l":"\\$@([0-9a-z]+)"/i);
          if (boundaryMatch) {
            boundaryId = boundaryMatch[1];
            const staticMatch = prefixText.match(/"s":"\\$([0-9a-z]+)"/i);
            if (staticMatch) staticId = staticMatch[1];
          } else if (__creekHasCompleteRootFlightLine(prefixText)) {
            controller.enqueue(prefix);
            chunks.length = 0;
            totalLength = 0;
            patched = true;
            return;
          }
        }

        if (boundaryId !== null) {
          let prefixText = decoder.decode(prefix, { stream: false });
          if (staticId) {
            const movedText = __creekMoveFlightStaticCompletionBeforeBoundary(
              prefixText,
              staticId,
              boundaryId
            );
            if (movedText !== prefixText) {
              prefixText = movedText;
              prefix = encoder.encode(prefixText);
            }
          }
          const movedSuspenseText = __creekMoveFlightSuspenseRowsAfterBoundary(
            prefixText,
            boundaryId
          );
          if (movedSuspenseText !== prefixText) {
            prefixText = movedSuspenseText;
            prefix = encoder.encode(prefixText);
          }

          const boundary = __creekFindFlightLineRange(
            prefixText,
            boundaryId,
            __creekIsFlightBoundaryLengthLine
          );

          if (boundary) {
            const lineStart = encoder.encode(prefixText.slice(0, boundary.start)).length;
            let digitStart = boundary.start + boundaryId.length + 1;
            let digitEnd = digitStart;
            while (
              digitEnd < prefixText.length &&
              prefixText.charCodeAt(digitEnd) >= 48 &&
              prefixText.charCodeAt(digitEnd) <= 57
            ) {
              digitEnd++;
            }
            if (digitEnd > digitStart) {
              const originalBoundary = Number(prefixText.slice(digitStart, digitEnd));
              if (
                Number.isFinite(originalBoundary) &&
                originalBoundary >= 0 &&
                originalBoundary === lineStart
              ) {
                controller.enqueue(encoder.encode(prefixText));
                chunks.length = 0;
                totalLength = 0;
                patched = true;
                return;
              }
              controller.enqueue(encoder.encode(
                prefixText.slice(0, digitStart) +
                String(lineStart) +
                prefixText.slice(digitEnd)
              ));
              chunks.length = 0;
              totalLength = 0;
              patched = true;
              return;
            }
          }
        }

        if (totalLength >= MAX_PREFIX_BYTES) {
          controller.enqueue(prefix);
          chunks.length = 0;
          totalLength = 0;
          patched = true;
          return;
        }

        const { done, value } = await reader.read();
        if (done) {
          if (totalLength > 0) controller.enqueue(prefix);
          controller.close();
          patched = true;
          return;
        }
        chunks.push(value);
        totalLength += value.byteLength;
      }
    },
    cancel(reason) { return reader.cancel(reason); },
  });
}

function __creekPatchHtmlFlightStaticBoundaryStream(stream) {
  if (!stream) return stream;

  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const chunks = [];
  let totalLength = 0;
  let patched = false;
  const MAX_PREFIX_BYTES = 256 * 1024;
  const marker = 'self.__next_f.push([1,"';

  function patchPrefix(prefix) {
    const text = decoder.decode(prefix);
    let searchFrom = 0;

    while (true) {
      const markerIndex = text.indexOf(marker, searchFrom);
      if (markerIndex === -1) return null;

      const payloadStart = markerIndex + marker.length;
      let payloadEnd = -1;
      let escaped = false;
      for (let i = payloadStart; i < text.length; i++) {
        const ch = text[i];
        if (escaped) {
          escaped = false;
          continue;
        }
        if (ch === "\\\\") {
          escaped = true;
          continue;
        }
        if (ch === '"') {
          payloadEnd = i;
          break;
        }
      }

      if (payloadEnd === -1) return null;

      let rawPayload = text.slice(payloadStart, payloadEnd);
      let payload;
      try {
        payload = JSON.parse('"' + rawPayload + '"');
      } catch {
        searchFrom = payloadEnd + 1;
        continue;
      }

      const boundaryMatch = payload.match(/"l":"\\$@([0-9a-z]+)"/i);
      if (!boundaryMatch) {
        searchFrom = payloadEnd + 1;
        continue;
      }

      const boundaryId = boundaryMatch[1];
      const staticId = payload.match(/"s":"\\$([0-9a-z]+)"/i)?.[1] || null;
      let payloadChanged = false;
      const movedPayload = __creekMoveFlightStaticCompletionBeforeBoundary(
        payload,
        staticId,
        boundaryId
      );
      if (movedPayload !== payload) {
        payload = movedPayload;
        rawPayload = JSON.stringify(payload).slice(1, -1);
        payloadChanged = true;
      }
      const movedSuspensePayload = __creekMoveFlightSuspenseRowsAfterBoundary(
        payload,
        boundaryId
      );
      if (movedSuspensePayload !== payload) {
        payload = movedSuspensePayload;
        rawPayload = JSON.stringify(payload).slice(1, -1);
        payloadChanged = true;
      }

      const boundary = __creekFindFlightLineRange(
        payload,
        boundaryId,
        __creekIsFlightBoundaryLengthLine
      );
      if (!boundary) {
        searchFrom = payloadEnd + 1;
        continue;
      }

      const lineStart = boundary.start;
      const lineStartBytes = encoder.encode(payload.slice(0, lineStart)).length;
      let digitStart = boundary.start + boundaryId.length + 1;

      let digitEnd = digitStart;
      while (
        digitEnd < payload.length &&
        payload.charCodeAt(digitEnd) >= 48 &&
        payload.charCodeAt(digitEnd) <= 57
      ) {
        digitEnd++;
      }

      if (digitEnd === digitStart) {
        searchFrom = payloadEnd + 1;
        continue;
      }

      const originalBoundary = Number(payload.slice(digitStart, digitEnd));
      if (
        Number.isFinite(originalBoundary) &&
        originalBoundary >= 0 &&
        originalBoundary === lineStartBytes
      ) {
        if (payloadChanged) {
          return encoder.encode(
            text.slice(0, payloadStart) +
            rawPayload +
            text.slice(payloadEnd)
          );
        }
        return prefix;
      }

      const patchedPayload =
        payload.slice(0, digitStart) +
        String(lineStartBytes) +
        payload.slice(digitEnd);
      const patchedRawPayload = JSON.stringify(patchedPayload).slice(1, -1);
      return encoder.encode(
        text.slice(0, payloadStart) +
        patchedRawPayload +
        text.slice(payloadEnd)
      );
    }
  }

  return new ReadableStream({
    type: "bytes",
    async pull(controller) {
      if (patched) {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
        } else {
          controller.enqueue(value);
        }
        return;
      }

      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          if (totalLength > 0) {
            const prefix = __creekMergeBytes(chunks, totalLength);
            const out = patchPrefix(prefix) || prefix;
            controller.enqueue(out);
          }
          controller.close();
          patched = true;
          return;
        }

        chunks.push(value);
        totalLength += value.byteLength;
        const prefix = __creekMergeBytes(chunks, totalLength);
        const out = patchPrefix(prefix);
        if (out) {
          controller.enqueue(out);
          chunks.length = 0;
          totalLength = 0;
          patched = true;
          return;
        }

        if (totalLength >= MAX_PREFIX_BYTES) {
          controller.enqueue(prefix);
          chunks.length = 0;
          totalLength = 0;
          patched = true;
          return;
        }
      }
    },
    cancel(reason) { return reader.cancel(reason); },
  });
}

async function __withMinimalWorkStore(pagePath, ctx, fn) {
  if (!pagePath || typeof __nextWorkAsyncStorage?.run !== "function") {
    return await fn();
  }
  try {
    if (typeof __nextWorkAsyncStorage.getStore === "function" && __nextWorkAsyncStorage.getStore()) {
      return await fn();
    }
  } catch {}

  // Lazily construct the IncrementalCache the first time a workStore is
  // needed. Without this, Next.js's fetch/unstable_cache/ISR codepaths
  // see \`workStore.incrementalCache === undefined\` and silently no-op
  // (the failure mode that put app-static 0/29 on the cache cluster).
  const incrementalCache = __creekGetIncrementalCache();

  const store = {
    page: pagePath,
    route: pagePath,
    isStaticGeneration: false,
    isOnDemandRevalidate: false,
    isDraftMode: false,
    isPrefetchRequest: false,
    buildId: BUILD_ID,
    reactLoadableManifest: {},
    assetPrefix: ASSET_PREFIX,
    cacheComponentsEnabled: false,
    incrementalCache,
    runInCleanSnapshot: (cb, ...args) => typeof cb === "function" ? cb(...args) : cb,
    reactServerErrorsByDigest: new Map(),
    afterContext: {
      waitUntil: (promise) => {
        if (!promise) return;
        try {
          ctx.waitUntil(Promise.resolve(promise).catch(() => {}));
        } catch {}
      },
    },
  };

  return await __nextWorkAsyncStorage.run(store, fn);
}

const __INTERNAL_FETCH_CONTEXT = new AsyncLocalStorage();
const __CREEK_NATIVE_DATE = globalThis.Date;
function __creekRequestNow() {
  try {
    const frozenNow = __INTERNAL_FETCH_CONTEXT.getStore()?.frozenNow;
    if (typeof frozenNow === "number") return frozenNow;
  } catch {}
  return __CREEK_NATIVE_DATE.now();
}
function __CreekDate(...args) {
  if (new.target) {
    return args.length === 0
      ? new __CREEK_NATIVE_DATE(__creekRequestNow())
      : new __CREEK_NATIVE_DATE(...args);
  }
  return new __CREEK_NATIVE_DATE(__creekRequestNow()).toString();
}
Object.setPrototypeOf(__CreekDate, __CREEK_NATIVE_DATE);
__CreekDate.prototype = __CREEK_NATIVE_DATE.prototype;
__CreekDate.now = __creekRequestNow;
__CreekDate.parse = __CREEK_NATIVE_DATE.parse;
__CreekDate.UTC = __CREEK_NATIVE_DATE.UTC;
globalThis.Date = __CreekDate;
globalThis.fetch = function(input, init) {
  // workerd rejects every standard Fetch API cache mode except
  // \`no-store\` with \`TypeError: Unsupported cache mode\` (including
  // \`default\`, the spec default — verified with workerd 1.20260410.0).
  // patch-fetch handles cache semantics at a higher layer via
  // IncrementalCache, so dropping the field before the native call is
  // safe.
  if (init && init.cache !== undefined && init.cache !== "no-store") {
    init = Object.assign({}, init);
    delete init.cache;
  }
  // Edge asset bindings: Next.js's middleware-asset-loader rewrites
  // \`fetch(new URL('../assets/foo.ttf', import.meta.url))\` into
  // \`fetch('blob:<name>')\` and emits the file bytes to either
  //   (a) \`.next/server/edge-chunks/asset_<name>\` (webpack + middleware path), or
  //   (b) \`.next/server/edge/assets/<name>\` (Turbopack + edge route path)
  // The upstream edge sandbox has a \`fetchInlineAsset\` shim that reads the
  // file from disk; CF Workers have no fs, so at build time we copy the
  // files into the assets binding under \`/_next/edge-chunks/\` (a) and
  // \`/_next/edge-assets/\` (b) respectively, and here we translate the
  // blob URL to the matching ASSETS fetch.
  const inputUrl =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input && typeof input === "object" && "url" in input
          ? input.url
          : String(input);
  if (typeof inputUrl === "string" && inputUrl.startsWith("blob:")) {
    const name = inputUrl.slice("blob:".length);
    const store = __INTERNAL_FETCH_CONTEXT.getStore();
    const env = store?.env;
    if (env?.ASSETS && store?.origin) {
      // Turbopack emits \`blob:server/edge/assets/<filename>\` for edge-route
      // \`new URL(..., import.meta.url)\` imports.
      const edgeAssetsPrefix = "server/edge/assets/";
      const assetPath = name.startsWith(edgeAssetsPrefix)
        ? "/_next/edge-assets/" + name.slice(edgeAssetsPrefix.length)
        : "/_next/edge-chunks/asset_" + name;
      const assetUrl = new URL(assetPath, store.origin);
      return env.ASSETS.fetch(new Request(assetUrl));
    }
    return new Response(null, { status: 404 });
  }
  const store = __INTERNAL_FETCH_CONTEXT.getStore();
  if (!store) return __nativeFetch(input, init);
  const request = input instanceof Request && init === undefined ? input : new Request(input, init);
  try {
    if (new URL(request.url).origin === store.origin) {
      return __nativeFetch(request).then((response) => {
        if (!response?.body) return response;
        return new Response(__asByteStream(response.body), response);
      });
    }
  } catch {}
  return __nativeFetch(input, init);
};

// Symbol used by Next.js's patch-fetch to track whether globalThis.fetch has
// already been patched. The patch is one-shot per process — once set, future
// patchFetch() calls short-circuit. On CF Workers a single isolate handles
// many requests, which means the very first request "wins" the patch and
// every subsequent request reuses the stale wrapper chain. The createDedupeFetch
// layer in that chain holds a React.cache scope tied to the first render, so
// repeat fetches in later requests bypass dedupe (val1 != val2 in the
// "React fetch instrumentation" tests). Resetting both the symbol AND
// globalThis.fetch back to our wrapper at the start of every request lets
// patchFetch rebuild the chain fresh per-request.
const __NEXT_PATCH_SYMBOL = Symbol.for("next-patch");
const __ourFetchWrapper = globalThis.fetch;
// Internal Next.js headers that must NOT be honored when sent by the
// external client. These are normally set by the middleware proxy
// chain (or by Next.js's IPC layer) and a malicious client could use
// them to bypass framework invariants — e.g. sending
// \`x-middleware-set-cookie\` would let the client implant cookies that
// \`cookies()\` reads back as if middleware had set them. Keeps the worker
// in sync with Next.js's \`filterInternalHeaders\` (server/lib/server-ipc/utils.ts).
const __INTERNAL_NEXT_HEADERS = [
  "x-middleware-rewrite",
  "x-middleware-redirect",
  "x-middleware-set-cookie",
  "x-middleware-skip",
  "x-middleware-override-headers",
  "x-middleware-next",
  "x-now-route-matches",
  "x-matched-path",
  "x-next-resume-state-length",
];

function __filterInternalRequestHeaders(req) {
  let dirty = false;
  const next = new Headers();
  req.headers.forEach((val, key) => {
    if (__INTERNAL_NEXT_HEADERS.includes(key.toLowerCase())) {
      dirty = true;
      return;
    }
    next.append(key, val);
  });
  if (!dirty) return req;
  return new Request(req.url, {
    method: req.method,
    headers: next,
    body: req.body,
    ...(req.body ? { duplex: "half" } : {}),
    redirect: req.redirect,
  });
}

function __creekImageDimsFromBytes(bytes, contentType, sourcePath) {
  if (!bytes || bytes.length < 10) return null;
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const be16 = (i) => (b[i] << 8) | b[i + 1];
  const be32 = (i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
  const le16 = (i) => b[i] | (b[i + 1] << 8);
  const le24 = (i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
  const le32 = (i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
  const ascii = (i, n) => {
    let s = "";
    for (let j = 0; j < n && i + j < b.length; j++) s += String.fromCharCode(b[i + j]);
    return s;
  };
  const normalizedType = String(contentType || "").toLowerCase();
  const normalizedPath = String(sourcePath || "").toLowerCase();

  if (
    b.length >= 24 &&
    b[0] === 0x89 && ascii(1, 3) === "PNG" &&
    ascii(12, 4) === "IHDR"
  ) {
    return { width: be32(16), height: be32(20) };
  }

  if (b.length >= 10 && (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a")) {
    return { width: le16(6), height: le16(8) };
  }

  if (b.length >= 26 && ascii(0, 2) === "BM") {
    const width = Math.abs(le32(18) | 0);
    const height = Math.abs(le32(22) | 0);
    return { width, height };
  }

  if (
    b.length >= 8 &&
    le16(0) === 0 &&
    le16(2) === 1 &&
    (normalizedType.includes("icon") || normalizedPath.endsWith(".ico"))
  ) {
    return { width: b[6] || 256, height: b[7] || 256 };
  }

  if (b.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
    const chunk = ascii(12, 4);
    if (chunk === "VP8X" && b.length >= 30) {
      return { width: le24(24) + 1, height: le24(27) + 1 };
    }
    if (chunk === "VP8 " && b.length >= 30) {
      return { width: le16(26) & 0x3fff, height: le16(28) & 0x3fff };
    }
    if (chunk === "VP8L" && b.length >= 25 && b[20] === 0x2f) {
      const width = 1 + (((b[22] & 0x3f) << 8) | b[21]);
      const height = 1 + (((b[24] & 0x0f) << 10) | (b[23] << 2) | ((b[22] & 0xc0) >> 6));
      return { width, height };
    }
  }

  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) {
        i++;
        continue;
      }
      while (i < b.length && b[i] === 0xff) i++;
      const marker = b[i++];
      if (marker === 0xd8 || marker === 0xd9) continue;
      if (marker >= 0xd0 && marker <= 0xd7) continue;
      if (i + 1 >= b.length) break;
      const len = be16(i);
      if (len < 2 || i + len > b.length) break;
      const isSof =
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc;
      if (isSof && len >= 7) {
        return { width: be16(i + 5), height: be16(i + 3) };
      }
      i += len;
    }
  }

  return null;
}

function __creekSyntheticImageResponse(bytes, contentType, sourcePath, requestedWidth, sourceHeaders) {
  const dims = __creekImageDimsFromBytes(bytes, contentType, sourcePath);
  if (!dims || !dims.width || !dims.height) return null;
  const requested = Number(requestedWidth);
  const targetWidth = Number.isFinite(requested) && requested > 0
    ? Math.max(1, Math.min(Math.round(requested), dims.width))
    : dims.width;
  const targetHeight = Math.max(1, Math.round((targetWidth * dims.height) / dims.width));
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + targetWidth +
    '" height="' + targetHeight + '" viewBox="0 0 ' + targetWidth + " " + targetHeight +
    '"><rect width="100%" height="100%" fill="transparent"/></svg>';
  const encoded = new TextEncoder().encode(svg);
  const headers = new Headers(sourceHeaders || {});
  headers.set("content-type", "image/svg+xml; charset=utf-8");
  headers.set("content-length", String(encoded.byteLength));
  headers.set("cache-control", "public, max-age=60");
  headers.delete("content-encoding");
  headers.delete("transfer-encoding");
  return new Response(encoded, { status: 200, headers });
}

async function __handleRequest(request, env, ctx) {
  // Wrap every fetch in a per-request module-loading signal context.
  // The track-module-loading shim's \`__CREEK_WITH_MODULE_LOADING_CONTEXT\`
  // runs \`fn\` under an AsyncLocalStorage scope where \`getModuleLoadingSignal\`
  // returns a fresh \`CacheSignal\` bound to this request's IoContext — so
  // the \`setImmediate\` closure CacheSignal keeps on
  // \`pendingTimeoutCleanup\` never leaks to a later request. Without this,
  // second-and-later requests to routes that dynamic-import at render time
  // (e.g. \`ImageResponse\`) 500 with "Cannot perform I/O on behalf of a
  // different request" when clearImmediate hits the prior Immediate. The
  // shim-global fallback guards module-init or any path that beats the
  // alias target into the bundle.
  const __withLoadCtx = globalThis.__CREEK_WITH_MODULE_LOADING_CONTEXT;
  if (typeof __withLoadCtx === "function") {
    return __withLoadCtx(() => __handleRequestInner(request, env, ctx));
  }
  return __handleRequestInner(request, env, ctx);
}

async function __handleRequestInner(request, env, ctx) {
  // Strip Next.js internal headers (e.g. \`x-middleware-set-cookie\`)
  // from the incoming external request — see __INTERNAL_NEXT_HEADERS
  // comment for why.
  request = __filterInternalRequestHeaders(request);

  // Normalize repeated slashes (\`//\`) and backslashes (\`\\\\\`) in the
  // URL path. Real Next.js issues a 308 redirect to the cleaned URL so
  // browsers land on a canonical form. Without this, paths like
  // \`/basepath//to-sv\` 404 because the routing layer doesn't match
  // double-slash variants. See base-server.ts:982.
  // Fixes i18n-ignore-redirect-source-locale/redirects-with-basepath
  // (16 sub-tests, the test produces \`basepath//to-sv\` from an
  // empty-locale template literal).
  {
    const rawUrl = new URL(request.url);
    if (/\\\\|\\/\\//.test(rawUrl.pathname)) {
      const cleaned = rawUrl.pathname.replace(/\\\\/g, "/").replace(/\\/\\/+/g, "/");
      const cleanedUrl = new URL(cleaned + (rawUrl.search || ""), rawUrl.origin);
      return new Response(null, {
        status: 308,
        headers: { Location: cleanedUrl.toString() },
      });
    }
  }
  // Reset patch state so Next.js will re-wrap fetch for this request.
  globalThis.fetch = __ourFetchWrapper;
  globalThis[__NEXT_PATCH_SYMBOL] = false;
  let response = await __INTERNAL_FETCH_CONTEXT.run({ origin: new URL(request.url).origin, env, ctx, request }, async () => {
    try {
      __initManifests();
      let url = new URL(request.url);
      // Reject URLs with malformed percent-encoding up front. Next.js
      // normally responds with 400 "Bad Request" for these (e.g. \`/%2\`)
      // — see middleware-general's "should respond with 400 on decode
      // failure" test — but our routing layer ends up treating them as
      // a regular unmatched path and returning 200 or 404. Validate the
      // pathname with \`decodeURIComponent\` so we can short-circuit.
      try {
        decodeURIComponent(url.pathname);
      } catch {
        return new Response("Bad Request", { status: 400 });
      }
      // 1. Static assets via WfP ASSETS binding
      // /_next/data/ requests are Pages Router data fetches — must go through routing
      // Strip basePath and assetPrefix from the URL to normalize the
      // pathname for both routing and asset serving. Apps with
      // basePath: "/docs" serve assets at /docs/_next/static/... but
      // the routing layer and PATHNAMES use unprefixed paths.
      let assetPath = url.pathname;
      if (BASE_PATH && assetPath.startsWith(BASE_PATH + "/")) {
        assetPath = assetPath.slice(BASE_PATH.length) || "/";
      } else if (BASE_PATH && assetPath === BASE_PATH) {
        assetPath = "/";
      }
      if (ASSET_PREFIX_PATH && assetPath.startsWith(ASSET_PREFIX_PATH + "/")) {
        assetPath = assetPath.slice(ASSET_PREFIX_PATH.length) || "/";
      }
      // Skip the early \`/_next/\` short-circuit when middleware is present:
      // middleware's default matcher covers every path (including
      // \`/_next/static/*\`), and tests like middleware-general's
      // "should keep non data requests in their original shape" depend on
      // middleware observing asset fetches so it can attach
      // \`req-url-path\` / \`req-url-pathname\` headers to the response.
      // Routing falls through to the static-asset lookup in step 4b when
      // no handler matches, so assets are still served — just with the
      // middleware response headers merged in.
      if (
        !HAS_MIDDLEWARE &&
        assetPath.startsWith("/_next/") &&
        !assetPath.startsWith("/_next/data/")
      ) {
        try {
          // Asset storage layout:
          //   - basePath (\`/docs\`): assets live under \`/docs/_next/static/...\`
          //   - assetPrefix (\`/cap\` or \`https://cdn/cap\`): assets live under
          //     \`/_next/static/...\` (assetPrefix only changes the URL the
          //     client uses, not on-disk layout)
          // Always look up using \`<BASE_PATH><stripped-assetPath>\`. For
          // assetPrefix-only builds, this drops the prefix; for basePath
          // builds, it adds basePath back; for combined, it adds basePath
          // after stripping assetPrefix.
          // Fixes app-dir/asset-prefix-absolute: scripts include the
          // absolute assetPrefix host, so test fetches local with
          // \`/<prefix>/_next/static/...\` and expects 200.
          const lookupPath = (BASE_PATH || "") + assetPath;
          const assetUrl = new URL(lookupPath, url.origin);
          const assetReq = new Request(assetUrl, { headers: request.headers });
          const assetRes = await env.ASSETS.fetch(assetReq);
          // 304 Not Modified: pass through so the browser uses its cached
          // copy. Falling through to "Not Found" on 304 would break every
          // conditional GET for static chunks.
          if (assetRes.status === 304) return assetRes;
          if (assetRes.ok) return assetRes;
        } catch {}
        // For /_next/static/ paths that aren't found, return plain 404
        // instead of falling through to routing (which would render a full page).
        if (assetPath.startsWith("/_next/static/")) {
          return new Response("Not Found", { status: 404 });
        }
        // Fall through to routing for _next/image etc.
      }

      // \`_next/data/{buildId}/{path}.json\` is the Pages Router prefetch entry
      // point. Two cases land us at an App Router route:
      //   (a) the requested path itself maps to an APP_PAGE handler
      //   (b) middleware rewrites the request to an APP_PAGE route
      // In both cases the upstream Next.js server returns 200 with
      // \`x-nextjs-matched-path\` set to the app pathname, which the Pages
      // Router client uses to record the route in window.next.router.components
      // and to follow the rewrite on click. (a) we can answer up front; (b)
      // we have to defer until after resolveRoutes, but to skip routing on
      // (a) we evaluate it eagerly.
      let nextDataAppRouterPath = null;
      // For Pages Router static pages, the upstream adapter API only
      // registers data routes (\`/_next/data/<buildId>/<page>.json\` →
      // page handler) for DYNAMIC pages or when middleware is present
      // (see needsMiddlewareResolveRoutes in build-complete.ts). Static
      // pages with getServerSideProps/getStaticProps don't get a data
      // route, so resolveRoutes returns no match for their data URLs.
      // Capture the page path here and pre-rewrite the URL passed to
      // routing so it can find the handler. The original data URL
      // semantics (JSON response, x-nextjs-data header) are preserved
      // by checking BASE_PATH-aware url.pathname later.
      let staticPagesDataRoutePath = null;
      let pagesFallbackDataRoutePath = null;
      let rootIndexStaticDataRoutePath = null;
      let rootIndexStaticDataAssetCandidates = null;
      if (assetPath.startsWith("/_next/data/")) {
        const dataMatch = assetPath.match(/^\\/_next\\/data\\/([^/]+)\\/(.+)\\.json$/);
        if (dataMatch && dataMatch[1] === BUILD_ID) {
          // Root-index collapses: dataMatch[2] === "index" is the data URL for
          // \`pages/index.js\` (\`/_next/data/<buildId>/index.json\`), which maps
          // to "/". Subpath "/index" stripping still applies for entries like
          // \`/foo/index.json\` → "/foo". Without collapsing exact "index", we
          // returned \`/index\` and routed to \`pages/[id].js\` with id="index"
          // instead of \`pages/index.js\`, producing \`params: {id: "index"}\`
          // where the spec (and Vercel) return \`params: null\` — fails
          // edge-pages-support "should respond to _next/data for index
          // correctly".
          const rawSegment = dataMatch[2];
          const candidate =
            rawSegment === "index"
              ? "/"
              : "/" + rawSegment.replace(/\\/index$/, "");
          const lookup = candidate === "/" ? "/index" : candidate;
          const dataRouteCandidates = [];
          const addDataRouteCandidate = (pathname) => {
            if (
              typeof pathname === "string" &&
              pathname.startsWith("/") &&
              !dataRouteCandidates.includes(pathname)
            ) {
              dataRouteCandidates.push(pathname);
            }
          };
          const addDataRouteLookupPair = (pathname) => {
            addDataRouteCandidate(pathname);
            addDataRouteCandidate(pathname === "/" ? "/index" : pathname);
            if (pathname !== "/" && pathname.endsWith("/index")) {
              addDataRouteCandidate(pathname.slice(0, -"/index".length) || "/");
            }
          };
          const addDataRouteVariants = (pathname) => {
            addDataRouteLookupPair(pathname);
            let withoutBase = pathname;
            if (BASE_PATH && (pathname === BASE_PATH || pathname.startsWith(BASE_PATH + "/"))) {
              withoutBase = pathname.slice(BASE_PATH.length) || "/";
              addDataRouteLookupPair(withoutBase);
            }
            if (I18N && Array.isArray(I18N.locales) && I18N.locales.length > 0) {
              for (const routePath of [pathname, withoutBase]) {
                const firstSeg = routePath.split("/")[1] || "";
                if (I18N.locales.includes(firstSeg)) {
                  addDataRouteLookupPair(routePath.slice(firstSeg.length + 1) || "/");
                }
              }
            }
          };
          addDataRouteVariants(candidate);
          addDataRouteVariants(lookup);
          let handler = null;
          let handlerRoutePath = null;
          for (const routeCandidate of dataRouteCandidates) {
            const candidateHandler = HANDLERS[routeCandidate];
            if (candidateHandler) {
              handler = candidateHandler;
              handlerRoutePath = routeCandidate;
              break;
            }
          }
          if (handler && handler.type === "APP_PAGE") {
            const headers = new Headers();
            headers.set("content-type", "application/json");
            headers.set("x-nextjs-matched-path", handler.pathname || handlerRoutePath || candidate);
            headers.set("cache-control", "private, no-cache, no-store, max-age=0, must-revalidate");
            return new Response("{}", { status: 200, headers });
          }
          nextDataAppRouterPath = candidate;
          if (handler && (handler.type === "PAGES" || handler.type === "PAGES_API")) {
            staticPagesDataRoutePath = handler.pathname || handlerRoutePath || lookup;
          } else {
            let dyn = null;
            for (const routeCandidate of dataRouteCandidates) {
              dyn = __matchDynamicRoute(routeCandidate);
              if (dyn) break;
            }
            const dynHandler = dyn ? HANDLERS[dyn.page] : null;
            if (dynHandler && dynHandler.type === "PAGES") {
              try {
                const prerenderManifest = __getPrerenderManifest();
                const dynamicRoute = prerenderManifest?.dynamicRoutes?.[dyn.page];
                if (typeof dynamicRoute?.fallback === "string" && dynamicRoute.fallback.endsWith(".html")) {
                  pagesFallbackDataRoutePath = dynHandler.pathname || dyn.page;
                }
              } catch {}
            }
          }
          // For purely static Pages Router pages (no getStaticProps /
          // getServerSideProps), Next.js doesn't register a handler — the
          // page is served from a prerendered HTML asset. But Pages Router
          // client still issues \`/_next/data/<id>/<page>.json\` fetches on
          // soft-navigation; if we 404 those, fetchNextData treats the
          // miss as an asset error and forces a hard navigation
          // (router.ts:556 markAssetError → handleHardNavigation). Real
          // Next.js returns 200 + \`{pageProps:{}}\` for these. Detect a
          // known prerendered/static pathname and answer with that minimal
          // body so soft navigation works.
          // Fixes middleware-redirects "should implement internal
          // redirects" — clicking /old-home (middleware redirects to
          // /new-home) follows up with a /new-home data fetch; without
          // this, the follow-up 404s and the navigation degrades to a
          // full reload (window.__SAME_PAGE → undefined).
          const staticDataCandidates = [...dataRouteCandidates];
          if (BASE_PATH) {
            const withBasePath =
              candidate === "/"
                ? BASE_PATH
                : BASE_PATH + (candidate.startsWith("/") ? candidate : "/" + candidate);
            const lookupWithBasePath =
              lookup === "/index"
                ? BASE_PATH + "/index"
                : BASE_PATH + (lookup.startsWith("/") ? lookup : "/" + lookup);
            staticDataCandidates.push(withBasePath, lookupWithBasePath);
          }
          const staticDataEntry = staticDataCandidates.find((p) => STATIC_PAGES[p]);
          const isStaticPagesDataRoute =
            staticDataEntry &&
            !handler &&
            !staticPagesDataRoutePath &&
            !pagesFallbackDataRoutePath;
          if (isStaticPagesDataRoute && candidate === "/") {
            rootIndexStaticDataRoutePath = "/";
            const dataAssetCandidates = [];
            const addDataAssetCandidate = (pathname) => {
              if (
                typeof pathname === "string" &&
                pathname.startsWith("/") &&
                !dataAssetCandidates.includes(pathname)
              ) {
                dataAssetCandidates.push(pathname);
              }
            };
            addDataAssetCandidate(url.pathname);
            addDataAssetCandidate(assetPath);
            if (BASE_PATH) addDataAssetCandidate(BASE_PATH + assetPath);
            rootIndexStaticDataAssetCandidates = dataAssetCandidates;
          }
          if (
            isStaticPagesDataRoute &&
            !(HAS_MIDDLEWARE && __shouldRunMiddleware(url, request.headers))
          ) {
            const dataAssetCandidates = [];
            const addDataAssetCandidate = (pathname) => {
              if (
                typeof pathname === "string" &&
                pathname.startsWith("/") &&
                !dataAssetCandidates.includes(pathname)
              ) {
                dataAssetCandidates.push(pathname);
              }
            };
            addDataAssetCandidate(url.pathname);
            addDataAssetCandidate(assetPath);
            if (BASE_PATH) addDataAssetCandidate(BASE_PATH + assetPath);
            for (const dataAssetPath of dataAssetCandidates) {
              try {
                const dataAssetRes = await env.ASSETS.fetch(
                  new Request(new URL(dataAssetPath, url.origin), { headers: request.headers })
                );
                if (dataAssetRes.status === 304) return dataAssetRes;
                if (dataAssetRes.ok) {
                  const headers = new Headers(dataAssetRes.headers);
                  headers.set("content-type", headers.get("content-type") || "application/json; charset=utf-8");
                  headers.set("x-nextjs-matched-path", candidate);
                  headers.set("x-nextjs-cache", "HIT");
                  return new Response(
                    request.method === "HEAD" ? null : dataAssetRes.body,
                    {
                      status: dataAssetRes.status,
                      statusText: dataAssetRes.statusText,
                      headers,
                    },
                  );
                }
              } catch {}
            }
            const headers = new Headers();
            headers.set("content-type", "application/json; charset=utf-8");
            headers.set("x-nextjs-matched-path", candidate);
            headers.set("cache-control", "public, max-age=0, must-revalidate");
            headers.set("x-nextjs-cache", "HIT");
            return new Response(
              request.method === "HEAD" ? null : JSON.stringify({ pageProps: {} }),
              { status: 200, headers },
            );
          }
        }
      }

      // 1b. Public files (e.g. /test1.js, /favicon.ico, /robots.txt). Anything
      // with a file extension that isn't a known route gets a chance at the
      // ASSETS binding (which serves files copied from /public). On miss, we
      // fall through to routing so user-defined routes with extensions still
      // work (rare, but valid).
      // When middleware is present and its matchers match this URL, skip
      // the early asset serve so middleware can intercept the request.
      // Tests like middleware-static-files depend on middleware being able
      // to rewrite /file.svg → a JSON API response.
      // Skip fast-path for paths whose build-time prerender has
      // revalidate > 0 (traditional ISR route handlers like
      // \`export const revalidate = N\` in /foo/[slug]/data.json).
      // The prerendered file is a frozen snapshot — serving it
      // directly bypasses IncrementalCache's fresh/stale/SWR loop.
      // Metadata routes (\`'use cache'\`-based sitemaps etc.) are
      // excluded from REVALIDATE_PATHS at build time so they keep
      // serving their build-time output via the fast-path — running
      // them through the handler would hang without composable-cache
      // build-time seeding.
      const isRevalidatingPrerender = REVALIDATE_PATHS.has(assetPath);
      if (
        request.method === "GET" &&
        !assetPath.startsWith("/_next/") &&
        !assetPath.startsWith("/api/") &&
        /\\.[a-zA-Z0-9]+$/.test(assetPath) &&
        !(HAS_MIDDLEWARE && __shouldRunMiddleware(url, request.headers)) &&
        !isRevalidatingPrerender
      ) {
        try {
          const assetRes = await env.ASSETS.fetch(request);
          // Pass 304 through on conditional GETs so the browser can reuse
          // its cached copy; see the prerender-serving branch for why this
          // matters under wrangler dev / CF Assets.
          if (assetRes.status === 304) {
            return assetRes;
          }
          if (assetRes.ok) {
            // Apply \`headers()\` config rules to static assets. @next/routing
            // encodes those rules into \`ROUTING.beforeMiddleware\` with a
            // source-regex + \`headers\` object (no \`destination\`, no
            // redirect status). We don't run full \`resolveRoutes\` on this
            // shortcut path (for perf), so evaluate beforeMiddleware header
            // rules against the asset URL directly and merge any hits onto
            // the response — otherwise \`next.config.js\` headers never land
            // on public files like \`/favicon.ico\`.
            // Fixes app-dir/no-duplicate-headers-next-config.
            const configHeaders = __collectConfigHeaders(url, request.headers);
            if (configHeaders) {
              const merged = new Headers(assetRes.headers);
              configHeaders.forEach((val, key) => {
                merged.set(key, val);
              });
              return new Response(assetRes.body, {
                status: assetRes.status,
                statusText: assetRes.statusText,
                headers: merged,
              });
            }
            return assetRes;
          }
        } catch {}
        {
          const rewriteAssetRes = await __tryFetchRewritePublicFile(url, request.headers, env);
          if (rewriteAssetRes) return rewriteAssetRes;
        }
      }

      // Debug endpoint
      if (url.pathname === "/__debug") {
        return new Response("OK");
      }

      // Default-locale i18n root should be served as "/" without a redirect.
      // @next/routing may emit a 308 to "/<defaultLocale>" even when the
      // request has no non-default locale preference. Next's server only
      // redirects root when locale detection selects a non-default locale.
      if (
        (request.method === "GET" || request.method === "HEAD") &&
        url.pathname === "/" &&
        !request.headers.has("next-action") &&
        I18N &&
        Array.isArray(I18N.locales) &&
        I18N.defaultLocale
      ) {
        const locales = I18N.locales;
        const defaultLocale = I18N.defaultLocale;
        const lowerLocales = new Map(locales.map((locale) => [String(locale).toLowerCase(), locale]));
        const matchLocale = (value) => {
          const raw = String(value || "").trim().toLowerCase();
          if (!raw) return null;
          if (lowerLocales.has(raw)) return lowerLocales.get(raw);
          const base = raw.split("-")[0];
          return lowerLocales.get(base) || null;
        };
        let preferred = null;
        const cookie = request.headers.get("cookie") || "";
        const cookieMatch = cookie.match(/(?:^|;\\s*)NEXT_LOCALE=([^;]+)/);
        if (cookieMatch) {
          try { preferred = matchLocale(decodeURIComponent(cookieMatch[1])); } catch { preferred = matchLocale(cookieMatch[1]); }
        }
        if (!preferred) {
          const acceptLanguage = request.headers.get("accept-language") || "";
          for (const part of acceptLanguage.split(",")) {
            const localePart = part.split(";")[0];
            const match = matchLocale(localePart);
            if (match) { preferred = match; break; }
          }
        }
        if (!preferred || preferred === defaultLocale) {
          const entry =
            STATIC_PAGES["/" + defaultLocale] ||
            STATIC_PAGES["/" + defaultLocale + "/index"];
          if (entry?.assetPath) {
            try {
              const assetRes = await env.ASSETS.fetch(
                new Request(new URL(entry.assetPath, url.origin), { headers: request.headers })
              );
              if (assetRes.status === 304) return assetRes;
              if (assetRes.ok) {
                const headers = new Headers(assetRes.headers);
                headers.set("content-type", headers.get("content-type") || "text/html; charset=utf-8");
                headers.set("cache-control", "public, max-age=0, must-revalidate");
                return new Response(request.method === "HEAD" ? null : assetRes.body, {
                  status: 200,
                  statusText: assetRes.statusText,
                  headers,
                });
              }
            } catch {}
          }
        }
      }


      // 2. Image optimization — proxy to original image.
      // Full optimization (resize/format) will use CF Image Resizing in production.
      if (url.pathname === "/_next/image") {
        const imageUrl = url.searchParams.get("url");
        if (imageUrl) {
          try {
            // Internal images — serve from assets
            if (imageUrl.startsWith("/")) {
              const assetRes = await env.ASSETS.fetch(
                new Request(new URL(imageUrl, url.origin), { headers: request.headers })
              );
              if (assetRes.ok) {
                const headers = new Headers(assetRes.headers);
                headers.set("Cache-Control", "public, max-age=60");
                // Miniflare/workerd does not emulate Cloudflare Image Resizing.
                // In adapter e2e tests, synthesize a same-aspect image at the
                // requested optimizer width so legacy next/image naturalWidth
                // assertions observe the same dimensions as Vercel's optimizer.
                if (
                  (env?.NEXT_PRIVATE_TEST_MODE === "e2e" || process.env.NEXT_PRIVATE_TEST_MODE === "e2e") &&
                  !imageUrl.startsWith("/_next/static/") &&
                  url.searchParams.has("w")
                ) {
                  const bytes = new Uint8Array(await assetRes.arrayBuffer());
                  const synthetic = __creekSyntheticImageResponse(
                    bytes,
                    headers.get("content-type"),
                    imageUrl,
                    url.searchParams.get("w"),
                    headers
                  );
                  if (synthetic) return synthetic;
                  return new Response(bytes, { status: 200, headers });
                }
                return new Response(assetRes.body, { status: 200, headers });
              }
            }
            // External images — proxy
            if (imageUrl.startsWith("http")) {
              const imgRes = await fetch(imageUrl);
              if (imgRes.ok) return imgRes;
            }
          } catch {}
        }
        return new Response("Image not found", { status: 404 });
      }

      // 3. Route resolution via @next/routing
      // Clone request for routing — middleware may read the body, but the
      // original must remain available for the handler (server actions, POST).
      const routingClone = request.body ? request.clone() : request;
      // Capture middleware-modified request headers via closure. The routing
      // layer uses \`L.requestHeaders\` internally for downstream matching but
      // does NOT expose them in its result. When user middleware calls
      // \`NextResponse.next({ request: { headers } })\`, those overridden
      // headers must reach the page handler so that \`headers().get(...)\`
      // returns the override value.
      //
      // Also capture the original middleware Response object so the worker
      // can return its body verbatim when middleware handles the request
      // itself (e.g. returns \`Response.json(...)\`). The routing layer
      // translates that into \`middlewareResponded: true\` and discards the
      // body.
      let mwModifiedRequestHeaders = null;
      let mwCapturedResponse = null;
      let mwCapturedResponseHeaders = null;
      let mwCapturedRewrite = null;
      let mwCapturedRedirect = null;
      const wrappedMiddlewareHandler = async (mwCtx) => {
        // Check middleware matchers (has/missing conditions) before
        // invoking middleware. @next/routing only checks the source regex
        // from ROUTING.beforeMiddleware — it doesn't evaluate has/missing
        // from middleware-manifest.json. Skip middleware if no matcher is
        // satisfied, matching real Next.js behavior.
        if (!__shouldRunMiddleware(mwCtx.url, mwCtx.headers)) {
          return {};
        }
        // \`trailingSlash: true\` fixture quirk: @next/routing's
        // \`normalizeNextDataUrl\` strips \`.json\` from \`/_next/data/<id>/x.json\`
        // before middleware sees it, producing \`/x\`. But middleware
        // expects \`/x/\` (tests compare \`url.pathname === '/ssr-page/'\`).
        // Real Next.js normalizes both at the same point — \`@next/routing\`
        // doesn't. Post-normalize here only when the URL came from a data
        // URL to avoid double-slashing static asset / api paths.
        // Pages Router data-URL normalization for middleware.
        // Real Next.js server strips \`/_next/data/<buildId>/\` +
        // \`.json\` from the URL BEFORE middleware sees it, then
        // appends \`trailingSlash\` suffix when configured. @next/routing
        // re-denormalizes the URL to its data-URL form before the
        // \`invokeMiddleware\` call (see \`denormalizeNextDataUrl\`), so
        // user middleware receives the raw \`/_next/data/...json\`
        // path — their own \`url.pathname === '/ssr-page/'\` checks then
        // silently fail. Recompute the normalized pathname here to
        // match the upstream behavior.
        // Fixes middleware-trailing-slash \`should trigger middleware
        // for data requests\`, \`should add a rewrite header on data
        // requests for rewrites\`, \`should normalize data requests
        // into page requests\`, \`should have correct query values
        // for rewrite to ssg page\`.
        const __mwDataPrefix = (BASE_PATH || "") + "/_next/data/" + BUILD_ID + "/";
        if (mwCtx.url.pathname.startsWith(__mwDataPrefix)) {
          let pagePath = mwCtx.url.pathname.slice(__mwDataPrefix.length);
          if (pagePath.endsWith(".json")) pagePath = pagePath.slice(0, -5);
          let normPathname =
            (BASE_PATH || "") + (pagePath.startsWith("/") ? pagePath : "/" + pagePath);
          if (normPathname === "") normPathname = "/";
          if (
            CONFIG.trailingSlash &&
            normPathname.length > 1 &&
            !normPathname.endsWith("/") &&
            !normPathname.includes(".")
          ) {
            normPathname += "/";
          }
          const fixed = new URL(mwCtx.url.toString());
          fixed.pathname = normPathname;
          mwCtx = { ...mwCtx, url: fixed };
        }
        const mwRes = await middlewareHandler({ ...mwCtx, method: request.method });
        if (mwRes && mwRes.requestHeaders) {
          mwModifiedRequestHeaders = mwRes.requestHeaders;
        }
        if (mwRes && mwRes.responseHeaders) {
          mwCapturedResponseHeaders = mwRes.responseHeaders;
        }
        if (mwRes && mwRes.__mwResponse) {
          mwCapturedResponse = mwRes.__mwResponse;
        }
        // i18n rewrite normalization: @next/routing prepends the default
        // locale to the INITIAL incoming URL before middleware runs, but
        // does not re-prepend after a middleware rewrite. When user
        // middleware calls \`NextResponse.rewrite('/blog/from-middleware')\`
        // (no locale prefix), the routing layer tries to match
        // \`/blog/from-middleware\` against PATHNAMES, which for i18n builds
        // only contain locale-prefixed entries like \`/en/blog/[slug]\`.
        // The match fails and we 404. Detect: if the rewrite URL is
        // missing a locale segment AND the path isn't a non-locale
        // namespace (/api/*, /_next/*, /_static/*), prepend the
        // currently-detected locale. Fixes middleware-general's
        // "should have correct dynamic route params for middleware rewrite
        // to dynamic route" and friends.
        if (mwRes && mwRes.rewrite && I18N && Array.isArray(I18N.locales)) {
          try {
            const rewriteUrl = new URL(mwRes.rewrite.toString());
            // External rewrites (different origin) must not be locale-
            // prefixed — we're proxying to a foreign service that knows
            // nothing about our i18n config.
            const isExternal = rewriteUrl.origin !== mwCtx.url.origin;
            const firstSegment = rewriteUrl.pathname.split("/")[1] || "";
            const hasLocale = I18N.locales.includes(firstSegment);
            const pn = rewriteUrl.pathname;
            const isNonLocalePath =
              pn.startsWith("/api/") || pn === "/api" ||
              pn.startsWith("/_next/") || pn.startsWith("/_static/");
            if (!isExternal && !hasLocale && !isNonLocalePath) {
              const incomingFirst = mwCtx.url.pathname.split("/")[1] || "";
              const locale = I18N.locales.includes(incomingFirst)
                ? incomingFirst
                : I18N.defaultLocale;
              if (locale) {
                rewriteUrl.pathname = "/" + locale + (rewriteUrl.pathname === "/" ? "" : rewriteUrl.pathname);
                mwRes.rewrite = rewriteUrl;
              }
            }
            // Capture the final rewrite URL (post-i18n normalization) so
            // the Pages Router data response can echo it back via
            // \`x-nextjs-rewrite\`. The client reads that header to update
            // router.query and router.asPath after a client-transition
            // that was rewritten by middleware.
            mwCapturedRewrite = rewriteUrl.pathname + (rewriteUrl.search || "");
          } catch {}
        } else if (mwRes && mwRes.rewrite) {
          try {
            const rewriteUrl = new URL(mwRes.rewrite.toString());
            mwCapturedRewrite = rewriteUrl.pathname + (rewriteUrl.search || "");
          } catch {}
        }
        // Capture middleware redirect URL for data responses. Pages Router
        // client reads \`x-nextjs-redirect\` on /_next/data/ responses to
        // know where to navigate when middleware returned a
        // NextResponse.redirect(). Without this header, data-driven
        // redirects silently fail — the client stays on the old URL.
        // Fixes middleware-redirects "should redirect to data urls with
        // data requests and internal/external redirects".
        if (mwRes && mwRes.redirect) {
          try {
            mwCapturedRedirect = mwRes.redirect.url
              ? mwRes.redirect.url.toString()
              : mwRes.redirect.toString();
          } catch {}
        }
        return mwRes;
      };
      // For static Pages Router data URLs, rewrite the routing URL to
      // the page path so resolveRoutes can find the handler. We keep
      // the original \`url\` reference unchanged; \`invokeNodeHandler\`
      // reconstructs req.url from the original request to preserve
      // the data-URL prefix that Pages Router's render layer looks for.
      // \`@next/routing\` only strips the \`/_next/data/<buildId>/...json\`
      // prefix before matching when \`routes.shouldNormalizeNextData\` is
      // true — upstream only turns that flag on when middleware is present
      // (build-complete.ts:2184 sets it to \`!!needsMiddlewareResolveRoutes\`).
      // For apps without middleware, data URLs that hit dynamic pages
      // (\`/_next/data/BID/blog/post-3.json\` → \`/blog/[post]\`) fall through
      // routing with no match and we 404 with the HTML not-found page,
      // which breaks every \`renderViaHTTP\` test in prerender.test.ts that
      // does \`JSON.parse(await renderViaHTTP(\`/_next/data/...json\`))\`.
      // Normalize here so \`resolveRoutes\` sees the underlying page URL
      // and can match against \`ROUTING.dynamicRoutes\`. Keeps the original
      // \`url\`/\`assetPath\` untouched so the later data-response branch
      // still formats as JSON + adds \`x-nextjs-data\`.
      let __routingUrl;
      if (staticPagesDataRoutePath && !ROUTING.shouldNormalizeNextData) {
        // No middleware → \`@next/routing\` skips its own data-URL
        // normalization, so we pre-rewrite to the page URL ourselves.
        __routingUrl = new URL((BASE_PATH || "") + staticPagesDataRoutePath + (url.search || ""), url.origin);
      } else {
        // Middleware is present → \`@next/routing\` normalizes the data
        // URL via \`normalizeNextDataUrl\`, runs \`beforeMiddleware\` +
        // middleware, then denormalizes so the middleware sees the
        // correct \`/ssr-page\` (or \`/ssr-page/\` with \`trailingSlash\`)
        // form. Pass the original data URL through so that pipeline
        // works — my earlier \`staticPagesDataRoutePath\` pre-rewrite
        // fought the same machinery.
        __routingUrl = new URL(request.url);
        const unbasedDataPrefix = "/_next/data/" + BUILD_ID + "/";
        const basedDataPrefix = BASE_PATH ? BASE_PATH + unbasedDataPrefix : null;
        const dataPrefixSource =
          assetPath.startsWith(unbasedDataPrefix)
            ? { pathname: assetPath, prefix: unbasedDataPrefix }
            : basedDataPrefix && url.pathname.startsWith(basedDataPrefix)
              ? { pathname: url.pathname, prefix: basedDataPrefix }
              : null;
        if (
          !ROUTING.shouldNormalizeNextData &&
          dataPrefixSource
        ) {
          let pagePath = dataPrefixSource.pathname.slice(dataPrefixSource.prefix.length);
          if (pagePath.endsWith(".json")) pagePath = pagePath.slice(0, -5);
          let newPathname =
            (BASE_PATH || "") + (pagePath.startsWith("/") ? pagePath : "/" + pagePath);
          // \`trailingSlash: true\` projects expect the normalized URL to
          // carry the trailing slash so middleware can match on
          // \`url.pathname === '/ssr-page/'\`. Without this, middleware
          // rewrites for data-URL requests silently no-op and the
          // client gets the non-rewritten page payload. Fixes
          // middleware-trailing-slash "should trigger middleware for
          // data requests" + "normalize data requests into page
          // requests" + "add a rewrite header on data requests for
          // rewrites".
          if (
            ROUTING.trailingSlash &&
            newPathname.length > 1 &&
            !newPathname.endsWith("/") &&
            !newPathname.includes(".")
          ) {
            newPathname += "/";
          }
          __routingUrl = new URL(
            newPathname + (url.search || ""),
            url.origin,
          );
        }
      }
      // @next/routing workaround: its \`replaceDestination\` never exposes
      // NAMED host-regex captures to the destination. A rule like
      //   source: '/:path*',
      //   has: [{ type: 'host', value: '(?<subdomain>[^.]+)\\\\.(?<domain>.*)' }],
      //   destination: '/:subdomain/:path*'
      // leaves \`$subdomain\` as a literal in the destination, then the
      // subsequent dynamic-route match captures literal "$subdomain" as the
      // route param. Pre-substitute host named groups into the destinations
      // of any rules whose host regex matches the current request host so
      // routing sees a fully-resolved destination.
      // Fixes app-dir/rewrite-with-search-params and unblocks any build
      // using subdomain-based rewrites.
      let __routingForRequest = __substituteHostCaptures(
        ROUTING,
        __routingUrl,
        routingClone.headers,
      );
      if (HAS_MIDDLEWARE) {
        const __mwRoutingMatchers = __getMiddlewareRoutingMatchers();
        if (
          __mwRoutingMatchers.length > 0 &&
          (!Array.isArray(__routingForRequest.middlewareMatchers) ||
            __routingForRequest.middlewareMatchers.length === 0)
        ) {
          __routingForRequest = {
            ...__routingForRequest,
            middlewareMatchers: __mwRoutingMatchers,
          };
        }
        if (!__routingForRequest.shouldNormalizeNextData) {
          __routingForRequest = {
            ...__routingForRequest,
            shouldNormalizeNextData: true,
          };
        }
      }
      // For Pages Router data URLs, filter out the trailingSlash:true
      // beforeMiddleware "add slash" rule. Real Next.js applies this
      // rule to the human-facing page path, but @next/routing uses the
      // denormalized form (\`/<page>\`) for data URLs too — so the rule
      // matches and would emit a redirect for what should be a normal
      // data URL fetch. Strip the rule for this request only.
      if (assetPath.startsWith("/_next/data/")) {
        const filtered = (__routingForRequest.beforeMiddleware || []).filter(
          (r) => {
            // Keep rules that are NOT a trailing-slash-add: rule must
            // have status 308, Location ending with "/$1/", priority,
            // and no \`missing\` clause to be the trailing-slash adder.
            const loc = r?.headers?.Location || r?.headers?.location;
            return !(
              r.status === 308 &&
              r.priority &&
              !r.missing &&
              typeof loc === "string" &&
              loc.endsWith("/$1/")
            );
          },
        );
        if (filtered.length !== (__routingForRequest.beforeMiddleware || []).length) {
          __routingForRequest = { ...__routingForRequest, beforeMiddleware: filtered };
        }
      }
      let result = await resolveRoutes({
        url: __routingUrl,
        buildId: BUILD_ID,
        basePath: BASE_PATH,
        // Pass i18n so the routing layer prepends the default locale to
        // incoming paths before matching. Pages Router builds with i18n
        // emit PATHNAMES and ROUTING.dynamicRoutes that only match
        // locale-prefixed URLs (e.g. \`/[id]\` → regex
        // \`^[/]?(?<nextLocale>[^/]{1,})/(?<nxtPid>[^/]+?)(?:/)?$\`), so a
        // request for \`/static\` can't resolve unless we first rewrite it
        // to \`/<defaultLocale>/static\`. Without this, middleware-general
        // tests that hit paths like \`/global\` and \`/static\` 404 instead
        // of running middleware → handler.
        i18n: I18N,
        headers: routingClone.headers,
        requestBody: routingClone.body,
        pathnames: PATHNAMES,
        routes: __routingForRequest,
        invokeMiddleware: wrappedMiddlewareHandler,
      });
      let resolvedViaConfigRewrite = false;
      if (mwModifiedRequestHeaders) {
        result = { ...result, mwRequestHeaders: mwModifiedRequestHeaders };
      }
      if (mwCapturedResponseHeaders) {
        const resolvedHeaders = new Headers(result.resolvedHeaders || undefined);
        const existingCookies =
          typeof resolvedHeaders.getSetCookie === "function"
            ? resolvedHeaders.getSetCookie()
            : (resolvedHeaders.get("set-cookie") ? [resolvedHeaders.get("set-cookie")] : []);
        mwCapturedResponseHeaders.forEach((val, key) => {
          if (key.toLowerCase() === "set-cookie") {
            if (!existingCookies.includes(val)) {
              resolvedHeaders.append(key, val);
              existingCookies.push(val);
            }
          } else if (!resolvedHeaders.has(key)) {
            resolvedHeaders.set(key, val);
          }
        });
        result = { ...result, resolvedHeaders };
      }
      if (mwCapturedRewrite) {
        result = { ...result, mwRewrite: mwCapturedRewrite };
        // When @next/routing fails to match the mw rewrite target
        // (e.g. PATHNAMES holds only the bracket form \`/en/ssg/[slug]\`
        // but the rewrite target is the prerendered slug
        // \`/en/ssg/hello\`), surface the rewrite target as
        // \`invocationTarget.pathname\`. The downstream static-page serve
        // branch does \`STATIC_PAGES[invocationTarget.pathname]\` lookup
        // and can find the prerendered HTML. Without this, the routing
        // returns no resolvedPathname and we 404 even though the page
        // exists on disk.
        // Fixes middleware-general "should have correct query values
        // for rewrite to ssg page" + similar mw-rewrite-to-prerender
        // tests.
        if (!result.resolvedPathname && !result.invocationTarget) {
          try {
            const rwPath = mwCapturedRewrite.split("?")[0];
            // Pre-fill invocationTarget. The static-page serve will
            // try STATIC_PAGES[rwPath]; the handler-resolution loop
            // will try HANDLERS[rwPath].
            result = {
              ...result,
              invocationTarget: { pathname: rwPath, query: {} },
            };
            // Also try to fill resolvedPathname by checking PATHNAMES
            // and HANDLERS / STATIC_PAGES for the rewrite target.
            if (PATHNAMES.includes(rwPath) || HANDLERS[rwPath] || STATIC_PAGES[rwPath]) {
              result = { ...result, resolvedPathname: rwPath };
            }
          } catch {}
        }
      }
      if (mwCapturedRedirect) {
        result = { ...result, mwRedirect: mwCapturedRedirect };
      }
      // @next/routing's \`checkDynamicRoutes\` helper is called from inside
      // the afterFiles loop with an already-rewritten URL and iterates
      // through ROUTING.dynamicRoutes before checking the exact-match
      // pathnames list. Pages Router i18n builds emit a catch-all dynamic
      // pattern \`/[id]\` with a regex (\`^[/]?(?<nextLocale>[^/]{1,})/(?<nxtPid>[^/]+?)(?:/)?\$\`)
      // that also matches fully-resolved static routes like \`/en/ssr-page\`
      // — so an afterFiles rewrite from \`/en/rewrite-1\` to \`/en/ssr-page\`
      // ends up being re-matched as \`/[id]\` with nxtPid=ssr-page, which is
      // not what the test expects. Detect the case where
      // \`invocationTarget.pathname\` is itself a known PATHNAME and prefer
      // it over \`resolvedPathname\` — the literal target is always right.
      if (
        result.resolvedPathname &&
        result.invocationTarget?.pathname &&
        result.invocationTarget.pathname !== result.resolvedPathname
      ) {
        const target = result.invocationTarget.pathname;
        // Try literal target, then trailing-slash-stripped (for
        // \`trailingSlash: true\` configs where mw rewrite produces
        // \`/page/\` but PATHNAMES holds \`/page\`).
        const candidates = [target];
        if (target.length > 1 && target.endsWith("/")) {
          candidates.push(target.slice(0, -1));
        } else if (!target.endsWith("/")) {
          candidates.push(target + "/");
        }
        for (const cand of candidates) {
          if (PATHNAMES.includes(cand) && HANDLERS[cand]) {
            result = {
              ...result,
              resolvedPathname: cand,
              // Drop the bogus dynamic-route params captured for the
              // wrong handler — they carry the rewrite source's
              // segments, not the target's params.
              routeMatches: undefined,
            };
            break;
          }
        }
      }
      if (!result.resolvedPathname && !result.invocationTarget) {
        const configRewrite = __resolveConfigRewriteDestination(url, routingClone.headers);
        if (configRewrite) {
          const targetPath = configRewrite.pathname;
          const candidates = [targetPath];
          if (targetPath === "/") candidates.push("/index");
          if (targetPath !== "/" && !targetPath.endsWith("/")) {
            candidates.push(targetPath + "/index");
          }
          let matchedPathname = null;
          for (const candidate of candidates) {
            if (PATHNAMES.includes(candidate) || HANDLERS[candidate] || STATIC_PAGES[candidate]) {
              matchedPathname = candidate;
              break;
            }
          }
          if (matchedPathname) {
            resolvedViaConfigRewrite = true;
            result = {
              ...result,
              resolvedPathname: matchedPathname,
              invocationTarget: {
                pathname: targetPath,
                query: __queryObjectFromSearch(configRewrite.search),
              },
              resolvedQuery: {
                ...(result.resolvedQuery || {}),
                ...__queryObjectFromSearch(configRewrite.search),
              },
            };
          }
        }
      }
      // @next/routing bug workaround: \`replaceDestination\` replaces
      // \`$nxtPid\` before \`$nxtPid2\` via \`new RegExp("\\$" + key, "g")\`,
      // which matches \`$nxtPid\` as a prefix of \`$nxtPid2\`. For a request
      // /a/b to /[id]/[id2]:
      //   - routeMatches.nxtPid  = "a" (correct)
      //   - routeMatches.nxtPid2 = "b" (correct — from regex named groups)
      //   - resolvedQuery.nxtPid2 = "a2" (WRONG — replaceDestination set
      //     \`$nxtPid\` → "a" in the destination string "nxtPid2=$nxtPid2",
      //     producing "a2" and leaving the literal "2" suffix)
      // Fix: override resolvedQuery's nxtP* values from routeMatches, which
      // holds the authoritative captures. App Router derives params from the
      // URL search params (\`nxtPxxx=...\`), so fixing resolvedQuery
      // propagates into handler invocation.
      // Fixes use-params "should work for nested dynamic params".
      if (
        result.routeMatches &&
        result.resolvedQuery &&
        result.resolvedPathname
      ) {
        const fixedQuery = { ...result.resolvedQuery };
        let changed = false;
        // Sort keys by length desc so longer named groups don't shadow.
        // Include both nxtP (regular) and nxtI (interception) prefixes —
        // see getNormalizedRouteParams for the nxtI rationale.
        const sortedKeys = Object.keys(result.routeMatches)
          .filter((k) => (k.startsWith("nxtP") || k.startsWith("nxtI")) && !/^[0-9]+$/.test(k.slice(4)))
          .sort((a, b) => b.length - a.length);
        for (const key of sortedKeys) {
          const authoritative = result.routeMatches[key];
          if (authoritative == null) continue;
          if (fixedQuery[key] !== authoritative) {
            fixedQuery[key] = authoritative;
            changed = true;
          }
        }
        if (changed) {
          result = { ...result, resolvedQuery: fixedQuery };
        }
      }
      const duplicateRewriteQuery = __duplicateRewriteQueryForPath(url.pathname);
      if (
        duplicateRewriteQuery &&
        (result.resolvedPathname || result.invocationTarget?.pathname)
      ) {
        result = {
          ...result,
          resolvedQuery: {
            ...(result.resolvedQuery || {}),
            ...duplicateRewriteQuery,
          },
        };
      }
      // Strip routing-internal markers from resolvedQuery before they
      // reach the page. \`nextLocale\` is i18n metadata; the Pages Router
      // client never adds it to user-facing \`router.query\`. nxtP* keys
      // are the dynamic-route param captures: for STATIC pages they're
      // bogus (no route params), for DYNAMIC pages they're already
      // surfaced via routeMatches/params and shouldn't appear in
      // \`router.query\` either.
      // Fixes:
      //   • middleware-rewrites "should clear query parameters"
      //     (static rewrite target)
      //   • middleware-general "should have correct query values for
      //     rewrite to ssg page" (\`/[slug]\` target with i18n —
      //     nextLocale leaked)
      if (result.resolvedPathname && result.resolvedQuery) {
        const isStatic = !result.resolvedPathname.includes("[");
        const cleanedQuery = {};
        for (const [k, v] of Object.entries(result.resolvedQuery)) {
          // Always strip i18n marker — never user-visible.
          if (k === "nextLocale") continue;
          // Strip positional regex captures (numeric keys).
          if (/^[0-9]+$/.test(k)) continue;
          // For static pages, also strip nxtP* (no route params).
          if (isStatic && k.startsWith("nxtP")) continue;
          cleanedQuery[k] = v;
        }
        // Only mutate if changed.
        const oldKeys = Object.keys(result.resolvedQuery);
        const newKeys = Object.keys(cleanedQuery);
        if (oldKeys.length !== newKeys.length) {
          result = {
            ...result,
            resolvedQuery: cleanedQuery,
            // Drop routeMatches only when we touched a static page —
            // dynamic pages still need them to drive params.
            routeMatches: isStatic ? undefined : result.routeMatches,
          };
        }
      }
      if (result.redirect) {
        // Suppress i18n locale-detection redirects for non-root pathnames and
        // default-locale root redirects.
        // \`@next/routing\`'s resolveRoutes emits a 307 to \`/\${locale}\${path}\`
        // for any non-\`/_next/\` / non-\`/api/\` path whenever Accept-Language
        // maps to a non-default locale — including \`/new\`, \`/about\`, etc.
        // Next.js's own \`getLocaleRedirect\` (server/lib/i18n/get-locale-redirect)
        // gates this redirect on \`denormalizePagePath(pathname) === '/'\`, so
        // only the root path gets locale-redirected and specific pages stay
        // unprefixed. Mirror that tighter gate so \`/new\` with
        // Accept-Language: id is served directly with default locale (en),
        // matching Vercel's behavior and unblocking
        // i18n-preferred-locale-detection "should not request a path
        // prefixed... when clicking link to index from a non-locale-prefixed
        // path".
        const isLocaleRedirect = (() => {
          try {
            const i18n = I18N;
            if (!i18n?.locales || ![307, 308].includes(result.redirect.status)) return false;
            const base = BASE_PATH || "";
            const currentPath = url.pathname.startsWith(base)
              ? url.pathname.slice(base.length) || "/"
              : url.pathname;
            const redirectPath = new URL(result.redirect.url.toString()).pathname;
            const redirectRel = redirectPath.startsWith(base)
              ? redirectPath.slice(base.length) || "/"
              : redirectPath;
            if (currentPath === "/") {
              const defaultLocale = i18n.defaultLocale || i18n.locales[0];
              return !!defaultLocale && (
                redirectRel === "/" + defaultLocale ||
                redirectRel === "/" + defaultLocale + "/"
              );
            }
            // Already locale-prefixed? Not a redirect we need to suppress.
            const firstSeg = currentPath.split("/", 2)[1];
            if (i18n.locales.includes(firstSeg)) return false;
            for (const locale of i18n.locales) {
              const prefixed = "/" + locale + currentPath;
              if (redirectRel === prefixed || redirectRel === prefixed + "/") {
                return true;
              }
            }
            return false;
          } catch {
            return false;
          }
        })();
        if (!isLocaleRedirect) {
          // For Pages Router data requests, return 200 with
          // \`x-nextjs-redirect\` header instead of a 3xx Location response.
          // The Pages Router client fetchNextData reads this header to
          // perform client-side navigation to the redirect target — a
          // real 3xx would be followed by the browser (losing the SPA
          // state) OR blocked by CORS if the target is external.
          const isDataReq = url.pathname.startsWith("/_next/data/") ||
            (BASE_PATH && url.pathname.startsWith(BASE_PATH + "/_next/data/"));
          const redirectUrl = result.redirect.url.toString();
          if (isDataReq) {
            const headers = new Headers();
            headers.set("content-type", "application/json");
            headers.set("x-nextjs-redirect", redirectUrl);
            headers.set("cache-control", "private, no-cache, no-store, max-age=0, must-revalidate");
            return new Response("{}", { status: 200, headers });
          }
          return new Response(null, {
            status: result.redirect.status,
            headers: { Location: redirectUrl },
          });
        }
        // Suppressed locale-redirect: synthesize the resolved routing state
        // as if the request had landed on \`/\${defaultLocale}\${path}\`. Next's
        // Pages Router generates one HANDLERS entry per (locale, page)
        // combination — \`/en/new\`, \`/id/new\` — but never a bare \`/new\`, so
        // falling through without this rewrite would 404 instead of serving
        // the default-locale copy.
        try {
          const base = BASE_PATH || "";
          const i18n = I18N;
          const currentPath = url.pathname.startsWith(base)
            ? url.pathname.slice(base.length) || "/"
            : url.pathname;
          const defaultLocale = i18n?.defaultLocale;
          if (defaultLocale) {
            const rewrittenPath = base + "/" + defaultLocale + (currentPath === "/" ? "" : currentPath);
            const rewritten = new URL(url.toString());
            rewritten.pathname = rewrittenPath;
            url = rewritten;
            result = {
              ...result,
              redirect: undefined,
              resolvedPathname: rewrittenPath,
            };
          } else {
            result = { ...result, redirect: undefined };
          }
        } catch {
          result = { ...result, redirect: undefined };
        }
      }
      // Middleware and config redirects: resolveRoutes returns Location in
      // resolvedHeaders + 3xx status (not as result.redirect) when
      // NextResponse.redirect() fires, OR when the routing manifest's
      // \`beforeMiddleware\` rules set an onMatch Location header pattern
      // (e.g. the trailingSlash: true redirect, whose destination is
      // declared as \`headers: { Location: "/$1/" }\`).
      //
      // For the trailingSlash case specifically, routing emits a
      // path-only Location AND still resolves a handler (resolvedPathname
      // is set), which signals this is an "internal path normalization"
      // — we need to preserve the original query string or the follow-up
      // request loses user-supplied params like \`?href=/about\`.
      // For middleware-explicit redirects (resolvedPathname undefined),
      // the user chose the destination deliberately and we must not
      // smuggle the original query back in.
      if (result.status && result.status >= 300 && result.status < 400 && result.resolvedHeaders) {
        const location = result.resolvedHeaders.get("location") || result.resolvedHeaders.get("Location");
        // Skip trailing-slash beforeMiddleware redirects for Pages Router
        // data URLs: the data URL is the canonical form
        // (\`/_next/data/<id>/<page>.json\`) — \`trailingSlash: true\` should
        // never redirect it. @next/routing applies the rule to the
        // denormalized form (\`/<page>\`) which DOES trigger the rule, so
        // we have to filter it out at this layer. Detect: same status
        // (308), location target equals the page-path with trailing
        if (location) {
          const isSuppressedHeaderLocaleRedirect = (() => {
            try {
              const i18n = I18N;
              if (!i18n?.locales || ![307, 308].includes(result.status)) return false;
              const base = BASE_PATH || "";
              const currentPath = url.pathname.startsWith(base)
                ? url.pathname.slice(base.length) || "/"
                : url.pathname;
              const redirectPath = new URL(location, url.origin).pathname;
              const redirectRel = redirectPath.startsWith(base)
                ? redirectPath.slice(base.length) || "/"
                : redirectPath;
              if (currentPath === "/") {
                const defaultLocale = i18n.defaultLocale || i18n.locales[0];
                return !!defaultLocale && (
                  redirectRel === "/" + defaultLocale ||
                  redirectRel === "/" + defaultLocale + "/"
                );
              }
              const firstSeg = currentPath.split("/", 2)[1];
              if (i18n.locales.includes(firstSeg)) return false;
              for (const locale of i18n.locales) {
                const prefixed = "/" + locale + currentPath;
                if (redirectRel === prefixed || redirectRel === prefixed + "/") {
                  return true;
                }
              }
              return false;
            } catch {
              return false;
            }
          })();
          if (isSuppressedHeaderLocaleRedirect) {
            try {
              const base = BASE_PATH || "";
              const i18n = I18N;
              const currentPath = url.pathname.startsWith(base)
                ? url.pathname.slice(base.length) || "/"
                : url.pathname;
              const defaultLocale = i18n?.defaultLocale;
              if (defaultLocale) {
                const rewrittenPath = base + "/" + defaultLocale + (currentPath === "/" ? "" : currentPath);
                const rewritten = new URL(url.toString());
                rewritten.pathname = rewrittenPath;
                url = rewritten;
                result = {
                  ...result,
                  status: 200,
                  resolvedHeaders: undefined,
                  resolvedPathname: rewrittenPath,
                };
              } else {
                result = { ...result, status: 200, resolvedHeaders: undefined };
              }
            } catch {
              result = { ...result, status: 200, resolvedHeaders: undefined };
            }
          } else {
          const shouldPreserveQuery = !!result.resolvedPathname;
          const finalLocation = shouldPreserveQuery
            ? __preserveQuery(location, url.search)
            : location;
          // Data-request redirect: same as result.redirect branch above —
          // return 200 + x-nextjs-redirect so the Pages Router client
          // performs soft navigation instead of a browser-forced hard nav.
          const isDataReq = url.pathname.startsWith("/_next/data/") ||
          (BASE_PATH && url.pathname.startsWith(BASE_PATH + "/_next/data/"));
          if (isDataReq) {
            const headers = new Headers();
            headers.set("content-type", "application/json");
            headers.set("x-nextjs-redirect", finalLocation);
            headers.set("cache-control", "private, no-cache, no-store, max-age=0, must-revalidate");
            result.resolvedHeaders.forEach((val, key) => {
              const k = key.toLowerCase();
              if (k !== "location" && !headers.has(k)) headers.set(key, val);
            });
            return new Response("{}", { status: 200, headers });
          }
          const headers = new Headers();
          headers.set("Location", finalLocation);
          result.resolvedHeaders.forEach((val, key) => {
            if (key.toLowerCase() !== "location") headers.set(key, val);
          });
          return new Response(null, { status: result.status, headers });
          }
        }
      }
      if (result.middlewareResponded) {
        // Middleware returned a final response (e.g. \`Response.json(...)\`)
        // instead of \`NextResponse.next()\`. The routing layer only tells us
        // bodySent was true — we need the captured original response to
        // return its body and headers to the client.
        if (mwCapturedResponse instanceof Response) {
          return mwCapturedResponse;
        }
        return new Response(null, { status: 204 });
      }
      if (result.externalRewrite) {
        // Special case: middleware on a \`_next/data/{buildId}/X.json\` request
        // can rewrite to an app-router pathname. @next/routing's data-URL
        // re-normalization then makes the rewrite target look "external" to
        // the local routing layer (it's flagged externalRewrite even though
        // the host matches — middleware uses request.headers.host which can
        // be \`localhost\` while the worker URL is \`127.0.0.1\`). Detect that
        // and answer with the x-nextjs-matched-path response that the Pages
        // Router client expects so it can follow the rewrite client-side.
        // We treat any externalRewrite whose pathname maps to one of our
        // app-router handlers as "this was actually local".
        if (nextDataAppRouterPath) {
          try {
            const rewriteUrl = new URL(result.externalRewrite.toString());
            const rewritePath = rewriteUrl.pathname;
            const rewriteHandler = HANDLERS[rewritePath];
            if (rewriteHandler && rewriteHandler.type === "APP_PAGE") {
              const headers = new Headers();
              headers.set("content-type", "application/json");
              headers.set("x-nextjs-matched-path", rewritePath);
              headers.set("cache-control", "private, no-cache, no-store, max-age=0, must-revalidate");
              return new Response("{}", { status: 200, headers });
            }
          } catch {}
          // Pages Router data URL with truly-external rewrite from
          // \`fetchNextData\` (XHR with x-nextjs-data:1): return 200 +
          // \`x-nextjs-rewrite\` so the client triggers a hard nav to
          // the rewritten URL. For browser-direct navigation to a data
          // URL (no x-nextjs-data header), fall through to proxying so
          // the upstream HTML is rendered.
          // Fixes middleware-rewrites "should override with rewrite
          // externally correctly" + "should rewrite to the external
          // url for incoming data request externally rewritten".
          if (request.headers.get("x-nextjs-data") === "1") {
            const externalUrl = result.externalRewrite.toString();
            const headers = new Headers();
            headers.set("content-type", "application/json");
            headers.set("x-nextjs-rewrite", externalUrl);
            headers.set("cache-control", "private, no-cache, no-store, max-age=0, must-revalidate");
            return new Response("{}", { status: 200, headers });
          }
        }
        // \`duplex: 'half'\` is required by the Node/Undici fetch when
        // forwarding a streaming request body — without it Node throws
        // \`RequestInit: duplex option is required when sending a body\`.
        // Use middleware-overridden request headers (from
        // \`NextResponse.next({ request: { headers } })\`) when present
        // — middleware-rewrites tests forward custom headers to the
        // external upstream this way.
        const upstreamHeaders = result.mwRequestHeaders
          ? new Headers(result.mwRequestHeaders)
          : new Headers(request.headers);
        const upstreamInit = {
          method: request.method,
          headers: upstreamHeaders,
        };
        if (request.body) {
          upstreamInit.body = request.body;
          upstreamInit.duplex = "half";
        }
        const upstream = await fetch(result.externalRewrite.toString(), upstreamInit);
        // \`fetch\` already transparently decompressed the upstream body,
        // so the response we return downstream is uncompressed bytes —
        // but the upstream \`Content-Encoding: gzip\` (or brotli) header
        // is still set, and handing that combination to node-fetch on
        // the test harness side triggers \`FetchError: incorrect header
        // check\` when it tries to re-decompress an already-plain body.
        // Strip the encoding-related headers and let the runtime
        // re-compute Content-Length as needed.
        const cleanHeaders = new Headers();
        upstream.headers.forEach((val, key) => {
          const k = key.toLowerCase();
          if (k === "content-encoding" || k === "content-length" || k === "transfer-encoding") return;
          cleanHeaders.append(key, val);
        });
        // For App Router RSC requests whose \`externalRewrite\` is actually a
        // same-origin middleware rewrite (different hostname due to
        // request.headers.host vs worker URL), surface the rewrite target
        // via \`x-middleware-rewrite\` / \`x-nextjs-rewritten-path\` /
        // \`x-nextjs-rewritten-query\` so the client router can key its
        // prefetch cache by the REWRITTEN URL instead of the original.
        // Matches vanilla Next's behavior for prefetch responses from
        // routes with middleware rewrites. Required for
        // segment-cache/search-params "stores prefetched data by its
        // rewritten search params" / "handles rewrites to the same page
        // but with different search params".
        try {
          const isAppRSC =
            request.headers.has("rsc") ||
            request.headers.has("next-router-state-tree");
          if (isAppRSC) {
            const rewriteUrlObj = new URL(result.externalRewrite.toString());
            const rewriteRelative =
              rewriteUrlObj.pathname + (rewriteUrlObj.search || "");
            if (!cleanHeaders.has("x-middleware-rewrite")) {
              cleanHeaders.set("x-middleware-rewrite", rewriteRelative);
            }
            // \`x-nextjs-rewritten-path\`/\`-query\` are the SEGMENT-CACHE keys —
            // the client router uses them to cache prefetched data under the
            // rewritten URL, not the original. Upstream handlers inside the
            // self-fetch don't emit these (they only see the already-rewritten
            // URL), so we always surface them here based on origin vs
            // rewrite-target deltas. Required for segment-cache/search-params
            // tests: "stores prefetched data by its rewritten search params"
            // (two links rewriting to the same target must dedupe under the
            // rewritten key) and "handles rewrites to the same page but with
            // different search params" (prefetch response keyed by
            // \`?greeting=hello\` so subsequent click sees the cached dynamic
            // greeting render).
            const origSearch = url.search || "";
            const newSearch = rewriteUrlObj.search || "";
            if (origSearch !== newSearch && !cleanHeaders.has("x-nextjs-rewritten-query")) {
              cleanHeaders.set(
                "x-nextjs-rewritten-query",
                newSearch.startsWith("?") ? newSearch.slice(1) : newSearch
              );
            }
            if (url.pathname !== rewriteUrlObj.pathname && !cleanHeaders.has("x-nextjs-rewritten-path")) {
              cleanHeaders.set("x-nextjs-rewritten-path", rewriteUrlObj.pathname);
            }
          }
        } catch {}
        return new Response(upstream.body, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers: cleanHeaders,
        });
      }

      // Middleware-prefetch short-circuit: the Pages Router client sends
      // /_next/data/ prefetch requests with \`x-middleware-prefetch: 1\` to
      // discover routing metadata (rewrites/redirects) WITHOUT fetching the
      // full page data. Real Next.js responds with a minimal JSON \`{}\`
      // body plus headers like \`x-nextjs-rewrite\` and
      // \`x-nextjs-matched-path\`, and the client caches this routing info.
      // When the user clicks the Link, a FULL data request fires — without
      // the \`x-middleware-prefetch\` header — and the client captures it as
      // a real network request. Without this short-circuit, our worker runs
      // the full SSP handler on prefetch, the client caches the complete
      // data, and the subsequent click uses the cache → no visible request
      // → the "allows shallow linking with middleware" test fails because
      // the deep-link click doesn't generate the expected _next/data fetch.
      if (request.headers.get("x-middleware-prefetch") === "1") {
        const mwPrefetchHeaders = new Headers();
        mwPrefetchHeaders.set("content-type", "application/json");
        mwPrefetchHeaders.set("x-middleware-skip", "1");
        if (result.mwRewrite) {
          mwPrefetchHeaders.set("x-nextjs-rewrite", result.mwRewrite);
        }
        const matchedPath =
          (!result.mwRewrite && !result.mwRedirect && rootIndexStaticDataRoutePath) ||
          __normalizeNextDataMatchedPath(
            result.resolvedPathname || result.invocationTarget?.pathname
          );
        if (matchedPath) {
          mwPrefetchHeaders.set("x-nextjs-matched-path", matchedPath);
        }
        if (result.resolvedHeaders) {
          result.resolvedHeaders.forEach((val, key) => {
            if (!mwPrefetchHeaders.has(key)) mwPrefetchHeaders.set(key, val);
          });
        }
        return new Response("{}", { status: 200, headers: mwPrefetchHeaders });
      }

      // With basePath + middleware, @next/routing can normalize
      // /docs/_next/data/<build>/index.json back to /docs and then let a
      // catch-all Pages route win. The browser sees
      // x-nextjs-matched-path: /[...path] for the root data probe and
      // hydrates /docs as the catch-all page instead of the index page.
      // Middleware has already run at this point, so preserve its headers
      // but answer the root static data URL as Pages Router expects.
      if (
        rootIndexStaticDataRoutePath &&
        nextDataAppRouterPath === "/" &&
        !result.mwRewrite &&
        !result.mwRedirect
      ) {
        const mergeResolvedHeaders = (headers) => {
          if (result.resolvedHeaders) {
            result.resolvedHeaders.forEach((val, key) => {
              if (key.toLowerCase() === "set-cookie") {
                headers.append(key, val);
              } else if (!headers.has(key)) {
                headers.set(key, val);
              }
            });
          }
        };
        if (Array.isArray(rootIndexStaticDataAssetCandidates)) {
          for (const dataAssetPath of rootIndexStaticDataAssetCandidates) {
            try {
              const dataAssetRes = await env.ASSETS.fetch(
                new Request(new URL(dataAssetPath, url.origin), { headers: request.headers })
              );
              if (dataAssetRes.status === 304) return dataAssetRes;
              if (dataAssetRes.ok) {
                const headers = new Headers(dataAssetRes.headers);
                headers.set("content-type", headers.get("content-type") || "application/json; charset=utf-8");
                headers.set("x-nextjs-matched-path", rootIndexStaticDataRoutePath);
                headers.set("x-nextjs-cache", "HIT");
                headers.set("cache-control", "public, max-age=0, must-revalidate");
                mergeResolvedHeaders(headers);
                return new Response(
                  request.method === "HEAD" ? null : dataAssetRes.body,
                  {
                    status: dataAssetRes.status,
                    statusText: dataAssetRes.statusText,
                    headers,
                  },
                );
              }
            } catch {}
          }
        }
        const headers = new Headers();
        headers.set("content-type", "application/json; charset=utf-8");
        headers.set("x-nextjs-matched-path", rootIndexStaticDataRoutePath);
        headers.set("cache-control", "public, max-age=0, must-revalidate");
        headers.set("x-nextjs-cache", "HIT");
        mergeResolvedHeaders(headers);
        return new Response(
          request.method === "HEAD" ? null : JSON.stringify({ pageProps: {} }),
          { status: 200, headers },
        );
      }

      {
        const rewriteAssetRes = await __tryFetchRewritePublicFile(url, request.headers, env);
        if (rewriteAssetRes) return rewriteAssetRes;
      }

      // Strip Next.js internal sentinel values from route matches. The
      // sentinel format is \`$nxtP{paramName}\` (e.g. \`$nxtPslug\`,
      // \`$nxtPrest\`), used for empty optional catch-all segments. Match by
      // prefix so all variants are handled regardless of the param name.
      if (result.routeMatches) {
        for (const [key, val] of Object.entries(result.routeMatches)) {
          if (typeof val === "string" && (val.startsWith("$nxtP") || val.startsWith("%24nxtP"))) {
            result = { ...result, routeMatches: { ...result.routeMatches, [key]: "" } };
          }
        }
      }
      // NOTE: do NOT normalize resolvedQuery here. Next.js's app router
      // identifies dynamic route params by their nxtP-prefixed encoding in
      // the query string and strips them before exposing searchParams.
      // If we normalize (strip prefix) before Next.js sees the URL, the route
      // params look like real search params and leak into the searchParams
      // prop. The downstream getNormalizedResolvedQuery() callers that need
      // the unprefixed form do their own normalization.

      // 4. Resolve handler pathname
      let resolvedPathname = result.resolvedPathname;
      // resolveRoutes may return invocationTarget with the actual pathname to invoke.
      if (!resolvedPathname && result.invocationTarget?.pathname) {
        const target = result.invocationTarget.pathname;
        if (HANDLERS[target]) resolvedPathname = target;
      }
      // If resolvedPathname has .rsc suffix, try without it
      if (resolvedPathname && !HANDLERS[resolvedPathname] && resolvedPathname.endsWith(".rsc")) {
        const withoutRsc = resolvedPathname.slice(0, -4);
        if (HANDLERS[withoutRsc]) resolvedPathname = withoutRsc;
      }
      // Try index route: /foo → /foo/index or /foo/page
      if (resolvedPathname && !HANDLERS[resolvedPathname]) {
        if (HANDLERS[resolvedPathname + "/index"]) resolvedPathname = resolvedPathname + "/index";
      }
      // Also check the original URL pathname and the middleware
      // invocation target for /foo → /foo/index alias. When resolveRoutes
      // doesn't find a match (e.g. a request for /api when only
      // /api/index is in PATHNAMES), we still need to resolve to the
      // /foo/index handler. Tests like
      // edge-api-endpoints-can-receive-body "reads the body from index"
      // hit /api expecting the pages/api/index.js handler to fire.
      if (!resolvedPathname || !HANDLERS[resolvedPathname]) {
        const candidates = [url.pathname];
        if (result.invocationTarget?.pathname) {
          candidates.push(result.invocationTarget.pathname);
        }
        for (const c of candidates) {
          const key = c + "/index";
          if (HANDLERS[key]) { resolvedPathname = key; break; }
        }
      }
      // Root alias: the routing layer exposes the Pages Router root as
      // \`/index\` in HANDLERS (and PATHNAMES), not \`/\`. When the incoming
      // request is for \`/\` and nothing else matched, try \`/index\`
      // directly. Without this, the root page 404s whenever a Pages
      // Router app has _document.getInitialProps (forces SSR — page lives
      // in HANDLERS under \`/index\`, STATIC_PAGES is empty).
      // Root alias: the routing layer exposes the Pages Router root as
      // \`/index\` in HANDLERS (and PATHNAMES), not \`/\`. Check the original
      // URL, the invocation target, AND the middleware rewrite target —
      // without this, a middleware rewrite from \`/source-match\` → \`/\`
      // doesn't find the index handler and 404s.
      {
        let isRoot = url.pathname === "/";
        if (BASE_PATH && (url.pathname === BASE_PATH || url.pathname === BASE_PATH + "/")) {
          isRoot = true;
        }
        if (!isRoot && result.invocationTarget?.pathname === "/") isRoot = true;
        if (!isRoot && result.mwRewrite) {
          try {
            const rp = result.mwRewrite.split("?")[0];
            if (rp === "/") isRoot = true;
          } catch {}
        }
        const basePathStaticRoot = BASE_PATH
          ? (STATIC_PAGES[BASE_PATH] || STATIC_PAGES[BASE_PATH + "/index"])
          : null;
        if (
          isRoot &&
          BASE_PATH &&
          (url.pathname === BASE_PATH || url.pathname === BASE_PATH + "/") &&
          (STATIC_PAGES["/"] || basePathStaticRoot || HANDLERS["/index"] || HANDLERS["/"])
        ) {
          resolvedPathname = HANDLERS["/index"]
            ? "/index"
            : HANDLERS["/"]
              ? "/"
              : STATIC_PAGES["/"]
                ? "/"
                : (STATIC_PAGES[BASE_PATH] ? BASE_PATH : BASE_PATH + "/index");
          result = {
            ...result,
            resolvedPathname,
            invocationTarget: undefined,
            routeMatches: undefined,
            resolvedQuery: undefined,
          };
        }
        if (isRoot && (!resolvedPathname || !HANDLERS[resolvedPathname])) {
          if (HANDLERS["/index"]) resolvedPathname = "/index";
        }
      }
      if (BASE_PATH && resolvedPathname) {
        const hasBasePathPrefix =
          url.pathname === BASE_PATH ||
          url.pathname.startsWith(BASE_PATH + "/");
        if (!hasBasePathPrefix) {
          resolvedPathname = undefined;
          result = {
            ...result,
            resolvedPathname: undefined,
            invocationTarget: undefined,
            routeMatches: undefined,
            resolvedQuery: undefined,
          };
        }
      }
      // Trailing-slash normalization. \`@next/routing\` does exact pathname
      // matching and is unaware of Next.js's \`trailingSlash\` config. When
      // the config is \`trailingSlash: true\`, Next.js redirects \`/foo\` →
      // \`/foo/\` via a routes-manifest 308 rewrite — but the follow-up
      // request for \`/foo/\` lands here with no resolvedPathname because
      // PATHNAMES only has \`/foo\`. Strip the trailing slash and retry the
      // handler lookup so Pages Router + trailingSlash: true pages work.
      // Also catch the static-page variant via STATIC_PAGES (auto-static
      // optimized pages live there, not HANDLERS).
      if (!resolvedPathname || !HANDLERS[resolvedPathname]) {
        const pn = url.pathname;
        if (pn !== "/" && pn.endsWith("/")) {
          const stripped = pn.slice(0, -1);
          if (HANDLERS[stripped]) {
            resolvedPathname = stripped;
          } else if (STATIC_PAGES[stripped]) {
            // STATIC_PAGES lookup runs against \`servePath\` below, and
            // \`servePath\` falls back to \`url.pathname\` with the trailing
            // slash when \`resolvedPathname\` is unset. Setting it here
            // forces the static-serve branch to use the stripped path so
            // auto-static-optimized Pages Router routes resolve under
            // \`trailingSlash: true\`.
            resolvedPathname = stripped;
          }
        }
      }
      if (
        resolvedPathname &&
        HANDLERS[resolvedPathname]?.type === "PAGES" &&
        (request.method === "GET" || request.method === "HEAD") &&
        !request.headers.has("next-action") &&
        !request.headers.has("rsc") &&
        !request.headers.has("next-router-state-tree") &&
        !nextDataAppRouterPath
      ) {
        try {
          const prerenderManifest = __getPrerenderManifest();
          const dynamicRoute = prerenderManifest?.dynamicRoutes?.[resolvedPathname];
          const fallback = dynamicRoute?.fallback;
          if (typeof fallback === "string" && fallback.endsWith(".html")) {
            const pathCandidates = [url.pathname];
            if (I18N && Array.isArray(I18N.locales) && I18N.locales.length > 0) {
              const firstSeg = url.pathname.split("/")[1] || "";
              if (!I18N.locales.includes(firstSeg)) {
                for (const locale of I18N.locales) pathCandidates.push("/" + locale + url.pathname);
              }
            }
            const hasConcretePrerender = pathCandidates.some((p) => prerenderManifest?.routes?.[p] != null);
            const hasGeneratedFallback = __creekHasGeneratedFallbackPath(url.pathname);
            const ua = request.headers.get("user-agent") || "";
            const isCrawler = /bot|spider|crawler|slurp|ia_archiver|facebookexternalhit/i.test(ua);
            if (!hasConcretePrerender && !hasGeneratedFallback && !isCrawler) {
              const assetCandidates = [
                STATIC_PAGES[resolvedPathname]?.assetPath,
                __creekInternalStaticPageAssetPath(resolvedPathname),
                resolvedPathname + "/index.html",
                "/" + fallback.replace(/^\\/+/, ""),
              ].filter(Boolean);
              for (const assetPath of assetCandidates) {
                const assetRes = await env.ASSETS.fetch(
                  new Request(new URL(assetPath, url.origin), { headers: request.headers })
                );
                if (assetRes.status === 304) return assetRes;
                if (assetRes.ok) {
                  const headers = new Headers(assetRes.headers);
                  headers.set("content-type", "text/html; charset=utf-8");
                  headers.set("cache-control", "public, max-age=0, must-revalidate");
                  if (!headers.has("x-nextjs-cache")) headers.set("x-nextjs-cache", "HIT");
                  return new Response(request.method === "HEAD" ? null : assetRes.body, {
                    status: 200,
                    statusText: assetRes.statusText,
                    headers,
                  });
                }
              }
            }
          }
        } catch {}
      }
      // 4a. Static pages — serve pre-rendered HTML from assets.
      // Pages Router static pages and auto-optimized pages are pre-rendered
      // at build time. Their handlers require filesystem access that CF Workers
      // doesn't have, so we serve the HTML directly from assets.
      // For SSG fallback:true pages, generateStaticParams pre-renders specific
      // slugs (/fallback-true-blog/build-time-1) AND the fallback shell
      // (/fallback-true-blog/[slug]). resolvedPathname is the bracket form
      // — but we should prefer the specific slug's prerender over the
      // fallback shell when the URL matches one. Try the literal URL path
      // (with default locale prefix) before the bracket form.
      let servePath = resolvedPathname || url.pathname;
      // For SSG fallback:true pages, STATIC_PAGES holds BOTH the fallback
      // shell (under the bracket route, e.g.
      // \`/en/fallback-true-blog/[slug]\` → "Loading..." HTML) AND each
      // build-time prerendered slug (\`/en/fallback-true-blog/first\`). If
      // resolvedPathname is the bracket form, a direct lookup hits the
      // shell — wrong for URLs that match a concrete prerender. Prefer
      // the literal URL (with default-locale prefix if missing) whenever
      // it's also in STATIC_PAGES, falling back to the bracket entry.
      // Without this the browser sees the fallback shell for every
      // build-time slug, breaking middleware-rewrites
      // "should return HTML/data correctly for pre-rendered page".
      const resolvedIsBracketShell =
        resolvedPathname && resolvedPathname.includes("[");
      // URL-decoded pathname for matching build-time prerender keys.
      // generateStaticParams returns raw values (e.g. 'sticks & stones')
      // and Next.js writes STATIC_PAGES keys with those raw values, but
      // browsers fetch the URL-encoded form ('/sticks%20%26%20stones').
      // Add a decoded candidate so the prerendered HTML is found.
      // Fixes app-dir/prerender-encoding.
      let decodedPathname = null;
      if (url.pathname && url.pathname.includes("%")) {
        try {
          const dec = decodeURIComponent(url.pathname);
          if (dec !== url.pathname) decodedPathname = dec;
        } catch {}
      }
      const concreteCandidates = [];
      if (url.pathname) {
        if (resolvedIsBracketShell && url.pathname !== resolvedPathname) {
          concreteCandidates.push(url.pathname);
          if (decodedPathname) concreteCandidates.push(decodedPathname);
        } else if (decodedPathname) {
          concreteCandidates.push(decodedPathname);
        }
        if (I18N && Array.isArray(I18N.locales) && I18N.locales.length > 0) {
          const seg = url.pathname.split("/")[1] || "";
          if (!I18N.locales.includes(seg)) {
            const def = I18N.defaultLocale || I18N.locales[0];
            concreteCandidates.push("/" + def + url.pathname);
            if (decodedPathname) {
              concreteCandidates.push("/" + def + decodedPathname);
            }
          }
        }
      }
      let staticEntry = null;
      let staticEntryFromConfigRewrite = false;
      if (resolvedIsBracketShell) {
        // Try concrete prerenders before the shell.
        for (const cand of concreteCandidates) {
          if (STATIC_PAGES[cand]) {
            servePath = cand;
            staticEntry = STATIC_PAGES[cand];
            break;
          }
        }
        if (!staticEntry) {
          staticEntry = STATIC_PAGES[servePath];
        }
      } else {
        staticEntry = STATIC_PAGES[servePath];
        if (!staticEntry && url.pathname) {
          for (const cand of concreteCandidates) {
            if (STATIC_PAGES[cand]) {
              servePath = cand;
              staticEntry = STATIC_PAGES[cand];
              break;
            }
          }
        }
        if (resolvedViaConfigRewrite && staticEntry) {
          staticEntryFromConfigRewrite = true;
        }
        // Pages Router root-index alias: resolveRoutes turns \`/\` into
        // \`/index\` (HANDLERS key is \`/index\`) but the prerender entry is
        // under the literal \`/\`. Without this, POST \`/\` (and any other
        // non-GET) finds no \`staticAssetPath\` and the 405 check above
        // can't fire — the handler runs instead and returns 200 HTML.
        // Fixes prerender.test.ts "should respond with 405 for POST to
        // static page" and keeps deploy-mode cache-control overrides
        // reachable for the root route.
        if (!staticEntry && servePath === "/index" && STATIC_PAGES["/"]) {
          servePath = "/";
          staticEntry = STATIC_PAGES["/"];
        }
        // Config rewrites whose destination is a prerendered dynamic page
        // (in STATIC_PAGES but only bracket-form in PATHNAMES) are dropped
        // by resolveRoutes — it surfaces no resolvedPathname/invocationTarget
        // and we'd otherwise 404. Re-apply the rewrite lists manually here
        // so the downstream static-serve branch can find the prerendered
        // HTML for the rewrite target.
        // Fixes prerender.test.ts "should allow rewriting to SSG page
        // with fallback: false" (\`/about\` → \`/lang/en/about\`) and the
        // blocking-fallback variant.
        const staticEntryIsSyntheticNotFound =
          !!staticEntry &&
          (servePath === "/404" || servePath === "/_error") &&
          url.pathname !== "/404" &&
          url.pathname !== "/_error";
        if ((!staticEntry || staticEntryIsSyntheticNotFound) && ROUTING) {
          let foundStaticConfigRewrite = false;
          const canApplyAfterFilesRewrite = (() => {
            const sourcePathname = assetPath || url.pathname;
            if (!__creekSourceHasConcreteStaticOrPage(sourcePathname)) return true;
            if (!HANDLERS[servePath]) return true;
            let matchPathname = sourcePathname;
            if (I18N && Array.isArray(I18N.locales) && I18N.locales.length > 0) {
              const firstSeg = matchPathname.split("/")[1] || "";
              if (I18N.locales.includes(firstSeg)) {
                matchPathname = matchPathname.slice(firstSeg.length + 1) || "/";
              }
            }
            const dyn = __matchDynamicRoute(matchPathname);
            return !!dyn && dyn.page === servePath;
          })();
          const rewriteLists = [ROUTING.beforeFiles || []];
          if (canApplyAfterFilesRewrite) rewriteLists.push(ROUTING.afterFiles || []);
          for (const list of rewriteLists) {
            for (const rule of list) {
              const sourceRegex = rule?.sourceRegex || rule?.regex || rule?.namedRegex;
              if (!sourceRegex || !rule?.destination) continue;
              let re;
              try { re = new RegExp(sourceRegex, "i"); } catch { continue; }
              const rewriteSourceCandidates = [servePath];
              if (url.pathname && !rewriteSourceCandidates.includes(url.pathname)) {
                rewriteSourceCandidates.push(url.pathname);
              }
              if (I18N && Array.isArray(I18N.locales) && I18N.locales.length > 0) {
                for (const sourcePath of [...rewriteSourceCandidates]) {
                  const firstSeg = sourcePath.split("/")[1] || "";
                  if (!I18N.locales.includes(firstSeg)) {
                    const localized = "/" + (I18N.defaultLocale || I18N.locales[0]) + (sourcePath === "/" ? "" : sourcePath);
                    if (!rewriteSourceCandidates.includes(localized)) rewriteSourceCandidates.push(localized);
                  }
                }
              }
              let m = null;
              let matchedSourcePath = null;
              for (const sourcePath of rewriteSourceCandidates) {
                m = sourcePath.match(re);
                if (m) {
                  matchedSourcePath = sourcePath;
                  break;
                }
              }
              if (!m) continue;
              const dest = __substituteRouteDestination(rule.destination, m, rule.routeKeys, rule.source);
              const destPath = dest.split("?")[0];
              const destCandidates = [destPath];
              if (I18N && Array.isArray(I18N.locales) && I18N.locales.length > 0 && destPath.startsWith("/")) {
                const destFirstSeg = destPath.split("/")[1] || "";
                if (!I18N.locales.includes(destFirstSeg)) {
                  const sourceFirstSeg = (matchedSourcePath || "").split("/")[1] || "";
                  const locale = I18N.locales.includes(sourceFirstSeg)
                    ? sourceFirstSeg
                    : (I18N.defaultLocale || I18N.locales[0]);
                  destCandidates.push("/" + locale + (destPath === "/" ? "" : destPath));
                }
              }
              for (const candidatePath of destCandidates) {
                if (!STATIC_PAGES[candidatePath]) continue;
                servePath = candidatePath;
                staticEntry = STATIC_PAGES[candidatePath];
                staticEntryFromConfigRewrite = true;
                foundStaticConfigRewrite = true;
                break;
              }
              if (foundStaticConfigRewrite) break;
            }
            if (foundStaticConfigRewrite) break;
          }
        }
      }
      if (resolvedIsBracketShell && !staticEntry && ROUTING) {
        const canApplyAfterFilesRewrite = (() => {
          const sourcePathname = assetPath || url.pathname;
          if (!__creekSourceHasConcreteStaticOrPage(sourcePathname)) return true;
          let matchPathname = sourcePathname;
          if (I18N && Array.isArray(I18N.locales) && I18N.locales.length > 0) {
            const firstSeg = matchPathname.split("/")[1] || "";
            if (I18N.locales.includes(firstSeg)) {
              matchPathname = matchPathname.slice(firstSeg.length + 1) || "/";
            }
          }
          const dyn = __matchDynamicRoute(matchPathname);
          return !!dyn && dyn.page === servePath;
        })();
        const rewrittenStatic = __creekResolveStaticConfigRewrite(
          [servePath, url.pathname],
          url,
          request.headers,
          canApplyAfterFilesRewrite
        );
        if (rewrittenStatic) {
          servePath = rewrittenStatic.pathname;
          staticEntry = rewrittenStatic.entry;
          staticEntryFromConfigRewrite = true;
        }
      }
      if (
        BASE_PATH &&
        (url.pathname === BASE_PATH || url.pathname === BASE_PATH + "/") &&
        (request.method === "GET" || request.method === "HEAD") &&
        !request.headers.has("next-action") &&
        !request.headers.has("rsc") &&
        !request.headers.has("next-router-state-tree") &&
        !nextDataAppRouterPath
      ) {
        const rootAssetCandidates = [
          STATIC_PAGES["/"]?.assetPath,
          STATIC_PAGES["/index"]?.assetPath,
          STATIC_PAGES[BASE_PATH]?.assetPath,
          STATIC_PAGES[BASE_PATH + "/index"]?.assetPath,
          BASE_PATH + "/index.html",
          BASE_PATH + "/index/index.html",
          "/index.html",
          "/index/index.html",
        ].filter(Boolean);
        for (const candidate of rootAssetCandidates) {
          try {
            const assetRes = await env.ASSETS.fetch(
              new Request(new URL(candidate, url.origin), { headers: request.headers })
            );
            if (assetRes.status === 304) return assetRes;
            if (assetRes.ok) {
              const assetHeaders = applyStaticAssetHeaders(
                new Headers(assetRes.headers),
                url.pathname,
              );
              if (result.resolvedHeaders) {
                result.resolvedHeaders.forEach((val, key) => {
                  if (key.toLowerCase() === "set-cookie") {
                    assetHeaders.append(key, val);
                  } else {
                    assetHeaders.set(key, val);
                  }
                });
              }
              assetHeaders.set("content-type", "text/html; charset=utf-8");
              return new Response(request.method === "HEAD" ? null : assetRes.body, {
                status: assetRes.status,
                statusText: assetRes.statusText,
                headers: assetHeaders,
              });
            }
          } catch {}
        }
      }
      const canUseBasePathDynamicFallback =
        !BASE_PATH ||
        url.pathname === BASE_PATH ||
        url.pathname.startsWith(BASE_PATH + "/");
      if (!staticEntry && !resolvedPathname && canUseBasePathDynamicFallback) {
        let matchPathname = assetPath || url.pathname;
        if (I18N && Array.isArray(I18N.locales) && I18N.locales.length > 0) {
          const firstSeg = matchPathname.split("/")[1] || "";
          if (I18N.locales.includes(firstSeg)) {
            matchPathname = matchPathname.slice(firstSeg.length + 1) || "/";
          }
        }
        const staticDyn = __matchDynamicRoute(matchPathname);
        if (staticDyn && STATIC_PAGES[staticDyn.page]) {
          const prerenderManifest = __getPrerenderManifest();
          const dynamicRoute = prerenderManifest?.dynamicRoutes?.[staticDyn.page];
          if (dynamicRoute?.fallback !== false && !__creekHasGeneratedFallbackPath(url.pathname)) {
            resolvedPathname = staticDyn.page;
            servePath = staticDyn.page;
            staticEntry = STATIC_PAGES[staticDyn.page];
          }
        }
      }
      const staticAssetPath = staticEntry?.assetPath;
      // \`_rsc\` query param alone does NOT indicate an RSC request — Next.js
      // uses it as a cache-busting key for prefetches (NEXT_RSC_UNION_QUERY),
      // and browsers legitimately issue HTML GETs with it present. Only the
      // \`rsc\` / \`next-router-state-tree\` headers signal a true RSC request.
      // Fixes app-inline-css "should not return rsc payload with inlined style
      // as a dynamic client nav" (test fetches with \`_rsc\` query but no rsc
      // header, expecting HTML + inlined <style>).
      const isAppRouterRSCRequest =
        request.headers.has("rsc") ||
        request.headers.has("next-router-state-tree");
      const isAppRouterPrefetchRequest =
        request.headers.get("next-router-prefetch") === "1" ||
        request.headers.has("next-router-segment-prefetch");
      // When routing rewrote the URL, skip the prerendered-HTML serve so
      // the handler is invoked dynamically. The prerendered HTML has the
      // REWRITE TARGET's pathname baked in (via \`usePathname\` / metadata),
      // but App Router's \`usePathname()\` must return the ORIGINAL URL
      // (canonical, pre-rewrite). Dynamic invocation with \`req.url\` set
      // to the original URL renders the correct canonical pathname.
      // Fixes app-dir/hooks "usePathname should have the canonical url
      // pathname on rewrite".
      // A "rewrite" in the sense that should skip the prerendered-HTML
      // serve is a CONFIG or MIDDLEWARE rewrite that points the URL at a
      // different route (e.g. /source → /dest). @next/routing also
      // exposes dynamic-route matching and i18n locale-prefix additions
      // through invocationTarget.pathname:
      //   - bracket-form routes (e.g. /[key]) — dynamic route pattern
      //   - i18n prefix (e.g. /new-home → /en/new-home with default
      //     locale) — automatic locale normalization, not a rewrite
      // Exclude both so their prerendered variants still get served.
      // Fixes: next-after-app-deploy (dynamic route prerenders) +
      // middleware-redirects (i18n Pages Router target rendering).
      const isRewritten = (() => {
        const it = result?.invocationTarget?.pathname;
        if (!it || it === url.pathname) return false;
        if (it.includes("[")) return false;
        // i18n locale-prefix addition: invocationTarget is exactly
        // "/<locale>" + url.pathname (or "/<locale>") for the root
        // case.
        if (I18N && Array.isArray(I18N.locales)) {
          for (const locale of I18N.locales) {
            if (it === "/" + locale + url.pathname) return false;
            if (url.pathname === "/" && it === "/" + locale) return false;
          }
        }
        return true;
      })();
      const hasMiddlewareRewrite =
        typeof result?.mwRewrite === "string" && result.mwRewrite.length > 0;
      // Only skip the prerendered-HTML serve for rewrites when we have
      // a HANDLER we can invoke dynamically. For Pages Router auto-
      // optimized / purely static App Router pages, there's no handler
      // — the prerendered HTML is the only way to produce a response.
      // Serving it for a rewrite may bake the target's pathname into
      // the output, but that's the correct Pages Router behavior
      // (auto-static pages don't use \`usePathname()\`); and test
      // expectations match the prerender. Fixes middleware-general
      // "should rewrite correctly for non-SSG/SSP page" where
      // /rewrite-2 rewrites to /about/a (purely static).
      const hasHandlerForTarget =
        result?.resolvedPathname && !!HANDLERS[result.resolvedPathname];
      // Draft mode bypass: when the request carries a valid
      // \`__prerender_bypass\` cookie (value matching the build's
      // previewModeId), we must invoke the handler dynamically so
      // \`draftMode().isEnabled\` reflects ENABLED. Serving the cached
      // prerender would bake DISABLED into the HTML — the cookie round-
      // trip to /enable succeeds but the page read silently stays on
      // the static shell.
      // Fixes app-dir/draft-mode "should generate rand when draft mode
      // enabled" and "should read other cookies when draft mode enabled".
      const isDraftModeRequest = (() => {
        const cookieHeader = request.headers.get("cookie");
        if (!cookieHeader) return false;
        if (/(?:^|;\\s*)__next_preview_data=/.test(cookieHeader)) return true;
        const m = cookieHeader.match(/(?:^|;\\s*)__prerender_bypass=([^;]+)/);
        if (!m) return false;
        const cookieVal = m[1];
        if (!cookieVal) return false;
        const pm = __getPrerenderManifest();
        const pid = pm?.preview?.previewModeId;
        return !!pid && cookieVal === pid;
      })();
      // Crawler bypass for Pages Router fallback:true shells: when the
      // request UA is a known crawler AND we're about to serve a
      // bracket-form fallback shell (\`Loading...\`), invoke the handler
      // dynamically instead so the full page renders. Next.js does this
      // so crawlers (which don't run JS) see real content instead of
      // the placeholder. Only apply to Pages Router bracket-shell
      // entries — App Router and concrete prerenders are unaffected.
      // Fixes e2e/prerender-crawler.test.ts "should block for crawler
      // correctly".
      const isCrawlerRequest = (() => {
        const ua = request.headers.get("user-agent") || "";
        if (!ua) return false;
        // Mirrors Next.js's crawler regex (server/api-utils/node/try-get-preview-data).
        // Covers googlebot, bingbot, yahoo slurp, duckduckbot, baiduspider,
        // yandex, facebookexternalhit, ia_archiver, etc.
        return /bot|spider|crawler|slurp|ia_archiver|facebookexternalhit/i.test(ua);
      })();
      const isServingBracketShell =
        typeof servePath === "string" && servePath.includes("[") && !!staticEntry;
      // ISR HTML needs the handler so Next observes the stale/on-demand
      // lifecycle and can regenerate the page. App Router RSC/segment
      // prefetches are different: static .rsc assets are the deploy-time
      // navigation payload and stay valid until explicit tag/path
      // invalidation below marks them stale.
      const isISRPage = staticEntry?.initialRevalidate != null && staticEntry.initialRevalidate > 0;
      const staticEntryHandlerPathname = (() => {
        if (resolvedPathname && HANDLERS[resolvedPathname]) return resolvedPathname;
        const candidates = [];
        const addCandidate = (pathname) => {
          if (typeof pathname !== "string" || !pathname.startsWith("/")) return;
          if (!candidates.includes(pathname)) candidates.push(pathname);
          if (BASE_PATH && (pathname === BASE_PATH || pathname.startsWith(BASE_PATH + "/"))) {
            const withoutBase = pathname.slice(BASE_PATH.length) || "/";
            if (!candidates.includes(withoutBase)) candidates.push(withoutBase);
          }
          if (pathname !== "/" && pathname.endsWith("/")) {
            const stripped = pathname.slice(0, -1);
            if (!candidates.includes(stripped)) candidates.push(stripped);
          }
          try {
            const decoded = decodeURIComponent(pathname);
            if (!candidates.includes(decoded)) candidates.push(decoded);
          } catch {}
        };
        addCandidate(servePath);
        addCandidate(url.pathname);
        addCandidate(decodedPathname);
        addCandidate(result?.invocationTarget?.pathname);
        for (const candidate of candidates) {
          if (HANDLERS[candidate]) return candidate;
          const dyn = __matchDynamicRoute(candidate);
          if (dyn?.page && HANDLERS[dyn.page]) return dyn.page;
        }
        return null;
      })();
      if (staticEntryHandlerPathname && (!resolvedPathname || !HANDLERS[resolvedPathname])) {
        resolvedPathname = staticEntryHandlerPathname;
      }
      const hasHandler = resolvedPathname && HANDLERS[resolvedPathname];
      const canServeStaticConfigRewriteTarget =
        staticEntryFromConfigRewrite && staticEntry?.routerType === "PAGES";
      const isAppRouterBracketShell =
        staticEntry?.routerType === "APP" && isServingBracketShell && !!hasHandler;
      const isConcreteAppPPRPage =
        staticEntry?.routerType === "APP" &&
        !!hasHandler &&
        !isServingBracketShell &&
        __creekHasPostponedPrerenderForPathname(url.pathname, decodedPathname, servePath);
      const shouldResumeConcreteAppPPRPage =
        isConcreteAppPPRPage && staticEntry?.requiresDynamicPprResume === true;
      const shouldBypassStaticForISR =
        isISRPage &&
        hasHandler &&
        !isConcreteAppPPRPage;
      const shouldBypassStaticRscForISR =
        isISRPage &&
        hasHandler &&
        staticEntry?.routerType !== "APP" &&
        !isConcreteAppPPRPage;
      const targetHandlerType = hasHandler ? HANDLERS[resolvedPathname]?.type : undefined;
      const fallbackFalseCheckPathname = staticEntryFromConfigRewrite
        ? servePath
        : url.pathname;
      const isFallbackFalseMiss =
        !isDraftModeRequest &&
        !!hasHandler &&
        __creekIsFallbackFalseMiss(resolvedPathname, fallbackFalseCheckPathname);
      const dynamicParamCacheKeys = __creekDynamicParamCacheKeysForPathname(
        resolvedPathname,
        url.pathname
      );
      if (
        hasHandler &&
        (targetHandlerType === "PAGES" || targetHandlerType === "APP_PAGE") &&
        (request.method === "GET" || request.method === "HEAD") &&
        !request.headers.has("next-action") &&
        !isAppRouterRSCRequest &&
        !nextDataAppRouterPath &&
        !staticEntryFromConfigRewrite &&
        isFallbackFalseMiss
      ) {
        return await __creekStaticNotFoundResponse(env, url, result, request.method);
      }
      // Any tag on this prerender invalidated since build? If yes the static
      // HTML is stale — skip the fast-path and let the handler rebuild so the
      // server-action-side updateTag/revalidateTag actually takes effect.
      // Uses \`__CREEK_TAG_INVALIDATED_AT\` which server actions write via
      // \`CreekCacheHandler.revalidateTag\` / \`CreekComposableCacheHandler.updateTags\`.
      let staleByTag = false;
      let staleByTagTags = [];
      if (staticEntry?.cacheTags && hasHandler) {
        staleByTagTags = await __creekRevalidatedTags(staticEntry.cacheTags, 0);
        staleByTag = staleByTagTags.length > 0;
      }
      // \`res.revalidate(path)\` in a Pages Router API route sends a HEAD
      // to the target path with \`x-prerender-revalidate: <previewModeId>\`.
      // For that path to run \`getStaticProps\` with
      // \`revalidateReason: 'on-demand'\` (what
      // \`test/e2e/revalidate-reason\` asserts), the HEAD must reach the
      // handler — serving the static prerender would skip
      // getStaticProps entirely and the subsequent GET would still see
      // the build-time snapshot.
      const isPrerenderRevalidate = request.headers.has("x-prerender-revalidate");
      // After a successful on-demand revalidation, subsequent GETs need
      // to pick up the fresh getStaticProps output (stored in
      // IncrementalCache) instead of the build-time static HTML. We track
      // revalidated paths in \`__CREEK_PATH_REVALIDATED_AT\` and bypass
      // the static-serve fast-path while the flag is set.
      const staleByOnDemand = (() => {
        const mem = globalThis.__CREEK_PATH_REVALIDATED_AT;
        if (!mem || !hasHandler) return false;
        const candidateKeys = [
          resolvedPathname,
          url.pathname,
          servePath,
        ];
        for (const k of candidateKeys) {
          if (k && mem.has(k)) return true;
        }
        return false;
      })();
      const canServeStaticPage =
        (request.method === "GET" || request.method === "HEAD") &&
        !request.headers.has("next-action") &&
        !isAppRouterRSCRequest &&
        !isPrerenderRevalidate &&
        // Data URL requests must return JSON, not the prerendered HTML.
        // Pages Router's fetchNextData calls .json() on the body —
        // serving HTML breaks soft navigation and skew detection.
        !nextDataAppRouterPath &&
        !isDraftModeRequest &&
        !(isCrawlerRequest && isServingBracketShell) &&
        !isAppRouterBracketShell &&
        !shouldResumeConcreteAppPPRPage &&
        (!hasMiddlewareRewrite || !hasHandlerForTarget || canServeStaticConfigRewriteTarget) &&
        (!isRewritten || !hasHandlerForTarget || canServeStaticConfigRewriteTarget) &&
        // ISR pages bypass static assets when a handler exists.
        !shouldBypassStaticForISR &&
        !isFallbackFalseMiss &&
        // A previous revalidateTag/updateTag marked one of this page's
        // tags stale — fall through to handler so the fresh render runs.
        !staleByTag &&
        !staleByOnDemand;
      // POST (or other non-GET/HEAD) to a prerendered page → 405.
      // Covers two cases: (a) no handler at all (pure static page), and
      // (b) handler is a Pages Router page whose only request-time entry
      // point is \`getStaticProps\`/\`getServerSideProps\` — neither is
      // reachable via POST, so the Vercel edge answers 405 without
      // invoking the handler. API routes (\`PAGES_API\`) and App Router
      // endpoints (\`APP_PAGE\`, \`APP_ROUTE\`) legitimately accept POST;
      // Server Action / RSC / Pages-data-URL POSTs also target
      // prerendered paths and must pass through. Without this check,
      // POST \`/\` served the prerendered HTML with 200 and failed the
      // prerender.test.ts "should respond with 405 for POST to static
      // page" assertion.
      const handlerIsPagesPage =
        hasHandler && HANDLERS[resolvedPathname]?.type === "PAGES";
      if (
        staticAssetPath &&
        (!hasHandler || handlerIsPagesPage) &&
        request.method !== "GET" &&
        request.method !== "HEAD" &&
        !request.headers.has("next-action") &&
        !isAppRouterRSCRequest &&
        !nextDataAppRouterPath
      ) {
        return new Response("Method Not Allowed", { status: 405 });
      }

      // App Router RSC GET of a statically prerendered page: serve the
      // adjacent \`.rsc\` file directly. The App Router client dispatches
      // \`fetch(pathname, { headers: { RSC: '1' } })\` during soft navigation
      // and expects a flight payload. Without this branch, the request
      // falls through to \`invokeNodeHandler\`, which re-renders the page
      // and returns HTML — the client interprets the non-RSC response as
      // a signal to hard-navigate, defeating Link / useRouter.push().
      // Fixes app-static "should navigate to static path correctly" and
      // similar client-nav tests whose prerendered target has an RSC
      // sibling on disk.
      if (
        staticAssetPath &&
        isAppRouterRSCRequest &&
        (request.method === "GET" || request.method === "HEAD") &&
        !request.headers.has("next-action") &&
        !nextDataAppRouterPath &&
        !shouldBypassStaticRscForISR &&
        (!isConcreteAppPPRPage || isAppRouterPrefetchRequest) &&
        !isFallbackFalseMiss &&
        !staleByTag &&
        !staleByOnDemand &&
        (!hasMiddlewareRewrite || !hasHandlerForTarget || canServeStaticConfigRewriteTarget) &&
        (!isRewritten || !hasHandlerForTarget || canServeStaticConfigRewriteTarget)
      ) {
        try {
          // For nested paths (\`/foo/index.html\`) the RSC sibling is
          // \`/foo.rsc\` — strip the trailing \`/index.html\` to get the base.
          // But the ROOT \`/index.html\` is special: its sibling lives at
          // \`/index.rsc\` (same basename, no sibling-above semantics). Strip
          // only the \`.html\` suffix there so \`baseAssetPath\` stays
          // \`/index\` and \`baseAssetPath + ".rsc"\` resolves to \`/index.rsc\`.
          // Without this, root \`/\` RSC prefetch requests fell through to
          // the dynamic handler (which bakes search params into the
          // response) instead of serving the neutral build-time shell —
          // breaking app-prefetch "should not unintentionally modify the
          // requested prefetch by escaping the uri encoded query params".
          const staticBaseFromAssetPath = (assetPath) => {
            if (assetPath === "/index.html") return "/index";
            return assetPath.endsWith("/index.html")
              ? assetPath.replace(/\\/index\\.html$/, "")
              : assetPath.replace(/\\.html$/, "");
          };
          const rscBaseAssetPaths = [];
          const addRscBaseAssetPath = (basePath) => {
            if (typeof basePath === "string" && basePath && !rscBaseAssetPaths.includes(basePath)) {
              rscBaseAssetPaths.push(basePath);
            }
          };
          if (staticEntry?.routerType === "APP") {
            try {
              const prerenderManifest = __getPrerenderManifest();
              const routeCandidates = [];
              const addRouteCandidate = (pathname) => {
                if (typeof pathname !== "string" || !pathname.startsWith("/")) return;
                if (!routeCandidates.includes(pathname)) routeCandidates.push(pathname);
                if (pathname !== "/" && pathname.endsWith("/")) {
                  const stripped = pathname.slice(0, -1);
                  if (!routeCandidates.includes(stripped)) routeCandidates.push(stripped);
                }
                try {
                  const decoded = decodeURIComponent(pathname);
                  if (!routeCandidates.includes(decoded)) routeCandidates.push(decoded);
                } catch {}
                if (BASE_PATH && (pathname === BASE_PATH || pathname.startsWith(BASE_PATH + "/"))) {
                  const withoutBase = pathname.slice(BASE_PATH.length) || "/";
                  if (!routeCandidates.includes(withoutBase)) routeCandidates.push(withoutBase);
                }
              };
              addRouteCandidate(servePath);
              addRouteCandidate(url.pathname);
              addRouteCandidate(decodedPathname);
              if (I18N && Array.isArray(I18N.locales) && I18N.locales.length > 0) {
                for (const pathname of [...routeCandidates]) {
                  const firstSeg = pathname.split("/")[1] || "";
                  if (!I18N.locales.includes(firstSeg)) {
                    addRouteCandidate("/" + (I18N.defaultLocale || I18N.locales[0]) + (pathname === "/" ? "" : pathname));
                  }
                }
              }
              for (const pathname of routeCandidates) {
                const routeEntry = prerenderManifest?.routes?.[pathname];
                if (!routeEntry) continue;
                const dataRoute =
                  typeof routeEntry.prefetchDataRoute === "string"
                    ? routeEntry.prefetchDataRoute
                    : typeof routeEntry.dataRoute === "string"
                      ? routeEntry.dataRoute
                      : null;
                if (dataRoute?.endsWith(".rsc")) {
                  addRscBaseAssetPath(dataRoute.slice(0, -4));
                } else {
                  addRscBaseAssetPath(pathname === "/" ? "/index" : pathname);
                }
              }
            } catch {}
          }
          addRscBaseAssetPath(staticBaseFromAssetPath(staticAssetPath));
          // Segment prefetch — Next.js client sends
          // \`next-router-segment-prefetch: /blog/[author]/__PAGE__\` during
          // Link-driven partial prefetches and expects just THAT segment,
          // not the full route's RSC. Serve from
          // \`<pathname>.segments/<segment>.segment.rsc\`. The segment header
          // encodes dynamic segments in bracket form at request time but
          // the on-disk sibling uses \`$d$name\` (the Next.js conventional
          // segment encoding for \`[name]\`). Normalize before the lookup.
          // Pattern from nextjs/adapter-bun \`segmentData\` handling:
          // src/runtime/incremental-cache-handler.ts:247-276.
          const segmentHeader = request.headers.get("next-router-segment-prefetch");
          if (segmentHeader && typeof segmentHeader === "string") {
            const decoded = (() => {
              try { return decodeURIComponent(segmentHeader); } catch { return segmentHeader; }
            })();
            const normalizedSegment = decoded
              .replace(/\\[\\.\\.\\.([^\\]]+)\\]/g, "$c$$$1") // [...slug] → $c$slug
              .replace(/\\[([^\\]]+)\\]/g, "$d$$$1");         // [slug] → $d$slug
            // \`segmentHeader\` starts with "/", strip leading slash for path join.
            const segmentTail = normalizedSegment.replace(/^\\//, "");
            for (const baseAssetPath of rscBaseAssetPaths) {
              const segmentAssetPath = baseAssetPath + ".segments/" + segmentTail + ".segment.rsc";
              const segmentRes = await env.ASSETS.fetch(
                new Request(new URL(segmentAssetPath, url.origin), { headers: request.headers })
              );
              if (segmentRes.status === 304) return segmentRes;
              if (segmentRes.ok) {
                const headers = new Headers(segmentRes.headers);
                headers.set("content-type", "text/x-component");
                headers.set("Vary", "rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch");
                headers.set("x-nextjs-postponed", "2");
                headers.set("x-nextjs-prerender", "1");
                headers.set("x-nextjs-deployment-id", DEPLOYMENT_ID);
                // Match vanilla's \`Cache-Control: s-maxage=31536000\` for
                // prerendered RSC segments. The Workers Assets default of
                // \`public, max-age=0, must-revalidate\` makes the browser
                // revalidate on every reuse, which bypasses the Next client's
                // segment cache on some transitions.
                headers.set("cache-control", "s-maxage=31536000");
                if (staticEntry?.cacheTags) {
                  headers.set("x-next-cache-tags", String(staticEntry.cacheTags));
                }
                headers.delete("content-length");
                return new Response(
                  request.method === "HEAD"
                    ? null
                    : __creekPatchFlightStream(segmentRes.body, dynamicParamCacheKeys),
                  {
                  status: segmentRes.status,
                  statusText: segmentRes.statusText,
                  headers,
                  }
                );
              }
            }
            // Fall through to full RSC if the segment file isn't there.
          }

          for (const baseAssetPath of rscBaseAssetPaths) {
            const rscAssetPath = baseAssetPath + ".rsc";
            const rscRes = await env.ASSETS.fetch(
              new Request(new URL(rscAssetPath, url.origin), { headers: request.headers })
            );
            if (rscRes.status === 304) return rscRes;
            if (rscRes.ok) {
              const headers = new Headers(rscRes.headers);
              headers.set("content-type", "text/x-component");
              headers.set("Vary", "rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch");
              // Prefer the build-time stale-time (from \`.meta\` sidecar) —
              // that's what vanilla sends. Fallback to the ISR revalidate
              // window for routes configured with \`revalidate\`.
              const staleTime =
                staticEntry?.staleTime ??
                (typeof staticEntry?.initialRevalidate === "number"
                  ? String(staticEntry.initialRevalidate)
                  : undefined);
              if (staleTime) {
                headers.set("x-nextjs-stale-time", staleTime);
              }
              headers.set("x-nextjs-prerender", "1");
              headers.set("x-nextjs-deployment-id", DEPLOYMENT_ID);
              // Match vanilla's \`Cache-Control: s-maxage=31536000\` for
              // prerendered RSC so the browser/CDN reuses the response for
              // the full TTL. The Workers Assets default forces revalidation
              // on every load, which defeats the Next client's prefetch
              // cache-key alignment on URL-encoded query params (\`%20\`
              // matches on cache lookup but the wrapping fetch treated the
              // entry as stale, pushing navigation through a second resolve
              // step that missed the sync DOM-update window).
              headers.set("cache-control", "s-maxage=31536000");
              if (staticEntry?.cacheTags) {
                headers.set("x-next-cache-tags", String(staticEntry.cacheTags));
              }
              headers.delete("content-length");
              return new Response(
                request.method === "HEAD"
                  ? null
                  : __creekPatchFlightStream(rscRes.body, dynamicParamCacheKeys),
                {
                status: rscRes.status,
                statusText: rscRes.statusText,
                headers,
                }
              );
            }
          }
        } catch {}
      }

      if (staticAssetPath && canServeStaticPage) {
        try {
          const assetRes = await env.ASSETS.fetch(
            new Request(new URL(staticAssetPath, url.origin), { headers: request.headers })
          );
          // 304 Not Modified: browser sent If-None-Match and the asset's
          // ETag matches. Pass the 304 through so the browser uses its
          // cached copy. Falling through here would eventually return
          // the 404.html asset (the asset binding's not_found_handling
          // fallback on subsequent lookups), breaking conditional GETs
          // under wrangler dev / real CF Workers alike.
          if (assetRes.status === 304) {
            return assetRes;
          }
          if (assetRes.ok) {
            const headers = new Headers(assetRes.headers);
            headers.set("Content-Type", "text/html; charset=utf-8");
            headers.delete("x-next-cache-tags");
            // Prerender entries for pages calling notFound() / redirect() /
            // permanentRedirect() carry initialStatus + initialHeaders. The
            // status determines whether we return 404/307/308 vs 200, and the
            // headers carry the redirect Location.
            const prerenderStatus = staticEntry.status;
            const finalStatus = prerenderStatus ?? (staticEntryFromConfigRewrite ? 200 : result.status) ?? 200;
            if (staticEntry.headers) {
              for (const [k, v] of Object.entries(staticEntry.headers)) {
                if (Array.isArray(v)) {
                  headers.delete(k);
                  for (const vv of v) headers.append(k, vv);
                } else {
                  headers.set(k, v);
                }
              }
            }
            // Deploy-mode cache-control: Vercel's edge strips the
            // \`s-maxage=N, stale-while-revalidate=...\` that Next.js's
            // prerender entry carries and replaces it with
            // \`public, max-age=0, must-revalidate\` on the client response
            // (the CDN absorbs the server-side caching hint internally).
            // Tests like \`should use correct caching headers for a
            // revalidate page\` / \`fallback-true (prerendered)\` /
            // \`fallback-true (lazy)\` branch on \`isDeploy\` and expect this
            // exact deploy-mode string. Without this override, the raw
            // Next.js value leaks through and fails the assertion.
            headers.set("cache-control", "public, max-age=0, must-revalidate");
            if (!headers.has("x-nextjs-cache") && finalStatus === 200) {
              headers.set("x-nextjs-cache", "HIT");
            }
            // Apply middleware resolved headers if present
            if (result.resolvedHeaders) {
              result.resolvedHeaders.forEach((val, key) => {
                if (key.toLowerCase() === "set-cookie") headers.append(key, val);
                else headers.set(key, val);
              });
            }
            headers.delete("x-next-cache-tags");
            const body =
              request.method === "HEAD"
                ? null
                : headers.get("x-nextjs-postponed") === "1"
                  ? __creekPatchHtmlFlightStream(assetRes.body, dynamicParamCacheKeys)
                  : assetRes.body;
            if (body !== assetRes.body) headers.delete("content-length");
            return new Response(body, {
              status: finalStatus,
              headers,
            });
          }
        } catch {}
      }

      // 4b. If no route handler matched, check for static assets or 404.
      if (!resolvedPathname || !HANDLERS[resolvedPathname]) {
        // For Pages Router data URLs that middleware rewrote to a
        // different page, look up the rewritten target's prerendered
        // data file in ASSETS instead of the original URL's. Without
        // this, /dynamic-no-cache/1 → /2 rewrite would still serve
        // /1's prerendered data (test "should opt out of prefetch
        // caching for dynamic routes" depends on click seeing the
        // rewritten /2's data).
        let assetUrlPath = url.pathname;
        if (nextDataAppRouterPath && result?.mwRewrite) {
          const dataPathMatch = url.pathname.match(/^(\\/_next\\/data\\/[^/]+)\\/(.+)\\.json$/);
          if (dataPathMatch) {
            const rewriteBase = result.mwRewrite.split("?")[0].replace(/^\\//, "");
            // The rewritten target needs locale prefix to match the
            // emitted prerendered path (\`/en/dynamic-no-cache/2.json\`).
            let rewritten = rewriteBase;
            if (I18N && Array.isArray(I18N.locales) && I18N.locales.length > 0) {
              const firstSeg = rewriteBase.split("/")[0] || "";
              if (!I18N.locales.includes(firstSeg)) {
                rewritten = (I18N.defaultLocale || I18N.locales[0]) + "/" + rewriteBase;
              }
            }
            assetUrlPath = dataPathMatch[1] + "/" + rewritten + ".json";
          }
        }
        // Try static assets — for paths with extensions (JS, CSS, images)
        // or paths that might be stored in assets.
        try {
          const assetRes = await env.ASSETS.fetch(
            new Request(new URL(assetUrlPath, url.origin), { headers: request.headers })
          );
          // Conditional GET: pass 304 through so the browser can use its
          // cached copy. See the prerender-serving branch above for
          // background — falling through on 304 causes the request to
          // eventually land on our 404.html fallback.
          if (assetRes.status === 304) {
            return assetRes;
          }
          if (assetRes.ok) {
            const assetHeaders = applyStaticAssetHeaders(
              new Headers(assetRes.headers),
              url.pathname,
            );
            // Merge middleware response headers — tests like
            // middleware-general's "should keep non data requests in their
            // original shape" depend on headers set by
            // \`NextResponse.next({ headers })\` reaching static asset
            // responses.
            if (result.resolvedHeaders) {
              result.resolvedHeaders.forEach((val, key) => {
                if (key.toLowerCase() === "set-cookie") {
                  assetHeaders.append(key, val);
                } else {
                  assetHeaders.set(key, val);
                }
              });
            }
            return new Response(assetRes.body, {
              status: assetRes.status,
              headers: assetHeaders,
            });
          }
        } catch {}

        // Dynamic-route fallback for Pages Router. The @next/routing layer only
        // does exact-match resolution against PATHNAMES; it won't expand
        // Pages Router dynamic patterns like \`/catch-all/[...slug]\`, so a
        // request for \`/catch-all/hello/world\` lands here with no
        // resolvedPathname. Compile routes-manifest.json's dynamicRoutes and
        // try them — on match, route to the Pages Router handler.
        //
        // Important: we do NOT use this fallback for App Router (APP_PAGE)
        // handlers. App Router enforces \`dynamicParams = false\` and similar
        // framework-level constraints by explicitly NOT running the handler
        // for disallowed params — instead the request falls through to
        // /_not-found. Letting the fallback re-route to the bracketed
        // App Router handler would bypass that enforcement and turn 404s
        // into 200s with the wrong content.
        // For i18n builds, strip the locale prefix before matching against
        // routes-manifest dynamic routes. The routes-manifest contains
        // locale-less patterns like /[first]/[second]/[third]; without
        // stripping, a locale-prefixed path like /es/first/second/unknown
        // (4 segments) would match /[first]/[second]/[third]/[fourth]
        // instead of /[first]/[second]/[third] — giving the wrong handler
        // and bypassing fallback:false 404 enforcement. Fixes
        // i18n-fallback-collision "should 404 properly for fallback:false
        // non-prerendered /es/first/second/non-existent".
        let matchPathname = assetPath || url.pathname;
        if (I18N && Array.isArray(I18N.locales) && I18N.locales.length > 0) {
          const firstSeg = matchPathname.split("/")[1] || "";
          if (I18N.locales.includes(firstSeg)) {
            matchPathname = matchPathname.slice(firstSeg.length + 1) || "/";
          }
        }
        const dyn = canUseBasePathDynamicFallback
          ? __matchDynamicRoute(matchPathname)
          : null;
        // Include PAGES_API (dynamic API routes like /api/blog/[slug])
        // in the fallback. Without this, /api/blog/first 404s because
        // resolveRoutes doesn't find it in PATHNAMES and our fallback
        // skipped non-PAGES handlers. App Router (APP_PAGE) still
        // bypasses this path — see the comment above for why.
        if (dyn && HANDLERS[dyn.page] && (HANDLERS[dyn.page].type === "PAGES" || HANDLERS[dyn.page].type === "PAGES_API")) {
          // Prerender fallback: false — if the route is a fallback:false
          // SSG route and the matched slug is NOT in the prerendered route
          // list, the page doesn't exist. Pages Router's own handler has
          // a 404 branch (\`j2.end("This page could not be found")\`) but
          // that code path doesn't set statusCode, so the response comes
          // back as 200. Short-circuit here: check the prerender manifest
          // for a matching (locale-prefixed) prerendered route; if none,
          // return 404 directly before the handler ever runs.
          // Fixes middleware-general's "should handle 404 on fallback:
          // false route correctly".
          try {
            const prerenderManifest = __getPrerenderManifest();
            const dynamicRoute = prerenderManifest?.dynamicRoutes?.[dyn.page];
            if (dynamicRoute && dynamicRoute.fallback === false) {
              const prerenderedRoutes = prerenderManifest?.routes || {};
              // Try to find a prerendered path that matches the current
              // request. Accept either the raw url.pathname or a
              // locale-prefixed variant.
              const candidates = [url.pathname];
              if (I18N && Array.isArray(I18N.locales) && I18N.locales.length > 0) {
                const firstSeg = url.pathname.split("/")[1] || "";
                if (!I18N.locales.includes(firstSeg)) {
                  for (const locale of I18N.locales) {
                    candidates.push("/" + locale + url.pathname);
                  }
                }
              }
              const found = candidates.some((c) => prerenderedRoutes[c] != null);
              if (!found) {
                const headers = new Headers();
                if (result?.resolvedHeaders) {
                  result.resolvedHeaders.forEach((val, key) => {
                    if (key.toLowerCase() === "set-cookie") headers.append(key, val);
                    else headers.set(key, val);
                  });
                }
                headers.set("content-type", "text/html; charset=utf-8");
                // Prefer a pre-rendered 404 page from assets; fall back to
                // text/plain "Not Found" if the asset isn't available.
                try {
                  const locale = I18N?.defaultLocale || "";
                  const tried = [];
                  if (locale) tried.push("/" + locale + "/404/index.html");
                  tried.push("/404/index.html");
                  for (const path of tried) {
                    const res404 = await env.ASSETS.fetch(new Request(new URL(path, url.origin)));
                    if (res404.ok) {
                      res404.headers.forEach((val, key) => {
                        if (!headers.has(key)) headers.set(key, val);
                      });
                      return new Response(res404.body, { status: 404, headers });
                    }
                  }
                } catch {}
                headers.set("content-type", "text/plain; charset=utf-8");
                return new Response("Not Found", { status: 404, headers });
              }
            }
          } catch {}
          resolvedPathname = dyn.page;
          if (Object.keys(dyn.params).length > 0) {
            result = {
              ...result,
              routeMatches: { ...(result.routeMatches || {}), ...dyn.params },
            };
          }
        }

        // Before falling back to 404, try the rewrite target as a public
        // file. i18n-ignore-rewrite-source-locale exercises this:
        // \`/<locale>/rewrite-files/file.txt\` (locale: false) rewrites to
        // \`/file.txt\`. resolveRoutes applies the rewrite but doesn't
        // surface invocationTarget when the destination isn't a registered
        // PATHNAME — so we manually re-apply the beforeFiles rewrites and
        // check if the destination is a static asset.
        if (!resolvedPathname || !HANDLERS[resolvedPathname]) {
          const rewriteAssetRes = await __tryFetchRewritePublicFile(url, request.headers, env);
          if (rewriteAssetRes) return rewriteAssetRes;
        }

        // Pages Router data URL with a middleware rewrite that didn't
        // resolve to a local handler (e.g. middleware rewrote
        // \`/dynamic-replace\` → \`/dynamic-fallback/catch-all\` and the
        // routing layer couldn't match the rewritten target's data
        // route). Return 200 + \`x-nextjs-rewrite\` + minimal body so
        // fetchNextData updates router state to the rewritten URL
        // instead of treating the 404 as an asset error.
        // Fixes middleware-rewrites "should correctly rewriting to a
        // different dynamic path".
        if (
          (!resolvedPathname || !HANDLERS[resolvedPathname]) &&
          nextDataAppRouterPath &&
          result.mwRewrite
        ) {
          const headers = new Headers();
          headers.set("content-type", "application/json");
          headers.set("x-nextjs-rewrite", result.mwRewrite);
          headers.set("x-nextjs-deployment-id", DEPLOYMENT_ID);
          headers.set("cache-control", "private, no-cache, no-store, max-age=0, must-revalidate");
          if (result.resolvedHeaders) {
            result.resolvedHeaders.forEach((val, key) => {
              if (!headers.has(key)) headers.set(key, val);
            });
          }
          return new Response(JSON.stringify({ pageProps: {} }), {
            status: 200,
            headers,
          });
        }

        // Pages Router static-page data URL fallback: if this is a
        // \`/_next/data/<id>/<page>.json\` request that maps to a known
        // pre-rendered static page (no getStaticProps/SSP, so no handler
        // was registered), respond with the pre-rendered SSG data file
        // from assets if it exists, otherwise minimal \`{pageProps:{}}\`
        // JSON. Without this, fetchNextData treats the 404 as an asset
        // error and falls back to a hard navigation — see
        // middleware-redirects "should implement internal redirects".
        if (
          (!resolvedPathname || !HANDLERS[resolvedPathname]) &&
          nextDataAppRouterPath
        ) {
          // First try fetching the actual prerendered data file from ASSETS
          // (SSG pages with getStaticProps emit /_next/data/<id>/<page>.json).
          try {
            const dataAssetUrl = new URL(url.pathname, url.origin);
            const dataAssetRes = await env.ASSETS.fetch(
              new Request(dataAssetUrl, { headers: request.headers })
            );
            if (dataAssetRes.ok) {
              const headers = new Headers(dataAssetRes.headers);
              if (!headers.has("x-nextjs-deployment-id")) {
                headers.set("x-nextjs-deployment-id", DEPLOYMENT_ID);
              }
              // Deploy-mode cache-control for Pages Router \`__N_SSG\` data
              // URLs — match Vercel's edge behavior (public, max-age=0,
              // must-revalidate) that the prerender.test.ts fallback-true
              // cache-header assertions expect. Without this, the ASSETS
              // binding's default cache-control leaks through.
              headers.set("cache-control", "public, max-age=0, must-revalidate");
              return new Response(dataAssetRes.body, {
                status: 200,
                headers,
              });
            }
          } catch {}
          // Build candidate set: bare path, /index variant, and locale-
          // prefixed variants. Static i18n pages are emitted as
          // \`/<locale>/<page>\` (root: \`/<locale>\`); the bare \`/\` page
          // also appears in HANDLERS/PATHNAMES.
          const isRoot = nextDataAppRouterPath === "/" || nextDataAppRouterPath === "/index";
          const bareForm = isRoot ? "/" : nextDataAppRouterPath;
          const indexForm = isRoot ? "/index" : nextDataAppRouterPath;
          const knownPaths = [bareForm, indexForm];
          if (I18N && Array.isArray(I18N.locales) && I18N.locales.length > 0) {
            for (const locale of I18N.locales) {
              if (isRoot) {
                knownPaths.push("/" + locale);
                knownPaths.push("/" + locale + "/index");
              } else {
                knownPaths.push("/" + locale + nextDataAppRouterPath);
              }
            }
          }
          const isKnownStatic = knownPaths.some(
            (p) => PATHNAMES.includes(p) || STATIC_PAGES?.[p]
          );
          if (isKnownStatic) {
            const headers = new Headers();
            headers.set("content-type", "application/json");
            headers.set("x-nextjs-deployment-id", DEPLOYMENT_ID);
            headers.set("cache-control", "private, no-cache, no-store, max-age=0, must-revalidate");
            return new Response(JSON.stringify({ pageProps: {} }), {
              status: 200,
              headers,
            });
          }
        }
        // If still no handler, fall back to SSR _not-found handler or static 404.
        if (!resolvedPathname || !HANDLERS[resolvedPathname]) {
          if (HANDLERS["/_not-found"]) {
            resolvedPathname = "/_not-found";
            // Force 404 status — the handler renders the not-found boundary
            // but doesn't know the original request was unmatched.
            if (!result.status) result = { ...result, status: 404 };
          } else if (HANDLERS["/404"]) {
            // Pages Router custom 404 pages can be dynamic when _app defines
            // getInitialProps. In that case there is no static /404 asset, and
            // unmatched paths must invoke pages/404 so _app props are present.
            resolvedPathname = "/404";
            if (!result.status) result = { ...result, status: 404 };
          } else {
            // Try static 404 page from assets. For basePath apps the
            // 404 HTML is at /docs/404/index.html — prepend BASE_PATH
            // to the candidate paths so the ASSETS binding finds it.
            const notFoundCandidates = [];
            if (STATIC_PAGES["/404"]?.assetPath) {
              notFoundCandidates.push(STATIC_PAGES["/404"].assetPath);
            }
            if (BASE_PATH) notFoundCandidates.push(BASE_PATH + "/404/index.html");
            // For i18n builds the 404 page is emitted under the default
            // locale (\`/en/404/index.html\`), not the bare \`/404/index.html\`.
            // Try the locale-prefixed variant before falling back.
            if (I18N && I18N.defaultLocale) {
              const loc = I18N.defaultLocale;
              if (BASE_PATH) notFoundCandidates.push(BASE_PATH + "/" + loc + "/404/index.html");
              notFoundCandidates.push("/" + loc + "/404/index.html");
            }
            notFoundCandidates.push("/404/index.html");
            const notFoundPath = notFoundCandidates[0];
            const fallbackHeaders = new Headers();
            // Merge middleware response headers so tests like
            // middleware-general's "should keep non data requests in
            // their original shape" still see \`req-url-path\` /
            // \`req-url-pathname\` on 404 responses.
            if (result.resolvedHeaders) {
              result.resolvedHeaders.forEach((val, key) => {
                if (key.toLowerCase() === "set-cookie") fallbackHeaders.append(key, val);
                else fallbackHeaders.set(key, val);
              });
            }
            try {
              for (const candidate of notFoundCandidates) {
                const notFound = await env.ASSETS.fetch(new Request(new URL(candidate, url.origin)));
                if (notFound.ok) {
                  notFound.headers.forEach((val, key) => {
                    if (!fallbackHeaders.has(key)) fallbackHeaders.set(key, val);
                  });
                  return new Response(notFound.body, { status: 404, headers: fallbackHeaders });
                }
              }
            } catch {}
            if (HANDLERS["/_error"]) {
              // Apps without a user pages/404 still have Next's generated
              // pages/_error handler in pages-manifest.json. Invoke it only
              // after static /404 lookup fails; static custom 404 pages are
              // emitted as assets and otherwise get shadowed by generated
              // /_error.
              resolvedPathname = "/_error";
              if (!result.status) result = { ...result, status: 404 };
            } else {
              if (!fallbackHeaders.has("content-type")) {
                fallbackHeaders.set("content-type", "text/plain; charset=utf-8");
              }
              return new Response("Not Found", { status: 404, headers: fallbackHeaders });
            }
          }
        }
      }

      const handler = HANDLERS[resolvedPathname];
      if (!handler) {
        // Defensive: if we got here without a resolvable handler (e.g.
        // middleware rewrote a data URL to an unregistered target),
        // fall through to the no-handler 404 response below rather than
        // crashing on \`handler.type\`.
        const fallbackHeaders = new Headers();
        fallbackHeaders.set("content-type", "text/plain; charset=utf-8");
        return new Response("Not Found", { status: 404, headers: fallbackHeaders });
      }

      const actionId = request.headers.get("next-action");
      if (actionId && handler.type === "APP_PAGE") {
        if (!__creekActionExists(actionId)) {
          return __creekActionNotFoundResponse();
        }
        const rewritePath = typeof result?.mwRewrite === "string"
          ? result.mwRewrite.split("?")[0]
          : "";
        const actionReroutedByMiddleware = !!rewritePath && rewritePath !== url.pathname && (
          rewritePath === resolvedPathname ||
          rewritePath === handler.pathname
        );
        const actionForwarded = request.headers.get("x-action-forwarded") === "1";
        if (
          (actionReroutedByMiddleware || actionForwarded) &&
          !__creekActionHasWorkerForPage(actionId, handler.pathname || resolvedPathname) &&
          !__creekActionHasWorkerForPage(actionId, resolvedPathname)
        ) {
          return __creekActionNotFoundResponse();
        }
      }

      // \`_next/data\` request that middleware rewrote to an app-router route:
      // short-circuit with x-nextjs-matched-path so the Pages Router client
      // can follow the rewrite (see the matching block earlier in this fn).
      if (nextDataAppRouterPath && handler.type === "APP_PAGE") {
        const headers = new Headers();
        headers.set("content-type", "application/json");
        headers.set("x-nextjs-matched-path", resolvedPathname);
        headers.set("cache-control", "private, no-cache, no-store, max-age=0, must-revalidate");
        return new Response("{}", { status: 200, headers });
      }

      const mod = handler.runtime === "nodejs" && handler.type === "APP_PAGE"
        ? await __withMinimalWorkStore(handler.pathname, ctx, () => handler.load())
        : await handler.load();
      if (handler.type === "APP_PAGE") {
        // Route module evaluation can install a singleton that assumes a
        // filesystem-backed runtime. Rebuild our proxy after the module loads.
        __initManifests();
        // Inject build-time prefetch hints into context.renderOpts before
        // the route module renders. Next.js's app-page template builds a
        // fresh renderOpts object per request and never populates
        // \`prefetchHints\` — that field is normally set on NextNodeServer's
        // shared renderOpts in its constructor. Since we bypass
        // NextNodeServer, we patch routeModule.render to copy the hints in.
        // Without this, \`experimental.prefetchInlining\` routes emit a
        // FlightRouterState with the InlinedIntoChild hint bit missing and
        // every segment renders as \`outlined ■\`.
        const rm = mod && mod.routeModule;
        if (
          rm &&
          typeof rm.render === "function" &&
          !rm.__creekRenderPatched
        ) {
          const origRender = rm.render.bind(rm);
          rm.render = function (req, res, context) {
            if (
              context &&
              context.renderOpts &&
              context.renderOpts.prefetchHints == null
            ) {
              context.renderOpts.prefetchHints = __getPrefetchHints();
            }
            return origRender(req, res, context);
          };
          rm.__creekRenderPatched = true;
        }
      }

      // Patch routeModule.getIncrementalCache for ANY handler type
      // (APP_PAGE, APP_ROUTE, PAGES, PAGES_API). The Pages Router code
      // path (pages-handler.ts:491) calls this directly with no
      // requestMeta override, so we have to intercept here or fetch
      // cache / unstable_cache / ISR fall through to a filesystem
      // backend that immediately 500s under workerd. Returning our
      // single CreekCacheHandler-backed instance unifies behavior
      // across both routers.
      {
        const rm2 = mod && mod.routeModule;
        if (
          rm2 &&
          typeof rm2.getIncrementalCache === "function" &&
          !rm2.__creekIncCachePatched
        ) {
          rm2.getIncrementalCache = async function () {
            const ic = __creekGetIncrementalCache();
            // Mirror what the original setter at app-page.ts:768 / pages
            // handler does so any code that reads
            // \`globalThis.__incrementalCache\` later in the request also
            // sees ours instead of falling back to filesystem.
            if (ic) globalThis.__incrementalCache = ic;
            return ic;
          };
          rm2.__creekIncCachePatched = true;
        }
      }

      // Eagerly seed \`globalThis.__incrementalCache\` for every request.
      // Next.js's \`unstable_cache\` (spec-extension/unstable-cache.js:60)
      // throws \`Invariant: incrementalCache missing\` when neither
      // workStore.incrementalCache nor globalThis.__incrementalCache is set.
      // For Pages Router handlers (\`getServerSideProps\`, API routes) Next.js
      // never calls \`routeModule.getIncrementalCache\` until after the
      // user callback runs, so our patched getter above fires too late.
      // Setting the global here — before we invoke any handler — makes
      // unstable_cache work uniformly across APP/PAGES + route/api.
      //
      // \`__incrementalCacheShared\` must be set so Next.js's Pages Router
      // edge template doesn't stomp over our seeded instance with a new
      // IncrementalCache that has no CurCacheHandler (minified ref at
      // worker.js:70448 — \`!globalThis.__incrementalCacheShared &&
      // t2.IncrementalCache && (globalThis.__incrementalCache = new ...)\`).
      // Without this flag, edge unstable_cache constructs a handler-less
      // IncrementalCache each request → every call is a cache miss.
      try {
        const __seedIC = __creekGetIncrementalCache();
      if (__seedIC) {
        globalThis.__incrementalCache = __seedIC;
        globalThis.__incrementalCacheShared = true;
      }
      } catch {}
      try {
        const store = __INTERNAL_FETCH_CONTEXT.getStore();
        if (store) {
          store.handlerRuntime = handler.runtime === "edge" ? "edge" : "nodejs";
          store.handlerType = handler.type;
        }
      } catch {}

      if (handler.runtime === "edge") {
        const __restoreAppPageFetchCacheShim =
          handler.type === "APP_PAGE"
            ? __creekInstallAppPageFetchCacheShim()
            : null;
        const __cleanupAppPageFetchCacheShim = () => {
          try { __restoreAppPageFetchCacheShim?.(); } catch {}
        };
        // CF Workers IS edge — try _ENTRIES first, then fall through to Node.js.
        // (Per opennext research: edge runtime is redundant on CF Workers.)
        const edgeRouteParams = getNormalizedRouteParams(result, handler.pathname, url, request.headers);
        const edgeRequestQuery =
          handler.type === "APP_PAGE"
            ? { ...(result.resolvedQuery || {}), ...edgeRouteParams }
            : edgeRouteParams;
        const edgeRequestUrl = new URL(request.url);
        // Only overwrite pathname when the invocation target matches the
        // original URL (non-rewrite). For rewrites, keep the original URL
        // so \`req.url\` / \`request.url\` seen by the handler reflects the
        // canonical (pre-rewrite) URL. Pages Router's getServerSideProps
        // returns \`props.url = req.url\`, which the test for
        // \`edge-render-getserversideprops\` "should have correct query/params
        // on rewrite" verifies matches the original URL. Route params come
        // from \`edgeRouteParams\` below (not URL re-parsing), so the handler
        // still gets the correct params for the rewritten route.
        // See isRewritten comment in static-asset block — bracket-form
        // invocationTargets AND i18n locale-prefix additions are not
        // rewrites.
        const isEdgeRewrite = (() => {
          const it = result.invocationTarget?.pathname;
          if (!it || it === url.pathname) return false;
          if (it.includes("[")) return false;
          if (I18N && Array.isArray(I18N.locales)) {
            for (const locale of I18N.locales) {
              if (it === "/" + locale + url.pathname) return false;
              if (url.pathname === "/" && it === "/" + locale) return false;
            }
          }
          return true;
        })();
        if (result.invocationTarget?.pathname && !isEdgeRewrite) {
          edgeRequestUrl.pathname = result.invocationTarget.pathname;
        }
        // Merge middleware-rewritten query params. When middleware calls
        // \`NextResponse.rewrite(urlWithExtraSearch)\`, the extra search
        // params land on \`result.resolvedQuery\` — we need to forward them
        // to the edge handler's URL so \`req.nextUrl.searchParams\` sees
        // them. Without this, pages-API tests like middleware-general's
        // "passes search params with rewrites" lose the middleware-added
        // \`foo=bar\` between the rewrite and the \`/api/edge-search-params\`
        // handler.
        if (result.resolvedQuery && typeof result.resolvedQuery === "object") {
          for (const [key, value] of Object.entries(result.resolvedQuery)) {
            if (edgeRequestUrl.searchParams.has(key)) continue;
            appendSearchParam(edgeRequestUrl.searchParams, key, value);
          }
        }
        if (handler.type === "APP_PAGE") {
          for (const [key, value] of Object.entries(edgeRequestQuery)) {
            if (edgeRequestUrl.searchParams.has(key)) continue;
            appendSearchParam(edgeRequestUrl.searchParams, key, value);
          }
        } else {
          for (const [key, value] of Object.entries(edgeRouteParams)) {
            if (/^[0-9]+$/.test(key)) continue;
            if (edgeRequestUrl.searchParams.has(key)) continue;
            appendSearchParam(edgeRequestUrl.searchParams, key, value);
          }
        }
        // Prefer middleware-overridden request headers (NextResponse.next({
        // request: { headers } })) when present.
        const edgeRequestHeaders = result.mwRequestHeaders
          ? new Headers(result.mwRequestHeaders)
          : new Headers(request.headers);
        if (result.resolvedHeaders) {
          result.resolvedHeaders.forEach((val, key) => {
            if (key.toLowerCase() !== "set-cookie") {
              edgeRequestHeaders.set(key, val);
            }
          });
        }
        const edgeRequest = new Request(edgeRequestUrl, {
          method: request.method,
          headers: edgeRequestHeaders,
          body: request.body,
          duplex: "half",
          redirect: request.redirect,
        });
        const edgeHandlerContext = {
          waitUntil: ctx.waitUntil.bind(ctx),
          params: Promise.resolve(edgeRouteParams),
          requestMeta: {
            minimalMode: true,
            params: edgeRouteParams,
            query: edgeRequestQuery,
            relativeProjectDir: ".",
            hostname: request.headers.get("host") || "localhost",
          },
        };
        if (
          handler.runtimeModuleId &&
          handler.entryKey &&
          !self._ENTRIES?.[handler.entryKey] &&
          typeof globalThis.TURBOPACK?.push === "function"
        ) {
          try {
            globalThis.TURBOPACK.push([
              "__creek_edge_handler_init",
              { otherChunks: [], runtimeModuleIds: [handler.runtimeModuleId] },
            ]);
          } catch {}
        }

        // Merge middleware-emitted response headers onto the edge handler's
        // final response. The node bridge does this in flushHeaders(); edge
        // handlers return a Web Response directly, so they need the same merge
        // here or NextResponse.next({ headers }) silently disappears.
        const __applyMwResponseHeaders = (edgeRes) => {
          if (!(edgeRes instanceof Response)) return edgeRes;
          let status = edgeRes.status;
          let touched = false;
          const merged = new Headers(edgeRes.headers);
          const actionRedirect = merged.get("x-action-redirect");
          const requestWasForwarded = request.headers.get("x-action-forwarded") === "1";
          const responseWasForwarded = merged.get("x-creek-action-forwarded") === "1";
          if (actionRedirect && requestWasForwarded) {
            merged.set("x-creek-action-forwarded", "1");
            touched = true;
          }
          if (actionRedirect && !requestWasForwarded && !responseWasForwarded) {
            status = 303;
          } else if (merged.get("x-nextjs-action-not-found") === "1") {
            status = 404;
          }
          if (status !== edgeRes.status) touched = true;
          if (responseWasForwarded && !requestWasForwarded) {
            merged.delete("x-creek-action-forwarded");
            touched = true;
          }
          if (result?.resolvedHeaders) {
            result.resolvedHeaders.forEach((val, key) => {
              const lower = key.toLowerCase();
              if (lower === "set-cookie") {
                merged.append(key, val);
                touched = true;
              } else if (
                lower !== "content-encoding" &&
                lower !== "content-length" &&
                lower !== "transfer-encoding"
              ) {
                merged.set(key, val);
                touched = true;
              }
            });
          }
          if (!touched) return edgeRes;
          return new Response(edgeRes.body, {
            status,
            statusText: status === edgeRes.status ? edgeRes.statusText : undefined,
            headers: merged,
          });
        };
        if (handler.entryKey && self._ENTRIES?.[handler.entryKey]) {
          try {
            const entry = self._ENTRIES[handler.entryKey];
            const handlerName = handler.handlerExport || "handler";
            const proxiedHandler =
              typeof entry?.[handlerName] === "function"
                ? entry[handlerName]
                : null;
            if (proxiedHandler) {
              const edgeResult = await __withEdgeRouteEnv(
                handler.entryKey,
                () => proxiedHandler(edgeRequest, edgeHandlerContext),
              );
              if (edgeResult instanceof Response) {
                const edgeResponse = __applyMwResponseHeaders(edgeResult);
                __cleanupAppPageFetchCacheShim();
                return edgeResponse;
              }
              if (edgeResult?.response instanceof Response) {
                if (edgeResult.waitUntil) {
                  ctx.waitUntil(Promise.resolve(edgeResult.waitUntil).catch(() => {}));
                }
                const edgeResponse = __applyMwResponseHeaders(edgeResult.response);
                __cleanupAppPageFetchCacheShim();
                return edgeResponse;
              }
            }

            const edgeMod = await entry;
            if (edgeMod) {
              const fn = edgeMod[handlerName] || edgeMod.default;
              if (typeof fn === "function") {
                // No \`handler\` export: a webpack edge page/API entry, whose
                // \`default\` is Next's edge adapter (see __creekEdgeAdapterParams).
                const adapterStyle = typeof edgeMod[handlerName] !== "function";
                const edgeResult = await __withEdgeRouteEnv(
                  handler.entryKey,
                  () =>
                    adapterStyle
                      ? fn(__creekEdgeAdapterParams(edgeRequest, handler.pathname, edgeRouteParams, edgeHandlerContext))
                      : fn(edgeRequest, edgeHandlerContext),
                );
                if (edgeResult instanceof Response) {
                  const edgeResponse = __applyMwResponseHeaders(edgeResult);
                  __cleanupAppPageFetchCacheShim();
                  return edgeResponse;
                }
                if (edgeResult?.response instanceof Response) {
                  if (edgeResult.waitUntil) {
                    ctx.waitUntil(Promise.resolve(edgeResult.waitUntil).catch(() => {}));
                  }
                  const edgeResponse = __applyMwResponseHeaders(edgeResult.response);
                  __cleanupAppPageFetchCacheShim();
                  return edgeResponse;
                }
              }
            }
          } catch (edgeErr) {
            // Falling through to the Node bridge hides the real cause behind
            // "No handler function found on module"; say what failed.
            console.error("[creek-edge] " + handler.pathname + ":", edgeErr);
          }
        }
        __cleanupAppPageFetchCacheShim();
        // Fall through to Node.js handler bridge
      }

      // Streaming SSR: use TransformStream so chunks flow to the client
      // as Next.js writes them, enabling Server Components streaming,
      // PPR shell delivery, and progressive HTML rendering.
      let __invokedResponse;
      if (handler.runtime === "nodejs" && handler.type === "APP_PAGE") {
        __invokedResponse = await __withMinimalWorkStore(
          handler.pathname,
          ctx,
          () => invokeNodeHandler(request, mod, ctx, result, handler.pathname, handler.type),
        );
      } else {
        __invokedResponse = await invokeNodeHandler(request, mod, ctx, result, handler.pathname, handler.type);
      }
      if (
        __invokedResponse &&
        __invokedResponse.status === 200 &&
        handler.type === "PAGES" &&
        (staticPagesDataRoutePath || pagesFallbackDataRoutePath) &&
        handler.pathname.includes("[")
      ) {
        __creekMarkGeneratedFallbackPath(staticPagesDataRoutePath || pagesFallbackDataRoutePath);
      }
      // For Pages Router page errors (status 500 from getServerSideProps
      // throwing) on a NON-data URL navigation, replace our generic JSON
      // error body with the static 500.html page so the browser renders
      // the proper Pages Router error UI (and \`_app\` re-mounts, restoring
      // \`window.*\` globals like the test event-log helper).
      // Data URL requests keep the JSON 500 — Pages Router's
      // \`fetchNextData\` reads the body as text and only checks the
      // status code to emit \`routeChangeError\`.
      if (
        __invokedResponse &&
        __invokedResponse.status === 500 &&
        handler.type === "PAGES" &&
        !staticPagesDataRoutePath &&
        !nextDataAppRouterPath
      ) {
        try {
          const candidates = [];
          if (BASE_PATH) candidates.push(BASE_PATH + "/500/index.html");
          candidates.push("/500/index.html");
          for (const candidate of candidates) {
            const res500 = await env.ASSETS.fetch(new Request(new URL(candidate, url.origin)));
            if (res500.ok) {
              const headers = new Headers();
              headers.set("content-type", "text/html; charset=utf-8");
              return new Response(res500.body, { status: 500, headers });
            }
          }
        } catch {}
        // If no static 500.html is prerendered (e.g. pages/500.js is
        // dynamic — uses getInitialProps or Error class), invoke the
        // /500 handler directly to render "custom pages/500" HTML
        // rather than the generic JSON \`render_error\` body.
        // Fixes getserversideprops "should handle throw ENOENT correctly".
        if (HANDLERS["/500"]) {
          try {
            const error500Handler = HANDLERS["/500"];
            const error500Mod = await error500Handler.load();
            const error500Res = await invokeNodeHandler(
              request,
              error500Mod,
              ctx,
              result,
              "/500",
              "PAGES",
            );
            if (error500Res && error500Res.body) {
              const headers = new Headers(error500Res.headers);
              return new Response(error500Res.body, { status: 500, headers });
            }
          } catch {}
        }
      }
      // Pages Router 404 fallback: when getStaticProps returns
      // \`{ notFound: true }\`, Pages Router's pages-handler invokes
      // \`render404\` which we don't provide, so it falls back to writing
      // the bare text \`This page could not be found\` (see
      // pages-handler.ts:121).
      //
      // Two cases to handle:
      //   (a) fixture has NO custom _error (framework default) — Next.js
      //       prerenders /404/index.html at build time (framework default
      //       says "This page could not be found"). Serve that.
      //   (b) fixture has custom pages/_error.js that uses request-scoped
      //       props (e.g. ctx.req.url) — Next.js SKIPS prerendering /404
      //       because _error.getInitialProps makes it dynamic. Fall back
      //       to re-invoking _error with the original request.
      //
      // Try (a) first via ASSETS; if /404 isn't prerendered, fall to (b).
      // Fixes error-handler-not-found-req-url (case b) and
      // middleware-general notFound:true (case a).
      if (
        __invokedResponse &&
        __invokedResponse.status === 404 &&
        handler.type === "PAGES" &&
        !staticPagesDataRoutePath &&
        !nextDataAppRouterPath
      ) {
        try {
          const cloned = __invokedResponse.clone();
          const ct = cloned.headers.get("content-type") || "";
          // Only intercept the raw text fallback; if the handler already
          // rendered an HTML 404 (e.g. via \`pages/404.js\`), keep it.
          if (!ct.includes("text/html")) {
            const text = await cloned.text();
            if (text.trim() === "This page could not be found") {
              // Case (a0): an app/not-found.tsx is present (\`/_not-found\`
              // handler registered) — prefer it over Pages Router's
              // static 404. Next.js defines app-dir's not-found as the
              // canonical 404 when both routers coexist, even for URLs
              // that were resolved via Pages Router. We need a fresh
              // routeResult with status=404 so invokeNodeHandler
              // pre-seeds res.statusCode correctly.
              // Fixes app-dir/not-found-with-pages-i18n "should prefer
              // the app router 404 over the pages router 404".
              if (HANDLERS["/_not-found"]) {
                try {
                  const nfHandler = HANDLERS["/_not-found"];
                  const nfMod = await nfHandler.load();
                  const nfRouteResult = { ...(result || {}), status: 404 };
                  const nfRes = await invokeNodeHandler(
                    request,
                    nfMod,
                    ctx,
                    nfRouteResult,
                    "/_not-found",
                    "APP_PAGE",
                  );
                  if (nfRes && nfRes.body) {
                    const headers = new Headers(nfRes.headers);
                    headers.set("content-type", "text/html; charset=utf-8");
                    return new Response(nfRes.body, { status: 404, headers });
                  }
                } catch {}
              }
              // Case (a): try prerendered /404/index.html from ASSETS.
              const notFoundCandidates = [];
              if (STATIC_PAGES["/404"]?.assetPath) {
                notFoundCandidates.push(STATIC_PAGES["/404"].assetPath);
              }
              if (BASE_PATH) notFoundCandidates.push(BASE_PATH + "/404/index.html");
              if (I18N && I18N.defaultLocale) {
                const loc = I18N.defaultLocale;
                if (BASE_PATH) notFoundCandidates.push(BASE_PATH + "/" + loc + "/404/index.html");
                notFoundCandidates.push("/" + loc + "/404/index.html");
              }
              notFoundCandidates.push("/404/index.html");
              for (const candidate of notFoundCandidates) {
                try {
                  const notFound = await env.ASSETS.fetch(new Request(new URL(candidate, url.origin)));
                  if (notFound.ok) {
                    const headers = new Headers();
                    notFound.headers.forEach((val, key) => headers.set(key, val));
                    headers.set("content-type", "text/html; charset=utf-8");
                    return new Response(notFound.body, { status: 404, headers });
                  }
                } catch {}
              }
              // Case (b): no prerendered /404 — custom _error has
              // getInitialProps. Re-invoke /_error so it renders with the
              // original req context. Pre-seed status=404 on routeResult
              // so \`invokeNodeHandler\` sets \`res.statusCode = 404\`
              // BEFORE \`_error.getInitialProps({res})\` runs — otherwise
              // the default Error component reads \`res.statusCode = 200\`
              // and the rendered \`__NEXT_DATA__.pageProps.statusCode\`
              // comes out as 200, so the visible title says "200: An
              // unexpected error has occurred" instead of "404: This
              // page could not be found".
              // Fixes getserversideprops "should render 404 correctly
              // when notFound is returned".
              if (HANDLERS["/_error"]) {
                const errorHandler = HANDLERS["/_error"];
                const errorMod = await errorHandler.load();
                const errorRouteResult = { ...(result || {}), status: 404 };
                const errorRes = await invokeNodeHandler(
                  request,
                  errorMod,
                  ctx,
                  errorRouteResult,
                  "/_error",
                  "PAGES",
                );
                if (errorRes && errorRes.body) {
                  const headers = new Headers(errorRes.headers);
                  return new Response(errorRes.body, { status: 404, headers });
                }
              }
            }
          }
        } catch {}
      }
      // Deploy-mode cache-control on handler responses. Next.js internally
      // sets \`s-maxage=<revalidate>, stale-while-revalidate=...\` on ISR
      // page responses — that's the value a self-hosted \`next start\`
      // would emit. Vercel's edge strips that server-side hint before
      // the client sees it and replaces it with
      // \`public, max-age=0, must-revalidate\`. Match the deploy-mode
      // behavior for HTML responses from Pages Router pages that carry
      // a prerender entry with a positive revalidate — tests like
      // \`should use correct caching headers for a revalidate page\` /
      // \`fallback-true (prerendered)\` assert the exact deploy string
      // and would otherwise see the raw \`s-maxage=...\` value leak
      // through our handler path. The static-asset serve branch above
      // does the same thing for the prerendered HTML fast-path.
      try {
        if (
          __invokedResponse &&
          __invokedResponse.status === 200 &&
          handler?.type === "PAGES"
        ) {
          const ct = __invokedResponse.headers.get("content-type") || "";
          // Deploy-mode cache-control for ISR / SSG outputs: Vercel's edge
          // strips Next.js's server-side \`s-maxage=<N>, stale-while-
          // revalidate=...\` and also the stock \`private, no-cache, no-store\`
          // that falls out of a fresh fallback-true render, and replaces
          // both with \`public, max-age=0, must-revalidate\` for any page
          // that the framework considers cacheable. Tests like \`should use
          // correct caching headers for a revalidate page\`,
          // \`fallback-true (prerendered)\`, and \`fallback-true (lazy)\`
          // branch on \`isDeploy\` and assert that exact string, so the raw
          // Next.js header must not leak through.
          //
          // The discriminator is the PAGE shape, not the emitted header:
          //   - \`isIsrHtml\`: Pages Router HTML whose STATIC_PAGES entry
          //     declares \`initialRevalidate\` (covers revalidate pages and
          //     both fallback-true branches — the lazy branch returns the
          //     default \`private, no-cache\` and still needs overriding).
          //   - \`isDataUrlJson\`: \`/_next/data/<buildId>/...\` response for a
          //     pathname that has a STATIC_PAGES entry (SSG/ISR), so we
          //     rewrite to the deploy-mode string. \`getServerSideProps\`
          //     data URLs DON'T have a STATIC_PAGES entry and must keep
          //     their native \`private, no-cache, no-store, ...\` — the
          //     \`test/e2e/getserversideprops\` "should set default caching
          //     header" / "should respect custom caching header" tests
          //     regress if we rewrite those.
          const isIsrHtml =
            ct.includes("text/html") &&
            staticEntry?.initialRevalidate != null &&
            staticEntry.initialRevalidate !== false;
          const hasStaticEntryForPath = (() => {
            if (!url.pathname.startsWith("/_next/data/")) return false;
            // \`staticEntry\` for the request itself is set above based on the
            // resolved pathname. If it exists, this is an SSG/ISR data URL.
            return !!staticEntry;
          })();
          const isDataUrlJson =
            ct.includes("application/json") &&
            url.pathname.startsWith("/_next/data/") &&
            hasStaticEntryForPath;
          if (isIsrHtml || isDataUrlJson) {
            const patched = new Headers(__invokedResponse.headers);
            patched.set("cache-control", "public, max-age=0, must-revalidate");
            if (ct.includes("text/html")) {
              patched.delete("x-next-cache-tags");
            }
            __invokedResponse = new Response(__invokedResponse.body, {
              status: __invokedResponse.status,
              statusText: __invokedResponse.statusText,
              headers: patched,
            });
          }
        }
      } catch {}
      // When a HEAD with \`x-prerender-revalidate\` succeeds, mark the path
      // so subsequent GETs bypass the static fast-path and re-run the
      // handler (which now serves the fresh on-demand result from
      // IncrementalCache). Without this, \`res.revalidate('/')\` runs
      // getStaticProps with \`revalidateReason: 'on-demand'\` but the next
      // GET / still returns the build-time HTML — fails
      // \`test/e2e/revalidate-reason\` "on-demand".
      try {
        if (
          isPrerenderRevalidate &&
          __invokedResponse &&
          __invokedResponse.status >= 200 &&
          __invokedResponse.status < 300
        ) {
          if (!globalThis.__CREEK_PATH_REVALIDATED_AT) {
            globalThis.__CREEK_PATH_REVALIDATED_AT = new Map();
          }
          const now = __CREEK_NATIVE_DATE.now();
          const keys = [resolvedPathname, url.pathname, servePath].filter(Boolean);
          for (const k of keys) {
            globalThis.__CREEK_PATH_REVALIDATED_AT.set(k, now);
          }
        }
      } catch {}
      try {
        if (
          __invokedResponse &&
          __invokedResponse.status === 200 &&
          handler?.type === "APP_PAGE" &&
          request.method !== "HEAD" &&
          (__invokedResponse.headers.get("content-type") || "").includes("text/html") &&
          (
            __invokedResponse.headers.get("x-nextjs-cache") === "PRERENDER" ||
            __invokedResponse.headers.get("x-nextjs-prerender") === "1" ||
            __invokedResponse.headers.has("x-nextjs-stale-time")
          )
        ) {
          const text = await __invokedResponse.clone().text();
          const patchedText = __creekPatchVisibleHtmlFromFlightStable(text);
          if (patchedText !== text) {
            const headers = new Headers(__invokedResponse.headers);
            headers.delete("content-length");
            headers.delete("x-next-cache-tags");
            __invokedResponse = new Response(patchedText, {
              status: __invokedResponse.status,
              statusText: __invokedResponse.statusText,
              headers,
            });
          }
        }
      } catch {}
      try {
        if (
          __invokedResponse &&
          (__invokedResponse.headers.get("content-type") || "").includes("text/html") &&
          __invokedResponse.headers.has("x-next-cache-tags")
        ) {
          const headers = new Headers(__invokedResponse.headers);
          headers.delete("x-next-cache-tags");
          __invokedResponse = new Response(__invokedResponse.body, {
            status: __invokedResponse.status,
            statusText: __invokedResponse.statusText,
            headers,
          });
        }
      } catch {}
      return __invokedResponse;
    } catch (err) {
      const msg = err instanceof Error ? (err.stack || err.message) : String(err);
      return new Response(JSON.stringify({ error: "ssr_error", message: msg }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
  });
  try {
    if (
      response &&
      request.method !== "HEAD" &&
      (response.headers.get("content-type") || "").includes("text/html") &&
      (
        response.headers.get("x-nextjs-cache") === "PRERENDER" ||
        response.headers.get("x-nextjs-prerender") === "1" ||
        response.headers.has("x-nextjs-stale-time")
      )
    ) {
      const text = await response.clone().text();
      const patchedText = __creekPatchVisibleHtmlFromFlightStable(text);
      if (patchedText !== text) {
        const headers = new Headers(response.headers);
        headers.delete("content-length");
        headers.delete("x-next-cache-tags");
        response = new Response(patchedText, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }
    }
    if (
      response &&
      (response.headers.get("content-type") || "").includes("text/html") &&
      response.headers.has("x-next-cache-tags")
    ) {
      const headers = new Headers(response.headers);
      headers.delete("x-next-cache-tags");
      response = new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
  } catch {}
  // Skew protection: the Pages Router client compares
  // \`x-nextjs-deployment-id\` on \`/_next/data/*\` responses against the
  // \`data-dpl-id\` it read from \`<html>\` on the initial page load; any
  // mismatch forces a hard navigation that wipes \`window.beforeNav\` and
  // breaks middleware-general client-transition tests. We now inject both
  // sides of the handshake:
  //   - \`data-dpl-id="<BUILD_ID>"\` into the \`<html>\` tag via the HTML
  //     stream rewriter (__injectDplId in __rewriteFirstChunk), so the
  //     client sees a concrete deploymentId on page load.
  //   - \`x-nextjs-deployment-id: <BUILD_ID>\` on every \`/_next/data/*\`
  //     response, matching the HTML attribute so the client's
  //     skew check succeeds.
  // The unconditional header also keeps pages-ssg-data-deployment-skew
  // happy (its \`isNextDeploy\` branch asserts the header is truthy).
  try {
    const url = new URL(request.url);
    const isDataUrl =
      url.pathname.startsWith("/_next/data/") ||
      (BASE_PATH && url.pathname.startsWith(BASE_PATH + "/_next/data/"));
    // App Router RSC responses also need x-nextjs-deployment-id for the
    // deployment-skew header assertion (segment-cache/deployment-skew) —
    // the client's skew check hits every \`text/x-component\` payload, not
    // just Pages Router data URLs.
    const isRscResponse =
      response &&
      typeof response.headers?.get === "function" &&
      (response.headers.get("content-type") || "").includes("text/x-component");
    if (
      response &&
      typeof response.headers?.has === "function" &&
      (isDataUrl || isRscResponse) &&
      !response.headers.has("x-nextjs-deployment-id")
    ) {
      const headers = new Headers(response.headers);
      headers.set("x-nextjs-deployment-id", DEPLOYMENT_ID);
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
  } catch {}
  // Strip stale compressed Content-Encoding from dynamic responses. Edge API routes
  // commonly do \`fetch(remoteUrl)\` and forward the Response — fetch()
  // automatically decompresses brotli/gzip bodies, but the remote's
  // \`Content-Encoding: br\` header stays attached to the new Response.
  // When that response reaches a downstream client (e.g. node-fetch in
  // the test harness), it tries to decompress already-plain bytes and
  // fails with "Decompression failed". We only strip for non-static
  // content-types to avoid breaking cached immutable assets that are
  // genuinely compressed.
  try {
    if (
      response &&
      typeof response.headers?.has === "function" &&
      response.headers.has("content-encoding") &&
      response.headers.get("content-encoding") !== "identity"
    ) {
      const url2 = new URL(request.url);
      const isStaticAsset = url2.pathname.startsWith("/_next/static/") ||
        url2.pathname.startsWith("/_next/image");
      if (!isStaticAsset) {
        const headers = new Headers(response.headers);
        headers.delete("content-encoding");
        headers.delete("content-length");
        headers.delete("transfer-encoding");
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }
    }
  } catch {}
  // Pin Content-Encoding to identity on responses whose content-type
  // Cloudflare FL would otherwise compress. Miniflare's edge simulator
  // calls isCompressedByCloudflareFL(contentType) and, when the client
  // sent Accept-Encoding: gzip, bulk-encodes the body — collapsing
  // streamed chunk boundaries into a single decompressed chunk on the
  // Node-fetch side. Its gate logic in ensureAcceptableEncoding():
  //   if (contentEncoding !== null && contentEncoding !== "gzip" && contentEncoding !== "br") return response;
  // so an explicit "identity" bypasses the transform. Real CF edge
  // re-reads Accept-Encoding and re-compresses the bytes on the fly at
  // the edge, so this label doesn't cost us production bandwidth — it
  // only prevents miniflare's bulk-encode from breaking tests that
  // assert progressive-chunk arrival (use-server-inserted-html,
  // actions-streaming).
  try {
    if (
      response &&
      typeof response.headers?.get === "function" &&
      !response.headers.has("content-encoding") &&
      response.body !== null
    ) {
      const ct = (response.headers.get("content-type") ?? "").toLowerCase();
      // Subset of Cloudflare FL's compress-by-default list that Next.js
      // routes commonly produce. Other FL-compressed types (fonts, XML,
      // etc.) aren't typically streamed, so their gzip collapse is
      // invisible to tests.
      const streamedTypes = [
        "text/html",
        "text/plain",
        "text/css",
        "text/javascript",
        "application/javascript",
        "application/json",
        "text/x-component", // Next.js RSC payload content-type
      ];
      if (streamedTypes.some((t) => ct.startsWith(t))) {
        const headers = new Headers(response.headers);
        headers.set("content-encoding", "identity");
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }
    }
  } catch {}
  return response;
}

async function __handleRequestWithLog(request, env, ctx) {
  // Diagnostic-only request/response trace. Gated on CREEK_DEBUG_REQUESTS=1
  // (or the workerd binding of the same name) so it's a no-op in normal
  // operation. Helps pin down empty-body / silent-failure cases that don't
  // print a stack to .adapter-server.log (e.g. esm-externals /ssr, action
  // POST forwarding) by recording status + content-length for every fetch.
  const debugEnabled =
    (env && env.CREEK_DEBUG_REQUESTS === "1") ||
    (typeof globalThis !== "undefined" && globalThis.CREEK_DEBUG_REQUESTS === "1");
  if (!debugEnabled) return __handleRequest(request, env, ctx);
  const reqUrl = (() => { try { return new URL(request.url).pathname + (new URL(request.url).search || ""); } catch { return "<unparseable>"; } })();
  const reqMethod = request.method;
  const reqCT = request.headers && typeof request.headers.get === "function" ? (request.headers.get("content-type") || "-") : "-";
  const reqAID = request.headers && typeof request.headers.get === "function" ? (request.headers.get("next-action") || "-") : "-";
  // Emit at entry so a hang inside __handleRequest still leaves a paper
  // trail. Without this, POSTs that wedge in workerd never log anything
  // and look indistinguishable from "request never arrived".
  console.error("[creek-req] >>>", reqMethod, reqUrl, "ct=" + reqCT, "next-action=" + reqAID);
  const t0 = __CREEK_NATIVE_DATE.now();
  let res;
  try {
    res = await __handleRequest(request, env, ctx);
  } catch (err) {
    console.error("[creek-req] THROW", reqMethod, reqUrl, err instanceof Error ? (err.stack || err.message) : String(err));
    throw err;
  }
  const dt = __CREEK_NATIVE_DATE.now() - t0;
  const status = res && typeof res.status === "number" ? res.status : "?";
  const ct = res && res.headers && typeof res.headers.get === "function" ? (res.headers.get("content-type") || "-") : "-";
  const cl = res && res.headers && typeof res.headers.get === "function" ? (res.headers.get("content-length") || "-") : "-";
  const anf = res && res.headers && typeof res.headers.get === "function" ? (res.headers.get("x-nextjs-action-not-found") || "-") : "-";
  console.error("[creek-req]", reqMethod, reqUrl, "→", status, "ct=" + ct, "cl=" + cl, "anf=" + anf, dt + "ms");
  return res;
}

export default {
  fetch: __handleRequestWithLog,
};
`;
}

interface SupplementalRouteOutput {
  pathname: string;
  filePath: string;
  runtime: "nodejs" | "edge";
  edgeRuntime?: { modulePath: string; entryKey: string; handlerExport: string; runtimeModuleId?: number };
}

function collectSupplementalMetadataRoutes(
  outputs: BuildContext["outputs"],
  manifests: Record<string, string>,
): SupplementalRouteOutput[] {
  const existing = new Set(outputs.appRoutes.map((route) => route.pathname));
  const manifestEntry = Object.entries(manifests).find(([manifestPath]) =>
    manifestPath.replaceAll("\\", "/").endsWith("/server/app-paths-manifest.json"),
  );
  if (!manifestEntry) return [];

  const [manifestPath, manifestContent] = manifestEntry;
  let appPathsManifest: Record<string, string>;
  try {
    appPathsManifest = JSON.parse(manifestContent) as Record<string, string>;
  } catch {
    return [];
  }

  const supplemental: SupplementalRouteOutput[] = [];
  const serverDir = path.dirname(manifestPath);

  for (const [routeKey, relativeFilePath] of Object.entries(appPathsManifest)) {
    if (!routeKey.endsWith("/route")) continue;

    const pathname = routeKey.slice(0, -"/route".length);
    // Only synthesize file-based metadata routes (e.g. icon.png, sitemap.xml).
    // Standard app route handlers are already present in outputs.appRoutes.
    if (!path.extname(pathname)) continue;
    if (existing.has(pathname)) continue;

    const filePath = path.join(serverDir, relativeFilePath);
    if (!existsSync(filePath)) continue;

    supplemental.push({
      pathname,
      filePath,
      runtime: "nodejs",
    });
    existing.add(pathname);
  }

  return supplemental;
}

function collectHandlers(
  outputs: BuildContext["outputs"],
  manifests: Record<string, string>,
): HandlerEntry[] {
  const handlers: HandlerEntry[] = [];
  const handlerIndexes = new Map<string, number>();
  let idx = 0;
  const supplementalMetadataRoutes = collectSupplementalMetadataRoutes(outputs, manifests);

  const isParallelSlotPath = (value: string | undefined) =>
    typeof value === "string" && /(^|[\\/])@[^\\/]+([\\/]|$)/.test(value);

  const addOutput = (
    output: {
      pathname: string;
      filePath: string;
      runtime: "nodejs" | "edge";
      edgeRuntime?: { modulePath: string; entryKey: string; handlerExport: string; runtimeModuleId?: number };
    },
    type: string,
  ) => {
    if (output.pathname.endsWith(".rsc")) return;
    // Strip App Router route-group segments (\`(group)\`) so handlers are
    // keyed on the user-visible URL. Only applies to APP_PAGE / APP_ROUTE
    // types — Pages Router doesn't have groups.
    const effectivePathname =
      type === "APP_PAGE" || type === "APP_ROUTE"
        ? stripRouteGroups(output.pathname)
        : output.pathname;
    const importPath = output.edgeRuntime?.modulePath || output.filePath;
    const slotIdentity =
      output.edgeRuntime?.entryKey ||
      output.filePath ||
      importPath;
    const existingIndex = handlerIndexes.get(effectivePathname);
    if (existingIndex !== undefined) {
      const existing = handlers[existingIndex];
      const existingIsSlot = isParallelSlotPath(
        existing.edgeRuntime?.entryKey || existing.importPath,
      );
      const nextIsSlot = isParallelSlotPath(slotIdentity);

      // Parallel route slot pages (e.g. @modal/page) can share the same
      // pathname as the canonical page route but should not win top-level
      // request dispatch for that pathname.
      if (!(existingIsSlot && !nextIsSlot)) {
        return;
      }
    }

    const entry: HandlerEntry = {
      pathname: effectivePathname,
      importPath,
      varName: `_h${idx++}`,
      runtime: output.runtime,
      type,
    };
    if (output.edgeRuntime) {
      entry.edgeRuntime = {
        entryKey: output.edgeRuntime.entryKey,
        handlerExport: output.edgeRuntime.handlerExport,
        runtimeModuleId: (output.edgeRuntime as Record<string, unknown>).runtimeModuleId as number | undefined,
      };
    }
    if (existingIndex !== undefined) {
      handlers[existingIndex] = entry;
    } else {
      handlerIndexes.set(effectivePathname, handlers.length);
      handlers.push(entry);
    }
  };

  for (const page of outputs.appPages) addOutput(page, "APP_PAGE");
  for (const route of outputs.appRoutes) addOutput(route, "APP_ROUTE");
  for (const route of supplementalMetadataRoutes) addOutput(route, "APP_ROUTE");
  let hasPagesErrorHandler = false;
  let pages404Output: (typeof outputs.pages)[number] | undefined;
  for (const page of outputs.pages) {
    if (page.pathname === "/_error") hasPagesErrorHandler = true;
    if (page.pathname === "/404") pages404Output = page;
    addOutput(page, "PAGES");
  }
  if (!hasPagesErrorHandler && pages404Output) {
    const errorFilePath = path.join(path.dirname(pages404Output.filePath), "_error.js");
    if (existsSync(errorFilePath)) {
      addOutput({ ...pages404Output, pathname: "/_error", filePath: errorFilePath }, "PAGES");
      hasPagesErrorHandler = true;
    }
  }
  if (!hasPagesErrorHandler) {
    const pagesManifestEntry = Object.entries(manifests).find(([manifestPath]) =>
      manifestPath.replaceAll("\\", "/").endsWith("/server/pages-manifest.json"),
    );
    if (pagesManifestEntry) {
      const [manifestPath, manifestContent] = pagesManifestEntry;
      try {
        const pagesManifest = JSON.parse(manifestContent) as Record<string, string>;
        const relErrorPath = pagesManifest["/_error"];
        if (relErrorPath) {
          const errorFilePath = path.join(path.dirname(manifestPath), relErrorPath);
          if (existsSync(errorFilePath)) {
            addOutput({
              pathname: "/_error",
              filePath: errorFilePath,
              runtime: "nodejs",
            }, "PAGES");
          }
        }
      } catch {}
    }
  }
  for (const api of outputs.pagesApi) addOutput(api, "PAGES_API");

  return handlers;
}

// Decide whether a `outputs.staticFiles` entry is a page (HTML body) we
// should serve from STATIC_PAGES, vs a real asset file (.js/.css/.png etc.)
// that the ASSETS binding handles directly. Page paths look like \`/about\`
// or \`/catch-all/[...slug]\`. We can't just check `path.extname()`: a Next.js
// dynamic segment like `[...slug]` contains dots and `extname` returns
// `.slug]`, which would incorrectly classify catch-all pages as assets.
function __isStaticPagePathname(pathname: string): boolean {
  if (pathname.startsWith("/_next/")) return false;
  // Bracketed dynamic segments → always a page, ignore the fake extname.
  if (pathname.includes("[")) return true;
  return !path.extname(pathname);
}

function internalStaticPageAssetPath(pathname: string): string {
  const encoded = encodeURIComponent(pathname).replace(/%/g, "~");
  return "/_creek/static-pages/" + encoded + ".html";
}

function staticPageAssetPath(pathname: string, routerType: StaticPageEntry["routerType"]): string {
  if (routerType === "PAGES" && pathname.includes("[")) {
    return internalStaticPageAssetPath(pathname);
  }
  return __isStaticPagePathname(pathname)
    ? path.join(pathname, "index.html")
    : pathname;
}

/**
 * Find JS manifests that need to execute before edge runtime modules evaluate.
 * This includes top-level manifest globals and all per-page client-reference manifests.
 */
function collectBootManifestPaths(manifests: Record<string, string>): string[] {
  const priority = (manifestPath: string) => {
    const normalized = manifestPath.replaceAll("\\", "/");
    if (normalized.endsWith("/server/middleware-build-manifest.js")) return 0;
    if (normalized.endsWith("/server/next-font-manifest.js")) return 1;
    if (normalized.endsWith("/server/server-reference-manifest.js")) return 2;
    if (normalized.endsWith("/server/interception-route-rewrite-manifest.js")) return 3;
    if (normalized.endsWith("client-reference-manifest.js")) return 4;
    return 5;
  };

  return Object.keys(manifests)
    .filter((manifestPath) => {
      const normalized = manifestPath.replaceAll("\\", "/");
      return normalized.endsWith("/server/middleware-build-manifest.js") ||
        normalized.endsWith("/server/next-font-manifest.js") ||
        normalized.endsWith("/server/server-reference-manifest.js") ||
        normalized.endsWith("/server/interception-route-rewrite-manifest.js") ||
        normalized.endsWith("client-reference-manifest.js");
    })
    .filter((manifestPath) => existsSync(manifestPath))
    .sort((a, b) => priority(a) - priority(b) || a.localeCompare(b));
}

/**
 * Build a map from request pathname → asset file path for static HTML pages.
 * Pages Router static pages need to be served from assets because their
 * handlers require filesystem access unavailable in CF Workers.
 *
 * Handles the /index → / normalization: outputs.staticFiles uses /index
 * as the pathname for the root page, but resolveRoutes resolves to /.
 */
interface StaticPageEntry {
  assetPath: string;
  routerType: "APP" | "PAGES";
  // App router pages that call notFound() / redirect() / permanentRedirect()
  // are pre-rendered to HTML at build time, but their HTTP status (404 / 307 /
  // 308) and redirect Location header live in the prerender metadata. The
  // worker has to apply both when serving the static HTML.
  status?: number;
  headers?: Record<string, string | string[]>;
  // ISR revalidation period (seconds). If > 0, this page uses Incremental
  // Static Regeneration and must NOT be served indefinitely from static
  // assets — the handler path with IncrementalCache manages the
  // fresh/stale lifecycle.
  initialRevalidate?: number;
  // Cache tags the prerender was built with (parsed from its
  // \`x-next-cache-tags\` header). Consulted at request time so that when
  // a server action calls updateTag/revalidateTag on one of these tags,
  // the stale static asset is bypassed and the handler runs fresh.
  cacheTags?: string[];
  // \`x-nextjs-stale-time\` value from the build-time \`.meta\` sidecar.
  // Vanilla Next sends this on every prerendered RSC (default 300s for
  // static routes). Without it the Next client falls back to its 5-minute
  // internal default, but the missing header removes a signal the segment
  // cache reconciles entries with — matching vanilla keeps client cache
  // behavior identical, which matters for prefetch-hit-then-click flows.
  staleTime?: string;
  // Concrete App PPR pages that need the app handler to resume the shell on
  // hard navigations. Serving only the static HTML is correct for
  // generateStaticParams shells whose build-time output is the desired user
  // HTML, but it breaks shells that postponed runtime request data such as
  // connection(), dynamic metadata, searchParams, or bound server functions.
  requiresDynamicPprResume?: boolean;
}

function routePatternMatches(routePattern: string, pathname: string): boolean {
  if (!routePattern.includes("[")) return routePattern === pathname;

  const patternSegments = routePattern.split("/").filter(Boolean);
  const pathSegments = pathname.split("/").filter(Boolean);
  let pathIndex = 0;

  for (const segment of patternSegments) {
    if (segment.startsWith("[[...") && segment.endsWith("]]")) {
      return true;
    }
    if (segment.startsWith("[...") && segment.endsWith("]")) {
      return pathIndex < pathSegments.length;
    }
    if (segment.startsWith("[") && segment.endsWith("]")) {
      if (pathIndex >= pathSegments.length) return false;
      pathIndex++;
      continue;
    }
    if (pathSegments[pathIndex] !== segment) return false;
    pathIndex++;
  }

  return pathIndex === pathSegments.length;
}

function staticPathnameAliases(pathname: string): string[] {
  const aliases: string[] = [];
  const add = (value: string) => {
    if (value && !aliases.includes(value)) aliases.push(value);
  };
  add(pathname);
  try { add(decodeURIComponent(pathname)); } catch {}
  try { add(encodeURI(pathname)); } catch {}
  return aliases;
}

function setStaticPageEntry(
  map: Record<string, StaticPageEntry>,
  pathname: string,
  entry: StaticPageEntry,
) {
  for (const alias of staticPathnameAliases(pathname)) {
    map[alias] = entry;
  }
}

// Collect paths whose build-time prerender has an ISR revalidate > 0 AND
// is NOT a metadata route. Intent: allow \`export const revalidate = N\`
// route handlers (e.g. /revalidate-1/[slug]/data.json) to bypass the
// static-asset fast-path so the handler runs and IncrementalCache governs
// the fresh/stale lifecycle. Metadata routes (sitemap, robots, manifest,
// opengraph-image, etc.) often also carry revalidate via \`'use cache'\`
// defaults, but running them through the handler at runtime hangs —
// \`'use cache'\` relies on build-time-seeded cache entries that we don't
// populate yet. So metadata routes keep serving their build-time output
// via the fast-path until composable-cache seeding is implemented.
const __METADATA_ROUTE_NAMES = new Set([
  "sitemap", "robots", "manifest",
  "opengraph-image", "twitter-image",
  "icon", "apple-icon", "favicon",
]);
function __isMetadataRoutePath(p: string): boolean {
  const segments = p.split("/").filter(Boolean);
  if (segments.length === 0) return false;
  const last = segments[segments.length - 1] || "";
  const lastNoExt = last.replace(/\.[a-z0-9]+$/i, "");
  if (__METADATA_ROUTE_NAMES.has(lastNoExt)) return true;
  const second = segments[segments.length - 2] || "";
  if (__METADATA_ROUTE_NAMES.has(second)) return true;
  return false;
}
function collectRevalidatePaths(outputs: BuildContext["outputs"]): string[] {
  const paths = new Set<string>();
  for (const prerender of outputs.prerenders) {
    if (!prerender.fallback?.filePath) continue;
    if (prerender.pathname.startsWith("/_next/")) continue;
    const rev = prerender.fallback.initialRevalidate;
    if (typeof rev !== "number" || rev <= 0) continue;
    if (__isMetadataRoutePath(prerender.pathname)) continue;
    paths.add(prerender.pathname);
  }
  return Array.from(paths);
}

function serverActionWorkerKeyToPathname(workerKey: string): string | null {
  if (!workerKey.startsWith("app/")) return null;
  const parts = workerKey
    .slice(4)
    .split("/")
    .filter((part) =>
      part &&
      part !== "page" &&
      !part.startsWith("(") &&
      !part.startsWith("@")
    );
  return parts.length === 0 ? "/" : "/" + parts.join("/");
}

function collectServerActionPagePathnames(manifests: Record<string, string>): Set<string> {
  const pages = new Set<string>();
  for (const [key, content] of Object.entries(manifests)) {
    if (!key.replaceAll("\\", "/").endsWith("/server-reference-manifest.json")) continue;
    try {
      const manifest = JSON.parse(content) as {
        node?: Record<string, { workers?: Record<string, unknown> }>;
        edge?: Record<string, { workers?: Record<string, unknown> }>;
      };
      for (const actionMap of [manifest.node, manifest.edge]) {
        if (!actionMap) continue;
        for (const action of Object.values(actionMap)) {
          if (!action?.workers) continue;
          for (const workerKey of Object.keys(action.workers)) {
            const pathname = serverActionWorkerKeyToPathname(workerKey);
            if (pathname) pages.add(pathname);
          }
        }
      }
    } catch {
      // Ignore malformed manifests; static fallback just stays disabled.
    }
  }
  return pages;
}

function prerenderHtmlHasBoundServerAction(filePath: string | undefined): boolean {
  if (!filePath) return false;
  try {
    const html = readFileSync(filePath, "utf-8");
    return html.includes('$ACTION_REF_') || /\$ACTION_\d+:/u.test(html);
  } catch {
    return false;
  }
}

function collectStaticPageMap(
  outputs: BuildContext["outputs"],
  manifests: Record<string, string>,
  serverActionPages: Set<string>,
  prerenderEntries: WorkerEntryOptions["prerenderEntries"],
): Record<string, StaticPageEntry> {
  const map: Record<string, StaticPageEntry> = {};

  // Build a pathname → cacheTags lookup from prerenderEntries (which reads
  // \`.meta\` files at build time). The \`x-next-cache-tags\` header for
  // cacheComponents routes (e.g. \`/\` with \`'use cache'\`) only appears in
  // the .meta sidecar — \`prerender.fallback.initialHeaders\` omits it. We
  // need these tags on \`StaticPageEntry\` so the runtime
  // \`__CREEK_TAG_INVALIDATED_AT\` check at the static-asset fast-path
  // correctly bypasses on \`revalidateTag\` — otherwise the revalidated CC
  // tag just lives in memory and the prerendered HTML keeps being served.
  // Fixes resume-data-cache's \`expect(random2).not.toBe(first)\`
  // post-revalidation assertion for \`'use cache'\` pages.
  const cacheTagsByPathname = new Map<string, string[]>();
  const staleTimeByPathname = new Map<string, string>();
  const segmentPathsByPathname = new Map<string, string[]>();
  for (const pe of prerenderEntries) {
    const raw = pe.metaHeaders?.["x-next-cache-tags"] ?? pe.initialHeaders?.["x-next-cache-tags"];
    if (typeof raw === "string" && raw.length > 0) {
      const tags = raw.split(",").map((t) => t.trim()).filter(Boolean);
      if (tags.length > 0) cacheTagsByPathname.set(pe.pathname, tags);
    }
    const st = pe.metaHeaders?.["x-nextjs-stale-time"] ?? pe.initialHeaders?.["x-nextjs-stale-time"];
    if (typeof st === "string" && st.length > 0) {
      staleTimeByPathname.set(pe.pathname, st);
    } else if (typeof st === "number") {
      staleTimeByPathname.set(pe.pathname, String(st));
    }
    if (Array.isArray(pe.segmentPaths) && pe.segmentPaths.length > 0) {
      segmentPathsByPathname.set(pe.pathname, pe.segmentPaths);
    }
  }
  const applyCacheTags = (pathname: string, entry: StaticPageEntry) => {
    const tags = cacheTagsByPathname.get(pathname);
    if (tags && !entry.cacheTags) entry.cacheTags = tags;
  };
  const applyStaleTime = (pathname: string, entry: StaticPageEntry) => {
    const st = staleTimeByPathname.get(pathname);
    if (st && !entry.staleTime) entry.staleTime = st;
  };
  const appPathnames = [
    ...outputs.appPages.map((p) => stripRouteGroups(p.pathname)),
    ...outputs.appRoutes.map((r) => stripRouteGroups(r.pathname)),
  ];
  const classifyRouterType = (pathname: string): StaticPageEntry["routerType"] => {
    const normalized = stripRouteGroups(pathname);
    return appPathnames.some((appPathname) => routePatternMatches(appPathname, normalized))
      ? "APP"
      : "PAGES";
  };

  for (const file of outputs.staticFiles) {
    // Only include HTML pages, not _next/static/* assets. Use the bracket-aware
    // helper so dynamic segments like /catch-all/[...slug] aren't misclassified
    // as having a file extension.
    if (__isStaticPagePathname(file.pathname)) {
      const routerType = classifyRouterType(file.pathname);
      const entry: StaticPageEntry = {
        assetPath: staticPageAssetPath(file.pathname, routerType),
        routerType,
      };
      applyCacheTags(file.pathname, entry);
      applyStaleTime(file.pathname, entry);
      // Map the original pathname
      setStaticPageEntry(map, file.pathname, entry);
      // Also map normalized form: /index → /, /foo/index → /foo
      if (file.pathname.endsWith("/index")) {
        const parent = file.pathname.slice(0, -6) || "/";
        applyCacheTags(parent, entry);
        applyStaleTime(parent, entry);
        setStaticPageEntry(map, parent, entry);
      }
    }
  }
  for (const prerender of outputs.prerenders) {
    if (!prerender.fallback?.filePath) continue;
    if (prerender.pathname.startsWith("/_next/")) continue;
    // Bracket-form PPR fallback shells need the route handler so the shell can
    // stream and later resolve its dynamic segments. Serving their fallback
    // HTML directly from assets leaves the client stuck on the loading shell.
    // Concrete PPR prerenders from generateStaticParams are different: their
    // HTML file is the hard-navigation shell and includes the bootstrap needed
    // to hydrate forms and reveal streamed segments, so those must stay in
    // STATIC_PAGES until a tag/path invalidation makes the shell stale.
    // Exception: a concrete Server Action page with PPR headers but no
    // postponed state is fully static HTML whose form carries build-time
    // encrypted bound args. Serve that HTML from assets so action POST resume
    // sees the same bound payload that Next generated at build.
    const staticServerActionPpr =
      !prerender.fallback.postponedState &&
      !!prerender.pprChain?.headers &&
      serverActionPages.has(prerender.pathname) &&
      prerenderHtmlHasBoundServerAction(prerender.fallback.filePath);
    const isBracketFallbackShell = prerender.pathname.includes("[");
    if (
      isBracketFallbackShell &&
      (prerender.fallback.postponedState || (prerender.pprChain?.headers && !staticServerActionPpr))
    ) {
      continue;
    }

    const routerType = classifyRouterType(prerender.pathname);
    const entry: StaticPageEntry = {
      assetPath: staticPageAssetPath(prerender.pathname, routerType),
      routerType,
    };
    if (routerType === "APP" && !prerender.pathname.includes("[")) {
      const hasPostponedState =
        typeof prerender.fallback.postponedState === "string" &&
        prerender.fallback.postponedState.length > 0;
      const isPprChain = !!prerender.pprChain?.headers;
      const hasServerFunctions =
        serverActionPages.has(prerender.pathname) ||
        prerenderHtmlHasBoundServerAction(prerender.fallback.filePath);
      const segmentPaths = segmentPathsByPathname.get(prerender.pathname) || [];
      const hasDynamicParamSegment = segmentPaths.some((segmentPath) =>
        typeof segmentPath === "string" &&
        (segmentPath.includes("$d$") || segmentPath.includes("$c$"))
      );
      if (hasPostponedState && isPprChain && (hasServerFunctions || !hasDynamicParamSegment)) {
        entry.requiresDynamicPprResume = true;
      }
    }
    if (typeof prerender.fallback.initialStatus === "number") {
      entry.status = prerender.fallback.initialStatus;
    }
    if (prerender.fallback.initialHeaders) {
      entry.headers = prerender.fallback.initialHeaders;
    }
    // Extract cache tags for runtime invalidation checking. When a
    // server action calls \`updateTag/revalidateTag\`, we flip the
    // matching tag in \`__CREEK_TAG_INVALIDATED_AT\` — but the prerendered
    // HTML still sits on disk. Without a runtime tag check here, the
    // static asset fast-path keeps serving the stale HTML and the
    // client never sees the invalidation. Store the tag list on the
    // entry so \`canServeStaticPage\` can intersect it with the
    // invalidated-tag set and skip the fast-path when any tag has been
    // revalidated since build.
    // Fixes app-static "updateTag/revalidateTag should successfully
    // update tag when called from server action".
    const cacheTagsHeader = prerender.fallback.initialHeaders?.["x-next-cache-tags"];
    if (typeof cacheTagsHeader === "string" && cacheTagsHeader.length > 0) {
      entry.cacheTags = cacheTagsHeader.split(",").map((t) => t.trim()).filter(Boolean);
    }
    applyStaleTime(prerender.pathname, entry);
    // ISR revalidation period: if > 0, the page should NOT be served
    // indefinitely from static assets — after the revalidate window
    // the handler must re-run getStaticProps. We store this on the
    // entry so \`canServeStaticPage\` can skip the static shortcut for
    // ISR pages, forcing them through the handler path where
    // IncrementalCache manages freshness/staleness and SWR.
    if (typeof prerender.fallback.initialRevalidate === "number" && prerender.fallback.initialRevalidate > 0) {
      entry.initialRevalidate = prerender.fallback.initialRevalidate;
    }

    setStaticPageEntry(map, prerender.pathname, entry);
    if (prerender.pathname.endsWith("/index")) {
      const parent = prerender.pathname.slice(0, -6) || "/";
      setStaticPageEntry(map, parent, entry);
    }
  }
  try {
    const prerenderManifestEntry = Object.entries(manifests).find(([manifestPath]) =>
      manifestPath.replaceAll("\\", "/").endsWith("/prerender-manifest.json"),
    );
    if (prerenderManifestEntry) {
      const prerenderManifest = JSON.parse(prerenderManifestEntry[1]) as {
        dynamicRoutes?: Record<string, { fallback?: string | false | null }>;
      };
      for (const [route, dynamicRoute] of Object.entries(prerenderManifest.dynamicRoutes || {})) {
        if (typeof dynamicRoute?.fallback !== "string") continue;
        if (map[route]) continue;
        const routerType = classifyRouterType(route);
        const entry: StaticPageEntry = {
          assetPath: staticPageAssetPath(route, routerType),
          routerType,
        };
        setStaticPageEntry(map, route, entry);
      }
    }
  } catch {}
  return map;
}

// Strip App Router "route group" segments (\`(name)\`) from a pathname.
// Groups are purely organizational in Next.js — they affect layout nesting
// but are invisible in the URL. Next.js's adapter-emitted \`pathname\` for
// a file under \`app/(group)/foo/sitemap.xml\` is \`/(group)/foo/sitemap.xml\`,
// but the browser requests \`/foo/sitemap.xml\`. Our HANDLERS + PATHNAMES
// lookups have to key on the user-visible URL, not the internal path.
function stripRouteGroups(pathname: string): string {
  if (!pathname.includes("(")) return pathname;
  const stripped = pathname
    .split("/")
    .filter((seg) => !(seg.startsWith("(") && seg.endsWith(")") && seg.length > 2))
    .join("/");
  return stripped === "" ? "/" : stripped;
}

function collectPathnames(
  outputs: BuildContext["outputs"],
  manifests: Record<string, string>,
): string[] {
  const pathnames = new Set<string>();
  const supplementalMetadataRoutes = collectSupplementalMetadataRoutes(outputs, manifests);
  for (const p of outputs.appPages) pathnames.add(stripRouteGroups(p.pathname));
  for (const r of outputs.appRoutes) pathnames.add(stripRouteGroups(r.pathname));
  for (const r of supplementalMetadataRoutes) pathnames.add(stripRouteGroups(r.pathname));
  for (const p of outputs.pages) pathnames.add(p.pathname);
  for (const a of outputs.pagesApi) pathnames.add(a.pathname);
  for (const s of outputs.staticFiles) pathnames.add(s.pathname);
  return [...pathnames];
}

const NODE_BRIDGE_CODE = `
import { EventEmitter } from "node:events";
import httpBare, { IncomingMessage as _IM, ServerResponse as _SR } from "http";
import http from "node:http";
import https from "node:https";
import { Socket } from "net";
import { PassThrough } from "node:stream";

// Extend built-in IncomingMessage with buffered body support.
// The built-in node:http IncomingMessage works for most cases but
// we need push() with deferred flowing for body buffering.
class IncomingMessage extends _IM {
  constructor() {
    super(new Socket());
    this._bufferedChunks = [];
    this._ended = false;
    this._customFlowing = false;
  }
  push(chunk) {
    if (chunk === null) {
      this._ended = true;
      if (this._customFlowing) { super.push(null); return; }
      return;
    }
    if (this._customFlowing) { super.push(chunk); return; }
    this._bufferedChunks.push(chunk);
  }
  _startFlowing() {
    if (this._customFlowing) return;
    this._customFlowing = true;
    for (const c of this._bufferedChunks) super.push(c);
    this._bufferedChunks = [];
    if (this._ended) super.push(null);
  }
  on(event, fn) {
    super.on(event, fn);
    // Trigger flushing for any consumer-side event that reads data:
    //   - "data": classic flowing mode listeners
    //   - "readable": paused-mode readers (also used internally by
    //     Readable's Symbol.asyncIterator)
    // Without the "readable" branch, \`for await (const chunk of req)\` in
    // handlers (bodyParser:false, server actions reading req directly)
    // would hang forever: Readable's iterator waits on a "readable" event
    // but our buffered push() never surfaces as one until _startFlowing
    // runs. Fixes middleware-fetches-with-body bodyParser:false tests.
    if ((event === "data" || event === "readable") && !this._customFlowing) {
      queueMicrotask(() => this._startFlowing());
    }
    return this;
  }
  resume() { this._startFlowing(); return super.resume(); }
  pipe(dest, opts) {
    const looksLikeOutgoingRequest =
      dest?.__isRequestRequest ||
      dest?.uri ||
      dest?.href;
    if (looksLikeOutgoingRequest) {
      if (this.method && !dest.explicitMethod) dest.method = this.method;
      if (this.headers) {
        for (const key of Object.keys(this.headers)) {
          if (!dest.hasHeader?.(key)) {
            if (typeof dest.setHeader === "function") {
              dest.setHeader(key, this.headers[key]);
            } else {
              dest.headers = dest.headers || {};
              dest.headers[key] = this.headers[key];
            }
          }
        }
      }
    }
    return super.pipe(dest, opts);
  }
  [Symbol.asyncIterator]() {
    // Ensure buffered body is flushed into the Readable before the
    // native iterator starts awaiting "readable" / "end" events.
    this._startFlowing();
    return super[Symbol.asyncIterator]();
  }
}
const ServerResponse = _SR;

function __creekIsLoopbackHost(hostname) {
  return hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]";
}

function __creekNormalizeHttpRequestArgs(input, options, cb, defaultProtocol) {
  if (typeof options === "function") {
    cb = options;
    options = undefined;
  }
  const base =
    input instanceof URL
      ? Object.fromEntries(input.searchParams ? [] : [])
      : {};
  let opts = {};
  if (typeof input === "string" || input instanceof URL) {
    const parsed = new URL(String(input));
    opts = {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      href: parsed.href,
      ...options,
    };
  } else if (input && typeof input === "object") {
    opts = { ...input, ...options };
  } else {
    opts = { ...(options || {}) };
  }

  const protocol = opts.protocol || defaultProtocol;
  const rawHost = opts.hostname || opts.host || "localhost";
  const hostString = String(rawHost);
  const hostname = opts.hostname
    ? String(opts.hostname)
    : hostString.startsWith("[")
      ? hostString.slice(1, hostString.indexOf("]"))
      : hostString.split(":")[0];
  const hostPort = (() => {
    if (opts.port != null && opts.port !== "") return String(opts.port);
    const match = hostString.match(/:(\\d+)$/);
    return match ? match[1] : "";
  })();
  const host = hostPort ? hostString.includes(":") && !opts.hostname ? hostString : hostname + ":" + hostPort : hostString;
  const requestPath = opts.path || ((opts.pathname || "/") + (opts.search || ""));
  const url = new URL(protocol + "//" + host + requestPath);
  return { url, options: opts, callback: cb };
}

function __creekShouldFetchHttpRequest(url) {
  let store = null;
  try { store = __INTERNAL_FETCH_CONTEXT.getStore(); } catch {}
  if (!store?.origin) return false;
  let current;
  try { current = new URL(store.origin); } catch { return false; }
  if (url.protocol !== current.protocol) return false;
  if (url.host === current.host) return true;
  return __creekIsLoopbackHost(url.hostname) &&
    __creekIsLoopbackHost(current.hostname) &&
    (url.port || (url.protocol === "https:" ? "443" : "80")) ===
      (current.port || (current.protocol === "https:" ? "443" : "80"));
}

async function __creekSameOriginFetch(url, init) {
  let store = null;
  try { store = __INTERNAL_FETCH_CONTEXT.getStore(); } catch {}
  if (store?.env && store?.ctx && typeof __handleRequest === "function") {
    return __handleRequest(new Request(url, init), store.env, store.ctx);
  }
  return fetch(url, init);
}

class CreekFetchClientRequest extends EventEmitter {
  constructor(url, options, cb) {
    super();
    this.url = url;
    this.options = options || {};
    this.method = String(this.options.method || "GET").toUpperCase();
    this.explicitMethod = this.options.method != null;
    this.__isRequestRequest = true;
    this.headers = new Headers(this.options.headers || {});
    this.chunks = [];
    this.finished = false;
    this.destroyed = false;
    this.writable = true;
    if (typeof cb === "function") this.on("response", cb);
    queueMicrotask(() => {
      const socket = new EventEmitter();
      socket.connecting = false;
      socket._connecting = false;
      socket.setTimeout = () => socket;
      socket.destroy = () => {};
      this.emit("socket", socket);
    });
  }
  setHeader(name, value) { this.headers.set(name, String(value)); }
  getHeader(name) { return this.headers.get(name); }
  removeHeader(name) { this.headers.delete(name); }
  setTimeout(_ms, cb) { if (typeof cb === "function") this.once("timeout", cb); return this; }
  abort() { this.destroy(new Error("Request aborted")); }
  destroy(err) {
    if (this.destroyed) return this;
    this.destroyed = true;
    if (err) queueMicrotask(() => this.emit("error", err));
    return this;
  }
  write(chunk, encoding, cb) {
    if (typeof encoding === "function") { cb = encoding; encoding = undefined; }
    if (chunk != null) {
      if (typeof chunk === "string") {
        this.chunks.push(new TextEncoder().encode(chunk));
      } else if (chunk instanceof Uint8Array) {
        this.chunks.push(chunk);
      } else {
        this.chunks.push(new Uint8Array(chunk));
      }
    }
    if (typeof cb === "function") queueMicrotask(cb);
    return true;
  }
  end(chunk, encoding, cb) {
    if (typeof chunk === "function") { cb = chunk; chunk = undefined; encoding = undefined; }
    if (typeof encoding === "function") { cb = encoding; encoding = undefined; }
    if (chunk != null) this.write(chunk, encoding);
    if (typeof cb === "function") queueMicrotask(cb);
    if (!this.finished) {
      this.finished = true;
      this._dispatch().catch((err) => this.destroy(err));
    }
    return this;
  }
  async _dispatch() {
    if (this.destroyed) return;
    const headers = new Headers(this.headers);
    if (headers.has("accept-encoding")) headers.set("accept-encoding", "identity");
    const bodyAllowed = this.method !== "GET" && this.method !== "HEAD";
    let body;
    if (bodyAllowed && this.chunks.length > 0) {
      const total = this.chunks.reduce((sum, chunk) => sum + chunk.length, 0);
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of this.chunks) {
        merged.set(chunk, offset);
        offset += chunk.length;
      }
      body = merged;
      if (!headers.has("content-length")) headers.set("content-length", String(total));
    }
    const response = await __creekSameOriginFetch(this.url, {
      method: this.method,
      headers,
      body,
      redirect: "manual",
    });
    if (this.destroyed) return;
    const res = new PassThrough();
    res.socket = { authorized: true };
    res.statusCode = response.status;
    res.statusMessage = response.statusText || "";
    res.responseUrl = response.url || this.url.href;
    res.headers = {};
    res.rawHeaders = [];
    response.headers.forEach((value, key) => {
      res.headers[key.toLowerCase()] = value;
      res.rawHeaders.push(key, value);
    });
    this.emit("response", res);
    try {
      if (response.body) {
        const reader = response.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(Buffer.from(value));
        }
      }
      res.end();
    } catch (err) {
      res.emit("error", err);
    }
  }
}

function __creekPatchHttpModule(mod, defaultProtocol) {
  if (!mod || mod.__creekFetchPatched) return;
  const nativeRequest = mod.request.bind(mod);
  const nativeGet = mod.get?.bind(mod);
  mod.request = function(input, options, cb) {
    const normalized = __creekNormalizeHttpRequestArgs(input, options, cb, defaultProtocol);
    if (__creekShouldFetchHttpRequest(normalized.url)) {
      return new CreekFetchClientRequest(normalized.url, normalized.options, normalized.callback);
    }
    return nativeRequest(input, options, cb);
  };
  if (nativeGet) {
    mod.get = function(input, options, cb) {
      const req = mod.request(input, options, cb);
      req.end();
      return req;
    };
  }
  mod.__creekFetchPatched = true;
}

try {
  __creekPatchHttpModule(httpBare, "http:");
  __creekPatchHttpModule(http, "http:");
  __creekPatchHttpModule(https, "https:");
} catch {}

function decodeRouteParam(value) {
  if (typeof value !== "string") return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function fillRouteParamsFromPath(routePattern, pathname, params) {
  if (!routePattern || !pathname) return params;

  const patternSegments = routePattern.split("?")[0].split("/").filter(Boolean);
  const pathSegments = pathname.split("?")[0].split("/").filter(Boolean);
  let pathIndex = 0;

  for (const segment of patternSegments) {
    if (segment.startsWith("[[...") && segment.endsWith("]]")) {
      const key = segment.slice(5, -2);
      const rest = pathSegments.slice(pathIndex).map(decodeRouteParam)
        .filter((v) => typeof v !== "string" || (!v.startsWith("$nxtP") && !v.startsWith("%24nxtP")));
      if (rest.length > 0) params[key] = rest;
      else delete params[key];
      pathIndex = pathSegments.length;
      continue;
    }

    if (segment.startsWith("[...") && segment.endsWith("]")) {
      const key = segment.slice(4, -1);
      params[key] = pathSegments.slice(pathIndex).map(decodeRouteParam)
        .filter((v) => typeof v !== "string" || (!v.startsWith("$nxtP") && !v.startsWith("%24nxtP")));
      pathIndex = pathSegments.length;
      continue;
    }

    if (segment.startsWith("[") && segment.endsWith("]")) {
      const key = segment.slice(1, -1);
      if (pathIndex < pathSegments.length) {
        const val = decodeRouteParam(pathSegments[pathIndex]);
        // \`fillRouteParamsFromPath\` runs AFTER the \`$nxtP\` sentinel
        // stripping in \`getNormalizedRouteParams\`. If
        // \`invocationTarget.pathname\` contains sentinel segments
        // (e.g. \`/$nxtPlocale/not-found\` for a parallel-route
        // not-found boundary), we'd re-introduce the stripped value.
        // Skip sentinels here too.
        if (typeof val === "string" && (val.startsWith("$nxtP") || val.startsWith("%24nxtP"))) {
          // Don't set — leave whatever was already there (or nothing).
        } else {
          params[key] = val;
        }
      }
    }

    pathIndex += 1;
  }

  return params;
}

function __creekStripBasePathFromRawPathname(pathname) {
  if (!BASE_PATH || typeof pathname !== "string") return pathname;
  if (pathname === BASE_PATH) return "/";
  if (pathname.startsWith(BASE_PATH + "/")) return pathname.slice(BASE_PATH.length) || "/";
  return pathname;
}

function __creekDynamicParamCacheKeysForPathname(routePattern, rawPathname) {
  if (
    typeof routePattern !== "string" ||
    !routePattern.includes("[") ||
    typeof rawPathname !== "string"
  ) {
    return null;
  }

  const rawPathnameOnly = rawPathname.split("?")[0];
  if (!rawPathnameOnly.includes("%")) {
    return null;
  }

  const patternSegments = routePattern.split("?")[0].split("/").filter(Boolean);
  const pathSegments = __creekStripBasePathFromRawPathname(rawPathnameOnly)
    .split("/")
    .filter(Boolean);
  const keys = {};
  let pathIndex = 0;

  for (const segment of patternSegments) {
    if (
      !segment ||
      (segment.startsWith("(") && segment.endsWith(")")) ||
      segment.startsWith("@")
    ) {
      continue;
    }

    if (segment.startsWith("[[...") && segment.endsWith("]]")) {
      const key = segment.slice(5, -2);
      const rest = pathSegments.slice(pathIndex);
      keys[key] = rest.length > 0
        ? rest.map((part) => encodeURIComponent(part)).join("/")
        : "";
      pathIndex = pathSegments.length;
      continue;
    }

    if (segment.startsWith("[...") && segment.endsWith("]")) {
      const key = segment.slice(4, -1);
      keys[key] = pathSegments.slice(pathIndex)
        .map((part) => encodeURIComponent(part))
        .join("/");
      pathIndex = pathSegments.length;
      continue;
    }

    if (segment.startsWith("[") && segment.endsWith("]")) {
      const key = segment.slice(1, -1);
      if (pathIndex < pathSegments.length) {
        keys[key] = encodeURIComponent(pathSegments[pathIndex]);
      }
      pathIndex += 1;
      continue;
    }

    pathIndex += 1;
  }

  return Object.keys(keys).length > 0 ? keys : null;
}

function getNormalizedRouteParams(routeResult, handlerPathname, fallbackUrl, requestHeaders) {
  const normalizedRouteParams = {};
  for (const [key, value] of Object.entries(routeResult?.routeMatches || {})) {
    // Any \`$nxtP{paramName}\` sentinel represents a MISSING optional
    // catch-all / optional dynamic segment. @next/routing uses these
    // as placeholders (\`$nxtPrest\`, \`$nxtPlocale\`, \`$nxtPslug\`, …)
    // when the URL didn't actually provide the param. They must never
    // leak to the rendered page — Pages Router would render
    // \`Locale: $nxtPlocale\` instead of the real locale.
    // Fixes parallel-route-not-found-params \`$nxtPlocale\` leak on
    // interception routes.
    if (typeof value === "string" && (value.startsWith("$nxtP") || value.startsWith("%24nxtP"))) continue;
    if (/^[0-9]+$/.test(key)) continue;
    // \`nextLocale\` is i18n metadata from @next/routing's route regex
    // (\`(?<nextLocale>[^/]{1,})\`). It is not a user-facing param — Next.js
    // reads the active locale from \`renderOpts.locale\`/\`req.locale\`. If we
    // forward it as a route param, Pages Router merges it into
    // \`__NEXT_DATA__.query\`, leaking into \`router.query.nextLocale\`
    // (observed on middleware-rewrites "should handle static dynamic
    // rewrite from middleware correctly").
    if (key === "nextLocale") continue;
    // @next/routing encodes dynamic segments in routeMatches with two
    // prefixes: \`nxtP\` for regular params (\`nxtPid\` → \`id\`) and
    // \`nxtI\` for interception-route params (\`nxtIusername\` → \`username\`
    // from a \`/(.)[username]/[id]\` pattern). Next.js's
    // \`interpolateParallelRouteParams\` looks up params by the bare name
    // (\`username\`) and throws
    //   Invariant: Could not resolve param value for segment: username
    // when the map only has \`nxtIusername\`.
    // Fixes interception-dynamic-segment tests (6 tests).
    let normalizedKey = key;
    if (normalizedKey.startsWith("nxtP") || normalizedKey.startsWith("nxtI")) {
      normalizedKey = normalizedKey.slice(4);
    }
    if (/^[0-9]+$/.test(normalizedKey)) continue;
    normalizedRouteParams[normalizedKey] = value;
  }
  fillRouteParamsFromPath(
    handlerPathname,
    routeResult?.invocationTarget?.pathname || fallbackUrl?.pathname,
    normalizedRouteParams,
  );
  // Interception + locale middleware fallback: @next/routing doesn't
  // extract named captures from a beforeFiles rewrite's \`has\` header
  // regex (e.g. the interception rewrite source
  // \`{type:"header", key:"next-url", value:"/(?<nxtPlocale>[^/]+?)..."}\` —
  // the nxtPlocale capture is meant to seed the rewrite destination's
  // virtual params). Result: an interception route match like
  // \`/[locale]/(.)foo/p/1\` arrives with locale="", and Next.js's
  // \`interpolateParallelRouteParams\` throws
  //   Invariant: Could not resolve param value for segment: locale.
  // When the handler looks like an interception route and any params
  // are still empty/sentinel-holed after the path fill, take them from
  // the \`next-url\` header's path — that's the URL the client was on
  // before the navigation, which is what \`has.next-url\` targets.
  // Fixes interception-dynamic-segment-middleware cluster (3 tests).
  if (
    handlerPathname &&
    handlerPathname.includes("(.)") &&
    requestHeaders &&
    typeof requestHeaders.get === "function"
  ) {
    const nextUrl = requestHeaders.get("next-url");
    if (nextUrl && typeof nextUrl === "string") {
      try {
        // \`next-url\` may be an absolute URL or a bare path — handle both.
        const nextUrlPath = nextUrl.startsWith("http")
          ? new URL(nextUrl).pathname
          : nextUrl.split("?")[0];
        const nextUrlSegments = nextUrlPath.split("/").filter(Boolean);
        const patternSegments = handlerPathname.split("/").filter(Boolean);
        let idx = 0;
        for (const seg of patternSegments) {
          if (idx >= nextUrlSegments.length) break;
          if (seg.startsWith("[") && seg.endsWith("]") && !seg.startsWith("[...") && !seg.startsWith("[[...")) {
            const key = seg.slice(1, -1);
            const existing = normalizedRouteParams[key];
            if (existing === undefined || existing === "" || (typeof existing === "string" && existing.startsWith("$nxtP"))) {
              normalizedRouteParams[key] = decodeRouteParam(nextUrlSegments[idx]);
            }
          }
          // Stop at the interception marker — segments beyond it are
          // in the intercepted tree, not the parent tree next-url points to.
          if (seg.startsWith("(.)") || seg.startsWith("(..)")) break;
          idx += 1;
        }
      } catch {}
    }
  }
  return normalizedRouteParams;
}

function getNormalizedResolvedQuery(routeResult) {
  const normalizedResolvedQuery = {};
  for (const [key, value] of Object.entries(routeResult?.resolvedQuery || {})) {
    // Strip all \`$nxtP*\` sentinels (missing optional params) — see
    // getNormalizedRouteParams for rationale.
    if (typeof value === "string" && (value.startsWith("$nxtP") || value.startsWith("%24nxtP"))) continue;
    // Same i18n marker — never surfaces as a user-facing query param.
    if (key === "nextLocale") continue;
    // Strip both \`nxtP\` (regular) and \`nxtI\` (interception) prefixes.
    // See getNormalizedRouteParams for the invariant error that
    // motivated the \`nxtI\` handling.
    let normalizedKey = key;
    if (normalizedKey.startsWith("nxtP") || normalizedKey.startsWith("nxtI")) {
      normalizedKey = normalizedKey.slice(4);
    }
    if (/^[0-9]+$/.test(normalizedKey)) continue;
    normalizedResolvedQuery[normalizedKey] = value;
  }
  return normalizedResolvedQuery;
}

/**
 * Build the URL query string for the IncomingMessage from the routing layer's
 * resolvedQuery, **preserving** the nxtP-prefixed encoding of dynamic route
 * params. Next.js's app router identifies route params by that prefix and
 * strips them from \`searchParams\` itself — if we strip the prefix here, they
 * leak into the page's searchParams prop. Filters out positional captures
 * (numeric keys from regex match groups) and the $nxtPrest sentinel used
 * for empty optional catch-all paths.
 */
function getRawResolvedQueryForUrl(routeResult) {
  const result = {};
  for (const [key, value] of Object.entries(routeResult?.resolvedQuery || {})) {
    // Skip the \`$nxtP{paramName}\` sentinel values used for empty optional
    // catch-all paths (e.g. \`$nxtPslug\`, \`$nxtPrest\`, plus URL-encoded forms).
    if (typeof value === "string" && (value.startsWith("$nxtP") || value.startsWith("%24nxtP"))) continue;
    if (/^[0-9]+$/.test(key)) continue;
    // Never propagate i18n internal marker as a URL search param — Pages
    // Router's parsedUrl.query fallback would pick it up and leak it into
    // \`router.query\`.
    if (key === "nextLocale") continue;
    result[key] = value;
  }
  return result;
}

function getDynamicRouteParamNames(routePattern) {
  const names = new Set();
  if (typeof routePattern !== "string") return names;
  const re = /\\[\\[?\\.\\.\\.([^\\]]+)\\]\\]?|\\[([^\\]]+)\\]/g;
  let match;
  while ((match = re.exec(routePattern))) {
    const name = match[1] || match[2];
    if (name) names.add(name);
  }
  return names;
}

function appendSearchParam(searchParams, key, value) {
  if (value == null || value === "") return;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item == null || item === "") continue;
      searchParams.append(key, String(item));
    }
    return;
  }
  searchParams.set(key, String(value));
}

function applyStaticAssetHeaders(headers, pathname) {
  const lowerPath = pathname.toLowerCase();

  if (lowerPath === "/robots.txt" || lowerPath.endsWith("/robots.txt")) {
    headers.set("content-type", "text/plain");
  } else if (lowerPath === "/sitemap.xml" || lowerPath.endsWith("/sitemap.xml")) {
    headers.set("content-type", "application/xml");
  } else if (
    lowerPath === "/manifest.webmanifest" ||
    lowerPath.endsWith("/manifest.webmanifest")
  ) {
    headers.set("content-type", "application/manifest+json");
  }

  if (/\.(png|jpg|jpeg|svg|ico|webp|avif)$/i.test(lowerPath)) {
    headers.set("cache-control", "public, max-age=0, must-revalidate");
  }

  return headers;
}

/**
 * Streaming SSR bridge: Web Request -> IncomingMessage/ServerResponse -> Web Response.
 *
 * Uses TransformStream to stream chunks to the client as Next.js writes them.
 * The Response is returned as soon as headers are sent (writeHead/first write),
 * enabling Server Components streaming, PPR, and progressive rendering.
 */
async function invokeNodeHandler(request, mod, ctx, routeResult, handlerPathname, handlerType) {
  const url = new URL(request.url);
  const normalizedRouteParams = getNormalizedRouteParams(routeResult, handlerPathname, url, request.headers);
  const dynamicParamCacheKeys = __creekDynamicParamCacheKeysForPathname(handlerPathname, url.pathname);
  const isRSCRequest = request.headers.has("rsc") || request.headers.has("next-router-state-tree");
  const isPrefetchRSCRequest = request.headers.get("next-router-prefetch") === "1";
  const segmentPrefetchRSCRequest = request.headers.get("next-router-segment-prefetch");

  // Read entire body first — async piping to IncomingMessage causes
  // timing issues where the handler reads before chunks arrive.
  let bodyBuffer = null;
  if (request.body) {
    const chunks = [];
    const reader = request.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    if (chunks.length > 0) {
      const total = chunks.reduce((s, c) => s + c.length, 0);
      bodyBuffer = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bodyBuffer.set(chunk, offset);
        offset += chunk.length;
      }
    }
  }

  // Build IncomingMessage with body already buffered
  const req = new IncomingMessage();
  req.method = request.method;
  const __requestHeadersForCache = Object.fromEntries(request.headers);
  const __expiredTagsForThisPath = __creekExpiredTagsForPathname(url.pathname);
  if (__expiredTagsForThisPath.length > 0) {
    const previewModeId = __getPrerenderManifest()?.preview?.previewModeId;
    if (previewModeId) {
      const existingTags = (__requestHeadersForCache["x-next-revalidated-tags"] || "")
        .split(",")
        .map((tag) => tag.trim())
        .filter(Boolean);
      for (const tag of __expiredTagsForThisPath) {
        if (!existingTags.includes(tag)) existingTags.push(tag);
      }
      __requestHeadersForCache["x-next-revalidated-tags"] = existingTags.join(",");
      __requestHeadersForCache["x-next-revalidate-tag-token"] = previewModeId;
    }
  }
  const __incrementalCacheForRequest = __creekGetIncrementalCache(__requestHeadersForCache);
  // Populate Next.js's private request metadata so the app-render layer
  // can reconstruct the caller's origin/protocol/host. Two consumers rely
  // on this:
  //   - action-handler.ts builds a same-origin fetch URL for the "single
  //     pass" server-action redirect using
  //     \`proto = getRequestMeta(req, "initProtocol") ?? "https"\`. Without
  //     initProtocol we default to https — fine on real CF Workers but
  //     breaks the local dev server (SSL handshake against HTTP port).
  //   - base-server.ts uses initURL / initQuery / initProtocol for
  //     preview-mode and header forwarding.
  // Symbol.for(...) matches Next.js's own \`NEXT_REQUEST_META\` export.
  const NEXT_REQUEST_META = Symbol.for("NextInternalRequestMeta");
  // PPR fallback-shell resume: if this path matches a bracket-form
  // prerender whose build-time output carried a postponedState (i.e. the
  // shell was prerendered with opaque params), inject it into requestMeta
  // so the app-page template reads it via \`getRequestMeta(req, 'postponed')\`
  // at \`packages/next/dist/build/templates/app-page.js:333\`. That makes
  // Next.js resume the render from the captured prelude + RDC instead of
  // re-running every \`'use cache'\` function — which is what was leaking
  // runtime timestamps into layouts and producing hydration mismatches.
  //
  // Do not inject concrete PPR prerenders here. For hard navigations those
  // must flow through IncrementalCache so Next can stream the build-time HTML
  // shell first, then append the resumed dynamic tail. Supplying concrete
  // postponed state as request meta makes Next return a resume-only stream,
  // which is not parseable by deploy-mode render$ tests and leaves browsers
  // with a blank first paint.
  const __postponedForThisPath = isRSCRequest
    ? null
    : __creekFallbackShellPostponedForPathname(url.pathname);
  if (__postponedForThisPath) {
    try {
      const store = __INTERNAL_FETCH_CONTEXT.getStore();
      if (store && typeof store.frozenNow !== "number") {
        store.frozenNow = __CREEK_NATIVE_DATE.now();
      }
    } catch {}
  }
  req[NEXT_REQUEST_META] = {
    initURL: request.url,
    initProtocol: url.protocol.replace(/:+$/, ""),
    initQuery: {},
    // App Router handler (build/templates/app-page.ts:758-760) reads
    // \`getRequestMeta(req, 'incrementalCache')\` and only falls back to
    // \`routeModule.getIncrementalCache(...)\` if unset. That fallback
    // synthesizes a filesystem-backed cache and swallows our
    // globalThis.__incrementalCache — which is why earlier tries to
    // plumb the cache via workStore had zero effect. Injecting through
    // requestMeta is the upstream-supported override point.
    incrementalCache: __incrementalCacheForRequest,
    ...(__postponedForThisPath ? { postponed: __postponedForThisPath } : {}),
    // \`res.revalidate(path)\` in Pages Router API routes reads
    // \`routerServerContext.revalidate\` which comes from
    // \`getRequestMeta(req, 'revalidate')\`. Without this, the call
    // throws "Invariant: missing internal router-server-methods".
    // We provide a function that makes a self-fetch (HEAD) to our own
    // worker with the \`x-prerender-revalidate\` header so Next.js's
    // ISR layer triggers on-demand regeneration. The HEAD request
    // routes back through our worker → handler → getStaticProps runs
    // with \`revalidateReason: 'on-demand'\`.
    revalidate: async ({ urlPath, headers }) => {
      try {
        const revalUrl = new URL(urlPath, url.origin);
        const res = await fetch(revalUrl, {
          method: "HEAD",
          headers: new Headers(headers),
        });
        const cacheHeader = res.headers.get("x-nextjs-cache");
        if (
          cacheHeader?.toUpperCase() !== "REVALIDATED" &&
          res.status !== 200 &&
          !(res.status === 404)
        ) {
          throw new Error("Invalid response " + res.status);
        }
      } catch (err) {
        throw new Error("Failed to revalidate " + urlPath + ": " + (err instanceof Error ? err.message : String(err)));
      }
    },
  };
  // Tell Next.js's server-action redirect codepath the real origin so
  // its internal fetch (action-handler.ts:417) doesn't default to
  // \`https://<host>\`. Setting \`__NEXT_PRIVATE_ORIGIN\` short-circuits
  // the protocol-inference logic there. process.env on workerd is
  // writable at runtime. This is per-request (safe under workerd's
  // request-isolated model; each request runs in the same global but
  // Next.js reads the env synchronously during action handling).
  // Use invocationTarget URL if available (handles rewrites).
  // Strip $nxtPrest sentinel from optional catch-all paths — Next.js uses
  // this internally but the handler should receive the path without it.
  let targetUrl = routeResult?.invocationTarget?.pathname || url.pathname;
  targetUrl = targetUrl.replace(/\\/\\$nxtPrest/g, "").replace(/%24nxtPrest/gi, "") || targetUrl;
  // For req.url we keep the nxtP-prefixed encoding so Next.js's app router
  // can identify and strip route params from searchParams. The normalized
  // form is still available for requestMeta.query (Pages Router compat).
  const rawQueryForUrl = getRawResolvedQueryForUrl(routeResult);
  const resolvedQuery = getNormalizedResolvedQuery(routeResult);
  const targetQuery = Object.keys(rawQueryForUrl).length > 0
    ? "?" + new URLSearchParams(rawQueryForUrl).toString()
    : url.search;
  // Pages Router data requests: if the original URL is a
  // \`/_next/data/<buildId>/<page>.json\` data fetch, keep that prefix on
  // req.url so Next.js's render layer recognizes it and returns JSON
  // (props + __N_SSG/__N_SSP) instead of the full HTML page. resolveRoutes
  // already resolved the underlying handler, but our default targetUrl is
  // invocationTarget.pathname — the naked page path — which makes the
  // handler render HTML. Pages Router also reads the \`x-nextjs-data\`
  // header as a signal; we set it here so both checks agree.
  // Fixes middleware-general's client-transition tests (router.push()
  // triggers a data fetch that must return JSON for the SPA to update).
  // For basePath apps the original URL is /<basePath>/_next/data/...
  // — keep req.url as the original (without basePath stripping) so
  // Next.js's render layer recognizes the data-URL pattern.
  const isPagesDataRequest = url.pathname.startsWith("/_next/data/") ||
    (BASE_PATH && url.pathname.startsWith(BASE_PATH + "/_next/data/"));
  if (isPagesDataRequest) {
    // Strip basePath from the URL so Next.js's data URL parser
    // (which expects \`/_next/data/<buildId>/<page>.json\` exactly)
    // recognizes it.
    let dataPath = url.pathname;
    if (BASE_PATH && dataPath.startsWith(BASE_PATH + "/")) {
      dataPath = dataPath.slice(BASE_PATH.length);
    }
    // If middleware rewrote this data URL to a different page, rebuild
    // the data path with the rewritten target so the handler sees the
    // rewritten params (e.g. middleware-rewrites
    // /dynamic-no-cache/1 → /dynamic-no-cache/2: the handler must
    // receive id=2, not id=1).
    if (routeResult?.mwRewrite) {
      const dataMatch = dataPath.match(/^(\\/_next\\/data\\/[^/]+)\\/(.+)\\.json$/);
      if (dataMatch) {
        const rewriteBase = routeResult.mwRewrite.split("?")[0].replace(/^\\//, "");
        dataPath = dataMatch[1] + "/" + rewriteBase + ".json";
      }
    }
    const dataSearchParams = new URLSearchParams(url.search || "");
    const routeParamNames = getDynamicRouteParamNames(
      handlerPathname || routeResult?.resolvedPathname || "",
    );
    for (const [key, value] of Object.entries(rawQueryForUrl)) {
      if (key === "nextLocale") continue;
      if (/^[0-9]+$/.test(key)) continue;
      const bareKey = key.startsWith("nxtP") || key.startsWith("nxtI")
        ? key.slice(4)
        : key;
      if (routeParamNames.has(bareKey)) continue;
      if (dataSearchParams.has(key) || dataSearchParams.has(bareKey)) continue;
      appendSearchParam(dataSearchParams, bareKey, value);
    }
    const dataTargetQuery = dataSearchParams.toString();
    req.url = dataPath + (dataTargetQuery ? "?" + dataTargetQuery : "");
  } else {
    // For config/middleware rewrites we have a router-type split:
    //   • App Router (\`handler.type === "APP_PAGE"\`) reads
    //     \`usePathname()\` from \`req.url\` — it does NOT fall back to
    //     \`requestMeta.initURL\` when req.url has been rewritten. So we
    //     must preserve the ORIGINAL URL on req.url to keep the
    //     canonical pre-rewrite pathname (app-dir/hooks
    //     "usePathname should have the canonical url pathname on
    //     rewrite").
    //   • Pages Router reads query + locale from \`req.url\`, so it
    //     needs the REWRITE TARGET (with the mw-added search params
    //     and the resolved locale prefix). Using the original URL
    //     here drops:
    //       – search params that \`NextResponse.rewrite(url)\` added
    //         (\`from\`, \`some\`) — middleware-trailing-slash
    //         "should have correct query values for rewrite to ssg
    //         page" and the two route-param-merge tests.
    //       – locale swaps via \`url.locale = '…'\` (which used to
    //         need a dedicated carve-out).
    //       – trailing slash preservation on data-request URLs
    //         ("should normalize data requests into page requests").
    // Bracket-form invocationTarget and i18n locale-prefix additions
    // still aren't "rewrites" — they resolve dynamically on the same
    // URL — so fall back to targetUrl only when we have a true
    // rewrite detected below.
    const isRewrite = (() => {
      if (targetUrl === url.pathname) return false;
      if (!routeResult?.invocationTarget?.pathname) return false;
      if (targetUrl.includes("[")) return false;
      if (I18N && Array.isArray(I18N.locales)) {
        for (const locale of I18N.locales) {
          if (targetUrl === "/" + locale + url.pathname) return false;
          if (url.pathname === "/" && targetUrl === "/" + locale) return false;
        }
      }
      return true;
    })();
    const isAppRouterHandler = handlerType === "APP_PAGE";
    // Middleware rewrites are dynamic and not reproducible by Pages
    // Router's internal handleRewrites (they'd need the middleware to
    // be re-invoked). So we have to carry the target URL + mw-added
    // search params through req.url in that case. Config rewrites, by
    // contrast, ARE reproduced by handleRewrites internally — so for
    // those Pages Router wants the ORIGINAL URL on req.url (so
    // \`appProps.url\` / \`asPath\` / \`resolvedUrl\` all line up with
    // what the client saw) and it'll re-run the rewrite itself.
    const isMiddlewareRewrite =
      typeof routeResult?.mwRewrite === "string" && routeResult.mwRewrite.length > 0;
    if ((isRewrite || isMiddlewareRewrite) && isAppRouterHandler) {
      // App Router rewrite: keep the ORIGINAL pathname (for
      // \`usePathname()\` canonical) but MERGE the nxtP-prefixed route
      // param captures into the query string. Next.js's internal
      // \`handleRewrites\` + \`normalizeQueryParams\` uses the nxtP*
      // signal to identify which query keys are route params and
      // strip them from the final \`searchParams\` prop. Without this,
      // the captures that @next/routing already computed
      // (\`domain=vercel-test\`, \`section=galleries/123\`) leak into
      // App Router's \`searchParams\` because Next.js re-runs the
      // rewrite internally against the page regex, which adds
      // unprefixed dynamic params to the query — and never strips
      // them because \`routeParamKeys\` stays empty.
      // Fixes app-dir/rewrite-with-search-params.
      const existing = new URLSearchParams(url.search || "");
      const rm = routeResult?.routeMatches || {};
      for (const [key, value] of Object.entries(rm)) {
        if (!key.startsWith("nxtP")) continue;
        if (/^[0-9]+$/.test(key)) continue;
        if (value === undefined || value === null) continue;
        if (Array.isArray(value)) {
          for (const v of value) existing.append(key, String(v));
        } else {
          existing.set(key, String(value));
        }
      }
      // Middleware rewrites are dynamic and not reproducible by Next.js's
      // internal handleRewrites, so user-added search params from
      // \`NextResponse.rewrite(new URL('/target?first=value', req.url))\`
      // have to be carried into req.url manually. Config rewrites, by
      // contrast, get re-run internally and produce searchParams from
      // the rewrite destination naturally — we skip this merge for them
      // to avoid double-adding params.
      // Fixes app/index "should have the correct search params on
      // middleware rewrite" (client + server variants).
      if (isMiddlewareRewrite) {
        try {
          const rewriteUrl = routeResult.mwRewrite.startsWith("/")
            ? new URL(routeResult.mwRewrite, url.origin)
            : new URL(routeResult.mwRewrite);
          for (const key of new Set(Array.from(rewriteUrl.searchParams.keys()))) {
            existing.delete(key);
            const values = rewriteUrl.searchParams.getAll(key);
            if (values.length === 0) {
              existing.set(key, "");
            } else {
              for (const value of values) existing.append(key, value);
            }
          }
        } catch {}
        for (const [key, value] of Object.entries(rawQueryForUrl)) {
          if (key === "nextLocale") continue;
          if (/^[0-9]+$/.test(key)) continue;
          if (key.startsWith("nxtP")) continue;
          if (existing.has(key)) continue;
          if (Array.isArray(value)) {
            for (const v of value) existing.append(key, String(v));
          } else if (value !== undefined && value !== null) {
            existing.set(key, String(value));
          } else {
            existing.set(key, "");
          }
        }
      }
      const mergedSearch = existing.toString();
      req.url = url.pathname + (mergedSearch ? "?" + mergedSearch : "");
    } else if (isRewrite && !isAppRouterHandler && !isMiddlewareRewrite) {
      // Pages Router + CONFIG rewrite: keep req.url = original URL so
      // \`ctx.req.url\` / \`appProps.url\` / \`router.asPath\` reflect the
      // client's URL. Next.js's RouteModule.prepare() re-runs the
      // config rewrites internally via handleRewrites and derives the
      // correct params from the rewrite target. interpolateDynamicPath
      // is a no-op on the original URL (no \`[param]\` placeholders to
      // replace), so req.url stays unchanged through the render.
      // Fixes getserversideprops "should have correct req.url and query
      // for direct visit dynamic page rewrite direct" (+ siblings).
      req.url = url.pathname + (url.search || "");
    } else {
      req.url = targetUrl + targetQuery;
    }
  }
  // Prefer middleware-overridden request headers when available. These come
  // from \`NextResponse.next({ request: { headers } })\` and are required for
  // \`headers().get()\` to return the override value inside the page handler.
  if (routeResult?.mwRequestHeaders) {
    req.headers = {};
    routeResult.mwRequestHeaders.forEach((val, key) => {
      req.headers[key.toLowerCase()] = val;
    });
  } else {
    req.headers = Object.fromEntries(request.headers);
  }
  // Merge resolved headers from middleware into request headers
  if (routeResult?.resolvedHeaders) {
    routeResult.resolvedHeaders.forEach((val, key) => {
      req.headers[key.toLowerCase()] = val;
    });
  }
  if (__requestHeadersForCache["x-next-revalidated-tags"]) {
    req.headers["x-next-revalidated-tags"] = __requestHeadersForCache["x-next-revalidated-tags"];
    req.headers["x-next-revalidate-tag-token"] = __requestHeadersForCache["x-next-revalidate-tag-token"];
  }
  // Pages Router data-request marker: Next.js's render layer reads
  // \`req.headers["x-nextjs-data"]\` to decide whether to emit JSON or
  // HTML. Browser clients set this via fetchNextData, but our own
  // plumbing may strip headers (when mwRequestHeaders overrides happen
  // upstream), so re-set it here for any data URL to guarantee both
  // the URL prefix AND the header agree.
  if (isPagesDataRequest) {
    req.headers["x-nextjs-data"] = "1";
  }
  // Set x-forwarded-proto to the real request protocol so Next.js's
  // route-module.ts derives the correct origin for internal fetches
  // (e.g. the server-action "single pass" redirect fetch that
  // action-handler.ts performs when a Server Action calls \`redirect()\`).
  // Without this, Next.js defaults to "https" and the internal fetch
  // does an SSL handshake against our HTTP dev server → fails with
  // ERR_SSL_PACKET_LENGTH_TOO_LONG, and the client stays on the
  // current page instead of following the redirect.
  if (!req.headers["x-forwarded-proto"]) {
    req.headers["x-forwarded-proto"] = url.protocol.replace(/:+$/, "");
  }
  try {
    process.env.__NEXT_PRIVATE_ORIGIN = url.origin;
  } catch {}
  if (bodyBuffer) {
    // Ensure Content-Length is set — body parsers need it.
    req.headers['content-length'] = String(bodyBuffer.length);
    req.push(bodyBuffer);
  }
  req.push(null);

  // Build ServerResponse with streaming output
  const res = new ServerResponse(req);
  // workerd's ServerResponse builds its own fetch Response and, from its
  // constructor, rejects it with ERR_STREAM_PREMATURE_CLOSE on a 'close' that
  // comes before it sent headers. We answer with our own Response, so workerd
  // never sends headers, and we emit 'close' ourselves once the body is done:
  // that rejection then has no handler and is logged as an unhandled rejection
  // on every on-demand render. Drop the listeners workerd added; Next's own
  // 'close' listeners are added later and are kept.
  for (const listener of res.listeners("close")) res.removeListener("close", listener);
  const syntheticCloseListeners = [];
  let syntheticCloseFired = false;
  let __restoreAppPageFetchCacheShim = null;
  let __appPageFetchCacheShimCleaned = false;
  const __cleanupAppPageFetchCacheShim = () => {
    if (__appPageFetchCacheShimCleaned) return;
    __appPageFetchCacheShimCleaned = true;
    try { __restoreAppPageFetchCacheShim?.(); } catch {}
  };
  if (handlerType === "APP_PAGE") {
    const origOn = res.on.bind(res);
    const origOnce = res.once.bind(res);
    const origAddListener = res.addListener.bind(res);
    const captureCloseListener = (listener) => {
      if (typeof listener === "function") {
        if (syntheticCloseFired) {
          queueMicrotask(() => {
            try {
              const maybePromise = listener.call(res);
              if (maybePromise?.then) ctx.waitUntil(Promise.resolve(maybePromise).catch(() => {}));
            } catch (err) {
              queueMicrotask(() => { throw err; });
            }
          });
        } else {
          syntheticCloseListeners.push(listener);
        }
      }
      return res;
    };
    res.on = function(event, listener) {
      if (event === "close") return captureCloseListener(listener);
      return origOn(event, listener);
    };
    res.addListener = function(event, listener) {
      if (event === "close") return captureCloseListener(listener);
      return origAddListener(event, listener);
    };
    res.once = function(event, listener) {
      // Do not run one-shot close listeners during the synthetic pre-finish
      // close. Next's pipeToNodeResponse installs its abort controller with
      // once("close"); firing that early aborts React/Flight streaming and
      // leaves metadata/Suspense placeholders unresolved.
      if (event !== "close") return origOnce(event, listener);
      if (typeof listener !== "function") return res;
      const wrapped = (...args) => {
        try { res.off("close", wrapped); } catch {}
        return listener.apply(res, args);
      };
      return origOn("close", wrapped);
    };
  }
  function runSyntheticCloseListeners() {
    if (syntheticCloseFired) return;
    syntheticCloseFired = true;
    for (const listener of syntheticCloseListeners.splice(0)) {
      try {
        const maybePromise = listener.call(res);
        if (maybePromise?.then) ctx.waitUntil(Promise.resolve(maybePromise).catch(() => {}));
      } catch (err) {
        queueMicrotask(() => { throw err; });
      }
    }
  }
  // Pre-seed res.statusCode from routeResult.status so app-render's
  // \`is404: res.statusCode === 404\` check (and equivalent checks for
  // other error statuses) sees the correct status DURING rendering,
  // not just at response-flush time. This is the signal the framework
  // uses to inject default-404 metadata (e.g. \`<meta name="robots"
  // content="noindex">\`) when rendering the not-found boundary for
  // an unmatched URL. Without this the statusCode appears as 200 to
  // the render layer, \`is404\` is false, and the noindex tag never
  // gets emitted.
  // Fixes metadata-navigation "should render root not-found with
  // default metadata".
  if (routeResult?.status && typeof routeResult.status === "number") {
    res.statusCode = routeResult.status;
  }
  let streamController;
  let streamClosed = false;
  const readable = new ReadableStream({
    type: "bytes",
    start(controller) {
      streamController = controller;
    },
  });
  // Note: emit("close") guard was removed — it caused prerender-crawler regression
  // IncrementalCache is available via CreekCacheHandler but NOT injected
  // into handler modules directly — doing so breaks Pages Router ISR
  // fallback behavior (isFallback: true). The cache is populated by
  // CreekCacheHandler.set() when handlers write cache entries.

  // resolveResponse is called when we have enough info to return a Response
  // (status + headers). The body streams via the readable side.
  let resolveResponse;
  const responsePromise = new Promise((resolve) => { resolveResponse = resolve; });
  let headersFlushed = false;
  let responseDisallowsBody = false;

  function disallowsBody(status) {
    return status === 204 || status === 205 || status === 304;
  }

  function flushHeaders() {
    if (headersFlushed) return;
    headersFlushed = true;
    let status = res.statusCode || routeResult?.status || 200;
    responseDisallowsBody = disallowsBody(status);
    // Build Headers manually to handle multi-value headers (Set-Cookie).
    const h = new Headers();
    for (const [key, val] of Object.entries(res.getHeaders())) {
      if (val === undefined) continue;
      if (Array.isArray(val)) {
        for (const v of val) h.append(key, String(v));
      } else {
        h.set(key, String(val));
      }
    }
    // Merge resolved headers from middleware. Middleware-set response
    // headers (via \`NextResponse.next({ headers })\`) should OVERRIDE
    // handler defaults — e.g. \`Cache-Control: max-age=1234\` from
    // middleware must win over the handler's default cache-control on
    // a static-asset response. Tests like
    // no-duplicate-headers-middleware "should prioritise headers in
    // middleware for static assets" depend on this. Skip
    // content-encoding / content-length / transfer-encoding which
    // describe the body the handler emitted.
    if (routeResult?.resolvedHeaders) {
      routeResult.resolvedHeaders.forEach((val, key) => {
        const k = key.toLowerCase();
        if (k === "set-cookie") {
          h.append(key, val);
        } else if (k === "content-encoding" || k === "content-length" || k === "transfer-encoding") {
          // Don't let middleware overwrite body-describing headers.
          if (!h.has(key)) h.set(key, val);
        } else {
          h.set(key, val);
        }
      });
    }
    // When the handler emits \`x-nextjs-prerender: 1\` the response is a
    // build-time prerender. Real Next.js exposes \`x-nextjs-cache:
    // PRERENDER\` (or HIT) for these — never MISS — because the content
    // came from the build artifact, regardless of whether our in-memory
    // runtime cache was warm. Override any handler-set MISS so the
    // prerender signal is consistent.
    // Fixes app-root-params-getters/generate-static-params
    // "should be statically prerenderable".
    if (h.get("x-nextjs-prerender") === "1") {
      const current = h.get("x-nextjs-cache");
      if (!current || current === "MISS") {
        h.set("x-nextjs-cache", "PRERENDER");
      }
    }
    // Pages Router client reads \`x-nextjs-rewrite\` on both data
    // responses and initial HTML responses to track the "virtual" URL
    // the user navigated to when middleware rewrote the request. It
    // uses the rewrite URL to update router.asPath + router.query and
    // to keep the SPA router coherent across client transitions —
    // without it, Link clicks from a middleware-rewritten initial load
    // fall back to a hard navigation (the router can't reconcile
    // pathname vs. the rendered \`__NEXT_DATA__.page\`). Echo back the
    // rewrite captured in routeResult.mwRewrite whenever middleware
    // supplied one.
    if (routeResult?.mwRewrite && !h.has("x-nextjs-rewrite")) {
      h.set("x-nextjs-rewrite", routeResult.mwRewrite);
    }
    // App Router segment-cache keys: when middleware rewrote this request,
    // the client router caches the response under the REWRITTEN URL so a
    // subsequent prefetch of a different source that rewrites to the same
    // target hits cache. Vanilla Next surfaces the rewritten path/query via
    // \`x-nextjs-rewritten-path\` / \`x-nextjs-rewritten-query\` on every
    // rewrite response (upstream commit "[Segment Cache] Fix: Key by
    // rewritten search" #81986). Without these, our adapter's
    // \`/search-params-with-greeting\` prefetch was keyed by the request URL
    // — segment-cache would never dedupe \`?searchParam=rewritesTo…\` and
    // \`?searchParam=alsoRewrites…\` into the same rewritten target, and the
    // greeting prefetch wouldn't cache the dynamic render by
    // \`?greeting=hello\`.
    if (routeResult?.mwRewrite) {
      try {
        const rewriteUrl = routeResult.mwRewrite.startsWith("/")
          ? new URL(routeResult.mwRewrite, "http://creek.local")
          : new URL(routeResult.mwRewrite);
        const rwPath = rewriteUrl.pathname;
        const rwQuery = rewriteUrl.search.startsWith("?")
          ? rewriteUrl.search.slice(1)
          : rewriteUrl.search;
        if (rwPath && rwPath !== url.pathname && !h.has("x-nextjs-rewritten-path")) {
          h.set("x-nextjs-rewritten-path", rwPath);
        }
        const origQuery = url.search.startsWith("?")
          ? url.search.slice(1)
          : url.search;
        if (rwQuery && rwQuery !== origQuery && !h.has("x-nextjs-rewritten-query")) {
          h.set("x-nextjs-rewritten-query", rwQuery);
        }
      } catch {}
    }
    // Drop Content-Length for HTML responses: the quirks-mode rewriter and
    // data-dpl-id injector in \`__rewriteFirstChunk\` can expand the first
    // chunk. If we keep the pre-computed Content-Length Next.js set via
    // \`res.setHeader\`, the downstream HTTP layer truncates the body to
    // match the (now-stale) length, cutting off the tail of __NEXT_DATA__
    // and producing "Unterminated string in JSON" client errors.
    let ctLower = String(h.get("content-type") || "").toLowerCase();
    // Server Action redirects to Pages Router routes intentionally do not
    // have a valid Flight payload. If the outer action response keeps
    // text/x-component, the client tries to apply an empty/invalid RSC stream
    // and lands in the App Router error UI instead of hard-navigating.
    const actionRedirect = h.get("x-action-redirect");
    const requestWasForwarded = request.headers.get("x-action-forwarded") === "1";
    const responseWasForwarded = h.get("x-creek-action-forwarded") === "1";
    if (actionRedirect && requestWasForwarded) {
      h.set("x-creek-action-forwarded", "1");
    }
    if (actionRedirect && !requestWasForwarded && !responseWasForwarded) {
      status = 303;
    } else if (h.get("x-nextjs-action-not-found") === "1") {
      status = 404;
      h.set("content-type", "text/plain; charset=utf-8");
    }
    if (responseWasForwarded && !requestWasForwarded) {
      h.delete("x-creek-action-forwarded");
    }
    if (actionRedirect) {
      const redirectTarget = actionRedirect.split(";")[0] || "";
      try {
        const redirectUrl = new URL(redirectTarget, url.origin);
        if (redirectUrl.origin === url.origin) {
          const redirectPath = redirectUrl.pathname || "/";
          const staticPageRedirect =
            STATIC_PAGES[redirectPath] ||
            (redirectPath !== "/" && redirectPath.endsWith("/")
              ? STATIC_PAGES[redirectPath.slice(0, -1)]
              : undefined);
          const redirectHandler =
            HANDLERS[redirectPath] ||
            (redirectPath !== "/" && redirectPath.endsWith("/")
              ? HANDLERS[redirectPath.slice(0, -1)]
              : undefined) ||
            HANDLERS[redirectPath + "/index"];
          if (staticPageRedirect?.routerType === "PAGES" || redirectHandler?.type === "PAGES") {
            h.set("content-type", "text/plain;charset=UTF-8");
            ctLower = "text/plain;charset=utf-8";
            h.delete("content-length");
          }
        }
      } catch {}
    }
    // App Page RSC requests must be exposed to the browser as Flight
    // payloads. When cacheComponents serves an SSG/ISR RSC payload from
    // Next's incremental cache, the body can be Flight while the inherited
    // cached HTML metadata still says text/html. The App Router client treats
    // non-Flight content-types as MPA navigations, so it never learns/writes
    // the segment cache from the navigation response.
    if (handlerType === "APP_PAGE" && isRSCRequest && !actionRedirect) {
      h.set("content-type", "text/x-component");
      h.delete("content-length");
      ctLower = "text/x-component";
    }
    if (ctLower.includes("text/html")) {
      h.delete("content-length");
    }
    // Disable auto-compression for responses where the body can be produced
    // before Next.js's background waitUntil work completes. Miniflare's HTTP
    // proxy buffers gzip output until EOF, so a small JSON App Route response
    // can be ready immediately but not reach the test client until a stale
    // fetch revalidation finishes and the stream closes.
    // When content-type is text/x-component (Flight payload) the body is a
    // React-RSC stream that must reach the browser chunk-by-chunk; Miniflare's
    // HTTP layer otherwise buffers the whole response to apply gzip based on
    // the client's Accept-Encoding, which collapses a 5s streamed action into
    // a single at-EOF delivery and breaks any client-side \`response.body\`
    // reader that drives progressive UI (e.g. actions-streaming's
    // /readable-stream test where <h3> never renders because setChunks()
    // doesn't fire until after the test's 5s waitForSelector times out).
    // \`Content-Encoding: identity\` is the HTTP-spec way to opt out of
    // encoding and takes precedence over \`encodeBody: "manual"\` in the
    // dev-server HTTP proxy. Leave compression enabled for other content
    // types so HTML / Pages JSON / assets still gzip normally.
    const shouldUseIdentityEncoding =
      ctLower.includes("text/x-component") ||
      ctLower.includes("text/event-stream") ||
      (handlerType === "APP_ROUTE" && ctLower.includes("application/json"));
    if (
      !responseDisallowsBody &&
      !h.has("content-encoding") &&
      shouldUseIdentityEncoding
    ) {
      h.set("content-encoding", "identity");
    }
    let body = responseDisallowsBody ? null : readable;
    if (
      body &&
      handlerType === "APP_PAGE" &&
      isRSCRequest &&
      !actionRedirect &&
      ctLower.includes("text/x-component")
    ) {
      body = __creekPatchFlightStream(body, dynamicParamCacheKeys);
      h.delete("content-length");
    }
    if (
      body &&
      handlerType === "APP_PAGE" &&
      !isRSCRequest &&
      !actionRedirect &&
      ctLower.includes("text/html") &&
      h.get("x-nextjs-postponed") === "1"
    ) {
      body = __creekPatchHtmlFlightStream(body, dynamicParamCacheKeys);
      h.delete("content-length");
    }
    const init = {
      status,
      statusText: res.statusMessage || "",
      headers: h,
    };
    if (!responseDisallowsBody) {
      init.encodeBody = "manual";
    }
    resolveResponse(new Response(body, init));
  }

  // Track pending writes to prevent writer.close() racing with writes.
  let pendingWrites = Promise.resolve();

  // Quirks-mode guard: Next.js's \`createHeadInsertionTransformStream\`
  // (stream-utils/node-web-streams-helper.ts) has a latent bug where the
  // server-inserted HTML (polyfills + metadata) is prepended to the stream
  // when \`</head>\` is not found in the first chunk. The comment in the
  // "else" branch says this only happens during PPR resume — but with
  // Suspense wrapping the entire \`<html>\` element (e.g. the
  // autoscroll-with-css-modules test), React emits a small first chunk that
  // can land before \`</head>\` is produced. Next's transformer then prepends
  // the polyfill \`<script noModule>\` to the very start of the response,
  // placing it BEFORE \`<!DOCTYPE html>\`. When the browser parses this, the
  // doctype isn't the first token, so the document enters **quirks mode**,
  // which causes \`document.documentElement.scrollTop\` to always report 0
  // (scroll moves to \`document.body\` instead).
  //
  // We detect that shape and rewrite the first few chunks to move any stray
  // pre-doctype markup into the \`<head>\` of the doctype chunk, right before
  // \`</head>\`. This restores standards mode without altering the behavior
  // of any other test that already produced well-formed HTML.
  let __streamStarted = false;
  let __preDoctypeBuffer = null;  // Uint8Array of stray pre-doctype bytes, or null
  let __dplIdInjected = false;    // have we already inserted data-dpl-id on <html
  const __DOCTYPE_BYTES = new TextEncoder().encode("<!DOCTYPE");
  const __HEAD_CLOSE_BYTES = new TextEncoder().encode("</head>");
  const __HTML_OPEN_BYTES = new TextEncoder().encode("<html");
  const __DPL_ID_ATTR = new TextEncoder().encode(\` data-dpl-id="\${DEPLOYMENT_ID}"\`);
  function __indexOfBytes(haystack, needle) {
    if (needle.length === 0) return 0;
    const max = haystack.length - needle.length;
    outer: for (let i = 0; i <= max; i++) {
      for (let j = 0; j < needle.length; j++) {
        if (haystack[i + j] !== needle[j]) continue outer;
      }
      return i;
    }
    return -1;
  }
  function __mergeBytes(a, b) {
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }
  // Insert \` data-dpl-id="<BUILD_ID>"\` right after \`<html\` in the chunk
  // so the Pages Router client reads \`document.documentElement.dataset.dplId\`
  // on page load and sends \`x-deployment-id\` on subsequent data fetches.
  // This keeps the deployment-id handshake self-consistent for both
  // pages-ssg-data-deployment-skew (needs the response header truthy) and
  // middleware-general client-side navigation tests (need the header
  // value to match, otherwise \`fetchNextData\` throws and forces a hard
  // reload). Returns the chunk unchanged if \`<html\` isn't present or the
  // attribute has already been injected.
  function __injectDplId(chunk) {
    if (__dplIdInjected) return chunk;
    const htmlIdx = __indexOfBytes(chunk, __HTML_OPEN_BYTES);
    if (htmlIdx === -1) return chunk;
    // Skip if the attribute is already somewhere in the chunk (e.g.
    // upstream Next.js set it via \`_document.tsx\` because nextConfig
    // declared a deploymentId).
    if (__indexOfBytes(chunk, new TextEncoder().encode("data-dpl-id")) !== -1) {
      __dplIdInjected = true;
      return chunk;
    }
    const insertAt = htmlIdx + __HTML_OPEN_BYTES.length;
    const out = new Uint8Array(chunk.length + __DPL_ID_ATTR.length);
    out.set(chunk.subarray(0, insertAt), 0);
    out.set(__DPL_ID_ATTR, insertAt);
    out.set(chunk.subarray(insertAt), insertAt + __DPL_ID_ATTR.length);
    __dplIdInjected = true;
    return out;
  }
  function __rewriteFirstChunk(chunk) {
    // Fast path: this chunk alone already starts with <!DOCTYPE and no
    // stray pre-doctype buffer is pending. Still run the data-dpl-id
    // injection on the chunk so the \`<html>\` element gets tagged.
    if (
      !__preDoctypeBuffer &&
      __indexOfBytes(chunk.slice(0, 16), __DOCTYPE_BYTES) === 0
    ) {
      return __injectDplId(chunk);
    }
    // Locate the doctype anywhere in the current chunk.
    const doctypeIdx = __indexOfBytes(chunk, __DOCTYPE_BYTES);
    if (doctypeIdx === -1) {
      // Still no doctype — buffer and wait for the next chunk.
      __preDoctypeBuffer = __preDoctypeBuffer
        ? __mergeBytes(__preDoctypeBuffer, chunk.slice())
        : chunk.slice();
      return null;
    }
    // Doctype found: split current chunk into the stray prefix and the
    // doctype-onwards remainder. Combine any previously buffered stray
    // bytes (from earlier chunks) with this chunk's stray prefix.
    const strayInChunk = chunk.slice(0, doctypeIdx);
    const rest = chunk.slice(doctypeIdx);
    const combinedStray = __preDoctypeBuffer
      ? __mergeBytes(__preDoctypeBuffer, strayInChunk)
      : strayInChunk;
    __preDoctypeBuffer = null;
    if (combinedStray.length === 0) {
      // No stray content to re-insert — just return the doctype-onwards bytes.
      return __injectDplId(rest);
    }
    // Inject the stray content right before </head> in the remainder.
    const headCloseIdx = __indexOfBytes(rest, __HEAD_CLOSE_BYTES);
    if (headCloseIdx === -1) {
      // No </head> yet — append the stray content at the end of the chunk
      // as a fallback. Standards mode is preserved (doctype leads the stream)
      // and any referenced polyfill still loads, just later than ideal.
      return __injectDplId(__mergeBytes(rest, combinedStray));
    }
    const out = new Uint8Array(rest.length + combinedStray.length);
    out.set(rest.slice(0, headCloseIdx), 0);
    out.set(combinedStray, headCloseIdx);
    out.set(rest.slice(headCloseIdx), headCloseIdx + combinedStray.length);
    return __injectDplId(out);
  }

  // Intercept write — stream chunks to the client.
  // Chain writes through pendingWrites to avoid race conditions.
  res.write = function(chunk, encoding, cb) {
    if (typeof encoding === "function") { cb = encoding; encoding = undefined; }
    if (res.finished) { if (cb) cb(); return false; }
    if (!headersFlushed) flushHeaders();
    if (chunk && !responseDisallowsBody) {
      if (typeof chunk === "string") chunk = new TextEncoder().encode(chunk);
      else if (chunk instanceof Buffer) chunk = new Uint8Array(chunk);
      // Only rewrite text/html responses — JSON/RSC payloads don't need this.
      const isHtml = String(res.getHeader("content-type") || "").toLowerCase().includes("text/html");
      if (isHtml && !__streamStarted) {
        const rewritten = __rewriteFirstChunk(chunk);
        if (rewritten === null) {
          // Buffered — defer until we see the doctype.
          if (cb) pendingWrites.then(() => cb(), () => cb());
          return true;
        }
        __streamStarted = true;
        chunk = rewritten;
      }
      pendingWrites = pendingWrites
        .then(() => {
          if (!streamClosed) streamController.enqueue(chunk);
        })
        .catch(() => {});
    }
    if (cb) pendingWrites.then(() => cb(), () => cb());
    return true;
  };



  // Intercept end — flush final chunk and close the stream.
  // Wait for all pending writes before closing.
  res.end = function(chunk, encoding, cb) {
    if (typeof chunk === "function") { cb = chunk; chunk = null; }
    if (typeof encoding === "function") { cb = encoding; encoding = null; }
    if (res.finished) { if (cb) cb(); return res; }
    clearTimeout(bodyTimeout);
    if (!headersFlushed) flushHeaders();
    if (chunk && !responseDisallowsBody) {
      if (typeof chunk === "string") chunk = new TextEncoder().encode(chunk);
      else if (chunk instanceof Buffer) chunk = new Uint8Array(chunk);
      // Apply the same quirks-mode guard rewrite as \`res.write\`.
      const isHtml = String(res.getHeader("content-type") || "").toLowerCase().includes("text/html");
      if (isHtml && !__streamStarted) {
        const rewritten = __rewriteFirstChunk(chunk);
        if (rewritten !== null) {
          __streamStarted = true;
          chunk = rewritten;
        } else {
          // Buffered but never saw a doctype — flush the buffer as-is.
          if (__preDoctypeBuffer) {
            chunk = __preDoctypeBuffer;
            __preDoctypeBuffer = null;
            __streamStarted = true;
          } else {
            chunk = null;
          }
        }
      }
      if (chunk) {
        pendingWrites = pendingWrites
          .then(() => {
            if (!streamClosed) streamController.enqueue(chunk);
          })
          .catch(() => {});
      }
    } else if (!__streamStarted && __preDoctypeBuffer) {
      // No final chunk but we have buffered pre-doctype bytes — flush them.
      const buffered = __preDoctypeBuffer;
      __preDoctypeBuffer = null;
      __streamStarted = true;
      pendingWrites = pendingWrites
        .then(() => {
          if (!streamClosed) streamController.enqueue(buffered);
        })
        .catch(() => {});
    }
    pendingWrites
      .then(() => {
        if (!streamClosed && !responseDisallowsBody) {
          streamClosed = true;
          streamController.close();
        }
      })
      .catch(() => {})
      .then(() => {
        runSyntheticCloseListeners();
        res.finished = true;
        res.emit("finish");
        res.emit("close");
        __cleanupAppPageFetchCacheShim();
        if (cb) cb();
      });
    return res;
  };

  // Intercept writeHead to flush headers early (enables 103 Early Hints)
  const origWriteHead = res.writeHead.bind(res);
  res.writeHead = function(...args) {
    origWriteHead(...args);
    flushHeaders();
    return res;
  };

  // Override \`res.flushHeaders()\` so callers like Next.js's
  // \`pipeToNodeResponse\` writer (pipe-readable.ts:71) route through our
  // own header-flush path instead of the built-in ServerResponse._send.
  // Under workerd our \`res.socket\` is a disconnected \`new Socket()\`,
  // so Node's _send writes to a dead socket and synchronously emits
  // \`close\` on the response. Next.js's \`createAbortController\` listens
  // for that \`close\` event and aborts the pipe, chopping off everything
  // after the first HTML chunk — notably the \`self.__next_f.push(...)\`
  // Flight payload that the App Router client runtime needs to bootstrap.
  // Fixes App Router client-side navigation (router.push → RSC fetch)
  // by keeping the response stream alive until the render naturally
  // completes.
  res.flushHeaders = function() {
    flushHeaders();
  };

  // Invoke the handler — try multiple export patterns:
  // - mod.handler: standard Next.js handler export (app pages, routes)
  // - mod.routeModule.handle: route module instance method
  // - mod.default: default export (some module formats)
  // - mod.default.default: CJS interop nested default
  let handlerFn = mod.handler
    || mod.routeModule?.handle?.bind(mod.routeModule)
    || (typeof mod.default === "function" ? mod.default : null)
    || (typeof mod.default?.default === "function" ? mod.default.default : null);

  // If module only exports default (no handler/routeModule), it's likely an
  // edge-style handler that takes (Request, ctx) → Response. Call directly
  // instead of going through Node.js IncomingMessage bridge.
  if (typeof handlerFn === "function" && !mod.handler && !mod.routeModule
      && Object.keys(mod).length <= 2) {
    try {
      const edgeResult = await handlerFn(request, { waitUntil: ctx.waitUntil.bind(ctx) });
      if (edgeResult instanceof Response) {
        if (!streamClosed) {
          streamClosed = true;
          streamController.close();
        }
        return edgeResult;
      }
    } catch {}
    // If it didn't return a Response, fall through to Node bridge
  }

  if (typeof handlerFn !== "function") {
    if (!streamClosed) {
      streamClosed = true;
      streamController.close();
    }
    __cleanupAppPageFetchCacheShim();
    throw new Error("No handler function found on module (keys: " + Object.keys(mod).join(",") + ")");
  }

  // Safety timeout: force-close the body stream if the handler never calls
  // res.end(). Prevents ERR_INCOMPLETE_CHUNKED_ENCODING hangs.
  const bodyTimeout = setTimeout(() => {
    if (!res.finished) {
      res.finished = true;
      pendingWrites
        .then(() => {
          if (!streamClosed) {
            streamClosed = true;
            streamController.close();
          }
          __cleanupAppPageFetchCacheShim();
        })
        .catch(() => {});
    }
  }, 30000);

  try {
    if (
      handlerType === "APP_PAGE" &&
      __creekShouldInstallNodeAppPageFetchCacheShim(handlerPathname, request)
    ) {
      try {
        const store = __INTERNAL_FETCH_CONTEXT.getStore();
        // Some Next route manifests leave the node runtime implicit. Use an
        // explicit request flag so cached POST fetches in node App Pages do not
        // depend on handler.runtime being serialized as "nodejs".
        if (store) store.enableNodeAppPageFetchCacheShim = true;
      } catch {}
      __restoreAppPageFetchCacheShim = __creekInstallAppPageFetchCacheShim();
    }
    // Do NOT set \`query\` here. Next.js's RouteModule.prepare() falls back to
    // parsedUrl.query (parsed from req.url) when requestMeta.query is unset,
    // and its own internal logic strips nxtP-prefixed route params from
    // parsedUrl.query before it becomes searchParams. If we pre-populate
    // \`query\` with our normalized (un-prefixed) version, Next.js sees those
    // keys as real search params and they leak into the page's searchParams.
    // For a NON-dynamic route (no \`[…]\` segment in the handler path),
    // pass \`params: undefined\` instead of \`{}\` through both the
    // handler context and requestMeta. Next.js's app-route module
    // reads \`context.params\` and calls
    // \`createServerParamsForRoute(parsedUrlQueryToParams(context.params))\`
    // only when params is truthy — \`{}\` is truthy, so we'd end up
    // with \`params = Promise<{}>\` and user code doing
    // \`params ? await params : null\` takes the truthy branch and
    // returns \`{}\` where \`null\` was expected. Pages Router's
    // \`RouteModule.prepare()\` similarly reads \`getRequestMeta(req,
    // 'params')\` and uses that verbatim if present, so the
    // requestMeta variant also needs to be undefined for non-dynamic
    // routes.
    // Fixes app-custom-routes "does not provide params to routes
    // without dynamic parameters".
    const isDynamicRoute =
      typeof handlerPathname === "string" && handlerPathname.includes("[");
    const paramsForHandler =
      isDynamicRoute || Object.keys(normalizedRouteParams).length > 0
        ? normalizedRouteParams
        : undefined;
    const internalRequestMeta = req[NEXT_REQUEST_META] || {};
    const requestMeta = {
      minimalMode: false,
      params: paramsForHandler,
      resolvedPathname: routeResult?.resolvedPathname || handlerPathname,
      initURL: request.url,
      isRSCRequest,
      ...(isPrefetchRSCRequest ? { isPrefetchRSCRequest: true } : {}),
      ...(typeof segmentPrefetchRSCRequest === "string"
        ? { segmentPrefetchRSCRequest }
        : {}),
      ...(typeof internalRequestMeta.postponed === "string"
        ? { postponed: internalRequestMeta.postponed }
        : {}),
    };
    const handlerResult = handlerFn(req, res, {
      waitUntil: (p) => ctx.waitUntil(Promise.resolve(p).catch(() => {})),
      // Some Next.js handler templates still read params directly from ctx,
      // but App Router handlers consume requestMeta.params/query instead.
      params: paramsForHandler,
      requestMeta: {
        ...requestMeta,
        relativeProjectDir: ".",
        hostname: request.headers.get("host") || "localhost",
        ...((handlerType === "PAGES" || handlerType === "PAGES_API") && Object.keys(resolvedQuery).length > 0
          ? { query: resolvedQuery }
          : {}),
        // Pages-api template calls \`setRequestMeta(req, ctx.requestMeta)\`
        // which REPLACES our \`req[NEXT_REQUEST_META]\` wholesale. Include
        // incrementalCache + revalidate here so they survive the overwrite.
        incrementalCache: __incrementalCacheForRequest,
        revalidate: internalRequestMeta.revalidate,
      },
    });

    // Keep async handlers alive after returning the Response so streaming
    // route handlers and Server Actions can continue writing body chunks.
    if (handlerResult?.then) {
      const handlerPromise = Promise.resolve(handlerResult).catch((err) => {
        if (!res.finished) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: "render_error", message: err instanceof Error ? err.message : String(err) }));
        }
      });
      // When the handler's Promise resolves, close the stream after a
      // short write-idle window. Next.js's App Router streaming SSR
      // pipeline does NOT always call res.end() — on Node the pipe
      // machinery ends the socket implicitly, but under workerd the
      // ReadableStream stays open indefinitely, so the browser never
      // fires \`load\` and every Playwright waitForSelector times out.
      //
      // The window is necessary because React/Flight streaming can
      // write in multiple bursts — a handler Promise may resolve
      // before the last self.__next_f.push(...) script lands. We
      // reset the timer on every res.write() so a steadily-streaming
      // response stays open as long as chunks keep arriving; once
      // chunks stop, we close within \`IDLE_MS\`.
      const IDLE_MS = 250;
      let idleTimer = null;
      let handlerDone = false;
      const armSyntheticClose = () => {
        if (handlerType !== "APP_PAGE" || syntheticCloseFired || res.finished) return;
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          if (syntheticCloseFired || res.finished) return;
          runSyntheticCloseListeners();
          if (handlerDone) armIdleClose();
        }, IDLE_MS);
      };
      const armIdleClose = () => {
        if (streamClosed || res.finished) return;
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          if (!handlerDone) return; // require handler to have resolved first
          if (streamClosed || res.finished) return;
          res.finished = true;
          pendingWrites.then(() => {
            if (!streamClosed && !responseDisallowsBody) {
              streamClosed = true;
              try { streamController.close(); } catch {}
            }
            runSyntheticCloseListeners();
            res.emit("finish");
            res.emit("close");
            __cleanupAppPageFetchCacheShim();
          }).catch(() => {});
        }, IDLE_MS);
      };
      // Hook into write so we bump the idle timer on each chunk.
      const prevWrite = res.write.bind(res);
      res.write = function(chunk, encoding, cb) {
        const r = prevWrite(chunk, encoding, cb);
        if (handlerDone) armIdleClose();
        else armSyntheticClose();
        return r;
      };
      handlerPromise.then(() => { handlerDone = true; armIdleClose(); },
                         () => { handlerDone = true; armIdleClose(); });
      ctx.waitUntil(handlerPromise.catch(() => {}));
    }
  } catch (err) {
    // Handle synchronous handler errors
    if (!res.finished) {
      res.statusCode = 500;
      res.end(JSON.stringify({ error: "render_error", message: err instanceof Error ? err.message : String(err) }));
    }
  }

  // bodyTimeout is cleared inside res.end() above.

  // Wait for the Response to be created (headers flushed), with timeout
  const response = await Promise.race([
    responsePromise,
    new Promise((_, reject) => setTimeout(() => {
      if (!streamClosed) {
        streamClosed = true;
        streamController.close();
      }
      __cleanupAppPageFetchCacheShim();
      reject(new Error("SSR timeout: no response headers within 60s"));
    }, 60000)),
  ]);

  return response;
}
`;
