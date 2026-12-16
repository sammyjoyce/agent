export async function receiverReply<T>(signal: AbortSignal, send: () => Promise<T>): Promise<T | undefined> {
  if (signal.aborted) return;
  let abort = () => {};
  const stopped = new Promise<undefined>(resolve => { abort = () => resolve(undefined); });
  signal.addEventListener("abort", abort, { once: true });
  try { return await Promise.race([send().catch(() => undefined), stopped]); }
  finally { signal.removeEventListener("abort", abort); }
}
