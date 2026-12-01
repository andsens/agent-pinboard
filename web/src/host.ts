// The view side of docs/contracts.md, section 8. Without a parent window there is no host: Go is off.
import type { Capability, Link, ThemeMode } from "./types";

const SOURCE = "agent-pinboard";
const VERSION = 1;
const KNOWN_CAPS: Capability[] = ["go", "open-link", "open-session"];

export interface HostEvents {
  hello(host: string, caps: Set<Capability>): void;
  theme(mode: ThemeMode): void;
  board(id: string): void;
  goResult(board: string, ok: boolean, count: number, message: string): void;
}

export class Host {
  readonly embedded = window.parent !== window;
  name?: string;
  caps = new Set<Capability>();

  constructor(private on: HostEvents) {
    if (!this.embedded) return;
    window.addEventListener("message", (e) => this.receive(e));
  }

  ready(): void {
    this.post("ready", {});
  }

  can(c: Capability): boolean {
    return this.caps.has(c);
  }

  go(board: string): boolean {
    if (!this.can("go")) return false;
    this.post("go", { board });
    return true;
  }

  openLink(link: Link): boolean {
    if (!this.can("open-link")) return false;
    this.post("open-link", { link });
    return true;
  }

  openSession(agent: string): boolean {
    if (!this.can("open-session")) return false;
    this.post("open-session", { agent });
    return true;
  }

  private post(type: string, fields: Record<string, unknown>): void {
    if (!this.embedded) return;
    // The contract fixes no host origin; messages carry board, pin and agent IDs and link targets only.
    window.parent.postMessage({ source: SOURCE, version: VERSION, type, ...fields }, "*");
  }

  private receive(e: MessageEvent): void {
    if (e.source !== window.parent) return;
    const m = e.data as Record<string, unknown> | null;
    if (!m || typeof m !== "object" || m.source !== SOURCE || m.version !== VERSION) return;
    switch (m.type) {
      case "hello": {
        this.name = typeof m.host === "string" ? m.host : "host";
        const caps = Array.isArray(m.capabilities) ? m.capabilities : [];
        this.caps = new Set(KNOWN_CAPS.filter((c) => caps.includes(c)));
        this.on.hello(this.name, this.caps);
        break;
      }
      case "theme":
        if (m.mode === "light" || m.mode === "dark") this.on.theme(m.mode);
        break;
      case "board":
        if (typeof m.id === "string") this.on.board(m.id);
        break;
      case "go-result":
        if (typeof m.board === "string") {
          this.on.goResult(m.board, m.ok === true, typeof m.count === "number" ? m.count : 0, typeof m.message === "string" ? m.message : "");
        }
        break;
    }
  }
}
