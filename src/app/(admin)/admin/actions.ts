"use server";

import { revalidatePath, revalidateTag } from "next/cache";
import { prisma } from "@/lib/prisma";
import { siteConfig } from "@/config/site";
import { sendReceiptEmail, sendSlipRejectedEmail } from "@/lib/email";
import { sendAdminTelegram } from "@/lib/notify/telegram";
import { formatDate } from "@/lib/format";
import { approveOrder, refundOrder, rejectOrder } from "@/lib/admin/order-review";
import { revokeMemberAccess, setMemberRole, setProvisioning, PROVISIONING_CHANNELS, type ProvisioningChannel } from "@/lib/admin/members";
import { updatePaymentSettings } from "@/lib/admin/settings";
import { BROKER_IB_OFFER_TAG } from "@/lib/broker-ib/public-offer";
import { checked, done, fail, field, runAdminAction, type AdminActionState } from "@/lib/admin/run-admin-action";
import { autoGrantTradingView, describeGrantOutcome } from "@/lib/tradingview/grant-service";
import { createAdminPasswordResetLink, RESET_LINK_TTL_MINUTES } from "@/lib/admin/password-reset-link";
import { setTemporaryPassword } from "@/lib/admin/temporary-password";

export type { AdminActionState };

function refreshOrder(orderId: string): void {
  revalidatePath("/admin");
  revalidatePath("/admin/orders");
  revalidatePath(`/admin/orders/${orderId}`);
}

export async function approveOrderAction(_previous: AdminActionState, formData: FormData): Promise<AdminActionState> {
  return runAdminAction("approveOrder", async (actor) => {
    const orderId = field(formData, "orderId");
    const order = { targetType: "Order", targetId: orderId } as const;
    if (!checked(formData, "confirmReceived")) return fail("CONFIRM_REQUIRED", order);
    const result = await approveOrder(prisma, { orderId, actor, referenceNo: field(formData, "referenceNo") });
    if (!result.ok) return fail(result.code, order);

    const sent = await sendReceiptEmail(result.email, result.orderNumber, result.planName, result.amount, result.periodEnd);
    if (!sent) console.error("[admin] ส่งอีเมลใบเสร็จไม่สำเร็จ", { orderNumber: result.orderNumber });
    if (result.promoOversold) {
      // ราคาโปรถูกล็อกให้ลูกค้าไปแล้ว (ยุติธรรมกับลูกค้า) แต่ต้องแจ้งให้แอดมินปิดโปรหรือปรับจำนวนที่นั่ง
      await sendAdminTelegram(`⚠️ ที่นั่งโปรโมชันเกินจำนวนที่ประกาศ
ออเดอร์: ${result.orderNumber}
แพ็กเกจ: ${result.planName}`);
    }
    // เปิดสิทธิ์ TradingView อัตโนมัติ (ถ้าเปิดสวิตช์ไว้) — ทำนอก transaction และห้ามทำให้ผลอนุมัติพัง
    const grantOutcome = result.userId // เทสต์เก่าจำลองผลลัพธ์ไว้โดยไม่มีฟิลด์นี้
      ? await autoGrantTradingView(prisma, { userId: result.userId, actorId: actor.id }).catch((error) => {
          console.error("[admin] เปิดสิทธิ์ TradingView อัตโนมัติล้มเหลวแบบไม่คาดคิด", { orderId, error });
          return { status: "failed", detail: "ข้อผิดพลาดที่ไม่คาดคิด" } as const;
        })
      : ({ status: "skipped", reason: "NO_SUBSCRIPTION" } as const);

    refreshOrder(orderId);
    const notes = [
      describeGrantOutcome(grantOutcome),
      sent ? "" : " (ส่งอีเมลใบเสร็จไม่สำเร็จ — แจ้งลูกค้าเอง)",
      result.promoOversold ? " ⚠️ ที่นั่งโปรโมชันเกินจำนวนที่ประกาศแล้ว — ควรปิดโปรของแพ็กเกจนี้" : "",
    ].join("");
    return done(`อนุมัติ ${result.orderNumber} แล้ว — สิทธิ์ถึง ${formatDate(result.periodEnd)}${notes}`);
  });
}

