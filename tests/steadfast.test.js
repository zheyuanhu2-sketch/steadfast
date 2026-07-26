import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  retry,
  withTimeout,
  RetryError,
  TimeoutError,
  fixed,
  linear,
  exponential,
  fullJitter,
  decorrelatedJitter,
  CircuitBreaker,
  CircuitOpenError,
} from '../dist/index.js';

const instantSleep = () => Promise.resolve();

// ---------- backoff ----------

test('fixed/linear/exponential produce expected sequences', () => {
  const f = fixed({ base: 50 });
  assert.deepEqual([f(1), f(2), f(3)], [50, 50, 50]);
  const l = linear({ base: 100 });
  assert.deepEqual([l(1), l(2), l(3)], [100, 200, 300]);
  const e = exponential({ base: 100 });
  assert.deepEqual([e(1), e(2), e(3), e(4)], [100, 200, 400, 800]);
});

test('cap bounds every strategy', () => {
  const e = exponential({ base: 100, cap: 250 });
  assert.deepEqual([e(1), e(2), e(3), e(10)], [100, 200, 250, 250]);
});

test('fullJitter stays within [0, exponential] using injected random', () => {
  const hi = fullJitter({ base: 100 }, () => 1);
  const lo = fullJitter({ base: 100 }, () => 0);
  assert.equal(hi(3), 400);
  assert.equal(lo(3), 0);
});

test('decorrelatedJitter is bounded by cap and at least base', () => {
  const s = decorrelatedJitter({ base: 100, cap: 1000 }, () => 1);
  const seq = [s(1), s(2), s(3), s(4), s(5)];
  for (const d of seq) {
    assert.ok(d >= 100 && d <= 1000, `delay ${d} out of range`);
  }
  assert.equal(seq[4], 1000); // grows to the cap with random()=1
});

// ---------- retry ----------

test('retry succeeds on a later attempt and reports via onRetry', async () => {
  let calls = 0;
  const seen = [];
  const result = await retry(
    () => {
      calls += 1;
      if (calls < 3) throw new Error(`boom ${calls}`);
      return 'ok';
    },
    {
      attempts: 5,
      backoff: fixed({ base: 10 }),
      sleep: instantSleep,
      onRetry: (err, attempt, delay) => seen.push([err.message, attempt, delay]),
    }
  );
  assert.equal(result, 'ok');
  assert.equal(calls, 3);
  assert.deepEqual(seen, [
    ['boom 1', 1, 10],
    ['boom 2', 2, 10],
  ]);
});

test('retry exhausts attempts and throws RetryError with all errors', async () => {
  await assert.rejects(
    retry(() => Promise.reject(new Error('nope')), {
      attempts: 3,
      sleep: instantSleep,
    }),
    (err) => {
      assert.ok(err instanceof RetryError);
      assert.equal(err.attempts, 3);
      assert.equal(err.errors.length, 3);
      assert.equal(err.cause.message, 'nope');
      return true;
    }
  );
});

test('retryIf=false stops immediately (no more attempts)', async () => {
  let calls = 0;
  await assert.rejects(
    retry(
      () => {
        calls += 1;
        throw Object.assign(new Error('fatal'), { fatal: true });
      },
      { attempts: 5, retryIf: (e) => !e.fatal, sleep: instantSleep }
    ),
    RetryError
  );
  assert.equal(calls, 1);
});

test('until: fulfilled-but-invalid results are retried', async () => {
  let calls = 0;
  const result = await retry(
    () => {
      calls += 1;
      return calls; // 1, 2, 3…
    },
    { attempts: 5, until: (n) => n >= 3, sleep: instantSleep }
  );
  assert.equal(result, 3);
});

test('attemptTimeout turns a hung attempt into a TimeoutError', async () => {
  let first = true;
  const result = await retry(
    () => {
      if (first) {
        first = false;
        return new Promise((r) => setTimeout(() => r('slow'), 5_000));
      }
      return Promise.resolve('fast');
    },
    { attempts: 2, attemptTimeout: 50, sleep: instantSleep }
  );
  assert.equal(result, 'fast');
});

test('withTimeout rejects with TimeoutError', async () => {
  await assert.rejects(
    withTimeout(new Promise(() => {}), 30),
    (e) => e instanceof TimeoutError
  );
});

