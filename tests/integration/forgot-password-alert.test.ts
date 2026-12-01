import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestPrisma, resetDatabase } from "./helpers";

/**
 * ลูกค้ากดลืมรหัสผ่านแล้วไม่ได้อีเมลเลย = ติดอยู่ตรงนั้นและทักมาหาแอดมิน (เกิดขึ้นจริง 1 ธ.ค. 2569)
 * เดิมเส้นทางนี้เรียกส่งอีเมลแล้วไม่สนว่าส่งออกไหม แล้วตอบลูกค้าว่าส่งแล้วเสมอ
 * ตอนนี้ถ้าส่งไม่ออกต้องดังเข้ากลุ่มแอดมิน (CLAUDE.md ข้อ 5 — ห้ามล้มเงียบ)
 * แต่ข้อความที่ตอบลูกค้าต้องเหมือนเดิมทุกกรณี เพื่อไม่ให้เดาได้ว่าอีเมลไหนมีบัญชีอยู่
 */
const sendPasswordResetEmail = vi.fn(async () => false);
const sendAdminTelegram = vi.fn(async () => true);

vi.mock("@/lib/email", () => ({ sendPasswordResetEmail }));
vi.mock("@/lib/notify/telegram", () => ({ sendAdminTelegram }));

const prisma = createTestPrisma();

function forgotRequest(email: string): Request {
  return new Request("http://localhost/api/auth/forgot-password", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": `203.0.113.${Math.floor(Math.random() * 200)}` },
    body: JSON.stringify({ email }),
  });
}

beforeEach(async () => {
  await resetDatabase(prisma);
  sendPasswordResetEmail.mockClear();
  sendAdminTelegram.mockClear();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("Integration: a password reset email that never goes out", () => {
  it("alerts the admin group but still answers the customer the same way", async () => {
    const { POST } = await import("@/app/api/auth/forgot-password/route");
    await prisma.user.create({ data: { email: "stuck@example.com", name: "ลูกค้าที่เข้าไม่ได้", passwordHash: "x" } });

    const response = await POST(forgotRequest("stuck@example.com") as never);
    expect(response.status).toBe(200);
    expect((await response.json()).message).toContain("หากอีเมลนี้อยู่ในระบบ");

    expect(sendPasswordResetEmail).toHaveBeenCalledOnce();
    expect(sendAdminTelegram).toHaveBeenCalledOnce();
    const alert = String((sendAdminTelegram.mock.calls as unknown as string[][])[0]?.[0] ?? "");
    expect(alert).toContain("ส่งอีเมลตั้งรหัสผ่านใหม่ไม่สำเร็จ");
    // อีเมลในข้อความแจ้งเตือนต้องถูกปิดบางส่วน ไม่ใช่ที่อยู่เต็ม ๆ
    expect(alert).not.toContain("stuck@example.com");
    expect(alert).toContain("example.com");
  });

  it("stays quiet when the address has no account at all", async () => {
    const { POST } = await import("@/app/api/auth/forgot-password/route");
    const response = await POST(forgotRequest("nobody@example.com") as never);

    expect(response.status).toBe(200);
    expect(sendPasswordResetEmail).not.toHaveBeenCalled();
    expect(sendAdminTelegram).not.toHaveBeenCalled();
  });
});
