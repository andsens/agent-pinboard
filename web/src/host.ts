// The view side of docs/contracts.md, section 8. Without a parent window there is no host.
import type { Capability, Link, ThemeMode } from "./types";

const SOURCE = "agent-pinboard";
const VERSION = 1;
const KNOWN_CAPS: Capability[] = ["open-link", "open-session"];

export interface HostEvents {
  hello(host: string, caps: Set<Capability>): void;
  theme(mode: ThemeMode): void;
  board(id: string): void;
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

  /** Tells the host the height of the page, for a host that sizes its frame to it (pin.html). */
  size(height: number): void {
    this.post("size", { height });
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
    }
  }
}
