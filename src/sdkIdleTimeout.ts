import { performance } from 'node:perf_hooks';

export const DEFAULT_SDK_IDLE_TIMEOUT_MS = 300_000;

/** Status heartbeats alone do not count as model progress. */
export class SdkProgressDeadline {
  private deadline: number;
  private lastRetryAttempt = 0;
  private readonly assistantMessages = new Set<string>();

  public constructor(
    private readonly timeoutMs: number,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.deadline = this.now() + timeoutMs;
  }

  public remainingMs(): number {
    return Math.max(0, this.deadline - this.now());
  }

  public observe(message: unknown): void {
    if (!message || typeof message !== 'object') return;
    const value = message as Record<string, unknown>;
    let progressed = value.type === 'result';
    if (value.type === 'stream_event' && value.event && typeof value.event === 'object') {
      const delta = (value.event as Record<string, unknown>).delta;
      if (delta && typeof delta === 'object') {
        const fields = delta as Record<string, unknown>;
        progressed = ['text', 'thinking', 'partial_json', 'signature'].some((key) =>
          typeof fields[key] === 'string' && (fields[key] as string).length > 0);
      }
    } else if (value.type === 'assistant' && value.message && typeof value.message === 'object') {
      const content = (value.message as Record<string, unknown>).content;
      progressed = Array.isArray(content) && content.length > 0;
      if (progressed && typeof value.uuid === 'string') {
        if (this.assistantMessages.has(value.uuid)) progressed = false;
        else {
          this.assistantMessages.add(value.uuid);
          if (this.assistantMessages.size > 1024) {
            const oldest = this.assistantMessages.values().next().value;
            if (oldest) this.assistantMessages.delete(oldest);
          }
        }
      }
    } else if (value.type === 'system' && value.subtype === 'api_retry' &&
               typeof value.attempt === 'number' && value.attempt > this.lastRetryAttempt) {
      this.lastRetryAttempt = value.attempt;
      progressed = true;
    }
    if (progressed) {
      if (value.type !== 'system') this.lastRetryAttempt = 0;
      this.deadline = this.now() + this.timeoutMs;
    }
  }
}

/**
 * Limit an idle wait without capping the duration of an active turn.
 *
 * Promise.race only stops waiting for the SDK iterator; it cannot cancel an
 * uncooperative next() call. Callers must abort the SDK query (or close it) via
 * the AbortSignal and separate cleanup when a wait settles early. Timer and
 * abort-listener cleanup always happens in finally.
 */
export async function waitForSdkMessage<T>(
  next: () => Promise<T>,
  timeoutMs: number,
  onTimeout: (error: Error) => void,
  signal?: AbortSignal,
  reportedTimeoutMs = timeoutMs,
): Promise<T> {
  if (signal?.aborted) {
    const error = new Error('Qoder SDK wait cancelled.');
    error.name = 'AbortError';
    throw error;
  }

  const makeTimeout = (): Error => {
    const seconds = Math.ceil(reportedTimeoutMs / 1000);
    return new Error(
      `Qoder SDK did not produce meaningful progress within ${seconds} ${seconds === 1 ? 'second' : 'seconds'}. ` +
      'The upstream model or connection may be stalled; retry the request. ' +
      'Increase qoderBridge.sdkIdleTimeoutMs if long reasoning is expected.',
    );
  };
  const notifyTimeout = (error: Error): void => {
    try { onTimeout(error); } catch { /* Preserve the timeout error. */ }
  };
  if (timeoutMs <= 0) {
    const error = makeTimeout();
    notifyTimeout(error);
    throw error;
  }

  let timeout: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        timeout = undefined;
        const error = makeTimeout();
        reject(error);
        notifyTimeout(error);
      }, timeoutMs);
    });
    const abortPromise = new Promise<never>((_, reject) => {
      if (!signal) {
        return;
      }
      onAbort = () => {
        const error = new Error('Qoder SDK wait cancelled.');
        error.name = 'AbortError';
        reject(error);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
      }
    });
    return await Promise.race(
      signal ? [next(), timeoutPromise, abortPromise] : [next(), timeoutPromise],
    );
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
      timeout = undefined;
    }
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
      onAbort = undefined;
    }
  }
}
