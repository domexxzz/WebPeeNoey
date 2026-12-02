import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createAdminPasswordResetLink, RESET_LINK_TTL_MINUTES } from "@/lib/admin/password-reset-link";
import { hashToken } from "@/lib/security";
import { createTestPrisma, resetDatabase } from "./helpers";

/**
 * ทางออกเมื่ออีเมลไปไม่ถึงลูกค้า: แอดมินออกลิงก์ตั้งรหัสผ่านใหม่แล้วส่งให้เองทาง LINE/Messenger
 * ลิงก์นี้ตั้งรหัสผ่านของบัญชีนั้นได้จริง จึงต้องเก็บเฉพาะ hash ในฐานข้อมูล และหมดอายุเร็ว
 */
const prisma = createTestPrisma();

beforeEach(async () => {
  await resetDatabase(prisma);
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("Integration: admin issues a password reset link", () => {
  it("stores only the hash, sets a short expiry, and hands back a usable link", async () => {
    const user = await prisma.user.create({ data: { email: "Stuck@Example.com", name: "ลูกค้า", passwordHash: "x" } });
    const now = new Date("2026-12-01T10:00:00.000Z");

    const result = await createAdminPasswordResetLink(prisma, { userId: user.id }, now);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // ลิงก์เป็นแบบสั้น `/r/<token>` แล้ว (ของเดิมยาวจนแอปแชตตัดขาด)
    const token = result.url.split("/r/")[1] ?? "";
    expect(token).toHaveLength(22);
    expect(result.url).toContain("/r/");
    expect(result.url).not.toContain("?");
    expect(result.email).toBe("stuck@example.com");

    const row = await prisma.passwordResetToken.findFirstOrThrow({ where: { email: "stuck@example.com" } });
    // โทเคนจริงต้องไม่ถูกเก็บลงฐานข้อมูล — เก็บได้เฉพาะ hash
    expect(row.token).not.toBe(token);
    expect(row.token).toBe(hashToken(token));
    expect(row.expiresAt.getTime()).toBe(now.getTime() + RESET_LINK_TTL_MINUTES * 60 * 1000);
  });

  /** ลิงก์ที่ลูกค้าถืออยู่จากอีเมลต้องไม่ถูกทำให้ใช้ไม่ได้ เพราะแอดมินกดออกลิงก์ใหม่ */
  it("leaves a still-valid earlier link alone and clears only expired ones", async () => {
    const user = await prisma.user.create({ data: { email: "stuck@example.com", name: "ลูกค้า", passwordHash: "x" } });
    const now = new Date("2026-12-01T10:00:00.000Z");
    await prisma.passwordResetToken.create({
      data: { email: "stuck@example.com", token: hashToken("still-valid"), expiresAt: new Date(now.getTime() + 60_000) },
    });
    await prisma.passwordResetToken.create({
      data: { email: "stuck@example.com", token: hashToken("already-dead"), expiresAt: new Date(now.getTime() - 60_000) },
    });

    await createAdminPasswordResetLink(prisma, { userId: user.id }, now);

    const rows = await prisma.passwordResetToken.findMany({ where: { email: "stuck@example.com" } });
    const tokens = rows.map((row) => row.token);
    expect(tokens).toContain(hashToken("still-valid"));
    expect(tokens).not.toContain(hashToken("already-dead"));
    expect(rows).toHaveLength(2);
  });

  it("refuses when the member does not exist", async () => {
    expect(await createAdminPasswordResetLink(prisma, { userId: "missing" })).toEqual({ ok: false, code: "MEMBER_NOT_FOUND" });
  });
});