export async function rejectOrderAction(_previous: AdminActionState, formData: FormData): Promise<AdminActionState> {
  return runAdminAction("rejectOrder", async (actor) => {
    const orderId = field(formData, "orderId");
    const reason = [field(formData, "reasonPreset"), field(formData, "reasonDetail")].filter(Boolean).join(" — ");
    const result = await rejectOrder(prisma, { orderId, actor, reason });
    if (!result.ok) return fail(result.code, { targetType: "Order", targetId: orderId });

    const sent = await sendSlipRejectedEmail(result.email, result.orderNumber, result.reason, `${siteConfig.url}/checkout/order/${orderId}`);
    if (!sent) console.error("[admin] ส่งอีเมลแจ้งสลิปไม่ผ่านไม่สำเร็จ", { orderNumber: result.orderNumber });
    refreshOrder(orderId);
    return done(`ปฏิเสธสลิปของ ${result.orderNumber} แล้ว — ลูกค้าแนบสลิปใหม่ได้${sent ? "" : " (ส่งอีเมลแจ้งลูกค้าไม่สำเร็จ — แจ้งลูกค้าเอง)"}`);
  });
}

export async function refundOrderAction(_previous: AdminActionState, formData: FormData): Promise<AdminActionState> {
  return runAdminAction("refundOrder", async (actor) => {
    const orderId = field(formData, "orderId");
    const order = { targetType: "Order", targetId: orderId } as const;
    if (!checked(formData, "confirmRefund")) return fail("CONFIRM_REQUIRED", order);
    const result = await refundOrder(prisma, {
      orderId,
      actor,
      amount: Number(field(formData, "amount")),
      reason: field(formData, "reason"),
      transferReference: field(formData, "transferReference"),
    });
    if (!result.ok) return fail(result.code, order);
    refreshOrder(orderId);
    return done(
      result.continuing
        ? `บันทึกคืนเงิน ${result.amount.toFixed(2)} บาท ของ ${result.orderNumber} แล้ว — สมาชิกยังมีช่วงสิทธิ์ที่จ่ายไว้ต่อ จึงยังไม่ต้องถอดสิทธิ์ในช่องทางต่าง ๆ`
        : `บันทึกคืนเงิน ${result.amount.toFixed(2)} บาท ของ ${result.orderNumber} และปิดสิทธิ์แล้ว — อย่าลืมถอดสิทธิ์ใน TradingView / Discord / Telegram`,
    );
  });
}

export async function updateSettingsAction(_previous: AdminActionState, formData: FormData): Promise<AdminActionState> {
  return runAdminAction("updateSettings", async (actor) => {
    const result = await updatePaymentSettings(prisma, {
      actor,
      paymentsEnabled: checked(formData, "paymentsEnabled"),
      maintenanceMode: checked(formData, "maintenanceMode"),
      promptpayNumber: field(formData, "promptpayNumber"),
      promptpayAccountName: field(formData, "promptpayAccountName"),
    });
    if (!result.ok) return fail(result.code);
    // การเปลี่ยนบัญชีรับเงินมีความเสี่ยงสูง — แจ้งกลุ่มแอดมินทุกครั้ง
    await sendAdminTelegram(
      `🔐 แก้ไขการตั้งค่ารับเงิน
รับเงิน: ${checked(formData, "paymentsEnabled") ? "เปิด" : "ปิด"}
PromptPay: ${field(formData, "promptpayNumber") || "-"}
โดยแอดมิน: ${actor.id}`,
    );
    revalidatePath("/admin/settings");
    revalidatePath("/admin");
    // โหมดปิดปรับปรุงปิดข้อเสนอสิทธิ์ผ่าน IB บนหน้าเว็บด้วย — รีเฟรชแคชทันที ไม่รอ 5 นาที
    revalidateTag(BROKER_IB_OFFER_TAG);
    revalidatePath("/");
    revalidatePath("/broker-ib");
    return done("บันทึกการตั้งค่าแล้ว");
  });
}

