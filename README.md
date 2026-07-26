# 🪨 steadfast

**A typed resilience toolkit for TypeScript/JavaScript: retry with backoff & jitter, timeouts, and a circuit breaker. Zero runtime dependencies.**

[![CI](https://github.com/zheyuanhu2-sketch/steadfast/actions/workflows/ci.yml/badge.svg)](https://github.com/zheyuanhu2-sketch/steadfast/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Zero runtime dependencies](https://img.shields.io/badge/runtime%20deps-0-brightgreen)
![TypeScript strict](https://img.shields.io/badge/TS-strict%20%2B%20exactOptionalPropertyTypes-3178c6)

Network calls fail. Dependencies flap. `steadfast` gives you the three primitives that
production systems actually need — composable, fully typed, and testable (every
time source is injectable).

```ts
import { retry, fullJitter, CircuitBreaker } from '@zheyuanhu/steadfast';

const breaker = new CircuitBreaker({ failureThreshold: 5, resetTimeout: 30_000 });

const user = await retry(
  () => breaker.exec(() => fetchUser(id)),
  {
    attempts: 5,
    backoff: fullJitter({ base: 200, cap: 5_000 }),
    retryIf: (e) => !(e instanceof HttpError && e.status < 500),
    attemptTimeout: 2_000,
    onRetry: (err, attempt, delay) => log.warn({ err, attempt, delay }, 'retrying'),
  }
);
```

## Install

```bash
npm i @zheyuanhu/steadfast    # or copy src/ — it's three small files, zero deps
```

## API

### `retry(fn, options)`

Runs `fn(attempt)` until it fulfills, with a delay strategy between failures.

| Option | Default | |
|---|---|---|
| `attempts` | `3` | Total attempts including the first |
| `backoff` | `exponential({ base: 100 })` | Any `(attempt) => ms` function |
| `retryIf` | retry everything | Return `false` to fail fast on non-retryable errors |
| `until` | — | Retry fulfilled results that fail validation |
| `attemptTimeout` | — | Per-attempt time budget (`TimeoutError`) |
| `signal` | — | `AbortSignal` — cancels attempts *and* backoff waits |
| `onRetry` | — | Observability hook `(error, attempt, delayMs)` |
| `sleep` | real timer | Injectable — tests run instantly |

Throws **`RetryError`** when exhausted — with `.errors` (every failure), `.attempts`, and `.cause` (the last one).

### Backoff strategies

```ts
fixed({ base: 100 })                 // 100, 100, 100…
linear({ base: 100 })                // 100, 200, 300…
exponential({ base: 100 })           // 100, 200, 400…
fullJitter({ base: 100 })            // uniform [0, exponential] — AWS-style
decorrelatedJitter({ base: 100 })    // min(cap, uniform(base, prev·3))
```

All accept `cap` (default 30 s). Jittered strategies accept an injectable `random` for deterministic tests. **Use jitter in production** — synchronized retry storms are how outages get worse.

### `CircuitBreaker`

Classic three-state breaker: `closed → open → half-open → closed`.

```ts
const cb = new CircuitBreaker({
  failureThreshold: 5,   // consecutive failures to trip
  resetTimeout: 30_000,  // how long to stay open
  successThreshold: 2,   // probes needed to close again
  onStateChange: (from, to) => metrics.increment(`breaker.${to}`),
});

await cb.exec(() => callFlakyService());  // throws CircuitOpenError while open
```

`CircuitOpenError.retryAfterMs` tells callers exactly when to come back — map it straight to a `Retry-After` header.

### `withTimeout(promise, ms)`

Timer-leak-free race against a deadline. Used internally by `attemptTimeout`; exported because it's handy on its own.

## Design notes

- **Zero runtime dependencies** — ships as ESM with `.d.ts` + source maps
- **Deterministic testing** — clock (`now`), `sleep`, and `random` are all injectable; the 19-test suite runs in milliseconds with no real waiting
- **Strictest TypeScript** — `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`
- **Composable, not framework-y** — plain functions and one class; wrap anything that returns a promise

## Tests

```bash
npm test   # builds with tsc, then node --test (19 tests)
```

## License

[MIT](LICENSE)
