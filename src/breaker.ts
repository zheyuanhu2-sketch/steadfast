export type BreakerState = 'closed' | 'open' | 'half-open';

export interface CircuitBreakerOptions {
  /** Consecutive failures that trip the breaker. Default 5. */
  failureThreshold?: number;
  /** How long the breaker stays open before probing, in ms. Default 30_000. */
  resetTimeout?: number;
  /** Successful probes required to close again. Default 1. */
  successThreshold?: number;
  /** Injectable clock for tests. */
  now?: () => number;
  /** Observer for state transitions. */
  onStateChange?: (from: BreakerState, to: BreakerState) => void;
}

/** Thrown when a call is rejected because the circuit is open. */
export class CircuitOpenError extends Error {
  /** ms until the next probe is allowed. */
  readonly retryAfterMs: number;
  constructor(retryAfterMs: number) {
    super(`circuit is open; retry in ~${Math.ceil(retryAfterMs)}ms`);
    this.name = 'CircuitOpenError';
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Classic three-state circuit breaker.
 *
 * closed → (failures ≥ threshold) → open → (resetTimeout elapses) →
 * half-open → (successes ≥ successThreshold) → closed, or any failure → open.
 */
export class CircuitBreaker {
  readonly failureThreshold: number;
  readonly resetTimeout: number;
  readonly successThreshold: number;

  private state_: BreakerState = 'closed';
  private failures = 0;
  private successes = 0;
  private openedAt = 0;
  private readonly now: () => number;
  private readonly onStateChange: ((from: BreakerState, to: BreakerState) => void) | undefined;

  constructor(options: CircuitBreakerOptions = {}) {
    this.failureThreshold = options.failureThreshold ?? 5;
    this.resetTimeout = options.resetTimeout ?? 30_000;
    this.successThreshold = options.successThreshold ?? 1;
    this.now = options.now ?? Date.now;
    this.onStateChange = options.onStateChange;
  }

  /** Current state, accounting for open→half-open elapse. */
  get state(): BreakerState {
    if (this.state_ === 'open' && this.now() - this.openedAt >= this.resetTimeout) {
      this.transition('half-open');
    }
    return this.state_;
  }

  private transition(to: BreakerState): void {
    const from = this.state_;
    if (from === to) return;
    this.state_ = to;
    if (to === 'open') this.openedAt = this.now();
    if (to === 'half-open') this.successes = 0;
    if (to === 'closed') {
      this.failures = 0;
      this.successes = 0;
    }
    this.onStateChange?.(from, to);
  }

  /** Execute `fn` guarded by the breaker. */
  async exec<T>(fn: () => T | Promise<T>): Promise<T> {
    const s = this.state; // may transition open → half-open
    if (s === 'open') {
      throw new CircuitOpenError(this.resetTimeout - (this.now() - this.openedAt));
    }
    try {
      const result = await fn();
      this.recordSuccess();
      return result;
    } catch (err) {
      this.recordFailure();
      throw err;
    }
  }

  /** Manual bookkeeping for callers that can't wrap the operation. */
  recordSuccess(): void {
    if (this.state_ === 'half-open') {
      this.successes += 1;
      if (this.successes >= this.successThreshold) this.transition('closed');
    } else {
      this.failures = 0;
    }
  }

  recordFailure(): void {
    if (this.state_ === 'half-open') {
      this.transition('open');
      return;
    }
    this.failures += 1;
    if (this.failures >= this.failureThreshold) this.transition('open');
  }

  /** Force-close (e.g. after a dependency is confirmed healthy). */
  reset(): void {
    this.transition('closed');
  }
}
