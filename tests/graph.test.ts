import { expect, test } from "bun:test";
import { Memory, Knowledge, memoryGraph } from "../lib/index.js";
import { memoryGraph as workerGraph } from "../lib/cloudflare.js";
const write = (key: string) => ({ key, producer: { kind: "tool" as const, reference: "fixture:graph" } });

test("graph hydrates pinned evidence, staleness and corrections without payloads, writes or head substitution", () => {
  const memory = new Memory({ path: ":memory:", scope: "owner-a", clock: () => 1000 });
  try {
    const knowledge = new Knowledge(memory);
    const raw = knowledge.source({ subject: "raw", title: "Original passage", text: "PAYLOAD_SENTINEL", reference: "fixture" }, write("raw"));
    const page = knowledge.publish({ subject: "page", title: "Cited page", claims: [{ basis: "stated", text: "PAYLOAD_SENTINEL",
      citations: [{ observation: raw.id, path: ["text"], quote: "PAYLOAD_SENTINEL" }] }] }, write("page"));
    const corrected = knowledge.source({ subject: "raw", title: "Corrected passage", text: "CORRECTED_PAYLOAD", reference: "fixture", supersedes: raw.id }, write("correct"));
    const before = memory.exportArchive(), graph = memoryGraph(memory);
    expect(memory.exportArchive()).toEqual(before); expect(workerGraph(memory)).toEqual(graph);
    expect(graph.nodes.find(n => n.id === page.id)?.status).toBe("stale");
    expect(graph.nodes.find(n => n.id === raw.id)?.details.state).toBe("superseded");
    expect(graph.edges).toContainEqual({ from: page.id, to: raw.id, relation: "supports" });
    expect(graph.edges).toContainEqual({ from: corrected.id, to: raw.id, relation: "supersedes" });
    expect(JSON.stringify(graph)).not.toMatch(/PAYLOAD_SENTINEL|CORRECTED_PAYLOAD|"payload"|"embedding"/);
    expect(graph.bytes).toBe(Buffer.byteLength(JSON.stringify(graph)));
    memory.forget(raw.subject, corrected.id, "forget");
    expect(memoryGraph(memory).nodes).toEqual([]);
  } finally { memory.close(); }
});

test("graph source status is metadata, never a source execution, recipe or upstream error body", async () => {
  let calls = 0, fail = false;
  const memory = new Memory({ path: ":memory:", scope: "owner", clock: () => 1000, adapters: { secretLocator: async () => {
    calls++; if (fail) throw new Error("RAW_SOURCE_ERROR"); return { data: { one: { text: "SOURCE_PAYLOAD" } } };
  } } });
  try {
    const source = memory.registerSource({ id: "source", namespace: "remote", type: "note", resolver: "adapter", locator: "secretLocator", format: "json", ttlSeconds: 60 }, "register");
    memory.approveSource(source.id, source.revision, true, "approve");
    await memory.refresh(source.id, { key: "refresh" }); fail = true; await memory.refresh(source.id, { key: "fail" });
    const before = calls, graph = memoryGraph(memory);
    expect(calls).toBe(before);
    expect(graph.nodes.find(n => n.kind === "source")?.status).toBe("error");
    expect(graph.edges.some(e => e.relation === "produced_by")).toBe(true);
    expect(JSON.stringify(graph)).not.toMatch(/secretLocator|RAW_SOURCE_ERROR|SOURCE_PAYLOAD/);
  } finally { memory.close(); }
});

test("bounded graph expansion terminates on relation cycles, discloses pages and never leaks suppressed related endpoints", () => {
  const memory = new Memory({ path: ":memory:", scope: "owner" });
  try {
    for (let i = 0; i < 150; i++) memory.remember({ subject: "n" + i, title: "Node " + i, type: "note", payload: null,
      links: [{ subject: "n" + ((i + 1) % 150), relation: "next" }] }, write("n" + i));
    const graph = memoryGraph(memory, { limit: 1 });
    expect(graph.nodes).toHaveLength(128); expect(graph.coverage).toBe("partial");
    expect(graph.reasons).toContain("page_limit"); expect(graph.reasons).toContain("graph_budget");
    const ids = new Set(graph.nodes.map(n => n.id)); expect(graph.edges.every(e => ids.has(e.from) && ids.has(e.to))).toBe(true);
    expect(graph.bytes).toBeLessThanOrEqual(131072);
    const next = memoryGraph(memory, { after: graph.nextAfter!, limit: 1 }); expect(next.reasons).toContain("page_window");
    const node = memory.recall({ subject: "n2" }).items[0]!.observation;
    memory.forget(node.subject, node.id, "forget");
    expect(memoryGraph(memory).nodes.some(n => n.id === node.id)).toBe(false);
    expect(() => memoryGraph(memory, { limit: 65 })).toThrow();
    expect(() => memoryGraph(memory, { after: "invalid" })).toThrow();
    expect(() => memoryGraph(memory, { scope: "foreign" } as any)).toThrow();
  } finally { memory.close(); }
});
