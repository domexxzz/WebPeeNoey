import { describe, expect, it, vi } from "vitest";
import { autoGrantManyTradingView, describeBulkGrant } from "@/lib/tradingview/grant-service";

const db = {} as never;
const members = (count: number) => Array.from({ length: count }, (_, i) => ({ userId: `u${i}`, orderNumber: `IB-${i}` }));
const fast = { delayMs: 0, sleep: async () => {} };

describe("granting TradingView access for a whole report import", () => {
  it("asks for each approved member in turn, with the admin as the actor", async () => {
    const grantOne = vi.fn(async () => ({ status: "granted" as const, username: "trader", alreadyHadAccess: false }));

    const summary = await autoGrantManyTradingView(db, members(3), { actorId: "admin-1" }, { ...fast, grantOne: grantOne as never });

    expect(summary).toEqual({ granted: 3, failed: 0, skipped: 0, notAttempted: 0, skippedReasons: {} });
    expect(grantOne).toHaveBeenCalledTimes(3);
    expect(grantOne).toHaveBeenNthCalledWith(1, db, { userId: "u0", actorId: "admin-1" });
  });

  it("counts a bot that is switched off as skipped, not as a failure", async () => {
    const grantOne = vi.fn(async () => ({ status: "skipped" as const, reason: "BOT_DISABLED" as const }));
    expect(await autoGrantManyTradingView(db, members(2), { actorId: "a" }, { ...fast, grantOne: grantOne as never })).toMatchObject({
      granted: 0,
      skipped: 2,
      // เก็บเหตุผลไว้ด้วย ไม่ใช่แค่จำนวน — ผู้เรียกต้องบอกแอดมินได้ว่าบอทปิดอยู่
      skippedReasons: { BOT_DISABLED: 2 },
    });
  });

  it("keeps going when one member fails or throws", async () => {
    const grantOne = vi
      .fn()
      .mockResolvedValueOnce({ status: "failed", detail: "BLOCKED" })
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce({ status: "granted", username: "t", alreadyHadAccess: false });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const summary = await autoGrantManyTradingView(db, members(3), { actorId: "a" }, { ...fast, grantOne: grantOne as never });

    expect(summary).toMatchObject({ granted: 1, failed: 2 });
    expect(grantOne).toHaveBeenCalledTimes(3);
  });

  // คนที่ไม่ทันในรอบนี้ต้องถูกรายงาน ไม่ใช่เงียบหาย — แอดมินจะได้รู้ว่าต้องเปิดเอง
  it("stops at the time budget and reports who was never attempted", async () => {
    let clock = 0;
    const grantOne = vi.fn(async () => {
      clock += 400;
      return { status: "granted" as const, username: "t", alreadyHadAccess: false };
    });

    const summary = await autoGrantManyTradingView(db, members(10), { actorId: "a" }, { ...fast, grantOne: grantOne as never, now: () => clock, budgetMs: 1000 });

    expect(summary.granted).toBe(3);
    expect(summary.notAttempted).toBe(7);
    expect(grantOne).toHaveBeenCalledTimes(3);
  });

  it("paces between members but not after the last one", async () => {
    const sleep = vi.fn(async () => {});
    const grantOne = vi.fn(async () => ({ status: "granted" as const, username: "t", alreadyHadAccess: false }));

    await autoGrantManyTradingView(db, members(3), { actorId: "a" }, { grantOne: grantOne as never, sleep, delayMs: 400 });

    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(400);
  });

  it("does nothing at all when nothing was approved", async () => {
    const grantOne = vi.fn();
    expect(await autoGrantManyTradingView(db, [], { actorId: "a" }, { ...fast, grantOne: grantOne as never })).toEqual({ granted: 0, failed: 0, skipped: 0, notAttempted: 0, skippedReasons: {} });
    expect(grantOne).not.toHaveBeenCalled();
  });
});

describe("describeBulkGrant", () => {
  it("stays silent when the bot did nothing worth saying", () => {
    expect(describeBulkGrant({ granted: 0, failed: 0, skipped: 3, notAttempted: 0, skippedReasons: { ALREADY_MARKED: 3 } })).toBe("");
  });

  it("says the bot is switched off or unconfigured instead of staying silent", () => {
    const off = describeBulkGrant({ granted: 0, failed: 0, skipped: 2, notAttempted: 0, skippedReasons: { BOT_DISABLED: 2 } });
    expect(off).toContain("บอท TradingView ไม่ทำงาน");
    expect(off).toContain("2 ราย");
    expect(describeBulkGrant({ granted: 0, failed: 0, skipped: 1, notAttempted: 0, skippedReasons: { NOT_CONFIGURED: 1 } })).toContain("บอท TradingView ไม่ทำงาน");
  });

  it("names how many members still have no TradingView username", () => {
    expect(describeBulkGrant({ granted: 1, failed: 0, skipped: 2, notAttempted: 0, skippedReasons: { NO_USERNAME: 2 } })).toContain("2 รายยังไม่ได้กรอก");
  });

  it("tells the admin what was opened and what still needs a hand", () => {
    const text = describeBulkGrant({ granted: 2, failed: 1, skipped: 0, notAttempted: 4, skippedReasons: {} });
    expect(text).toContain("2 ราย");
    expect(text).toContain("เปิดไม่สำเร็จ 1 ราย");
    expect(text).toContain("ยังไม่ได้เปิดอีก 4 ราย");
  });
});
