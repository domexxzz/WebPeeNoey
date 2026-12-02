import crypto from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { hashToken } from "@/lib/security";
import { siteConfig } from "@/config/site";

/**
 * ลิงก์ตั้งรหัสผ่านแบบสั้น
 *
 * ทำไมต้องสั้น: ลิงก์เดิมเป็น `/auth/reset-password?token=<64 ตัวอักษร>&email=<อีเมล>`
 * แอปแชต (Messenger/LINE) ตัดบรรทัดกลางโทเคนหรือทำลิงก์ไม่ครบ ลูกค้ากดแล้วได้โทเคนไม่ครบ
 * เซิร์ฟเวอร์จึงปฏิเสธว่า "ลิงก์ไม่ถูกต้อง" ทั้งที่เพิ่งส่งไปไม่กี่นาที (เกิดขึ้นจริง 2 ธ.ค. 2569)
 *
 * แบบใหม่คือ `https://โดเมน/r/<22 ตัวอักษร>` — สั้นพอที่แชตไม่ตัด และไม่มี & ให้ linkify พลาด
 * อีเมลไม่ต้องอยู่ในลิงก์แล้ว เพราะหาได้จากแถวโทเคนเอง
 */

/** 16 ไบต์ = 128 บิต เพียงพอสำหรับลิงก์ใช้ครั้งเดียวอายุ 30 นาที และสั้นกว่าเดิมเกือบสามเท่า */
export function generateResetToken(): string {
  return crypto.randomBytes(16).toString("base64url");
}

export function buildResetLink(token: string): string {
  return `${siteConfig.url}/r/${token}`;
}

export type ResolvedResetToken =
  | { ok: true; email: string; token: string }
  | { ok: false; reason: "NOT_FOUND" | "EXPIRED" };

/**
 * แปลงโทเคนจากลิงก์สั้นเป็นอีเมลของเจ้าของ — ใช้ตอนเปิดหน้า /r/<token>
 * ไม่ลบโทเคนทิ้งที่นี่ การใช้จริงเกิดตอนตั้งรหัสผ่านสำเร็จเท่านั้น
 */
export async function resolveResetToken(db: PrismaClient, token: string, now: Date = new Date()): Promise<ResolvedResetToken> {
  const trimmed = token.trim();
  if (!trimmed) return { ok: false, reason: "NOT_FOUND" };

  const row = await db.passwordResetToken.findFirst({
    where: { token: hashToken(trimmed) },
    select: { email: true, expiresAt: true },
  });
  if (!row) return { ok: false, reason: "NOT_FOUND" };
  if (row.expiresAt < now) return { ok: false, reason: "EXPIRED" };
  return { ok: true, email: row.email, token: trimmed };
}