export async function revokeMemberAction(_previous: AdminActionState, formData: FormData): Promise<AdminActionState> {
  return runAdminAction("revokeMember", async (actor) => {
    const userId = field(formData, "userId");
    const member = { targetType: "User", targetId: userId } as const;
    if (!checked(formData, "confirmRevoke")) return fail("CONFIRM_REQUIRED", member);
    const result = await revokeMemberAccess(prisma, { userId, actor, reason: field(formData, "reason") });
    if (!result.ok) return fail(result.code, member);
    revalidatePath(`/admin/members/${userId}`);
    revalidatePath("/admin/members");
    return done(`ปิดสิทธิ์แล้ว ${result.revoked} ช่วง — อย่าลืมถอดสิทธิ์ใน TradingView / Discord / Telegram`);
  });
}

/**
 * ออกลิงก์ตั้งรหัสผ่านใหม่ให้แอดมินส่งต่อเอง — ใช้ตอนลูกค้าไม่ได้รับอีเมล (ตกถังขยะ/จำอีเมลไม่ได้)
 * ลิงก์ตั้งรหัสผ่านของบัญชีนั้นได้จริง จึงจำกัดเฉพาะแอดมิน อายุสั้น และถูกบันทึกใน Audit Log
 */
export async function issuePasswordResetLinkAction(_previous: AdminActionState, formData: FormData): Promise<AdminActionState> {
  return runAdminAction("issuePasswordResetLink", async () => {
    const userId = field(formData, "userId");
    const member = { targetType: "User", targetId: userId } as const;
    if (!checked(formData, "confirmIssueLink")) return fail("CONFIRM_REQUIRED", member);
    const result = await createAdminPasswordResetLink(prisma, { userId });
    if (!result.ok) return fail("MEMBER_NOT_FOUND", member, result.code);
    return done(
      `ลิงก์สำหรับ ${result.email} (ใช้ได้ ${RESET_LINK_TTL_MINUTES} นาที ใช้ได้ครั้งเดียว) — ส่งให้ลูกค้าทางช่องทางที่คุยกันอยู่: ${result.url}`,
    );
  });
}

/**
 * ตั้งรหัสผ่านชั่วคราวให้สมาชิก — ใช้เมื่อลิงก์ตั้งรหัสผ่านใช้ไม่ได้ (แอปแชตตัดลิงก์ยาว)
 * แอดมินจะเห็นรหัสนี้ จึงต้องบอกลูกค้าให้เปลี่ยนทันทีหลังเข้าระบบได้
 */
export async function setTemporaryPasswordAction(_previous: AdminActionState, formData: FormData): Promise<AdminActionState> {
  return runAdminAction("setTemporaryPassword", async () => {
    const userId = field(formData, "userId");
    const member = { targetType: "User", targetId: userId } as const;
    if (!checked(formData, "confirmTempPassword")) return fail("CONFIRM_REQUIRED", member);
    const result = await setTemporaryPassword(prisma, { userId });
    if (!result.ok) return fail("MEMBER_NOT_FOUND", member, result.code);
    revalidatePath(`/admin/members/${userId}`);
    return done(
      `ตั้งรหัสผ่านชั่วคราวของ ${result.email} แล้ว: ${result.password} — บอกลูกค้าทางแชตที่คุยกันอยู่ และให้เปลี่ยนรหัสทันทีหลังเข้าได้ (ลิงก์ตั้งรหัสผ่านเดิมถูกยกเลิกทั้งหมดแล้ว)`,
    );
  });
}

export async function setProvisioningAction(_previous: AdminActionState, formData: FormData): Promise<AdminActionState> {
  return runAdminAction("setProvisioning", async (actor) => {
    const channel = field(formData, "channel");
    const subscriptionId = field(formData, "subscriptionId");
    const subscription = { targetType: "Subscription", targetId: subscriptionId } as const;
    if (!Object.prototype.hasOwnProperty.call(PROVISIONING_CHANNELS, channel)) return fail("UNEXPECTED", subscription);
    const result = await setProvisioning(prisma, {
      subscriptionId,
      channel: channel as ProvisioningChannel,
      granted: field(formData, "granted") === "true",
      actor,
    });
    if (!result.ok) return fail("UNEXPECTED", subscription);
    // คำนวณหน้าที่ต้องรีเฟรชจากข้อมูลฝั่ง server เอง ไม่รับ path จากฟอร์ม
    revalidatePath(`/admin/orders/${result.orderId}`);
    revalidatePath(`/admin/broker-claims/${result.orderId}`);
    revalidatePath(`/admin/members/${result.userId}`);
    return done("อัปเดตสถานะการเปิดสิทธิ์แล้ว");
  });
}

