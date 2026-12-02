import { describe, expect, it, vi } from "vitest";
import { autoGrantTradingView, describeGrantOutcome } from "@/lib/tradingview/grant-service";

const ENV_ON = {
  TRADINGVIEW_BOT_ENABLED: "true",
  TRADINGVIEW_SESSION_ID: "cookie",
  TRADINGVIEW_PINE_ID: "PUB;abc",
};

const PERIOD_END = new Date("2027-03-01T00:00:00.000Z");

/** prisma ปลอมเท่าที่ service ใช้จริง — ไม่ต้องมีฐานข้อมูลก็ทดสอบพฤติกรรมได้ */
function fakeDb(options: { username?: string | null; subscription?: { id: string; currentPeriodEnd: Date; tradingViewGranted: boolean } | null } = {}) {
  const updated: unknown[] = [];
  const audits: { action: string; details: unknown }[] = [];
  const db = {
    user: { findUnique: vi.fn(async () => ({ tradingViewUsername: "username" in options ? options.username : "trader01" })) },
    subscription: {
      findFirst: vi.fn(async () =>
        options.subscription === undefined ? { id: "sub_1", currentPeriodEnd: PERIOD_END, tradingViewGranted: false } : options.subscription,
      ),
      update: vi.fn(async (args: unknown) => {
        updated.push(args);
        return {};
      }),
    },
    auditLog: {
      create: vi.fn(async ({ data }: { data: { action: string; details: unknown } }) => {
        audits.push({ action: data.action, details: data.details });
        return {};
      }),
    },
  };
  return { db, updated, audits };
}

describe("granting TradingView access after an approval", () => {
  it("does nothing at all while the switch is off", async () => {
    const { db } = fakeDb();
    const grant = vi.fn();
    const outcome = await autoGrantTradingView(db as never, { userId: "u1", actorId: "a1" }, { env: {}, grant: grant as never });

    expect(outcome).toEqual({ status: "skipped", reason: "BOT_DISABLED" });
    expect(grant).not.toHaveBeenCalled();
  });

  it("grants with the subscription end date as the expiry, marks it, and writes an audit log", async () => {
    const { db, updated, audits } = fakeDb();
    const grant = vi.fn(async () => ({ ok: true as const, added: true }));
    const outcome = await autoGrantTradingView(db as never, { userId: "u1", actorId: "a1" }, { env: ENV_ON, grant: grant as never, notify: vi.fn() as never });

    expect(outcome).toEqual({ status: "granted", username: "trader01", alreadyHadAccess: false });
    expect(grant).toHaveBeenCalledWith({ username: "trader01", expiresAt: PERIOD_END }, expect.objectContaining({ pineId: "PUB;abc" }));
    expect(updated).toEqual([{ where: { id: "sub_1" }, data: { tradingViewGranted: true } }]);
    expect(audits[0].action).toBe("TRADINGVIEW_AUTO_GRANT");
  });

  /** คนที่มีสิทธิ์อยู่แล้วไม่ใช่ความผิดพลาด — ต่ออายุแล้วกดอนุมัติซ้ำต้องไม่พัง */
  it("treats an account that already has access as done", async () => {
    const { db } = fakeDb();
    const grant = vi.fn(async () => ({ ok: true as const, added: false }));
    const outcome = await autoGrantTradingView(db as never, { userId: "u1", actorId: "a1" }, { env: ENV_ON, grant: grant as never, notify: vi.fn() as never });
    expect(outcome).toEqual({ status: "granted", username: "trader01", alreadyHadAccess: true });
  });

  it("skips without calling TradingView when the member never gave a username", async () => {
    const { db } = fakeDb({ username: null });
    const grant = vi.fn();
    const outcome = await autoGrantTradingView(db as never, { userId: "u1", actorId: "a1" }, { env: ENV_ON, grant: grant as never });
    expect(outcome).toEqual({ status: "skipped", reason: "NO_USERNAME" });
    expect(grant).not.toHaveBeenCalled();
  });

  it("does not fire again for a period already marked as granted", async () => {
    const { db } = fakeDb({ subscription: { id: "sub_1", currentPeriodEnd: PERIOD_END, tradingViewGranted: true } });
    const grant = vi.fn();
    const outcome = await autoGrantTradingView(db as never, { userId: "u1", actorId: "a1" }, { env: ENV_ON, grant: grant as never });
    expect(outcome).toEqual({ status: "skipped", reason: "ALREADY_MARKED" });
    expect(grant).not.toHaveBeenCalled();
  });

  /** ข้อสำคัญที่สุด: ล้มเหลวแล้วต้องดังเข้า Telegram และห้ามติ๊กว่าเปิดสิทธิ์แล้ว */
  it("alerts the admin group and leaves the flag off when TradingView refuses", async () => {
    const { db, updated, audits } = fakeDb();
    const grant = vi.fn(async () => ({ ok: false as const, failure: "SESSION_EXPIRED" as const, detail: "คุกกี้หมดอายุ" }));
    const notify = vi.fn(async () => true);
    const outcome = await autoGrantTradingView(db as never, { userId: "u1", actorId: "a1" }, { env: ENV_ON, grant: grant as never, notify: notify as never });

    expect(outcome.status).toBe("failed");
    expect(notify).toHaveBeenCalledOnce();
    expect(String((notify.mock.calls as unknown as string[][])[0][0])).toContain("trader01");
    expect(updated).toEqual([]);
    expect(audits[0].action).toBe("TRADINGVIEW_AUTO_GRANT_FAILED");
  });

  it("writes an admin-readable note for each outcome", () => {
    expect(describeGrantOutcome({ status: "granted", username: "trader01", alreadyHadAccess: false })).toContain("trader01");
    expect(describeGrantOutcome({ status: "failed", detail: "x" })).toContain("ไม่สำเร็จ");
    expect(describeGrantOutcome({ status: "skipped", reason: "NO_USERNAME" })).toContain("ยังไม่ได้กรอก");
    // บอทปิด/ไม่ได้ตั้งค่า ต้องบอกแอดมิน ไม่ใช่เงียบ — เคสจริง 2 ธ.ค. 2569 อนุมัติผ่านแต่ไม่มีร่องรอยว่าบอทไม่ทำงาน
    expect(describeGrantOutcome({ status: "skipped", reason: "BOT_DISABLED" })).toContain("ปิดอยู่");
    expect(describeGrantOutcome({ status: "skipped", reason: "NOT_CONFIGURED" })).toContain("ยังไม่ได้ตั้งค่า");
    expect(describeGrantOutcome({ status: "skipped", reason: "NO_SUBSCRIPTION" })).toContain("ไม่พบช่วงสิทธิ์");
    expect(describeGrantOutcome({ status: "skipped", reason: "ALREADY_MARKED" })).toContain("ไม่ยิงซ้ำ");
  });
});
