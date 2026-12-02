import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { generateTemporaryPassword, setTemporaryPassword } from "@/lib/admin/temporary-password";
import { hashToken, verifyPassword } from "@/lib/security";
import { createTestPrisma, resetDatabase } from "./helpers";

/**
 * ทางออกสุดท้ายเมื่อลิงก์ตั้งรหัสผ่านใช้ไม่ได้ (แอปแชตตัดลิงก์ยาว 64 ตัวอักษร)
 * แอดมินตั้งรหัสชั่วคราวแล้วบอกลูกค้าทางแชต — ต้องเข้าสู่ระบบด้วยรหัสนั้นได้จริง
 */
const prisma = createTestPrisma();

beforeEach(async () => {
  await resetDatabase(prisma);
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("Integration: admin sets a temporary password", () => {
  it("replaces the password with one the customer can actually type", async () => {
    const user = await prisma.user.create({ data: { email: "Stuck@Example.com", name: "ลูกค้า", passwordHash: "old-hash" } });

    const result = await setTemporaryPassword(prisma, { userId: user.id });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.email).toBe("stuck@example.com");
    expect(result.password).toHaveLength(12);
    // ตัวที่สับสนตอนอ่านให้ลูกค้าพิมพ์ตาม ต้องไม่มี
    expect(result.password).not.toMatch(/[0O1lI]/);

    const saved = await prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: { passwordHash: true } });
    expect(saved.passwordHash).not.toBe("old-hash");
    expect(await verifyPassword(result.password, saved.passwordHash ?? "")).toBe(true);
  });

  /** มีสองทางเข้าพร้อมกันไม่ได้ — ลิงก์ที่ค้างอยู่ต้องตายทันทีที่ตั้งรหัสใหม่ */
  it("kills every outstanding reset link for that member", async () => {
    const user = await prisma.user.create({ data: { email: "stuck@example.com", name: "ลูกค้า", passwordHash: "old-hash" } });
    await prisma.passwordResetToken.create({
      data: { email: "stuck@example.com", token: hashToken("outstanding"), expiresAt: new Date(Date.now() + 600_000) },
    });

    await setTemporaryPassword(prisma, { userId: user.id });

    expect(await prisma.passwordResetToken.count({ where: { email: "stuck@example.com" } })).toBe(0);
  });

  /** บัญชีแอดมินเปิดดูข้อมูลลูกค้าและเงินได้ทั้งหมด — ห้ามตั้งรหัสให้กันเองจากหน้านี้ */
  it("refuses to touch an admin account", async () => {
    const admin = await prisma.user.create({ data: { email: "boss@example.com", name: "แอดมิน", passwordHash: "x", role: "ADMIN" } });
    expect(await setTemporaryPassword(prisma, { userId: admin.id })).toEqual({ ok: false, code: "IS_ADMIN" });
  });

  it("refuses when the member does not exist", async () => {
    expect(await setTemporaryPassword(prisma, { userId: "missing" })).toEqual({ ok: false, code: "MEMBER_NOT_FOUND" });
  });

  it("never repeats the same password", () => {
    const seen = new Set(Array.from({ length: 50 }, () => generateTemporaryPassword()));
    expect(seen.size).toBe(50);
  });
});