/**
 * เปลี่ยนสิทธิ์การใช้งานระบบของสมาชิก (USER ↔ ADMIN)
 * การเลื่อนเป็นแอดมินคือการให้สิทธิ์เข้าถึงข้อมูลลูกค้าและเงินทั้งหมด จึงแจ้งกลุ่มแอดมินทุกครั้งที่เปลี่ยน
 */
export async function setMemberRoleAction(_previous: AdminActionState, formData: FormData): Promise<AdminActionState> {
  return runAdminAction("setMemberRole", async (actor) => {
    const userId = field(formData, "userId");
    const target = { targetType: "User", targetId: userId } as const;
    const role = field(formData, "role");
    if (role !== "USER" && role !== "ADMIN") return fail("INVALID_ROLE", target, `ขอเปลี่ยนเป็น "${role}"`);
    const reason = field(formData, "reason");
    // บันทึกไว้ด้วยว่าขอเปลี่ยนเป็นอะไร ไม่งั้นแถวที่ถูกปฏิเสธจะบอกแค่ว่า "ไม่ผ่าน" แต่ไม่รู้ว่าพยายามทำอะไร
    const attempt = `ขอเปลี่ยนเป็น ${role} — เหตุผล: ${reason}`;
    if (!checked(formData, "confirmRoleChange")) return fail("CONFIRM_REQUIRED", target, attempt);

    const result = await setMemberRole(prisma, { userId, actor, role, reason });
    if (!result.ok) return fail(result.code, target, attempt);

    revalidatePath(`/admin/members/${userId}`);
    revalidatePath("/admin/members");

    // แจ้งหลังเปลี่ยนเสร็จแล้ว — การแจ้งเตือนล้มต้องไม่ทำให้แอดมินเข้าใจว่าการเปลี่ยนสิทธิ์ไม่สำเร็จ
    const notified = await sendAdminTelegram(
      `${result.after === "ADMIN" ? "🔑 เลื่อนเป็นแอดมิน" : "🔒 ลดจากแอดมินเป็นสมาชิก"}
สมาชิก: ${result.email} (${result.before} → ${result.after})
อีเมลยืนยันแล้ว: ${result.emailVerified ? "ใช่" : "ยังไม่ยืนยัน"}
เปลี่ยนโดย: ${result.actorEmail}
IP: ${actor.ipAddress ?? "ไม่ทราบ"}
เหตุผล: ${reason}`,
    ).catch((error) => {
      console.error("[admin] แจ้งเตือนการเปลี่ยนสิทธิ์ไม่สำเร็จ", { userId, error });
      return { ok: false } as const;
    });
    // การแจ้งเตือนคือหลักฐานว่าแอดมินคนอื่นจะรู้ทัน ถ้าส่งไม่ออกต้องบอกตรง ๆ ไม่ใช่เงียบ
    const alertNote = notified.ok ? "" : " ⚠️ แจ้งเตือนกลุ่มแอดมินไม่สำเร็จ — แจ้งทีมด้วยตัวเอง";
    const verifyNote = result.after === "ADMIN" && !result.emailVerified ? " ⚠️ อีเมลของบัญชีนี้ยังไม่ผ่านการยืนยัน" : "";
    return done(
      (result.after === "ADMIN"
        ? `${result.email} เป็นแอดมินแล้ว — ต้องออกจากระบบแล้วเข้าใหม่หนึ่งครั้ง เมนูหลังบ้านถึงจะขึ้น`
        : `${result.email} กลับเป็นสมาชิกทั่วไปแล้ว — สั่งงานหลังบ้านไม่ได้ทันที`) + verifyNote + alertNote,
    );
  });
}
