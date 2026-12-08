import crypto from "node:crypto";
import { cookies } from "next/headers";
import {
  getDb,
  logSecurityEvent,
  mapUserRow,
} from "@/lib/domain/db";
import type { UserAccount, UserPreferences, UserRole } from "@/lib/domain/types";
import { UserFacingError } from "@/lib/errors";

export const SESSION_COOKIE_NAME = "ja_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours for admin accounts
const MIN_ADMIN_BOOTSTRAP_PASSWORD_LENGTH = 12;
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 10 * 60 * 1000; // 10 minutes
const MAX_PASSWORD_LENGTH = 256;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isSecureRequest(req: Request): boolean {
  return (
    process.env.VERCEL === "1" ||
    req.headers.get("x-forwarded-proto") === "https" ||
    req.url.startsWith("https://")
  );
}

export function sessionCookieOptions(req: Request, expires: Date) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    path: "/",
    secure: isSecureRequest(req),
    expires,
  };
}

export function getClientIp(req: Request): string {
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  return "local";
}

export function consumeAuthRateLimit(
  req: Request,
  bucket: "login" | "register",
  maxAttempts: number,
  windowMs: number
): { allowed: true } | { allowed: false; retryAfterSec: number } {
  const db = getDb();
  const now = Date.now();
  const ip = getClientIp(req);
  const key = `${bucket}:${ip}`;

  const row = db
    .prepare("SELECT count, reset_at FROM auth_rate_limits WHERE key = ? LIMIT 1")
    .get(key) as { count: number; reset_at: number } | undefined;

  if (!row || Number(row.reset_at) <= now) {
    db.prepare(
      `INSERT INTO auth_rate_limits (key, count, reset_at) VALUES (?, 1, ?)
       ON CONFLICT (key) DO UPDATE SET count = 1, reset_at = excluded.reset_at`
    ).run(key, now + windowMs);
    return { allowed: true };
  }

  if (Number(row.count) >= maxAttempts) {
    const retryAfterSec = Math.max(
      1,
      Math.ceil((Number(row.reset_at) - now) / 1000)
    );
    logSecurityEvent({
      eventType: "RATE_LIMIT_EXCEEDED",
      detail: `Rate limit exceeded for ${bucket} from IP ${ip}.`,
    });
    return { allowed: false, retryAfterSec };
  }

  db.prepare(
    "UPDATE auth_rate_limits SET count = count + 1 WHERE key = ?"
  ).run(key);
  return { allowed: true };
}

export function isDemoUsersEnabled(): boolean {
  return (
    process.env.ENABLE_DEMO_USERS === "true" &&
    process.env.NODE_ENV !== "production"
  );
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  if (!password || password.length > MAX_PASSWORD_LENGTH) return false;
  const parts = storedHash.split(":");
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  if (!salt || !keyHex) return false;
  try {
    const keyBuf = Buffer.from(keyHex, "hex");
    const derivedBuf = crypto.scryptSync(password, salt, 64);
    if (keyBuf.length !== derivedBuf.length) return false;
    return crypto.timingSafeEqual(keyBuf, derivedBuf);
  } catch {
    return false;
  }
}

export function hashSessionToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export function getUserByEmail(email: string): {
  user: UserAccount;
  passwordHash: string;
  failedAttempts: number;
  lockedUntil?: string;
} | null {
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM users WHERE email = ? LIMIT 1")
    .get(normalizeEmail(email)) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    user: mapUserRow(row),
    passwordHash: String(row.password_hash),
    failedAttempts: Number(row.failed_attempts || 0),
    lockedUntil: row.locked_until ? String(row.locked_until) : undefined,
  };
}

export function getUserById(id: string): UserAccount | null {
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM users WHERE id = ? LIMIT 1")
    .get(id) as Record<string, unknown> | undefined;
  return row ? mapUserRow(row) : null;
}

