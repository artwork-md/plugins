// @ts-check
/**
 * What the Codex waker decides, apart from Codex and the clock, so it can be tested on its own
 * (`decide.test.ts`); `hook.mjs` and `watcher.mjs` wire it to Codex.
 *
 * The waker learns which documents each Codex thread works in from the thread's own Artwork calls
 * (Codex's `PostToolUse` hook), and for each document waits through `artwork_relay` in every thread
 * that worked there and is still open; the server hands each comment to one of them.
 */

/** The Artwork tool a waker waits through. The model is never let call it. */
export const RELAY_TOOL = "artwork_relay";

/** How long one `artwork_relay` call holds: under the minute Codex gives an MCP call. */
export const HOLD_SECONDS = 50;

/** The most documents the waker follows; the one worked in longest ago goes first past it. */
const MOST_DOCUMENTS = 50;

/** The most threads kept per document, the latest first: each still open is waited in. */
export const MOST_THREADS = 5;

/** How long a document no thread has worked in is followed: a week. */
export const KEPT_MS = 7 * 24 * 60 * 60 * 1000;

/** How many wakes' keys the waker remembers queueing; past it the oldest goes. */
export const MOST_HANDED = 1000;

/** What starts every relay line, as the server writes it; nothing else is queued. */
const RELAY_MARK = "[Artwork] ";
// COMPAT(relay-legacy-mark): added in 2026-11-30, remove after 2027-01-15
const LEGACY_RELAY_MARK = "<Artwork relay> ";

/** A tool as Codex names it to hooks: `mcp__<server>__<tool>`. */
const MCP_TOOL = /^mcp__(.+)__(artwork_[a-z_]+)$/;

/**
 * The Artwork server and tool a hook's `tool_name` names, or null for any other tool. The server
 * is the person's own name for it in Codex (`artwork` after `codex mcp add artwork …`), which the
 * waker calls the relay through.
 * @param {unknown} tool
 * @returns {{ server: string, tool: string } | null}
 */
export function artworkToolOf(tool) {
  if (typeof tool !== "string") return null;
  const match = MCP_TOOL.exec(tool);
  return match ? { server: match[1] ?? "", tool: match[2] ?? "" } : null;
}

/** A document link: `<server>/d/<id>`, with an optional `#thread`. */
const LINK = /\bhttps?:\/\/[^\s/)\]"]+\/d\/[^\s#?/)\]"]+/;

/**
 * The text of an MCP tool's answer as Codex hands it to a hook: its content's text parts.
 * @param {unknown} response
 */
function textOf(response) {
  const content = /** @type {{ content?: unknown } | null} */ (response)?.content;
  if (!Array.isArray(content)) return typeof response === "string" ? response : "";
  return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n");
}

/**
 * The document an Artwork call works in: its `document` argument (an id, or a link, kept whole so
 * the relay refuses one on another server), or, for `artwork_create`, which names the new document
 * only in its answer, the new document's link there (`createdOf`). Null for a call on no document, for the relay itself,
 * and for an answer Codex marked as an error, which may be about another server's document.
 * @param {string} tool the Artwork tool (`artwork_read`)
 * @param {unknown} input
 * @param {unknown} response
 * @returns {string | null}
 */
export function documentOfCall(tool, input, response) {
  if (tool === RELAY_TOOL) return null;
  if (/** @type {{ isError?: unknown } | null} */ (response)?.isError === true) return null;
  if (tool === "artwork_create") return createdOf(textOf(response));
  const document = /** @type {{ document?: unknown } | null} */ (input)?.document;
  if (typeof document !== "string" || document.trim() === "") return null;
  return LINK.exec(document)?.[0] ?? document.trim();
}

/**
 * Documents an Artwork call worked in, including edit targets without a top-level document.
 * @param {string} tool @param {unknown} input @param {unknown} response
 * @returns {string[]}
 */
