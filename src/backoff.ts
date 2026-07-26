/** Strategies that map an attempt number (1-based) to a delay in milliseconds. */
export type BackoffStrategy = (attempt: number) => number;

export interface BackoffOptions {
  /** Base delay in ms. Default 100. */
  base?: number;
  /** Upper bound for any produced delay in ms. Default 30_000. */
  cap?: number;
}

const clamp = (v: number, cap: number) => Math.min(Math.max(0, v), cap);

/** Same delay every attempt. */
export function fixed({ base = 100, cap = 30_000 }: BackoffOptions = {}): BackoffStrategy {
  return () => clamp(base, cap);
}

/** base, 2·base, 3·base, … */
export function linear({ base = 100, cap = 30_000 }: BackoffOptions = {}): BackoffStrategy {
  return (attempt) => clamp(base * attempt, cap);
}

/** base·2⁰, base·2¹, base·2², … */
export function exponential({ base = 100, cap = 30_000 }: BackoffOptions = {}): BackoffStrategy {
  return (attempt) => clamp(base * 2 ** (attempt - 1), cap);
}

/**
 * Exponential backoff with "full jitter" (AWS architecture blog):
 * a uniform random delay in [0, base·2^(attempt-1)], capped.
 * Spreads retry storms far better than plain exponential.
 */
export function fullJitter(
  { base = 100, cap = 30_000 }: BackoffOptions = {},
  random: () => number = Math.random
): BackoffStrategy {
  return (attempt) => clamp(random() * base * 2 ** (attempt - 1), cap);
}

/**
 * Decorrelated jitter: delay = min(cap, uniform(base, prev·3)).
 * Keeps a memory of the previous delay; good for contended resources.
 */
export function decorrelatedJitter(
  { base = 100, cap = 30_000 }: BackoffOptions = {},
  random: () => number = Math.random
): BackoffStrategy {
  let prev = base;
  return () => {
    prev = clamp(base + random() * (prev * 3 - base), cap);
    return prev;
  };
}
