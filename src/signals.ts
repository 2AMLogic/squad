/**
 * Run one awaited CLI operation with an `AbortSignal` that fires on the first
 * SIGINT or SIGTERM. Each call has its own controller, and both listeners are
 * removed once `operation` settles. What an abort cancels is up to the
 * operation. Registration is one-shot, so repeating a signal while the
 * operation winds down gets the default behavior and kills the process.
 */
export async function withInterruptSignal<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  try {
    return await operation(controller.signal);
  } finally {
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
  }
}
