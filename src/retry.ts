import { exponential, type BackoffStrategy } from './backoff.js';

export interface RetryOptions<T = unknown> {
  /** Total attempts including the first. Default 3. */
  attempts?: number;
  /** Delay strategy between attempts. Default exponential({ base: 100 }). */
  backoff?: BackoffStrategy;
  /** Return false to stop retrying for this error. Default: retry all errors. */
  retryIf?: (error: unknown) => boolean;
  /** Called before each wait: (error, attempt just failed, upcoming delay ms). */
  onRetry?: (error: unknown, attempt: number, delayMs: number) => void;
  /** Abort waiting/retrying externally. */
  signal?: AbortSignal;
  /** Per-attempt timeout in ms; a timed-out attempt is treated as a failure. */
  attemptTimeout?: number;
  /** Injectable sleep for tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Optional validation: a fulfilled result that fails this check is retried. */
  until?: (result: T) => boolean;
}

/** Error thrown when all attempts are exhausted. Exposes every underlying error. */
export class RetryError extends Error {
  readonly errors: unknown[];
  readonly attempts: number;
  constructor(errors: unknown[]) {
    const last = errors[errors.length - 1];
    super(
      `all ${errors.length} attempts failed; last: ${last instanceof Error ? last.message : String(last)}`,
      { cause: last }
    );
    this.name = 'RetryError';
    this.errors = errors;
    this.attempts = errors.length;
  }
}

/** Error thrown when an attempt exceeds `attemptTimeout`. */
export class TimeoutError extends Error {
  constructor(ms: number) {
    super(`operation timed out after ${ms}ms`);
    this.name = 'TimeoutError';
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const t = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }
    function onAbort() {
      clearTimeout(t);
      signal?.removeEventListener('abort', onAbort);
      reject(signal?.reason ?? new Error('aborted'));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Race a promise against a timeout without leaking the timer. */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new TimeoutError(ms)), ms);
    promise.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      }
    );
  });
}

/**
 * Run `fn` until it succeeds, retrying with backoff.
 *
 * ```ts
 * const data = await retry(() => fetchJson(url), {
 *   attempts: 5,
 *   backoff: fullJitter({ base: 200 }),
 *   retryIf: (e) => !(e instanceof HttpError && e.status < 500),
 * });
 * ```
 */
export async function retry<T>(
  fn: (attempt: number) => T | Promise<T>,
  options: RetryOptions<T> = {}
): Promise<T> {
  const {
    attempts = 3,
    backoff = exponential({ base: 100 }),
    retryIf = () => true,
    onRetry,
    signal,
    attemptTimeout,
    sleep = defaultSleep,
    until,
  } = options;
  if (attempts < 1 || !Number.isInteger(attempts)) {
    throw new RangeError('attempts must be a positive integer');
  }

  const errors: unknown[] = [];
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    try {
      const run = Promise.resolve(fn(attempt));
      const result = attemptTimeout === undefined ? await run : await withTimeout(run, attemptTimeout);
      if (until && !until(result)) {
        throw new Error('result failed `until` validation');
      }
      return result;
    } catch (err) {
      errors.push(err);
      const isLast = attempt === attempts;
      if (isLast || !retryIf(err)) break;
      const delay = Math.max(0, backoff(attempt));
      onRetry?.(err, attempt, delay);
      await sleep(delay, signal);
    }
  }
  throw new RetryError(errors);
}
