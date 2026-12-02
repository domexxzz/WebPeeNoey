import { redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { resolveResetToken } from "@/lib/auth/reset-link";

/**
 * ทางเข้าสั้นของลิงก์ตั้งรหัสผ่าน (`/r/<token>`) — มีไว้ให้ลิงก์สั้นพอที่แอปแชตไม่ตัดขาด
 * หน้านี้แค่แปลงโทเคนเป็นอีเมลแล้วส่งต่อไปหน้าตั้งรหัสผ่านเดิม ไม่ได้ตั้งรหัสเอง
 * โทเคนยังไม่ถูกใช้ตรงนี้ — ใช้จริงตอนกดยืนยันรหัสใหม่เท่านั้น
 */
export const dynamic = "force-dynamic";

export default async function ShortResetLinkPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const resolved = await resolveResetToken(prisma, token);

  if (!resolved.ok) {
    // ไม่บอกว่าโทเคนผิดหรือหมดอายุแบบเจาะจงบน URL — พาไปขอลิงก์ใหม่พร้อมเหตุผลกว้าง ๆ
    redirect(`/auth/forgot-password?reason=${resolved.reason === "EXPIRED" ? "expired" : "invalid"}`);
  }

  redirect(`/auth/reset-password?token=${encodeURIComponent(resolved.token)}&email=${encodeURIComponent(resolved.email)}`);
}