export function documentsOfCall(tool, input, response) {
  if (/** @type {{ isError?: unknown } | null} */ (response)?.isError === true) return [];
  const single = documentOfCall(tool, input, response);
  const { changes, document } =
    /** @type {{ changes?: unknown, document?: unknown } | null} */ (input) ?? {};
  if (tool !== "artwork_edit" || !Array.isArray(changes)) return single ? [single] : [];
  const targets = new Set(
    changes.flatMap((change) => {
      const doc = change?.document ?? document;
      return typeof doc === "string" ? [doc] : [];
    }),
  );
  const lines = new Set(textOf(response).split("\n"));
  return [...targets].flatMap((doc) =>
    targets.size === 1 || lines.has(`Applied to ${doc}.`)
      ? [LINK.exec(doc)?.[0] ?? doc.trim()]
      : [],
  );
}

/**
 * The document `artwork_create`'s answer made: its first line is the new document's id, and its
 * second the link to it, `[title](link)`, whose title may hold any link, so the link is the one the
 * line ends with. That link when it names the id, else the id alone; null for an answer that names
 * no id.
 * @param {string} text
 */
function createdOf(text) {
  const [first = "", second = ""] = text.split("\n", 2);
  const id = first.trim();
  if (id === "" || /[\s/#?]/.test(id)) return null;
  const link = /\]\(([^\s()]+)\)\s*$/.exec(second)?.[1] ?? "";
  return LINK.test(link) && idOf(link) === id ? link : id;
}

/**
 * The id a document's name or link names: what keeps one document's two spellings one.
 * @param {string} document
 */
function idOf(document) {
  return /\/d\/([^\s#?/)\]]+)/.exec(document)?.[1] ?? document;
}

/**
 * The key one document is followed by: the Artwork server the thread called, as the person named
 * it in Codex, and the document's id, so the same id on two servers is two documents.
 * @param {string} server
 * @param {string} document
 */
export function documentKey(server, document) {
  return `${server}/${idOf(document)}`;
}

/** @typedef {"read" | "active" | "listen"} Activity */
/** @typedef {"active" | "listen" | { since: number, until: number }} Watch */
/** @typedef {{ thread: string, server: string, document: string, at: number, activity?: Activity, began?: number | undefined }} Worked */
/** @typedef {Omit<Worked, "activity" | "began"> & { watch?: Watch }} Follow */
/** @typedef {{ [id: string]: Follow[] }} Follows */

const PASSIVE_MS = 30 * 60_000;

/** @param {string} tool */
export function activityOf(tool) {
  if (tool === "artwork_read") return "read";
  // COMPAT(artwork-wait-alias): added in 2026-11-29, remove after 2027-01-17
  // (recheck: hosted calls log their tool name in mcp_call events; local installs'
  //  calls aren't counted: log each once per session, and remove once neither shows any)
  if (tool === "artwork_listen" || tool === "artwork_wait") return "listen";
  if (["artwork_create", "artwork_edit", "artwork_comment", "artwork_ask"].includes(tool))
    return "active";
  return;
}

/** @param {Follow} follow @param {number} now */
function isLive(follow, now) {
  return typeof follow.watch === "object" ? now < follow.watch.until : now - follow.at <= KEPT_MS;
}

/**
 * The current watch for one session in one document.
 * @param {Follows} follows @param {Pick<Follow, "thread" | "server" | "document">} where @param {number} now
 */
export function watchOf(follows, where, now) {
  const one = follows[documentKey(where.server, where.document)]?.find(
    ({ thread }) => thread === where.thread,
  );
  if (!one || !isLive(one, now)) return;
  // COMPAT(codex-kept-watch): added in 2026-11-30, remove after 2027-01-15
  return one.watch ?? "active";
}

/** @param {Follow | undefined} before @param {Worked} worked @returns {Watch | undefined} */
function nextWatch(before, { activity, at, began = at }) {
  // COMPAT(codex-kept-watch): added in 2026-11-30, remove after 2027-01-15
  if (activity === undefined) return before?.watch;
  if (activity === "listen" || before?.watch === "listen") return "listen";
  // COMPAT(codex-kept-watch): added in 2026-11-30, remove after 2027-01-15
  if (
    activity === "active" ||
    (before && before.watch === undefined) ||
    before?.watch === "active"
  ) {
    return "active";
  }
  const previous = before?.watch;
  const recent = typeof previous === "object" && at < previous.until;
  return {
    since: recent ? Math.min(began, previous.since) : began,
    until: Math.max(at, before?.at ?? at) + PASSIVE_MS,
  };
}

/**
 * Adds an activity note, keeping the latest spelling and activity time, even when notes arrive
 * out of order. A read refreshes a passive watch and preserves an active watch.
 * @param {Follows} follows @param {Worked} worked @param {number} now @returns {Follows}
 */
export function withWorked(follows, worked, now) {
  const id = documentKey(worked.server, worked.document);
  const before = (follows[id] ?? []).filter((one) => one.thread !== worked.thread);
  const earlier = (follows[id] ?? []).find((one) => one.thread === worked.thread);
  if (earlier && earlier.at - worked.at >= PASSIVE_MS && worked.activity === "read") return follows;
  const latest = earlier && earlier.at > worked.at ? earlier : worked;
  const watch = nextWatch(earlier, worked);
  const { thread, server, document, at } = latest;
  const updated = { thread, server, document, at, ...(watch === undefined ? {} : { watch }) };
  const threads = [updated, ...before].sort((a, b) => b.at - a.at).slice(0, MOST_THREADS);
  const next = { ...follows, [id]: threads };
  const kept = Object.entries(next)
    .map(
      ([key, threads]) => /** @type {const} */ ([key, threads.filter((one) => isLive(one, now))]),
    )
    .filter(([, threads]) => threads.length > 0)
    .sort(([, a], [, b]) => (b[0]?.at ?? 0) - (a[0]?.at ?? 0))
    .slice(0, MOST_DOCUMENTS);
  return Object.fromEntries(kept);
}

/**
 * Where the waker waits now: in each document, every thread that worked there in the last
 * `KEPT_MS` before `now` that Codex has loaded (`loaded`). The server hands each comment to one of them and offers it again to that
 * thread until it reads the comment, so no wait is ever stopped while it may hold a wake. A
 * document whose threads are all closed is waited in nowhere, so its agent shows as stopped
 * listening.
 * @param {Follows} follows
 * @param {ReadonlySet<string>} loaded
 * @param {number} now
 * @returns {{ thread: string, server: string, document: string }[]}
 */
export function plan(follows, loaded, now) {
  return Object.values(follows).flatMap((threads) =>
    threads
      .filter((one) => loaded.has(one.thread) && isLive(one, now))
      .map((one) => ({ thread: one.thread, server: one.server, document: one.document })),
  );
}

/** The key one wait is known by: its thread and its document's `documentKey`. */
export function waitKey(/** @type {{ thread: string, server: string, document: string }} */ wait) {
  return `${wait.thread} ${documentKey(wait.server, wait.document)}`;
}

/** The thread a `waitKey` names: Codex's thread ids hold no space. */
export function threadOfKey(/** @type {string} */ key) {
  return key.split(" ")[0] ?? "";
}

/**
 * One relay line an `artwork_relay` answer carries, with the keys of the wakes it tells of.
 * @typedef {{ line: string, keys: string[] }} Wake
 */

/**
 * The wakes in `structured`, an answer's structured content, or null when it holds none.
 * @param {unknown} structured
 * @returns {Wake[] | null}
 */
function structuredWakes(structured) {
  const wakes = /** @type {{ wakes?: unknown } | null | undefined} */ (structured)?.wakes;
  if (!Array.isArray(wakes)) return null;
  return wakes.flatMap((one) => {
    const { line, keys } = one ?? {};
    // Only a relay line, on one line, is queued: anything else could pose as the person.
    if (typeof line !== "string" || /[\r\n]/.test(line)) return [];
    const message = line.startsWith(LEGACY_RELAY_MARK)
      ? RELAY_MARK + line.slice(LEGACY_RELAY_MARK.length)
      : line;
    if (!message.startsWith(RELAY_MARK)) return [];
    const named = Array.isArray(keys) ? keys.filter((key) => typeof key === "string") : [];
    // A line with no keys could never be told from one already queued.
    return named.length > 0 ? [{ line: message, keys: named }] : [];
  });
}

/**
 * The relay lines an `artwork_relay` answer carries, each with its wakes' keys, from its
 * structured content, or from its text read as JSON. An answer without them hands nothing over:
 * the relay offers each unread wake again every 15 seconds.
 * @param {unknown} answer
 * @returns {Wake[]}
 */
export function wakesOf(answer) {
  const { structuredContent, content } =
    /** @type {{ structuredContent?: unknown, content?: unknown } | null} */ (answer) ?? {};
  const direct = structuredWakes(structuredContent);
  if (direct) return direct;
  if (!Array.isArray(content)) return [];
  for (const part of content) {
    if (typeof part?.text !== "string") continue;
    try {
      const found = structuredWakes(JSON.parse(part.text));
      if (found) return found;
    } catch {
      // Not JSON: the answer's plain text, which carries no keys.
    }
  }
  return [];
}

/**
 * Whether `wake` tells only of wakes already queued: the relay offers a wake again until the
 * thread reads its comment, and a line already queued is not queued twice.
 * @param {Wake} wake
 * @param {ReadonlySet<string>} handed
 */
export function alreadyHanded(wake, handed) {
  return wake.keys.every((key) => handed.has(key));
}

/**
 * `handed` with `keys` added, the newest last, keeping the newest `MOST_HANDED`.
 * @param {string[]} handed
 * @param {readonly string[]} keys
 * @returns {string[]}
 */
export function withHanded(handed, keys) {
  const next = [...handed.filter((key) => !keys.includes(key)), ...keys];
  return next.slice(-MOST_HANDED);
}

/**
 * How long to wait before asking again after `failures` failed calls in a row: a second, then
 * doubling to a minute.
 * @param {number} failures
 */
export function pauseAfter(failures) {
  return Math.min(60_000, 1000 * 2 ** Math.max(0, failures - 1));
}

/**
 * How long to wait before asking again after a call said the relay isn't offered to this thread,
 * as by a server too old to offer it to Codex, or one that still gates it on a flag: the next ask
 * finds it once the thread's server offers it.
 */
export const OFF_PAUSE_MS = 120_000;

/**
 * Whether a failed call says the relay isn't offered here: Codex has no such tool on that server,
 * or the server answered that it is disabled, as an older server's refusal for the person's
 * `codex-wake` flag says too ("artwork_relay is disabled: …"), from before the relay was offered
 * to every Codex thread (ART-3520). The waker asks again after `OFF_PAUSE_MS`.
 * @param {unknown} error
 */
export function relayOff(error) {
  return /unknown tool|tool[^\n]*not found|not found[^\n]*tool|no such tool|disabled/i.test(
    String(error),
  );
}

/**
 * Whether a failed call says the waker can't wait in this document from this thread: the thread
 * isn't signed in to the server or its grant was revoked, the document is on another server, the
 * person can no longer open it, or the thread or its server is gone from Codex. The waker stops
 * waiting there until the thread's next Artwork call there, its next `SessionStart` or a listing
 * without it; any other failure is asked again.
 * @param {unknown} error
 */
export function relayRefused(error) {
  return /isn't approved there yet|refused the \w+ grant|on another server|does not have access|No document at this link|thread not found|unknown thread|unknown (mcp )?server|server[^\n]*not found/i.test(
    String(error),
  );
}

/** @param {string} error */
// COMPAT(relay-watch-argument): added in 2026-11-30, remove after 2027-01-15
export function watchUnknown(error) {
  return /artwork_relay doesn't take the arguments? [^.]*\bwatch\b|unrecognized key[^\n]*["']watch["']/i.test(
    error,
  );
}

/**
 * Why the model's call of `tool` is refused, or null: `artwork_relay`, from any Artwork server,
 * which only the waker calls.
 * @param {unknown} tool
 */
export function refusal(tool) {
  // hook.sh refuses it in the same words where no Node runs the hooks.
  return artworkToolOf(tool)?.tool === RELAY_TOOL
    ? "Artwork's plugin calls artwork_relay itself. Use the listening tool listed by your Artwork server."
    : null;
}
