import { type Host, logLine } from "./host.ts";
import { alreadyHanded, type Wake, withHanded } from "./waker.ts";

export function handoff(
  currentChat: () => string | null,
  trace: () => { logPath: string | undefined; listeningTrace: boolean },
) {
  /**
   * Each chat's wakes: the keys put into it, the newest last (`withHanded`), and those in lines
   * submitted and not yet settled, since a busy session's submit settles only once the line has run,
   * and the relay offers it again meanwhile. A chat's own, so a wake handed to one is still handed
   * to another its relay offers it to, as the chat a `/resume` returns to.
   */
  const marks = new Map<string, { handed: Set<string>; pending: Map<string, number> }>();
  /** Chat `chat`'s wakes, handed and pending. */
  function marksOf(chat: string): { handed: Set<string>; pending: Map<string, number> } {
    let mine = marks.get(chat);
    if (!mine) {
      mine = { handed: new Set(), pending: new Map() };
      marks.set(chat, mine);
    }
    return mine;
  }

  /**
   * Hands `wake`'s line to `chat`: a turn of its own, now or once the running turn ends. Its
   * keys not yet handed are pending from the moment it is submitted, since a busy session's
   * submit settles only once the line has run, and the relay offers it again meanwhile; taken,
   * they count as handed; refused, this line lets go of them, and a key no other unsettled line
   * holds comes again at the relay's next offer, while keys already handed stay handed. Once the
   * process has left `chat`, it hands nothing: the wake stays unread for that chat's resume.
   */
  return async ($: Host, chat: string, wake: Wake): Promise<void> => {
    const { logPath, listeningTrace } = trace();
    const { handed, pending } = marksOf(chat);
    if (alreadyHanded(wake, handed, pending)) {
      if (logPath) await $.fs.write(logPath, logLine("hand-again")).catch(() => undefined);
      return;
    }
    // Each unsettled line holds its keys, so one settling frees none another still carries.
    const mine = wake.keys.filter((key) => !handed.has(key));
    const target = listeningTrace ? (wake.line.split(" | ").at(-1) ?? "") : "";
    for (const key of mine) pending.set(key, (pending.get(key) ?? 0) + 1);
    if (logPath)
      await $.fs
        .write(logPath, logLine("hand", `${wake.line.length} characters`))
        .catch(() => undefined);
    if (logPath && listeningTrace)
      await $.fs.write(logPath, logLine("wake-begin", target)).catch(() => undefined);
    // Checked with nothing between it and the submit, so a switch during the write hands nothing.
    const taken =
      currentChat() === chat
        ? await $.prompt.submit({ text: wake.line, asUser: true }).catch((error) => ({
            deny: String(error),
          }))
        : { drop: "left" };
    for (const key of mine) {
      const left = (pending.get(key) ?? 1) - 1;
      if (left > 0) pending.set(key, left);
      else pending.delete(key);
    }
    const refused = taken as { deny?: string; drop?: string } | undefined;
    if (refused?.deny || refused?.drop) {
      if (logPath) await $.fs.write(logPath, logLine("hand-refused")).catch(() => undefined);
      if (logPath && listeningTrace)
        await $.fs.write(logPath, logLine("wake-refused", target)).catch(() => undefined);
      return;
    }
    withHanded(handed, wake.keys);
    if (logPath) await $.fs.write(logPath, logLine("handed")).catch(() => undefined);
    if (logPath && listeningTrace)
      await $.fs.write(logPath, logLine("wake-confirmed", target)).catch(() => undefined);
  };
}
