import { describe, expect, it } from "vitest";
import { PrincipalRateLimiter } from "./rate-limit";

describe("PrincipalRateLimiter", () => {
  it("isolates windows by user and bucket and resets on the next window", () => {
    let time = 0;
    const limiter = new PrincipalRateLimiter({ github_io: 1, ai_io: 2 }, () => new Date(time));

    expect(limiter.consume(1, "github_io")).toBe(true);
    expect(limiter.consume(1, "github_io")).toBe(false);
    expect(limiter.consume(2, "github_io")).toBe(true);
    expect(limiter.consume(1, "ai_io")).toBe(true);
    time = 59_999;
    expect(limiter.consume(1, "github_io")).toBe(false);
    time = 60_000;
    expect(limiter.consume(1, "github_io")).toBe(true);
  });

  it("isolates SSE slots and releases each slot exactly once", () => {
    const limiter = new PrincipalRateLimiter({ maxConcurrentSsePerUser: 1 });
    const first = limiter.acquireSseSlot(1);
    expect(first.ok).toBe(true);
    expect(limiter.acquireSseSlot(1)).toEqual({ ok: false });
    expect(limiter.acquireSseSlot(2).ok).toBe(true);
    if (!first.ok) throw new Error("Expected first slot");
    first.release();
    expect(limiter.acquireSseSlot(1).ok).toBe(true);
    first.release();
    expect(limiter.acquireSseSlot(1).ok).toBe(false);
  });
});
