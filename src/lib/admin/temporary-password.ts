import crypto from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { hashPassword } from "@/lib/security";

/**
 * ตั้งรหัสผ่านชั่วคราวให้สมาชิก แล้วบอกรหัสนั้นกับลูกค้าทางแชตที่คุยกันอยู่
 *
 * ทำไมต้องมีทั้งที่มีลิงก์ตั้งรหัสผ่านอยู่แล้ว: ลิงก์ยาว 64 ตัวอักษร แอปแชตมักตัดบรรทัด
 * หรือทำลิงก์ไม่ครบ ลูกค้ากดแล้วเจอ "ลิงก์ไม่ถูกต้อง" (เกิดขึ้นจริงกับลูกค้ารายแรกที่ลองใช้)
 * รหัสสั้น ๆ พิมพ์ตามได้ ไม่มีปัญหานี้
 *
 * ข้อแลกเปลี่ยนที่ต้องรู้: แอดมินจะเห็นรหัสผ่านนั้น (ต่างจากลิงก์ที่แอดมินไม่รู้รหัสสุดท้าย)
 * จึงต้องบอกลูกค้าให้เปลี่ยนรหัสทันทีหลังเข้าได้ และทุกครั้งถูกบันทึกใน Audit Log
 */

/** ตัดตัวที่สับสนออก (0/O, 1/l/I) เพราะต้องอ่านให้ลูกค้าพิมพ์ตาม */
const ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";
const LENGTH = 12;

export function generateTemporaryPassword(): string {
  const bytes = crypto.randomBytes(LENGTH);
  let password = "";
  for (let index = 0; index < LENGTH; index += 1) {
    password += ALPHABET[bytes[index] % ALPHABET.length];
  }
  return password;
}

export type TemporaryPasswordResult =
  | { ok: true; email: string; password: string }
  | { ok: false; code: "MEMBER_NOT_FOUND" | "IS_ADMIN" };

export async function setTemporaryPassword(
  db: PrismaClient,
  input: { userId: string },
): Promise<TemporaryPasswordResult> {
  const user = await db.user.findUnique({ where: { id: input.userId }, select: { email: true, role: true } });
  if (!user?.email) return { ok: false, code: "MEMBER_NOT_FOUND" };
  // บัญชีแอดมินเปิดดูข้อมูลลูกค้าและเงินได้ทั้งหมด — ห้ามตั้งรหัสให้กันเองผ่านหน้านี้
  if (user.role === "ADMIN") return { ok: false, code: "IS_ADMIN" };

  const email = user.email.trim().toLowerCase();
  const password = generateTemporaryPassword();
  const passwordHash = await hashPassword(password);

  await db.$transaction(async (tx) => {
    await tx.user.update({ where: { id: input.userId }, data: { passwordHash } });
    // ลิงก์ตั้งรหัสผ่านที่ค้างอยู่ต้องใช้ไม่ได้อีก ไม่งั้นมีสองทางเข้าพร้อมกัน
    await tx.passwordResetToken.deleteMany({ where: { email } });
  });

  return { ok: true, email, password };
}
