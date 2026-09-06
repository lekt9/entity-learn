/** OpenAI SSE framing and content-free diagnostics. Never retains generated text in the ledger. */
export interface WireStats {
  responseBytes: number; events: number; malformedEvents: number;
  reasoningChars: number; contentChars: number; toolArgumentChars: number;
  usageSeen: boolean; doneSeen: boolean; finishReasons: string[];
  httpStatus?: number; firstByteMs?: number; lastByteMs?: number; firstEventMs?: number;
}
export const wireStats = (): WireStats => ({ responseBytes: 0, events: 0, malformedEvents: 0,
  reasoningChars: 0, contentChars: 0, toolArgumentChars: 0, usageSeen: false, doneSeen: false, finishReasons: [] });
export const MAX_SSE_EVENT_CHARS = 1024 * 1024;
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const chars = (value: unknown) => typeof value === "string" ? value.length : 0;

/** LF/CRLF/CR and split UTF-8 supported. Emit original frames, stopping ONLY at a complete [DONE] event.
 * A finish_reason is not EOF: usage may follow it. Closing at [DONE] avoids waiting for a gateway
 * to close its HTTP connection, without dropping the final usage frame or retrying inference. */
export class SseFrames {
  private readonly decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  private buffer = "";
  private scan = 0;
  private frame: string[] = [];
  private data: string[] = [];
  private frameChars = 0;
  private done = false;
  private firstLine = true;
  constructor(private readonly stats: WireStats, private readonly startedAt: number,
    private readonly now = Date.now, private readonly maxEventChars = MAX_SSE_EVENT_CHARS) {}
  push(bytes: Uint8Array, emit: (frame: string, done: boolean) => void): void {
    if (!this.done) this.consume(this.decoder.decode(bytes, { stream: true }), emit, false);
  }
  finish(emit: (frame: string, done: boolean) => void): void {
    if (this.done) return;
    this.consume(this.decoder.decode(), emit, true);
    if (this.buffer) { this.line(this.buffer, this.buffer); this.buffer = ""; }
    if (this.frame.length) this.dispatch(emit);
  }
  private line(text: string, raw: string) {
    this.frame.push(raw); this.frameChars += raw.length;
    if (this.frameChars > this.maxEventChars) throw new Error("SSE event limit exceeded");
    if (this.firstLine) { text = text.replace(/^\uFEFF/, ""); this.firstLine = false; }
    if (text === "data") this.data.push("");
    else if (text.startsWith("data:")) this.data.push(text.slice(5).replace(/^ /, ""));
  }
  private dispatch(emit: (frame: string, done: boolean) => void) {
    if (this.data.length) {
      this.stats.events++;
      this.stats.firstEventMs ??= this.now() - this.startedAt;
      const text = this.data.join("\n").trim();
      if (text === "[DONE]") this.stats.doneSeen = this.done = true;
      else {
        try {
          const event = object(JSON.parse(text));
          if (!event) throw new Error("Not an object");
          if (object(event.usage)) this.stats.usageSeen = true;
          for (const value of Array.isArray(event.choices) ? event.choices : []) {
            const choice = object(value); if (!choice) continue;
            if (typeof choice.finish_reason === "string") {
              const reason = ["stop", "length", "tool_calls", "content_filter", "function_call"].includes(choice.finish_reason) ? choice.finish_reason : "other";
              if (!this.stats.finishReasons.includes(reason)) this.stats.finishReasons.push(reason);
            }
            const delta = object(choice.delta);
            if (!delta) continue;
            this.stats.contentChars += chars(delta.content);
            this.stats.reasoningChars += chars(delta.reasoning_content) + chars(delta.reasoning);
            for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
              this.stats.toolArgumentChars += chars(object(object(call)?.function)?.arguments);
            }
          }
        } catch { this.stats.malformedEvents++; }
      }
    }
    emit(this.frame.join(""), this.done);
    this.frame = []; this.data = []; this.frameChars = 0;
  }
  private consume(text: string, emit: (frame: string, done: boolean) => void, eof: boolean) {
    this.buffer += text;
    let start = 0, i = this.scan;
    for (; i < this.buffer.length; i++) {
      const c = this.buffer[i];
      if (c !== "\n" && c !== "\r") continue;
      if (c === "\r" && i + 1 === this.buffer.length && !eof) break;
      const end = i + (c === "\r" && this.buffer[i + 1] === "\n" ? 2 : 1);
      const line = this.buffer.slice(start, i);
      this.line(line, this.buffer.slice(start, end));
      start = end; i = end - 1;
      if (!line) {
        this.dispatch(emit);
        if (this.done) { this.buffer = ""; this.scan = 0; return; }
      }
    }
    this.buffer = this.buffer.slice(start); this.scan = i - start;
    if (this.frameChars + this.buffer.length > this.maxEventChars) throw new Error("SSE event limit exceeded");
  }
}
