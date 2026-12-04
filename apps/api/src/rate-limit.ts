import { recordAuditEvent, type Db } from "@devscope/db";
import type { RequestPrincipal } from "./context";

export type RateLimitBucket = "github_io" | "ai_io" | "job_enqueue";
type QuotaBucket = RateLimitBucket | "sse_concurrency";

export interface RateLimitConfig extends Record<RateLimitBucket, number> {
  windowMs: number;
  maxConcurrentSsePerUser: number;
}

const defaults: RateLimitConfig = {
  github_io: 30,
  ai_io: 10,
  job_enqueue: 20,
  windowMs: 60_000,
  maxConcurrentSsePerUser: 2,
};

export class PrincipalRateLimiter {
  private readonly config: RateLimitConfig;
  private readonly counts = new Map<number, Partial<Record<RateLimitBucket, number>>>();
  private readonly sseCounts = new Map<number, number>();
  private window = -Infinity;

  constructor(overrides: Partial<RateLimitConfig> = {}, private readonly now = () => new Date()) {
    this.config = { ...defaults, ...overrides };
    for (const [key, value] of Object.entries(this.config)) {
      if (!Number.isSafeInteger(value) || value < (key === "windowMs" ? 1 : 0)) {
        throw new Error(`Invalid rate limit configuration: ${key}`);
      }
    }
  }

  consume(userId: number, bucket: RateLimitBucket): boolean {
    const window = Math.floor(this.now().getTime() / this.config.windowMs);
    if (this.window !== window) {
      this.counts.clear();
      this.window = window;
    }

    const counts = this.counts.get(userId) ?? {};
    const count = counts[bucket] ?? 0;
    if (count >= this.config[bucket]) return false;
    counts[bucket] = count + 1;
    this.counts.set(userId, counts);
    return true;
  }

  acquireSseSlot(userId: number): { ok: true; release: () => void } | { ok: false } {
    const count = this.sseCounts.get(userId) ?? 0;
    if (count >= this.config.maxConcurrentSsePerUser) return { ok: false };
    this.sseCounts.set(userId, count + 1);

    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        const remaining = (this.sseCounts.get(userId) ?? 1) - 1;
        if (remaining === 0) this.sseCounts.delete(userId);
        else this.sseCounts.set(userId, remaining);
      },
    };
  }

  async auditExceeded(db: Db, principal: RequestPrincipal, bucket: QuotaBucket, path: string): Promise<void> {
    const concurrency = bucket === "sse_concurrency";
    await recordAuditEvent(db, {
      actorUserId: principal.userId,
      actorKind: principal.role === "admin" ? "admin" : "user",
      action: "quota.exceeded",
      outcome: "denied",
      targetType: "quota",
      targetId: bucket,
      metadata: {
        bucket,
        limit: concurrency ? this.config.maxConcurrentSsePerUser : this.config[bucket],
        windowMs: concurrency ? 0 : this.config.windowMs,
        path,
      },
      now: this.now(),
    }).catch(() => undefined);
  }
}
