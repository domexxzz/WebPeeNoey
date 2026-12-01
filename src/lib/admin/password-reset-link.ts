import type { PrismaClient } from "@prisma/client";
import { generateSecureToken, hashToken } from "@/lib/security";
import { siteConfig } from "@/config/site";

/**
 * สร้างลิงก์ตั้งรหัสผ่านใหม่ให้แอดมินส่งต่อให้ลูกค้าเอง (ทาง LINE / Messenger)
 *
 * ทำไมต้องมี: ระบบลืมรหัสผ่านพึ่งอีเมลอย่างเดียว ถ้าอีเมลไม่ถึง (ตกถังขยะ โดเมนมีปัญหา
 * หรือลูกค้าจำไม่ได้ว่าสมัครด้วยอีเมลไหน) ลูกค้าจะเข้าระบบไม่ได้เลยและแอดมินช่วยอะไรไม่ได้
 *
 * ข้อควรรู้ด้านความปลอดภัย: ลิงก์นี้ตั้งรหัสผ่านของบัญชีนั้นได้จริง ใครถือลิงก์ก็ทำได้
 * จึงออกได้เฉพาะแอดมิน บันทึก audit log ทุกครั้ง อายุสั้น และใช้ได้ครั้งเดียว
 * (เส้นทาง /api/auth/reset-password ลบโทเคนทิ้งเมื่อใช้สำเร็จอยู่แล้ว)
 */
export const RESET_LINK_TTL_MINUTES = 30;

export type ResetLinkResult =
  | { ok: true; email: string; url: string; expiresAt: Date }
  | { ok: false; code: "MEMBER_NOT_FOUND" | "NO_EMAIL" };

export async function createAdminPasswordResetLink(
  db: PrismaClient,
  input: { userId: string },
  now: Date = new Date(),
): Promise<ResetLinkResult> {
  const user = await db.user.findUnique({ where: { id: input.userId }, select: { email: true } });
  if (!user) return { ok: false, code: "MEMBER_NOT_FOUND" };
  if (!user.email) return { ok: false, code: "NO_EMAIL" };

  const email = user.email.trim().toLowerCase();
  const token = generateSecureToken();
  const expiresAt = new Date(now.getTime() + RESET_LINK_TTL_MINUTES * 60 * 1000);

  // ล้างเฉพาะโทเคนที่หมดอายุแล้วของอีเมลนี้ — ลิงก์เก่าที่ยังไม่หมดอายุปล่อยไว้
  // (ลูกค้าอาจกำลังถือลิงก์จากอีเมลอยู่ ไม่ควรทำให้ใช้ไม่ได้)
  await db.passwordResetToken.deleteMany({ where: { email, expiresAt: { lt: now } } });
  await db.passwordResetToken.create({ data: { email, token: hashToken(token), expiresAt } });

  const url = `${siteConfig.url}/auth/reset-password?token=${token}&email=${encodeURIComponent(email)}`;
  return { ok: true, email, url, expiresAt };
}