export function createUserAccount(input: {
  email: string;
  fullName: string;
  password: string;
  role?: UserRole;
  organization?: string;
}): UserAccount {
  const db = getDb();
  const email = normalizeEmail(input.email);
  const fullName = input.fullName.trim();
  const role: UserRole =
    input.role === "admin" || input.role === "attorney" || input.role === "staff"
      ? input.role
      : "client";

  if (!email || email.length > 254 || !EMAIL_PATTERN.test(email)) {
    throw new UserFacingError("A valid email address is required.");
  }
  if (fullName.length < 2 || fullName.length > 120) {
    throw new UserFacingError("Full name must be between 2 and 120 characters.");
  }
  if (input.organization && input.organization.trim().length > 160) {
    throw new UserFacingError(
      "Organization name must be 160 characters or fewer."
    );
  }
  if (input.password.length < 8) {
    throw new UserFacingError("Password must be at least 8 characters long.");
  }
  if (input.password.length > MAX_PASSWORD_LENGTH) {
    throw new UserFacingError(
      `Password must be ${MAX_PASSWORD_LENGTH} characters or fewer.`
    );
  }

  const existing = getUserByEmail(email);
  if (existing) {
    throw new UserFacingError("An account with this email already exists.");
  }

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const passwordHash = hashPassword(input.password);

  db.prepare(
    `INSERT INTO users (
      id, email, full_name, role, organization, password_hash,
      password_algo, is_active, failed_attempts, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'scrypt-v1', 1, 0, ?)`
  ).run(
    id,
    email,
    fullName,
    role,
    input.organization?.trim() || null,
    passwordHash,
    now
  );

  logSecurityEvent({
    userId: id,
    eventType: "USER_REGISTERED",
    detail: `Registered ${role} account (${email}).`,
  });

  return {
    id,
    email,
    fullName,
    role,
    organization: input.organization?.trim() || undefined,
    isActive: true,
    createdAt: now,
  };
}

export function authenticateCredentials(
  emailInput: string,
  password: string
):
  | { ok: true; user: UserAccount }
  | { ok: false; error: string; status: number } {
  const email = normalizeEmail(emailInput);
  const record = getUserByEmail(email);

  if (!record) {
    logSecurityEvent({
      eventType: "LOGIN_FAILED",
      detail: `Failed login attempt for unknown email (${email}).`,
    });
    return { ok: false, error: "Invalid email or password.", status: 401 };
  }

  if (!record.user.isActive) {
    return {
      ok: false,
      error: "This account has been deactivated. Contact an administrator.",
      status: 403,
    };
  }

  let priorFailures = record.failedAttempts;
  if (record.lockedUntil) {
    const lockTime = new Date(record.lockedUntil).getTime();
    if (Number.isNaN(lockTime) || lockTime <= Date.now()) {
      priorFailures = 0;
    } else {
      const minsLeft = Math.ceil((lockTime - Date.now()) / 60000);
      return {
        ok: false,
        error: `Account temporarily locked due to repeated failed attempts. Try again in ${minsLeft} minute(s).`,
        status: 429,
      };
    }
  }

  const valid = verifyPassword(password, record.passwordHash);
  const db = getDb();

  if (!valid) {
    const nextFailed = priorFailures + 1;
    const lockedUntil =
      nextFailed >= MAX_FAILED_ATTEMPTS
        ? new Date(Date.now() + LOCKOUT_MS).toISOString()
        : null;
    db.prepare(
      `UPDATE users SET failed_attempts = ?, locked_until = ? WHERE id = ?`
    ).run(nextFailed, lockedUntil, record.user.id);

    logSecurityEvent({
      userId: record.user.id,
      eventType: lockedUntil ? "ACCOUNT_LOCKED" : "LOGIN_FAILED",
      detail: `Invalid password attempt (${nextFailed}/${MAX_FAILED_ATTEMPTS}) for ${email}.`,
    });

    return {
      ok: false,
      error: lockedUntil
        ? "Too many failed attempts. Account locked for 10 minutes."
        : "Invalid email or password.",
      status: lockedUntil ? 429 : 401,
    };
  }

  const now = new Date().toISOString();
  db.prepare(
    `UPDATE users SET failed_attempts = 0, locked_until = NULL, last_login_at = ? WHERE id = ?`
  ).run(now, record.user.id);

  logSecurityEvent({
    userId: record.user.id,
    eventType: "LOGIN_SUCCEEDED",
    detail: `Signed in as ${record.user.role} (${email}).`,
  });

  return {
    ok: true,
    user: { ...record.user, lastLoginAt: now },
  };
}

