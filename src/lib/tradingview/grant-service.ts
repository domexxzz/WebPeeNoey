import type { PrismaClient } from "@prisma/client";
import { grantAccess, isBotEnabled, readTradingViewConfig } from "./access-client";
import { sendAdminTelegram } from "../notify/telegram";

/**
 * เปิดสิทธิ์อินดิเคเตอร์ใน TradingView ให้สมาชิกโดยอัตโนมัติ
 *
 * หลักที่ห้ามทิ้ง (docs/TRADINGVIEW-BOT.md):
 * - **ห้ามล้มเงียบ** ล้มเหลวเมื่อไรต้องเข้า Telegram กลุ่มแอดมินพร้อมบอกว่าใครและเพราะอะไร
 * - **ห้ามเดาว่าสำเร็จ** ถ้าอ่านคำตอบของ TradingView ไม่ออก ถือว่าไม่สำเร็จ
 * - **เปิดซ้ำต้องไม่พัง** คนที่มีสิทธิ์อยู่แล้วถือว่าสำเร็จ และถ้าเคยติ๊กว่าเปิดแล้วจะไม่ยิงซ้ำ
 * - **ปิดสวิตช์แล้วต้องกลับไปทำมือได้ทันที** ไม่มีการบล็อกขั้นตอนเดิม
 */
export type GrantOutcome =
  /** เปิดสิทธิ์ให้แล้ว (หรือมีอยู่แล้ว) และติ๊กในฐานข้อมูลเรียบร้อย */
  | { status: "granted"; username: string; alreadyHadAccess: boolean }
  /** ไม่ได้ทำอะไร พร้อมเหตุผลที่แอดมินอ่านรู้เรื่อง */
  | { status: "skipped"; reason: "BOT_DISABLED" | "NOT_CONFIGURED" | "NO_USERNAME" | "NO_SUBSCRIPTION" | "ALREADY_MARKED" }
  /** พยายามแล้วไม่สำเร็จ — แจ้ง Telegram ไปแล้ว */
  | { status: "failed"; detail: string };

/** ข้อความสั้น ๆ ต่อท้ายผลการอนุมัติให้แอดมินเห็นในหน้าเว็บ */
export function describeGrantOutcome(outcome: GrantOutcome): string {
  switch (outcome.status) {
    case "granted":
      return outcome.alreadyHadAccess
        ? ` — ${outcome.username} มีสิทธิ์ใน TradingView อยู่แล้ว`
        : ` — เปิดสิทธิ์ TradingView ให้ ${outcome.username} อัตโนมัติแล้ว`;
    case "failed":
      return ` ⚠️ เปิดสิทธิ์ TradingView อัตโนมัติไม่สำเร็จ (${outcome.detail}) — ต้องเพิ่มชื่อเอง`;
    case "skipped":
      return outcome.reason === "NO_USERNAME" ? " — สมาชิกยังไม่ได้กรอก TradingView Username จึงเปิดสิทธิ์ให้ไม่ได้" : "";
  }
}

interface GrantDeps {
  /** ฉีดเข้ามาได้เพื่อทดสอบ ไม่ต้องยิง TradingView จริง */
  grant?: typeof grantAccess;
  notify?: typeof sendAdminTelegram;
  env?: Record<string, string | undefined>;
}

/**
 * เรียกหลังอนุมัติคำสั่งซื้อ (นอก transaction) — ทำงานเท่าที่ทำได้ และไม่โยน error ออกไป
 * เพราะการอนุมัติสำเร็จไปแล้ว ห้ามให้ขั้นตอนเสริมนี้ทำให้ผลการอนุมัติพัง
 */
export async function autoGrantTradingView(
  db: PrismaClient,
  input: { userId: string; actorId: string },
  deps: GrantDeps = {},
): Promise<GrantOutcome> {
  const env = deps.env ?? process.env;
  const grant = deps.grant ?? grantAccess;
  const notify = deps.notify ?? sendAdminTelegram;

  if (!isBotEnabled(env)) return { status: "skipped", reason: "BOT_DISABLED" };
  const config = readTradingViewConfig(env);
  if (!config) return { status: "skipped", reason: "NOT_CONFIGURED" };

  const user = await db.user.findUnique({
    where: { id: input.userId },
    select: { tradingViewUsername: true },
  });
  const username = user?.tradingViewUsername?.trim();
  if (!username) return { status: "skipped", reason: "NO_USERNAME" };

  // ช่วงสิทธิ์ที่ยังไม่หมดอายุและยังไม่ถูกเพิกถอน — ใช้วันสิ้นสุดเป็นวันหมดอายุใน TradingView
  const subscription = await db.subscription.findFirst({
    where: { userId: input.userId, revokedAt: null, currentPeriodEnd: { gt: new Date() } },
    orderBy: { currentPeriodEnd: "desc" },
    select: { id: true, currentPeriodEnd: true, tradingViewGranted: true },
  });
  if (!subscription) return { status: "skipped", reason: "NO_SUBSCRIPTION" };
  if (subscription.tradingViewGranted) return { status: "skipped", reason: "ALREADY_MARKED" };

  const result = await grant({ username, expiresAt: subscription.currentPeriodEnd }, config);

  if (!result.ok) {
    const detail = `${result.failure}: ${result.detail}`;
    await notify(
      `🚨 เปิดสิทธิ์ TradingView อัตโนมัติไม่สำเร็จ\nสมาชิก: ${username}\nสาเหตุ: ${detail}\nต้องเพิ่มชื่อในหน้าจัดการสิทธิ์ด้วยมือ`,
    ).catch(() => undefined);
    await writeAudit(db, input, { ok: false, username, detail }).catch(() => undefined);
    return { status: "failed", detail };
  }

  await db.subscription.update({ where: { id: subscription.id }, data: { tradingViewGranted: true } });
  await writeAudit(db, input, { ok: true, username, detail: result.added ? "เพิ่มใหม่" : "มีสิทธิ์อยู่แล้ว" }).catch(() => undefined);
  return { status: "granted", username, alreadyHadAccess: !result.added };
}

/** บันทึกไว้เสมอว่าใครถูกเปิดสิทธิ์เมื่อไรและผลเป็นอย่างไร (CLAUDE.md ข้อ 6) */
async function writeAudit(
  db: PrismaClient,
  input: { userId: string; actorId: string },
  outcome: { ok: boolean; username: string; detail: string },
): Promise<void> {
  await db.auditLog.create({
    data: {
      actorId: input.actorId,
      action: outcome.ok ? "TRADINGVIEW_AUTO_GRANT" : "TRADINGVIEW_AUTO_GRANT_FAILED",
      targetType: "User",
      targetId: input.userId,
      details: { tradingViewUsername: outcome.username, detail: outcome.detail },
    },
  });
}
