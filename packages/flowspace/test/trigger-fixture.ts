import { emptyDocument } from "../src/core/document.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import { TriggerRuntime, type TriggerRecord, type TriggerRuntimeDependencies } from "../src/host/triggerRuntime.ts";
import type { FlowspaceDocument, FlowspaceRun, TriggerStatus } from "../src/types.ts";

export function memoryTable<T>() {
  const rows = new Map<string, T>();
  return { rows, get: (id: string) => rows.get(id), entries: () => rows.entries(),
    put: async (id: string, value: T) => { rows.set(id, structuredClone(value)); },
    update: async (id: string, update: (value: T) => T) => { rows.set(id, structuredClone(update(structuredClone(rows.get(id)!)))); },
    delete: async (id: string) => { rows.delete(id); },
  };
}

export function triggerFixture(doc: FlowspaceDocument = emptyDocument(), initialNow = Date.now()) {
  let now = initialNow;
  const records = memoryTable<TriggerRecord>(), bootstrapped = memoryTable<{ id: string; bootstrappedAt: number }>(),
    endpoints = memoryTable<{ id: string; token: string; createdAt: number }>(), legacy = memoryTable<TriggerStatus>();
  const runs: FlowspaceRun[] = [];
  const deps: TriggerRuntimeDependencies = {
    tables: { records, bootstrapped, endpoints }, legacy, document: () => doc, runs: () => runs,
    now: () => now, changed() {}, invoke: async () => ({ events: [] }), freeze: async source => structuredClone(source),
    packEvent: async (node, event) => ({ source: snapshotWithContent(node, { dataType: "text", value: event.outputs.out }) }),
    dispatch: async (nodeId, item) => {
      const existing = runs.find(run => run.id === item.runId); if (existing) return existing;
      const run: FlowspaceRun = { id: item.runId, title: "Trigger", triggerId: nodeId, origin: "trigger", state: "completed", createdAt: now,
        scope: null, roots: [nodeId], participants: [nodeId], graph: { nodes: structuredClone(doc.nodes), edges: [] }, steps: [], tokens: [], notes: [] };
      runs.push(run); return run;
    },
  };
  const runtime = new TriggerRuntime(deps);
  return { runtime, deps, records, legacy, doc, runs, now: () => now, advance: (ms: number) => { now += ms; } };
}