export function createSession(
  userId: string,
  userAgent?: string
): { token: string; sessionId: string; expiresAt: string } {
  const db = getDb();
  const userRow = db
    .prepare("SELECT role FROM users WHERE id = ? LIMIT 1")
    .get(userId) as { role?: string } | undefined;
  const ttlMs = userRow?.role === "admin" ? ADMIN_SESSION_TTL_MS : SESSION_TTL_MS;

  const token = crypto.randomBytes(32).toString("base64url");
  const tokenHash = hashSessionToken(token);
  const sessionId = crypto.randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMs).toISOString();

  db.prepare(
    `INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, user_agent)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    sessionId,
    userId,
    tokenHash,
    now.toISOString(),
    expiresAt,
    userAgent ? userAgent.slice(0, 240) : null
  );

  return { token, sessionId, expiresAt };
}

export function getUserFromSessionToken(token: string): UserAccount | null {
  if (!token) return null;
  const db = getDb();
  const tokenHash = hashSessionToken(token);
  const row = db
    .prepare(
      `SELECT u.*, s.expires_at, s.revoked_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?
       LIMIT 1`
    )
    .get(tokenHash) as Record<string, unknown> | undefined;

  if (!row) return null;
  if (row.revoked_at) return null;
  const exp = new Date(String(row.expires_at)).getTime();
  if (Number.isNaN(exp) || exp <= Date.now()) return null;
  if (!row.is_active) return null;

  return mapUserRow(row);
}

export function revokeSessionToken(token: string) {
  if (!token) return;
  const db = getDb();
  const tokenHash = hashSessionToken(token);
  db.prepare(`UPDATE sessions SET revoked_at = ? WHERE token_hash = ?`).run(
    new Date().toISOString(),
    tokenHash
  );
}

export async function getCurrentUser(): Promise<UserAccount | null> {
  try {
    const cookieStore = await cookies();
    const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
    if (!token) return null;
    return getUserFromSessionToken(token);
  } catch {
    return null;
  }
}

export function updateUserProfileAndSettings(
  userId: string,
  input: {
    fullName?: string;
    organization?: string | null;
    avatarDataUrl?: string | null;
    preferences?: UserPreferences;
    currentPassword?: string;
    newPassword?: string;
  },
  /** The session making this change; it stays signed in after a password change. */
  currentSessionToken?: string
): UserAccount {
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM users WHERE id = ? LIMIT 1")
    .get(userId) as Record<string, unknown> | undefined;
  if (!row) {
    throw new UserFacingError("Account not found.");
  }

  const current = mapUserRow(row);
  let nextFullName = current.fullName;
  if (input.fullName !== undefined) {
    const trimmed = input.fullName.trim();
    if (trimmed.length < 2 || trimmed.length > 120) {
      throw new UserFacingError(
        "Full name must be between 2 and 120 characters."
      );
    }
    nextFullName = trimmed;
  }

  let nextOrg: string | null = current.organization ?? null;
  if (input.organization !== undefined) {
    const trimmedOrg = input.organization ? input.organization.trim() : "";
    if (trimmedOrg.length > 160) {
      throw new UserFacingError(
        "Organization name must be 160 characters or fewer."
      );
    }
    nextOrg = trimmedOrg || null;
  }

  let nextAvatar: string | null = current.avatarDataUrl ?? null;
  if (input.avatarDataUrl !== undefined) {
    if (input.avatarDataUrl === null || input.avatarDataUrl === "") {
      nextAvatar = null;
    } else {
      const validPrefix =
        /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(
          input.avatarDataUrl
        );
      if (!validPrefix || input.avatarDataUrl.length > 450_000) {
        throw new UserFacingError(
          "Profile picture must be a valid PNG/JPG/WebP image under 300 KB."
        );
      }
      nextAvatar = input.avatarDataUrl;
    }
  }

  let nextPrefs: UserPreferences = current.preferences || {};
  if (input.preferences !== undefined) {
    // Only keys actually sent are changed; an omitted key keeps its saved value.
    const sent = Object.fromEntries(
      Object.entries(input.preferences).filter(([, v]) => v !== undefined)
    ) as UserPreferences;
    nextPrefs = { ...nextPrefs, ...sent };
  }

  let nextPasswordHash = String(row.password_hash);
  let passwordChanged = false;
  if (input.newPassword !== undefined && input.newPassword !== "") {
    if (
      !input.currentPassword ||
      !verifyPassword(input.currentPassword, nextPasswordHash)
    ) {
      throw new UserFacingError("Current password is incorrect.");
    }
    if (input.newPassword.length < 8) {
      throw new UserFacingError("New password must be at least 8 characters.");
    }
    if (input.newPassword.length > MAX_PASSWORD_LENGTH) {
      throw new UserFacingError(
        `New password must be ${MAX_PASSWORD_LENGTH} characters or fewer.`
      );
    }
    nextPasswordHash = hashPassword(input.newPassword);
    passwordChanged = true;
    logSecurityEvent({
      userId,
      eventType: "PASSWORD_CHANGED",
      detail: `Account password updated (${current.email}).`,
    });
  }

  db.prepare(
    `UPDATE users SET
       full_name = ?,
       organization = ?,
       avatar_data_url = ?,
       preferences_json = ?,
       password_hash = ?
     WHERE id = ?`
  ).run(
    nextFullName,
    nextOrg,
    nextAvatar,
    Object.keys(nextPrefs).length > 0 ? JSON.stringify(nextPrefs) : null,
    nextPasswordHash,
    userId
  );

  if (passwordChanged) {
    // Sign out every other session (e.g. a stolen cookie or a forgotten device).
    db.prepare(
      `UPDATE sessions SET revoked_at = ?
       WHERE user_id = ? AND revoked_at IS NULL AND token_hash != ?`
    ).run(
      new Date().toISOString(),
      userId,
      currentSessionToken ? hashSessionToken(currentSessionToken) : ""
    );
  }

  const updated = db
    .prepare("SELECT * FROM users WHERE id = ? LIMIT 1")
    .get(userId) as Record<string, unknown>;
  return mapUserRow(updated);
}

export function revokeAllUserSessions(userId: string) {
  const db = getDb();
  db.prepare(
    `UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`
  ).run(new Date().toISOString(), userId);
}

export function ensureEnvAdminBootstrapped(): UserAccount | null {
  const rawEmail = process.env.ADMIN_BOOTSTRAP_EMAIL?.trim() || "";
  const rawPassword = process.env.ADMIN_BOOTSTRAP_PASSWORD || "";
  if (!rawEmail || !rawPassword) return null;

  const db = getDb();
  const existingAdmin = db
    .prepare("SELECT * FROM users WHERE role = 'admin' LIMIT 1")
    .get() as Record<string, unknown> | undefined;
  if (existingAdmin) {
    return mapUserRow(existingAdmin);
  }

  const email = normalizeEmail(rawEmail);
  if (!EMAIL_PATTERN.test(email) || email.length > 254) {
    console.warn("[auth] ADMIN_BOOTSTRAP_EMAIL is not a valid email; skipping admin bootstrap.");
    return null;
  }
  if (rawPassword.length < MIN_ADMIN_BOOTSTRAP_PASSWORD_LENGTH) {
    console.warn(
      `[auth] ADMIN_BOOTSTRAP_PASSWORD must be at least ${MIN_ADMIN_BOOTSTRAP_PASSWORD_LENGTH} characters; skipping admin bootstrap.`
    );
    return null;
  }
  if (rawPassword.length > MAX_PASSWORD_LENGTH) {
    console.warn("[auth] ADMIN_BOOTSTRAP_PASSWORD exceeds max password length; skipping admin bootstrap.");
    return null;
  }

  const fullName =
    (process.env.ADMIN_BOOTSTRAP_NAME?.trim() || "Platform Administrator").slice(0, 120);
  const organization =
    process.env.ADMIN_BOOTSTRAP_ORG?.trim().slice(0, 160) || undefined;

  const existingByEmail = getUserByEmail(email);
  if (existingByEmail) {
    db.prepare(
      `UPDATE users SET role = 'admin', is_active = 1, password_hash = ?, password_algo = 'scrypt-v1', failed_attempts = 0, locked_until = NULL WHERE id = ?`
    ).run(hashPassword(rawPassword), existingByEmail.user.id);
    revokeAllUserSessions(existingByEmail.user.id);
    logSecurityEvent({
      userId: existingByEmail.user.id,
      eventType: "ADMIN_BOOTSTRAPPED",
      detail: `Promoted existing account (${email}) to admin via environment bootstrap.`,
    });
    return getUserById(existingByEmail.user.id);
  }

  const admin = createUserAccount({
    email,
    fullName,
    password: rawPassword,
    role: "admin",
    organization,
  });
  logSecurityEvent({
    userId: admin.id,
    eventType: "ADMIN_BOOTSTRAPPED",
    detail: `Created initial admin account (${email}) via environment bootstrap.`,
  });
  return admin;
}

export function ensureDemoUsersSeeded() {
  if (!isDemoUsersEnabled()) return;
  const db = getDb();
  const demoUsers: Array<{
    email: string;
    fullName: string;
    password: string;
    role: UserRole;
    organization: string;
  }> = [
    {
      email: "attorney@pinnacle.example",
      fullName: "Amanda Todd",
      password: "AttorneyPass123!",
      role: "attorney",
      organization: "Pinnacle Collective",
    },
    {
      email: "client@cascadia.example",
      fullName: "Dana Lin",
      password: "ClientPass123!",
      role: "client",
      organization: "Cascadia Cloud Systems LLC",
    },
    {
      email: "intern@alg.example",
      fullName: "Legal Operations Intern",
      password: "InternPass123!",
      role: "staff",
      organization: "ALG / LawOffice.Tech",
    },
  ];

  for (const u of demoUsers) {
    const existing = db
      .prepare("SELECT id FROM users WHERE email = ? LIMIT 1")
      .get(u.email);
    if (!existing) {
      db.prepare(
        `INSERT INTO users (
          id, email, full_name, role, organization, password_hash,
          password_algo, is_active, failed_attempts, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'scrypt-v1', 1, 0, ?)`
      ).run(
        crypto.randomUUID(),
        u.email,
        u.fullName,
        u.role,
        u.organization,
        hashPassword(u.password),
        new Date().toISOString()
      );
    }
  }
}
