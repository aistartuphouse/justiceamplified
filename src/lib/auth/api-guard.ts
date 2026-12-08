import { NextResponse } from "next/server";
import {
  canUserAccessMatter,
  getMatter,
  hasRecentSecurityEvent,
  logSecurityEvent,
} from "@/lib/domain/db";
import type { Matter, UserAccount, UserRole } from "@/lib/domain/types";
import { getCurrentUser } from "./auth";

export async function requireApiUser(): Promise<
  { user: UserAccount; error?: never } | { user?: never; error: NextResponse }
> {
  const user = await getCurrentUser();
  if (!user) {
    return {
      error: NextResponse.json(
        { error: "Authentication required. Please sign in." },
        { status: 401 }
      ),
    };
  }
  return { user };
}

export async function requireMatterAccess(
  matterId: string
): Promise<
  | { user: UserAccount; matter: Matter; error?: never }
  | { user?: never; matter?: never; error: NextResponse }
> {
  const auth = await requireApiUser();
  if (auth.error) return { error: auth.error };

  const matter = getMatter(matterId);
  if (!matter) {
    return {
      error: NextResponse.json({ error: "Matter not found" }, { status: 404 }),
    };
  }

  if (!canUserAccessMatter(auth.user, matter)) {
    logSecurityEvent({
      userId: auth.user.id,
      eventType: "CROSS_MATTER_ACCESS_DENIED",
      targetMatterId: matterId,
      detail: `User ${auth.user.email} (${auth.user.role}) attempted unauthorized access to matter ${matterId}.`,
    });
    return {
      error: NextResponse.json(
        { error: "Forbidden: you do not have access to this matter." },
        { status: 403 }
      ),
    };
  }

  return { user: auth.user, matter };
}

export function requireRole(
  user: UserAccount,
  allowedRoles: UserRole[]
): NextResponse | null {
  if (!allowedRoles.includes(user.role)) {
    logSecurityEvent({
      userId: user.id,
      eventType: "ROLE_PERMISSION_DENIED",
      detail: `User ${user.email} (${user.role}) attempted action requiring [${allowedRoles.join(", ")}].`,
    });
    return NextResponse.json(
      {
        error: `Forbidden: requires ${allowedRoles.join(" or ")} authorization.`,
      },
      { status: 403 }
    );
  }
  return null;
}

/**
 * Records an audit log entry whenever an admin views or modifies a matter they
 * do not own. Optionally deduplicates within `dedupeWindowMs` for polling routes.
 */
export function logAdminCrossAccess(params: {
  user: UserAccount;
  matter: Matter;
  eventType: string;
  detail: string;
  dedupeWindowMs?: number;
}) {
  const { user, matter, eventType, detail, dedupeWindowMs } = params;
  if (user.role !== "admin") return;
  if (matter.ownerUserId && matter.ownerUserId === user.id) return;

  if (
    dedupeWindowMs &&
    hasRecentSecurityEvent({
      userId: user.id,
      eventType,
      targetMatterId: matter.id,
      withinMs: dedupeWindowMs,
    })
  ) {
    return;
  }

  logSecurityEvent({
    userId: user.id,
    eventType,
    targetMatterId: matter.id,
    detail: `Admin ${user.email}: ${detail}`,
  });
}