test('aborted signal prevents any attempt', async () => {
  const ctl = new AbortController();
  ctl.abort(new Error('user cancelled'));
  let calls = 0;
  await assert.rejects(
    retry(
      () => {
        calls += 1;
        return 'x';
      },
      { signal: ctl.signal, sleep: instantSleep }
    ),
    /user cancelled/
  );
  assert.equal(calls, 0);
});

test('abort during backoff wait rejects promptly', async () => {
  const ctl = new AbortController();
  const p = retry(
    () => {
      throw new Error('always');
    },
    { attempts: 3, backoff: fixed({ base: 60_000 }) , signal: ctl.signal }
  );
  setTimeout(() => ctl.abort(new Error('stop waiting')), 20);
  await assert.rejects(p, /stop waiting/);
});

test('attempts must be a positive integer', async () => {
  await assert.rejects(retry(() => 1, { attempts: 0 }), RangeError);
});

// ---------- circuit breaker ----------

test('breaker trips after threshold and rejects while open', async () => {
  let t = 0;
  const transitions = [];
  const cb = new CircuitBreaker({
    failureThreshold: 2,
    resetTimeout: 1000,
    now: () => t,
    onStateChange: (from, to) => transitions.push(`${from}->${to}`),
  });
  const fail = () => cb.exec(() => Promise.reject(new Error('down')));

  await assert.rejects(fail(), /down/);
  assert.equal(cb.state, 'closed');
  await assert.rejects(fail(), /down/);
  assert.equal(cb.state, 'open');

  await assert.rejects(fail(), CircuitOpenError);
  assert.deepEqual(transitions, ['closed->open']);
});

test('breaker half-opens after resetTimeout, closes on success', async () => {
  let t = 0;
  const cb = new CircuitBreaker({ failureThreshold: 1, resetTimeout: 1000, now: () => t });
  await assert.rejects(cb.exec(() => Promise.reject(new Error('x'))));
  assert.equal(cb.state, 'open');

  t = 1001;
  assert.equal(cb.state, 'half-open');
  assert.equal(await cb.exec(() => 'recovered'), 'recovered');
  assert.equal(cb.state, 'closed');
});

test('failure in half-open reopens the breaker', async () => {
  let t = 0;
  const cb = new CircuitBreaker({ failureThreshold: 1, resetTimeout: 1000, now: () => t });
  await assert.rejects(cb.exec(() => Promise.reject(new Error('x'))));
  t = 1001;
  assert.equal(cb.state, 'half-open');
  await assert.rejects(cb.exec(() => Promise.reject(new Error('still down'))));
  assert.equal(cb.state, 'open');
  // clock hasn't advanced past the new open window
  await assert.rejects(cb.exec(() => 'x'), CircuitOpenError);
});

test('successThreshold > 1 requires multiple probes to close', async () => {
  let t = 0;
  const cb = new CircuitBreaker({
    failureThreshold: 1,
    resetTimeout: 100,
    successThreshold: 2,
    now: () => t,
  });
  await assert.rejects(cb.exec(() => Promise.reject(new Error('x'))));
  t = 101;
  assert.equal(await cb.exec(() => 1), 1);
  assert.equal(cb.state, 'half-open'); // one success is not enough yet
  assert.equal(await cb.exec(() => 2), 2);
  assert.equal(cb.state, 'closed');
});

test('CircuitOpenError carries retryAfterMs', async () => {
  let t = 0;
  const cb = new CircuitBreaker({ failureThreshold: 1, resetTimeout: 1000, now: () => t });
  await assert.rejects(cb.exec(() => Promise.reject(new Error('x'))));
  t = 400;
  try {
    await cb.exec(() => 'x');
    assert.fail('should have thrown');
  } catch (e) {
    assert.ok(e instanceof CircuitOpenError);
    assert.equal(e.retryAfterMs, 600);
  }
});

// ---------- integration: retry + breaker ----------

test('retry composes with a circuit breaker', async () => {
  let t = 0;
  let healthy = false;
  const cb = new CircuitBreaker({ failureThreshold: 3, resetTimeout: 50, now: () => t });
  let calls = 0;

  const op = () =>
    cb.exec(() => {
      calls += 1;
      if (!healthy) throw new Error('service down');
      return 'data';
    });

  // exhaust: 3 real failures trip the breaker; further retries are CircuitOpenError
  await assert.rejects(
    retry(op, { attempts: 5, sleep: instantSleep }),
    RetryError
  );
  assert.equal(calls, 3);

  // service recovers; breaker half-opens after the window
  healthy = true;
  t = 51;
  assert.equal(await retry(op, { attempts: 2, sleep: instantSleep }), 'data');
});
