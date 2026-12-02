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
export type SkipReason = "BOT_DISABLED" | "NOT_CONFIGURED" | "NO_USERNAME" | "NO_SUBSCRIPTION" | "ALREADY_MARKED";

export type GrantOutcome =
  /** เปิดสิทธิ์ให้แล้ว (หรือมีอยู่แล้ว) และติ๊กในฐานข้อมูลเรียบร้อย */
  | { status: "granted"; username: string; alreadyHadAccess: boolean }
  /** ไม่ได้ทำอะไร พร้อมเหตุผลที่แอดมินอ่านรู้เรื่อง */
  | { status: "skipped"; reason: SkipReason }
  /** พยายามแล้วไม่สำเร็จ — แจ้ง Telegram ไปแล้ว */
  | { status: "failed"; detail: string };

/**
 * เหตุผลที่บอทไม่ได้ทำอะไร แปลเป็นข้อความที่แอดมินอ่านรู้เรื่อง
 * ทุกเหตุผลต้องมีข้อความ — เงียบแล้วแอดมินแยกไม่ออกว่า "บอทปิด" กับ "บอททำงานแล้วไม่มีอะไรต้องทำ"
 * (เคสจริง 2 ธ.ค. 2569: อนุมัติผ่าน แต่บอทถูกข้ามเพราะเซิร์ฟเวอร์ไม่มีค่าตั้งค่า และไม่มีร่องรอยที่ไหนเลย)
 */
const SKIP_MESSAGES: Record<SkipReason, string> = {
  BOT_DISABLED: "บอทเปิดสิทธิ์ TradingView ปิดอยู่ (TRADINGVIEW_BOT_ENABLED) — ต้องเพิ่มชื่อเอง",
  NOT_CONFIGURED: "เซิร์ฟเวอร์ยังไม่ได้ตั้งค่าคุกกี้/pine id ของ TradingView — ต้องเพิ่มชื่อเอง",
  NO_USERNAME: "สมาชิกยังไม่ได้กรอก TradingView Username จึงเปิดสิทธิ์ให้ไม่ได้",
  NO_SUBSCRIPTION: "ไม่พบช่วงสิทธิ์ที่ยังไม่หมดอายุของสมาชิก จึงเปิดสิทธิ์ให้ไม่ได้",
  ALREADY_MARKED: "ระบบติ๊กไว้แล้วว่าเปิดสิทธิ์ TradingView ให้ช่วงนี้แล้ว บอทจึงไม่ยิงซ้ำ",
};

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
      return ` — ${SKIP_MESSAGES[outcome.reason]}`;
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

export interface BulkGrantSummary {
  granted: number;
  failed: number;
  /** บอทปิด/ไม่ได้ตั้งค่า/ไม่มีชื่อผู้ใช้ — ไม่ใช่ความผิดพลาด */
  skipped: number;
  /** หมดงบเวลาของรอบนี้ก่อนจะถึงคิว — ต้องเปิดสิทธิ์เองหรือรอรอบถัดไป */
  notAttempted: number;
  /** นับเหตุผลที่ข้าม เพื่อบอกแอดมินได้ว่าบอทปิดอยู่หรือยังไม่ได้ตั้งค่า ไม่ใช่แค่จำนวน */
  skippedReasons: Partial<Record<SkipReason, number>>;
}

/** หน่วงระหว่างคน กันยิง TradingView ถี่เกินจนโดนจำกัดอัตรา */
const BULK_DELAY_MS = 400;
/** งบเวลาต่อการนำเข้าหนึ่งครั้ง — ต้องจบก่อน action หมดเวลา ที่เหลือรายงานว่ายังไม่ได้ทำ */
const BULK_BUDGET_MS = 45_000;

/**
 * เปิดสิทธิ์ให้หลายคนหลังอนุมัติจากรายงานโบรกเกอร์
 * ทำทีละคนตามลำดับ มีหน่วงและงบเวลา — คนที่ไม่ทันในรอบนี้ต้องถูกรายงาน ไม่ใช่เงียบหาย
 */
export async function autoGrantManyTradingView(
  db: PrismaClient,
  members: { userId: string; orderNumber: string }[],
  input: { actorId: string },
  deps: {
    grantOne?: typeof autoGrantTradingView;
    delayMs?: number;
    budgetMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<BulkGrantSummary> {
  const grantOne = deps.grantOne ?? autoGrantTradingView;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const delayMs = deps.delayMs ?? BULK_DELAY_MS;
  const deadline = now() + (deps.budgetMs ?? BULK_BUDGET_MS);

  const summary: BulkGrantSummary = { granted: 0, failed: 0, skipped: 0, notAttempted: 0, skippedReasons: {} };
  for (const [index, member] of members.entries()) {
    if (now() >= deadline) {
      summary.notAttempted = members.length - index;
      break;
    }
    try {
      const outcome = await grantOne(db, { userId: member.userId, actorId: input.actorId });
      if (outcome.status === "granted") summary.granted++;
      else if (outcome.status === "failed") summary.failed++;
      else {
        summary.skipped++;
        summary.skippedReasons[outcome.reason] = (summary.skippedReasons[outcome.reason] ?? 0) + 1;
      }
    } catch (error) {
      // เปิดสิทธิ์คนเดียวพัง ต้องไม่ทำให้คนที่เหลือไม่ถูกเปิด
      summary.failed++;
      console.error("[tradingview] เปิดสิทธิ์จากรายงานไม่สำเร็จ", { orderNumber: member.orderNumber, error });
    }
    if (index < members.length - 1) await sleep(delayMs);
  }
  return summary;
}

/** ข้อความสรุปต่อท้ายผลการนำเข้า — ว่างไว้เมื่อไม่มีอะไรต้องบอก */
export function describeBulkGrant(summary: BulkGrantSummary): string {
  const parts: string[] = [];
  if (summary.granted > 0) parts.push(`เปิดสิทธิ์ TradingView อัตโนมัติ ${summary.granted} ราย`);
  if (summary.failed > 0) parts.push(`⚠️ เปิดไม่สำเร็จ ${summary.failed} ราย — ต้องเพิ่มชื่อเอง`);
  if (summary.notAttempted > 0) parts.push(`⚠️ ยังไม่ได้เปิดอีก ${summary.notAttempted} ราย (หมดเวลาในรอบนี้)`);
  // บอทปิด/ไม่ได้ตั้งค่า = ไม่มีใครได้สิทธิ์เลย ต้องขึ้นให้เห็น ไม่ใช่เงียบ
  const blocked = (summary.skippedReasons.BOT_DISABLED ?? 0) + (summary.skippedReasons.NOT_CONFIGURED ?? 0);
  if (blocked > 0) parts.push(`⚠️ บอท TradingView ไม่ทำงาน (ปิดสวิตช์หรือยังไม่ได้ตั้งค่าบนเซิร์ฟเวอร์) — ต้องเพิ่มชื่อเอง ${blocked} ราย`);
  const noUsername = summary.skippedReasons.NO_USERNAME ?? 0;
  if (noUsername > 0) parts.push(`${noUsername} รายยังไม่ได้กรอก TradingView Username`);
  return parts.length > 0 ? ` — ${parts.join(", ")}` : "";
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
