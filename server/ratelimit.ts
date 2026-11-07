export type LimitDecision = { allowed: boolean; retryAfterMs: number };

export type LimiterOptions = {
  limit: number;
  windowMs: number;
  /** Upper bound on tracked keys, so that a flood of keys cannot exhaust memory. */
  maxKeys?: number;
  now?: () => number;
};

type Bucket = { count: number; resetAt: number };

/** Fixed-window counter. Map insertion order gives the oldest bucket for eviction. */
export class RateLimiter {
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, Bucket>();

  constructor(options: LimiterOptions) {
    this.limit = options.limit;
    this.windowMs = options.windowMs;
    this.maxKeys = options.maxKeys ?? 10_000;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.buckets.size;
  }

  private live(key: string): Bucket | null {
    const bucket = this.buckets.get(key);
    if (!bucket) return null;
    if (bucket.resetAt <= this.now()) {
      this.buckets.delete(key);
      return null;
    }
    return bucket;
  }

  /** Whether another hit would be allowed, without counting one. */
  peek(key: string): LimitDecision {
    const bucket = this.live(key);
    if (bucket && bucket.count >= this.limit) {
      return { allowed: false, retryAfterMs: bucket.resetAt - this.now() };
    }
    return { allowed: true, retryAfterMs: 0 };
  }

  hit(key: string): void {
    const bucket = this.live(key);
    if (bucket) {
      bucket.count += 1;
      return;
    }
    this.makeRoom();
    this.buckets.set(key, { count: 1, resetAt: this.now() + this.windowMs });
  }

  /** Checks and counts in one step. */
  consume(key: string): LimitDecision {
    const decision = this.peek(key);
    if (decision.allowed) this.hit(key);
    return decision;
  }

  /** Takes back a hit, e.g. when the login it was reserved for turned out correct. */
  refund(key: string): void {
    const bucket = this.live(key);
    if (!bucket) return;
    bucket.count -= 1;
    // An empty bucket says nothing, so it must not push out one that does when the map is
    // full: a flood of refused requests could otherwise erase the record of real failures.
    if (bucket.count <= 0) this.buckets.delete(key);
  }

  private makeRoom(): void {
    if (this.buckets.size < this.maxKeys) return;
    const now = this.now();
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
    while (this.buckets.size >= this.maxKeys) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) return;
      this.buckets.delete(oldest);
    }
  }
}

const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;

/**
 * Failed credential attempts per IP. An attempt is reserved before the expensive check
 * and refunded on success. Counting only after the check would let a burst of parallel
 * requests pass the limit while their hashes are still being computed.
 *
 * There is deliberately no counter shared between IPs: anyone with enough addresses could
 * fill it and lock the admin out, correct password included. ConcurrencyGate protects the
 * CPU instead.
 */
export class AttemptGuard {
  private readonly perIp: RateLimiter;

  constructor(options: { perIp?: number; windowMs?: number; maxKeys?: number; now?: () => number } = {}) {
    this.perIp = new RateLimiter({
      limit: options.perIp ?? 5,
      windowMs: options.windowMs ?? ATTEMPT_WINDOW_MS,
      // Only a judged failure leaves a bucket, and the gate allows about ten of those per
      // second. This is well above what fits into one window, so nothing gets evicted.
      maxKeys: options.maxKeys ?? 50_000,
      now: options.now,
    });
  }

  reserve(scope: string, ip: string): LimitDecision & { refund: () => void } {
    const key = `${scope}:${ip}`;
    const decision = this.perIp.peek(key);
    if (!decision.allowed) return { ...decision, refund: () => {} };
    this.perIp.hit(key);
    return { allowed: true, retryAfterMs: 0, refund: () => this.perIp.refund(key) };
  }
}

/** The gate's queue is full. The work was not done, so the request can simply be repeated. */
export class BusyError extends Error {
  readonly retryAfterMs: number;

  constructor(retryAfterMs: number) {
    super('credential check queue is full');
    this.retryAfterMs = retryAfterMs;
  }
}

/** Networks remembered for fairness. Forgetting one only makes it count as new again. */
const MAX_REMEMBERED_GROUPS = 4096;

type Waiter = { group: string | undefined; grant: () => void; refuse: (reason: BusyError) => void };

/**
 * FIFO semaphore with a bounded queue, for work that is expensive on purpose. A request
 * beyond the bound is refused at once, so memory cannot grow with the number of callers
 * and no slot is ever held for longer than one task.
 *
 * A plain bounded queue is not enough for logins: a flood refills every free place within
 * a millisecond, so the admin would only get through by luck. Hence `group`, the network
 * a caller belongs to. When the queue is full, a caller from a network that was served
 * longer ago takes the place of a waiter from the network served most recently. An attack
 * keeps being served, so it keeps losing its places to anyone who has not been, however
 * many addresses or networks it uses, unless it brings networks never seen before as
 * fast as the gate can work.
 */
export class ConcurrencyGate {
  private readonly concurrency: number;
  private readonly maxQueued: number;
  private readonly retryAfterMs: number;
  private readonly waiting: Waiter[] = [];
  /** When each group was last served, oldest first. */
  private readonly served = new Map<string, number>();
  private tick = 0;
  private active = 0;

  constructor(options: { concurrency?: number; maxQueued?: number; retryAfterMs?: number } = {}) {
    // Each scrypt takes one of the four libuv threads, which dns.lookup in the checks needs too.
    this.concurrency = options.concurrency ?? 2;
    this.maxQueued = options.maxQueued ?? 16;
    this.retryAfterMs = options.retryAfterMs ?? 3000;
  }

  get queued(): number {
    return this.waiting.length;
  }

  get running(): number {
    return this.active;
  }

  get rememberedGroups(): number {
    return this.served.size;
  }

  /** Rejects with BusyError if there is no place, now or later on, because it was taken. */
  async run<T>(task: () => Promise<T>, group?: string): Promise<T> {
    if (this.active < this.concurrency) {
      this.active += 1;
    } else {
      if (this.waiting.length >= this.maxQueued && !this.displaceFor(group)) throw new BusyError(this.retryAfterMs);
      // The finishing task hands its slot straight over, so `active` stays put.
      await new Promise<void>((grant, refuse) => this.waiting.push({ group, grant, refuse }));
    }
    this.markServed(group);
    try {
      return await task();
    } finally {
      const next = this.waiting.shift();
      if (next) next.grant();
      else this.active -= 1;
    }
  }

  /** Never served counts as 0. So does work without a group, which is never displaced. */
  private servedAt(group: string | undefined): number {
    return group === undefined ? 0 : (this.served.get(group) ?? 0);
  }

  private displaceFor(group: string | undefined): boolean {
    let victim = -1;
    let latest = this.servedAt(group);
    for (let index = this.waiting.length - 1; index >= 0; index--) {
      const servedAt = this.servedAt((this.waiting[index] as Waiter).group);
      if (servedAt > latest) {
        latest = servedAt;
        victim = index;
      }
    }
    if (victim < 0) return false;
    const [displaced] = this.waiting.splice(victim, 1);
    displaced?.refuse(new BusyError(this.retryAfterMs));
    return true;
  }

  private markServed(group: string | undefined): void {
    if (group === undefined) return;
    this.served.delete(group);
    this.tick += 1;
    this.served.set(group, this.tick);
    if (this.served.size > MAX_REMEMBERED_GROUPS) {
      const oldest = this.served.keys().next().value;
      if (oldest !== undefined) this.served.delete(oldest);
    }
  }
}
