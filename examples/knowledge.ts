import { Memory, Knowledge, renderKnowledgeHtml, type WriteOptions } from "entity-learn";

/** Synthetic offline example, not personal memory and not a model-backed accuracy result. */
export function knowledgeExample(): string {
  const memory = new Memory({ path: ":memory:", scope: "example:knowledge", clock: () => Date.UTC(2026, 0, 1, 12) });
  try {
    const wiki = new Knowledge(memory);
    const write = (key: string): WriteOptions => ({ key, producer: { kind: "agent", reference: "fixture:example-compiler" } });
    const meeting = wiki.source({ subject: "example/raw/review", title: "Review invitation · synthetic example",
      reference: "fixture:invitation", text: "The prototype review is on Friday at 10:00 UTC." }, write("invitation"));
    const request = wiki.source({ subject: "example/raw/reviewer", title: "Reviewer note · synthetic example",
      reference: "fixture:reviewer", text: "Please send the screenshots before the meeting so I can check them." }, write("reviewer"));
    const page = wiki.publish({ subject: "example/wiki/review", title: "Prototype review · example", claims: [
      { text: "The prototype review is scheduled for Friday at 10:00 UTC.", basis: "stated",
        citations: [{ observation: meeting.id, path: ["text"], quote: "The prototype review is on Friday at 10:00 UTC." }] },
      { text: "Prepare and send screenshots before Friday's review so the reviewer has time to inspect them. This is a proposed action, not a completed delivery.", basis: "inferred",
        citations: [{ observation: request.id, path: ["text"], quote: "Please send the screenshots before the meeting so I can check them." },
          { observation: meeting.id, path: ["text"], quote: "The prototype review is on Friday at 10:00 UTC." }] },
    ] }, write("compile"));
    return renderKnowledgeHtml(wiki, page.id)!;
  } finally { memory.close(); }
}
