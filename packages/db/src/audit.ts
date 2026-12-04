import type { Db } from "./index";
import { auditEvents, type AuditEvent } from "./schema";

const SENSITIVE_KEY = /token|secret|password|authorization|cookie|pepper|hash|csrf|verifier|credential|body|content/i;
const MAX_METADATA_DEPTH = 4;
const MAX_STRING_LENGTH = 200;

function containsCredential(value: string): boolean {
  return (value.length > 12 && /dsk_/i.test(value)) || /^(Bearer|Basic) /i.test(value);
}

export function sanitizeAuditMetadata(metadata: Record<string, unknown> = {}): Record<string, unknown> {
  const ancestors = new WeakSet<object>();

  function sanitize(value: unknown, depth: number): unknown {
    if (typeof value === "string") {
      return containsCredential(value) ? "[redacted]" : value.slice(0, MAX_STRING_LENGTH);
    }
    if (value === null || typeof value === "boolean" || typeof value === "number") return value;
    if (typeof value !== "object" || depth >= MAX_METADATA_DEPTH || ancestors.has(value)) return undefined;

    ancestors.add(value);
    const result = Array.isArray(value)
      ? value.map((item) => sanitize(item, depth + 1)).filter((item) => item !== undefined)
      : sanitizeRecord(value, depth);
    ancestors.delete(value);
    return result;
  }

  function sanitizeRecord(record: object, depth: number): Record<string, unknown> {
    const entries: [string, unknown][] = [];
    for (const [key, value] of Object.entries(record)) {
      const allowedSensitiveKey = key === "tokenPrefix"
        || (key === "revokedGitHubCredentials" && typeof value === "number");
      if ((!allowedSensitiveKey && SENSITIVE_KEY.test(key)) || containsCredential(key)) continue;
      const sanitized = sanitize(value, depth + 1);
      if (sanitized !== undefined) entries.push([key, sanitized]);
    }
    return Object.fromEntries(entries);
  }

  ancestors.add(metadata);
  return sanitizeRecord(metadata, 0);
}

export interface RecordAuditEventInput {
  actorUserId?: number | null;
  actorKind: AuditEvent["actorKind"];
  action: string;
  outcome: AuditEvent["outcome"];
  targetType?: string | null;
  targetId?: string | null;
  metadata?: Record<string, unknown>;
  now?: Date;
}

export async function recordAuditEvent(db: Pick<Db, "insert">, input: RecordAuditEventInput) {
  const [event] = await db.insert(auditEvents).values({
    actorUserId: input.actorUserId ?? null,
    actorKind: input.actorKind,
    action: input.action,
    outcome: input.outcome,
    targetType: input.targetType ?? null,
    targetId: input.targetId ?? null,
    metadata: sanitizeAuditMetadata(input.metadata),
    createdAt: input.now ?? new Date(),
  }).returning();
  return event;
}
