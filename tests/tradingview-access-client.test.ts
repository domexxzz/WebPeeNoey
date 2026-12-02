import { describe, expect, it, vi } from "vitest";
import { grantAccess, isBotEnabled, listAccess, readTradingViewConfig, revokeAccess } from "@/lib/tradingview/access-client";

const CONFIG = { sessionId: "test-session", sessionSign: "test-sign", pineId: "PUB;abc123" };

function fetchReturning(body: string, init: { status?: number; } = {}): typeof fetch {
  return vi.fn(async () => new Response(body, { status: init.status ?? 200 })) as unknown as typeof fetch;
}

describe("reading the TradingView bot settings", () => {
  it("counts as not configured until both the cookie and the script id are set", () => {
    expect(readTradingViewConfig({})).toBeNull();
    expect(readTradingViewConfig({ TRADINGVIEW_SESSION_ID: "x" })).toBeNull();
    expect(readTradingViewConfig({ TRADINGVIEW_PINE_ID: "PUB;a" })).toBeNull();
    expect(readTradingViewConfig({ TRADINGVIEW_SESSION_ID: " x ", TRADINGVIEW_PINE_ID: " PUB;a " })).toEqual({
      sessionId: "x",
      pineId: "PUB;a",
      sessionSign: undefined,
    });
  });

  /** ค่าเริ่มต้นต้องเป็นปิด ไม่งั้นแค่ตั้งคุกกี้ก็ยิงของจริงทันทีโดยยังไม่ได้ตรวจอะไรเลย */
  it("keeps the bot switched off unless it is turned on on purpose", () => {
    expect(isBotEnabled({})).toBe(false);
    expect(isBotEnabled({ TRADINGVIEW_BOT_ENABLED: "1" })).toBe(false);
    expect(isBotEnabled({ TRADINGVIEW_BOT_ENABLED: "TRUE" })).toBe(true);
  });
});

describe("granting access", () => {
  it("sends the cookie and the script id, and reports a fresh grant", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ status: "ok" }))) as unknown as typeof fetch;
    const result = await grantAccess({ username: "trader01", expiresAt: new Date("2027-01-01T00:00:00.000Z") }, CONFIG, fetchImpl);

    expect(result).toEqual({ ok: true, added: true });
    const [, init] = (fetchImpl as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0];
    expect((init.headers as Record<string, string>).cookie).toBe("sessionid=test-session; sessionid_sign=test-sign");
    expect(String(init.body)).toContain("pine_id=PUB%3Babc123");
    expect(String(init.body)).toContain("username_recip=trader01");
    expect(String(init.body)).toContain("expiration=2027-01-01T00%3A00%3A00.000Z");
  });

  /**
   * 2 ธ.ค. 2569 (ยิงของจริงแล้วเห็นกับตา): /pine_perm/add/ ตอบ ok แต่ **ไม่ขยับวันหมดอายุ**
   * ของคนที่มีสิทธิ์อยู่แล้ว — คนต่ออายุจึงถูกตัดสิทธิ์ตามวันของรอบเก่า ทั้งที่ระบบบอกว่าเปิดให้แล้ว
   */
  it("moves the expiry date when the account already has access, instead of silently leaving the old one", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: "exists" })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: "ok" }))) as unknown as typeof fetch;

    const result = await grantAccess({ username: "trader01", expiresAt: new Date("2027-02-01T00:00:00.000Z") }, CONFIG, fetchImpl);

    expect(result).toEqual({ ok: true, added: false });
    const calls = (fetchImpl as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1][0]).toContain("/pine_perm/modify_user_expiration/");
    expect(String(calls[1][1].body)).toContain("username_recip=trader01");
    expect(String(calls[1][1].body)).toContain("expiration=2027-02-01T00%3A00%3A00.000Z");
  });

  it("does not report success when the expiry could not be moved", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: "exists" })))
      .mockResolvedValueOnce(new Response("<!doctype html><html>login</html>")) as unknown as typeof fetch;

    const result = await grantAccess({ username: "trader01", expiresAt: new Date() }, CONFIG, fetchImpl);

    expect(result).toMatchObject({ ok: false, failure: "SESSION_EXPIRED" });
  });

  it("does not touch the expiry endpoint for a brand new account", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ status: "ok" }))) as unknown as typeof fetch;
    await grantAccess({ username: "trader01", expiresAt: new Date() }, CONFIG, fetchImpl);
    expect((fetchImpl as unknown as { mock: { calls: unknown[] } }).mock.calls).toHaveLength(1);
  });

  /** คุกกี้หมดอายุคือเรื่องที่จะเกิดแน่ ๆ ต้องแยกออกจากข้อผิดพลาดอื่นเพื่อบอกเจ้าของให้ถูก */
  it("says the session expired when TradingView answers with a web page or a redirect", async () => {
    const html = await grantAccess({ username: "trader01", expiresAt: new Date() }, CONFIG, fetchReturning("<!doctype html><html>login</html>"));
    expect(html).toMatchObject({ ok: false, failure: "SESSION_EXPIRED" });

    const redirect = await grantAccess({ username: "trader01", expiresAt: new Date() }, CONFIG, fetchReturning("", { status: 302 }));
    expect(redirect).toMatchObject({ ok: false, failure: "SESSION_EXPIRED" });
  });

  /** ถ้า TradingView เปลี่ยนรูปแบบ ต้องรู้ทันที ห้ามเดาว่าสำเร็จ */
  it("refuses to call an unknown answer a success", async () => {
    const unknownStatus = await grantAccess({ username: "trader01", expiresAt: new Date() }, CONFIG, fetchReturning(JSON.stringify({ status: "???" })));
    expect(unknownStatus).toMatchObject({ ok: false, failure: "UNEXPECTED_RESPONSE" });

    const notJson = await grantAccess({ username: "trader01", expiresAt: new Date() }, CONFIG, fetchReturning("ok"));
    expect(notJson).toMatchObject({ ok: false, failure: "UNEXPECTED_RESPONSE" });
  });

  it("reports a network failure instead of throwing", async () => {
    const failing = vi.fn(async () => {
      throw new Error("getaddrinfo ENOTFOUND");
    }) as unknown as typeof fetch;
    expect(await grantAccess({ username: "trader01", expiresAt: new Date() }, CONFIG, failing)).toMatchObject({
      ok: false,
      failure: "NETWORK_ERROR",
    });
  });

  /** ข้อความที่แอดมินเห็นต้องไม่มีคุกกี้ติดไปด้วย */
  it("never puts the cookie into an error message", async () => {
    const result = await grantAccess({ username: "trader01", expiresAt: new Date() }, CONFIG, fetchReturning("<html></html>"));
    expect(JSON.stringify(result)).not.toContain("test-session");
    expect(JSON.stringify(result)).not.toContain("test-sign");
  });
});

describe("revoking and listing", () => {
  it("revokes by username and reads the list for one member", async () => {
    expect(await revokeAccess({ username: "trader01" }, CONFIG, fetchReturning(JSON.stringify({ status: "ok" })))).toEqual({ ok: true });

    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ results: [] }))) as unknown as typeof fetch;
    const list = await listAccess({ username: "trader01" }, CONFIG, fetchImpl);
    expect(list).toMatchObject({ ok: true });
    expect(String((fetchImpl as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0][1].body)).toContain("username=trader01");
  });
});
