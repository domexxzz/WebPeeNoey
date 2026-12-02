import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { buildResetLink, generateResetToken, resolveResetToken } from "@/lib/auth/reset-link";
import { createAdminPasswordResetLink } from "@/lib/admin/password-reset-link";
import { hashToken } from "@/lib/security";
import { createTestPrisma, resetDatabase } from "./helpers";

/**
 * ลิงก์เดิมยาวจนแอปแชตตัดขาด ลูกค้ากดแล้วขึ้น "ลิงก์ไม่ถูกต้อง" ทั้งที่เพิ่งส่งไป 6 นาที
 * ลิงก์ใหม่ต้องสั้นพอที่จะรอดจาก Messenger/LINE และไม่มีอีเมลห้อยท้ายให้ linkify พลาด
 */
const prisma = createTestPrisma();

beforeEach(async () => {
  await resetDatabase(prisma);
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("short password reset link", () => {
  it("is short, has no query string, and uses URL-safe characters only", () => {
    const token = generateResetToken();
    expect(token).toHaveLength(22);
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);

    const url = buildResetLink(token);
    expect(url).not.toContain("?");
    expect(url).not.toContain("&");
    expect(url).toContain("/r/");
    // ลิงก์เดิมยาวเกิน 110 ตัวอักษร — ของใหม่ต้องสั้นกว่าครึ่งหนึ่งของเดิมอย่างชัดเจน
    expect(url.length).toBeLessThan(60);
  });

  it("resolves a live token back to the member's email", async () => {
    const user = await prisma.user.create({ data: { email: "Stuck@Example.com", name: "ลูกค้า", passwordHash: "x" } });
    const created = await createAdminPasswordResetLink(prisma, { userId: user.id });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const token = created.url.split("/r/")[1] ?? "";
    expect(token).toHaveLength(22);

    const resolved = await resolveResetToken(prisma, token);
    expect(resolved).toEqual({ ok: true, email: "stuck@example.com", token });
  });

  it("tells an expired token apart from one that was never valid", async () => {
    const now = new Date("2026-12-02T10:00:00.000Z");
    await prisma.passwordResetToken.create({
      data: { email: "stuck@example.com", token: hashToken("expired-token"), expiresAt: new Date(now.getTime() - 1000) },
    });

    expect(await resolveResetToken(prisma, "expired-token", now)).toEqual({ ok: false, reason: "EXPIRED" });
    expect(await resolveResetToken(prisma, "never-existed", now)).toEqual({ ok: false, reason: "NOT_FOUND" });
    expect(await resolveResetToken(prisma, "   ", now)).toEqual({ ok: false, reason: "NOT_FOUND" });
  });

  /** โทเคนจริงต้องไม่เคยถูกเก็บลงฐานข้อมูล ต่อให้ลิงก์สั้นลงก็ยังเก็บแค่ hash */
  it("still stores only the hash", async () => {
    const user = await prisma.user.create({ data: { email: "stuck@example.com", name: "ลูกค้า", passwordHash: "x" } });
    const created = await createAdminPasswordResetLink(prisma, { userId: user.id });
    if (!created.ok) throw new Error("ควรสร้างลิงก์ได้");

    const token = created.url.split("/r/")[1] ?? "";
    const row = await prisma.passwordResetToken.findFirstOrThrow({ where: { email: "stuck@example.com" } });
    expect(row.token).toBe(hashToken(token));
    expect(row.token).not.toBe(token);
  });
});
