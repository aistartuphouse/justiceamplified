import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  authenticateCredentials,
  consumeAuthRateLimit,
  createSession,
  createUserAccount,
  ensureDemoUsersSeeded,
  getUserByEmail,
  getUserFromSessionToken,
  hashPassword,
  revokeSessionToken,
  updateUserProfileAndSettings,
  verifyPassword,
} from "@/lib/auth/auth";
import { POST as registerPost } from "@/app/api/auth/register/route";
import {
  canUserAccessMatter,
  createMatter,
  getDb,
  listMatterQueue,
  resetDbConnectionForTests,
} from "@/lib/domain/db";
import { ingestUploadedFile } from "@/lib/pipeline/ingest";

describe("Authentication, Session Security & Matter Isolation", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ja-auth-"));
    process.env.DATA_DIR = tmpDir;
    process.env.JA_DB_PATH = path.join(tmpDir, "auth-test.db");
    resetDbConnectionForTests();
  });

  afterEach(() => {
    resetDbConnectionForTests();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("hashes passwords with unique salts and verifies with timing-safe comparison", () => {
    const h1 = hashPassword("StrongPass!2026");
    const h2 = hashPassword("StrongPass!2026");
    expect(h1).not.toBe(h2);
    expect(verifyPassword("StrongPass!2026", h1)).toBe(true);
    expect(verifyPassword("WrongPass!2026", h1)).toBe(false);
  });

  it("registers users, validates passwords, prevents duplicates, and locks after repeated failures", () => {
    const user = createUserAccount({
      email: "Jordan.Client@Example.com",
      fullName: "Jordan Rivera",
      password: "Password123!",
      role: "client",
    });
    expect(user.email).toBe("jordan.client@example.com");

    expect(() =>
      createUserAccount({
        email: "jordan.client@example.com",
        fullName: "Duplicate",
        password: "Password123!",
      })
    ).toThrow(/already exists/i);

    expect(() =>
      createUserAccount({
        email: "short@example.com",
        fullName: "Short Pass",
        password: "123",
      })
    ).toThrow(/at least 8/i);

    const okLogin = authenticateCredentials(
      "JORDAN.CLIENT@EXAMPLE.COM",
      "Password123!"
    );
    expect(okLogin.ok).toBe(true);

    for (let i = 0; i < 4; i++) {
      const bad = authenticateCredentials(
        "jordan.client@example.com",
        "bad-pass"
      );
      expect(bad.ok).toBe(false);
      if (!bad.ok) expect(bad.status).toBe(401);
    }

    const locked = authenticateCredentials(
      "jordan.client@example.com",
      "bad-pass"
    );
    expect(locked.ok).toBe(false);
    if (!locked.ok) expect(locked.status).toBe(429);
  });

  it("creates, validates, and revokes opaque session tokens without storing plaintext tokens", () => {
    const user = createUserAccount({
      email: "attorney@firm.example",
      fullName: "Counsel One",
      password: "FirmPassword123!",
      role: "attorney",
    });

    const session = createSession(user.id, "vitest-agent");
    const fetched = getUserFromSessionToken(session.token);
    expect(fetched?.id).toBe(user.id);
    expect(fetched?.role).toBe("attorney");

    revokeSessionToken(session.token);
    expect(getUserFromSessionToken(session.token)).toBeNull();
  });

  it("enforces matter isolation per client and preserves folder relativePath on upload", async () => {
    const clientA = createUserAccount({
      email: "clienta@example.com",
      fullName: "Client A",
      password: "Password123!",
      role: "client",
    });
    const clientB = createUserAccount({
      email: "clientb@example.com",
      fullName: "Client B",
      password: "Password123!",
      role: "client",
    });
    const attorney = createUserAccount({
      email: "lawyer@pinnacle.example",
      fullName: "Attorney",
      password: "Password123!",
      role: "attorney",
    });

    const admin = createUserAccount({
      email: "admin@pinnacle.example",
      fullName: "Platform Admin",
      password: "AdminPassword123!",
      role: "admin",
    });

    const now = new Date().toISOString();
    const matterA = createMatter({
      id: "matter-a",
      title: "Client A Case",
      clientName: "Client A",
      clientEmail: clientA.email,
      opposingParty: "Vendor X",
      opposingAliases: [],
      jurisdiction: "California",
      disputeType: "Contract",
      clientSummary: "Summary A",
      stage: "triage",
      urgency: "normal",
      conflictStatus: "clear",
      engagementAcknowledged: true,
      extractionProvider: "deterministic",
      ownerUserId: clientA.id,
      isSample: false,
      createdAt: now,
      updatedAt: now,
    });

    expect(canUserAccessMatter(clientA, matterA)).toBe(true);
    expect(canUserAccessMatter(clientB, matterA)).toBe(false);
    // Attorneys are scoped to their own or explicitly shared cases; admins have global oversight
    expect(canUserAccessMatter(attorney, matterA)).toBe(false);
    expect(canUserAccessMatter(admin, matterA)).toBe(true);

    expect(listMatterQueue(clientA).map((q) => q.matter.id)).toEqual([
      "matter-a",
    ]);
    expect(listMatterQueue(clientB)).toEqual([]);
    expect(listMatterQueue(attorney)).toEqual([]);
    expect(listMatterQueue(admin).map((q) => q.matter.id)).toEqual([
      "matter-a",
    ]);

    const ingested = await ingestUploadedFile("matter-a", {
      filename: "MSA.txt",
      relativePath: "Case_Folder/Contracts/MSA.txt",
      mimeType: "text/plain",
      buffer: Buffer.from(
        "Master Services Agreement between Client A and Vendor X.",
        "utf8"
      ),
    });
    expect(ingested.document.relativePath).toBe("Case_Folder/Contracts/MSA.txt");
  });

  it("updates user profile picture, site preferences, and validates password changes", () => {
    const user = createUserAccount({
      email: "profile@example.com",
      fullName: "Original Name",
      organization: "Old Firm",
      password: "Password123!",
      role: "attorney",
    });

    const avatarDataUrl =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ";
    const updated = updateUserProfileAndSettings(user.id, {
      fullName: "Updated Counsel",
      organization: "Pinnacle Law",
      avatarDataUrl,
      preferences: {
        defaultShowTextLayer: false,
        compactMode: true,
      },
    });

    expect(updated.fullName).toBe("Updated Counsel");
    expect(updated.organization).toBe("Pinnacle Law");
    expect(updated.avatarDataUrl).toBe(avatarDataUrl);
    expect(updated.preferences).toEqual({
      defaultShowTextLayer: false,
      compactMode: true,
    });

    expect(() =>
      updateUserProfileAndSettings(user.id, {
        avatarDataUrl: "javascript:alert(1)",
      })
    ).toThrow(/Profile picture must be/i);

    expect(() =>
      updateUserProfileAndSettings(user.id, {
        currentPassword: "WrongPassword!",
        newPassword: "NewPassword123!",
      })
    ).toThrow(/incorrect/i);

    updateUserProfileAndSettings(user.id, {
      currentPassword: "Password123!",
      newPassword: "NewPassword123!",
    });

    const authNew = authenticateCredentials(
      "profile@example.com",
      "NewPassword123!"
    );
    expect(authNew.ok).toBe(true);
    if (authNew.ok) {
      expect(authNew.user.avatarDataUrl).toBe(avatarDataUrl);
      expect(authNew.user.preferences?.compactMode).toBe(true);
    }
  });

  it("gives a clean slate once a lockout expires instead of re-locking on the next typo", () => {
    createUserAccount({
      email: "lock@example.com",
      fullName: "Lock Test",
      password: "Password123!",
    });
    for (let i = 0; i < 5; i++) {
      authenticateCredentials("lock@example.com", "wrong");
    }
    expect(
      authenticateCredentials("lock@example.com", "Password123!").ok
    ).toBe(false);

    // Simulate the 10-minute lock running out.
    getDb()
      .prepare("UPDATE users SET locked_until = ? WHERE email = ?")
      .run(new Date(Date.now() - 1000).toISOString(), "lock@example.com");

    const typo = authenticateCredentials("lock@example.com", "wrong");
    expect(typo.ok).toBe(false);
    if (!typo.ok) expect(typo.status).toBe(401); // not re-locked
    expect(
      authenticateCredentials("lock@example.com", "Password123!").ok
    ).toBe(true);
  });

  it("signs out other sessions on password change but keeps the current one", () => {
    const user = createUserAccount({
      email: "sessions@example.com",
      fullName: "Session Test",
      password: "Password123!",
    });
    const current = createSession(user.id).token;
    const other = createSession(user.id).token;

    updateUserProfileAndSettings(
      user.id,
      { currentPassword: "Password123!", newPassword: "NewPassword123!" },
      current
    );

    expect(getUserFromSessionToken(current)?.id).toBe(user.id);
    expect(getUserFromSessionToken(other)).toBeNull();
  });

  it("changes only the preferences that are sent", () => {
    const user = createUserAccount({
      email: "prefs@example.com",
      fullName: "Prefs Test",
      password: "Password123!",
    });
    updateUserProfileAndSettings(user.id, {
      preferences: { defaultShowTextLayer: false, compactMode: true },
    });
    const updated = updateUserProfileAndSettings(user.id, {
      preferences: { compactMode: false, defaultShowTextLayer: undefined },
    });
    expect(updated.preferences).toEqual({
      defaultShowTextLayer: false,
      compactMode: false,
    });
  });

  it("rejects privileged self-registration roles and forces client-only signup via /api/auth/register", async () => {
    for (const attemptedRole of ["attorney", "staff", "admin"]) {
      const req = new Request("https://app.example.com/api/auth/register", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-real-ip": "198.51.100.10",
        },
        body: JSON.stringify({
          email: `escalate.${attemptedRole}@example.com`,
          fullName: "Attacker User",
          password: "Password123!",
          role: attemptedRole,
        }),
      });
      const res = await registerPost(req);
      expect(res.status).toBe(403);
      expect(
        getUserByEmail(`escalate.${attemptedRole}@example.com`)
      ).toBeNull();
    }

    const okReq = new Request("https://app.example.com/api/auth/register", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-real-ip": "198.51.100.11",
      },
      body: JSON.stringify({
        email: "new.client@example.com",
        fullName: "New Client",
        password: "Password123!",
      }),
    });
    const okRes = await registerPost(okReq);
    expect(okRes.status).toBe(201);
    const body = (await okRes.json()) as { user: { role: string } };
    expect(body.user.role).toBe("client");
    expect(okRes.headers.get("set-cookie")).toContain("HttpOnly");
    expect(okRes.headers.get("set-cookie")).toContain("Secure");
  });

  it("gates demo user seeding behind non-production ENABLE_DEMO_USERS=true", () => {
    const prevDemo = process.env.ENABLE_DEMO_USERS;
    const prevNodeEnv = process.env.NODE_ENV;
    try {
      delete process.env.ENABLE_DEMO_USERS;
      ensureDemoUsersSeeded();
      expect(getUserByEmail("attorney@pinnacle.example")).toBeNull();

      process.env.ENABLE_DEMO_USERS = "true";
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      ensureDemoUsersSeeded();
      expect(getUserByEmail("attorney@pinnacle.example")).toBeNull();

      (process.env as Record<string, string | undefined>).NODE_ENV = "test";
      ensureDemoUsersSeeded();
      expect(
        getUserByEmail("attorney@pinnacle.example")?.user.role
      ).toBe("attorney");
    } finally {
      if (prevDemo === undefined) delete process.env.ENABLE_DEMO_USERS;
      else process.env.ENABLE_DEMO_USERS = prevDemo;
      (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
    }
  });

  it("enforces IP rate limiting and rejects oversized passwords", () => {
    const req = new Request("https://app.example.com/api/auth/login", {
      headers: { "x-real-ip": "203.0.113.5" },
    });
    expect(consumeAuthRateLimit(req, "login", 2, 60_000).allowed).toBe(
      true
    );
    expect(consumeAuthRateLimit(req, "login", 2, 60_000).allowed).toBe(
      true
    );
    const blocked = consumeAuthRateLimit(req, "login", 2, 60_000);
    expect(blocked.allowed).toBe(false);

    expect(() =>
      createUserAccount({
        email: "hugepass@example.com",
        fullName: "Huge Pass",
        password: "a".repeat(300),
      })
    ).toThrow(/256/);
    expect(verifyPassword("a".repeat(300), hashPassword("Password123!"))).toBe(
      false
    );
  });
});
