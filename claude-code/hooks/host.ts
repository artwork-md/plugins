/** The Claude Code hooks API, turn gate, and the plugin's timing log. */
interface McpAnswer {
  content?: { type?: string; text?: string }[];
  structuredContent?: unknown;
  isError?: boolean;
}
export interface Host {
  mcp: {
    connect(server: string): Promise<{ isConnected?: boolean; server?: string; reason?: string }>;
    call(server: string, tool: string, args?: Record<string, unknown>): Promise<McpAnswer>;
  };
  prompt: { submit(prompt: { text: string; asUser: true }): Promise<unknown> };
  session: { id(): Promise<string> };
  store: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> };
  clock: { sleep(ms: number): Promise<void>; now(): Promise<number> };
  env: { get(name: string): Promise<string | undefined> };
  fs: {
    read(path: string): Promise<string>;
    write(path: string, text: string): Promise<void>;
  };
  plugin: { root: string };
  tool: { list(): Promise<unknown> };
  ui: { log(text: string): void };
}
/** What `tool.list` resolves to: the tools, under `value`, or as they are. */
type Listed = { value?: { name: string }[] } | { name: string }[] | undefined;
type Next<E, R> = (event: E) => Promise<R>;
type Hook<E, R> = ($: Host, e: E, next: Next<E, R>) => Promise<R>;
export interface On {
  (event: "session.start", hook: Hook<unknown, unknown>): void;
  (event: "session.end", hook: Hook<{ reason?: string; sessionId?: string }, unknown>): void;
  (
    event: "classic.SessionStart",
    hook: Hook<{ source?: string; session_id?: string }, unknown>,
  ): void;
  (event: "tool.list", hook: Hook<unknown, Listed>): void;
  (event: "tool.call", hook: ToolCall): void;
  (
    event: "tool.check",
    hook: Hook<{ tool: string; input: unknown }, { decision: string; reason?: string }>,
  ): void;
  (event: "turn.start", hook: Hook<{ agentId?: string; turnId?: string }, unknown>): void;
  (
    event: "prompt.submit",
    hook: Hook<{ text: string; origin?: { kind?: string } }, { text?: string; drop?: string }>,
  ): void;
  (event: "turn.complete", hook: Hook<{ agentId?: string; reason?: string }, unknown>): void;
}

export type ToolCall = Hook<
  { tool: string; [arg: string]: unknown },
  { text?: string; deny?: string; isError?: boolean }
>;

// Claude Code's hooks worker exposes this timer without Node or DOM types.
declare function setTimeout(callback: () => void, delay: number): void;

/** Whether Claude Code is running as an interactive terminal CLI rather than an Agent SDK host. */
export const isCliEntrypoint = ($: Host): Promise<boolean> =>
  $.env.get("CLAUDE_CODE_ENTRYPOINT").then(
    (value) => value === "cli",
    () => false,
  );

/** Holds new relay calls through startup and each main turn, including its completion hook. */
export function idleGate() {
  let pending: Promise<void> | undefined;
  let release: (() => void) | undefined;
  let disabled = false;

  function open(): void {
    pending = undefined;
    release?.();
    release = undefined;
  }

  function close(): void {
    if (disabled) return;
    pending ??= new Promise<void>((resolve) => {
      release = resolve;
    });
  }

  close();
  return {
    get pending() {
      return pending;
    },
    close,
    disable(): void {
      disabled = true;
      open();
    },
    openAfterHook(canOpen: () => boolean): void {
      if (disabled) return;
      // The SDK counts calls started in turn.complete as turn work, even after next().
      setTimeout(() => {
        if (disabled || !canOpen()) return;
        open();
      }, 0);
    },
  };
}

const logged: string[] = [];

/** The log's text with `event` added at the time now; `$.fs` writes whole files only. */
export function logLine(event: string, detail = ""): string {
  logged.push(`${Date.now()}\t${event}\t${detail.replace(/[\t\n]/g, " ")}`);
  if (logged.length > 2000) logged.splice(0, logged.length - 2000);
  return `${logged.join("\n")}\n`;
}
