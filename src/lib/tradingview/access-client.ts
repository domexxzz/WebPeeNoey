/**
 * ตัวเรียก backend ของ TradingView สำหรับเปิด/ปิดสิทธิ์สคริปต์ Invite-only
 *
 * **คำเตือนที่ต้องอ่านก่อนแก้ไฟล์นี้**
 * - TradingView **ไม่มี API ทางการ** สำหรับงานนี้ (เอกสารของเขาบอกให้กดผ่านปุ่ม Manage access เท่านั้น)
 *   เส้นทาง /pine_perm/* ด้านล่างเป็น endpoint ภายในที่ไม่มีสัญญาว่าจะคงรูปแบบเดิม
 *   เขาเปลี่ยนเมื่อไรก็ได้โดยไม่ประกาศ ดังนั้นทุกจุดที่เรียกต้องถือว่าพังได้เสมอ และห้ามล้มเงียบ
 * - ชื่อฟิลด์ในคำขอยังไม่ได้ยืนยันกับของจริง ให้รันสคริปต์ `npm run tv:verify` ด้วยคุกกี้ของเจ้าของ
 *   แล้วดูผลก่อนเปิดใช้งานจริง (ดู docs/TRADINGVIEW-BOT.md)
 * - คุกกี้ sessionid เท่ากับกุญแจบัญชีเจ้าของ เก็บใน env เท่านั้น **ห้าม log ห้ามส่งต่อ ห้าม commit**
 *   ทุกข้อความ error ในไฟล์นี้จึงไม่มีการใส่ค่าคุกกี้ลงไป
 */

const BASE_URL = "https://www.tradingview.com";

/** เส้นทางภายในของ TradingView — รวมไว้ที่เดียว เวลาเขาเปลี่ยนจะได้แก้จุดเดียว */
export const PINE_PERM = {
  list: `${BASE_URL}/pine_perm/list_users/?limit=10&order_by=-created`,
  add: `${BASE_URL}/pine_perm/add/`,
  remove: `${BASE_URL}/pine_perm/remove/`,
  /** เปลี่ยนวันหมดอายุของคนที่มีสิทธิ์อยู่แล้ว — `add` ทำแทนไม่ได้ (ยืนยันกับของจริง 2 ธ.ค. 2569) */
  modifyExpiration: `${BASE_URL}/pine_perm/modify_user_expiration/`,
} as const;

export type TradingViewFailure =
  /** ไม่ได้ตั้งค่าคุกกี้หรือ pine id — บอทถือว่าปิดอยู่ ให้เปิดสิทธิ์ด้วยมือตามเดิม */
  | "NOT_CONFIGURED"
  /** คุกกี้หมดอายุหรือถูกเพิกถอน — เจ้าของต้องล็อกอินแล้วคัดลอกคุกกี้ใหม่ */
  | "SESSION_EXPIRED"
  /** TradingView ตอบกลับมาในรูปแบบที่เราอ่านไม่ออก — มักแปลว่าเขาเปลี่ยน endpoint */
  | "UNEXPECTED_RESPONSE"
  /** เรียกไม่ถึงเลย (เน็ต/ไทม์เอาต์) */
  | "NETWORK_ERROR";

export interface TradingViewError {
  ok: false;
  failure: TradingViewFailure;
  /** ข้อความสำหรับแอดมินอ่าน — ไม่มีคุกกี้หรือข้อมูลลับอยู่ในนี้ */
  detail: string;
  status?: number;
}

export interface TradingViewConfig {
  sessionId: string;
  /** คุกกี้คู่กับ sessionid ที่ TradingView เพิ่มมาภายหลัง — บางบัญชีไม่มีก็ปล่อยว่างได้ */
  sessionSign?: string;
  /** รหัสสคริปต์ เช่น PUB;xxxxxxxx หรือ USER;xxxxxxxx */
  pineId: string;
}

const REQUEST_TIMEOUT_MS = 15_000;

/** รับได้ทั้ง process.env จริงและอ็อบเจกต์จำลองในเทสต์ */
type EnvSource = Record<string, string | undefined>;

/** อ่านค่าจาก env — ขาดอย่างใดอย่างหนึ่ง = ถือว่ายังไม่ได้ตั้งค่า (บอทไม่ทำงาน) */
export function readTradingViewConfig(env: EnvSource = process.env): TradingViewConfig | null {
  const sessionId = env.TRADINGVIEW_SESSION_ID?.trim();
  const pineId = env.TRADINGVIEW_PINE_ID?.trim();
  if (!sessionId || !pineId) return null;
  return { sessionId, pineId, sessionSign: env.TRADINGVIEW_SESSION_SIGN?.trim() || undefined };
}

/** สวิตช์ปิดบอท — ไม่ตั้ง TRADINGVIEW_BOT_ENABLED=true คือปิด (ค่าเริ่มต้นปลอดภัยไว้ก่อน) */
export function isBotEnabled(env: EnvSource = process.env): boolean {
  return env.TRADINGVIEW_BOT_ENABLED?.trim().toLowerCase() === "true";
}

function cookieHeader(config: TradingViewConfig): string {
  const parts = [`sessionid=${config.sessionId}`];
  if (config.sessionSign) parts.push(`sessionid_sign=${config.sessionSign}`);
  return parts.join("; ");
}

/**
 * ยิงคำขอไปที่ TradingView แล้วแปลงผลเป็นรูปแบบที่เราคุมได้
 * - ตอบเป็น HTML (หน้า login) = คุกกี้หมดอายุ
 * - ตอบเป็น JSON อ่านไม่ออก = เขาเปลี่ยนรูปแบบ
 */
async function postForm(
  url: string,
  form: Record<string, string>,
  config: TradingViewConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; data: unknown } | TradingViewError> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        cookie: cookieHeader(config),
        origin: BASE_URL,
        referer: `${BASE_URL}/`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(form).toString(),
      signal: controller.signal,
      redirect: "manual",
    });
  } catch (error) {
    return { ok: false, failure: "NETWORK_ERROR", detail: error instanceof Error ? error.message : "เรียก TradingView ไม่สำเร็จ" };
  } finally {
    clearTimeout(timer);
  }

  // ถูกเด้งไปหน้า login = คุกกี้ใช้ไม่ได้แล้ว
  if (response.status === 401 || response.status === 403 || (response.status >= 300 && response.status < 400)) {
    return { ok: false, failure: "SESSION_EXPIRED", detail: "TradingView ไม่รับคุกกี้ที่ตั้งไว้ ต้องล็อกอินแล้วคัดลอกคุกกี้ใหม่", status: response.status };
  }

  const text = await response.text();
  const looksLikeHtml = text.trimStart().startsWith("<");
  if (looksLikeHtml) {
    return { ok: false, failure: "SESSION_EXPIRED", detail: "TradingView ตอบกลับเป็นหน้าเว็บแทนข้อมูล มักแปลว่าคุกกี้หมดอายุ", status: response.status };
  }

  try {
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return {
      ok: false,
      failure: "UNEXPECTED_RESPONSE",
      detail: `TradingView ตอบกลับในรูปแบบที่อ่านไม่ออก (${response.status}) — อาจเปลี่ยน endpoint แล้ว`,
      status: response.status,
    };
  }
}

export interface GrantResult {
  ok: true;
  /** true = เพิ่งเพิ่มให้ตอนนี้, false = มีสิทธิ์อยู่แล้ว (ไม่ถือว่าผิดพลาด) */
  added: boolean;
}

/**
 * เลื่อนวันหมดอายุของคนที่มีสิทธิ์อยู่แล้ว
 *
 * ต้องมีแยกจาก `add` เพราะ **`add` ไม่ขยับวันหมดอายุของคนเดิม** — มันตอบ `exists` แล้วจบ
 * (ยิงกับบัญชีจริงแล้วเห็นว่าวันไม่เปลี่ยน 2 ธ.ค. 2569) ถ้าไม่เรียกตัวนี้ คนต่ออายุจะถูกตัดสิทธิ์ตามวันของรอบเก่า
 */
export async function setExpiration(
  input: { username: string; expiresAt: Date },
  config: TradingViewConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true } | TradingViewError> {
  const result = await postForm(
    PINE_PERM.modifyExpiration,
    { pine_id: config.pineId, username_recip: input.username, expiration: input.expiresAt.toISOString() },
    config,
    fetchImpl,
  );
  if (!result.ok) return result;

  const status = typeof result.data === "object" && result.data !== null ? (result.data as { status?: unknown }).status : undefined;
  if (status === "ok") return { ok: true };
  return {
    ok: false,
    failure: "UNEXPECTED_RESPONSE",
    detail: `เลื่อนวันหมดอายุไม่สำเร็จ — TradingView ตอบสถานะ ${String(status ?? "ที่ไม่มีฟิลด์ status")}`,
  };
}

/**
 * เปิดสิทธิ์ให้ผู้ใช้หนึ่งคน พร้อมวันหมดอายุ (TradingView ตัดสิทธิ์เองเมื่อครบกำหนด)
 * เรียกซ้ำด้วยชื่อเดิมไม่ทำให้เกิดอะไรเสียหาย — คนที่มีสิทธิ์อยู่แล้วจะถูก "เลื่อนวัน" ให้แทน
 */
export async function grantAccess(
  input: { username: string; expiresAt: Date },
  config: TradingViewConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<GrantResult | TradingViewError> {
  const result = await postForm(
    PINE_PERM.add,
    { pine_id: config.pineId, username_recip: input.username, expiration: input.expiresAt.toISOString() },
    config,
    fetchImpl,
  );
  if (!result.ok) return result;

  const status = typeof result.data === "object" && result.data !== null ? (result.data as { status?: unknown }).status : undefined;
  if (status === "ok") return { ok: true, added: true };
  if (status === "exists") {
    // มีสิทธิ์อยู่แล้ว = ต่ออายุ ต้องเลื่อนวันให้ด้วย ไม่งั้นลูกค้าถูกตัดสิทธิ์ตามวันของรอบเก่า
    const moved = await setExpiration(input, config, fetchImpl);
    return moved.ok ? { ok: true, added: false } : moved;
  }

  return {
    ok: false,
    failure: "UNEXPECTED_RESPONSE",
    detail: `TradingView ตอบสถานะที่ไม่รู้จัก (${String(status ?? "ไม่มีฟิลด์ status")}) — ต้องตรวจรูปแบบใหม่ก่อนใช้งานต่อ`,
  };
}

/** ถอดสิทธิ์ — ใช้ตอนคืนเงินหรือปิดสิทธิ์ก่อนกำหนด */
export async function revokeAccess(
  input: { username: string },
  config: TradingViewConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true } | TradingViewError> {
  const result = await postForm(PINE_PERM.remove, { pine_id: config.pineId, username_recip: input.username }, config, fetchImpl);
  return result.ok ? { ok: true } : result;
}

/** ดูรายชื่อที่มีสิทธิ์อยู่ (ใช้ตรวจว่าคุกกี้ยังใช้ได้ และชื่อผู้ใช้เข้าไปจริงไหม) */
export async function listAccess(
  input: { username?: string },
  config: TradingViewConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; data: unknown } | TradingViewError> {
  const form: Record<string, string> = { pine_id: config.pineId };
  if (input.username) form.username = input.username;
  return postForm(PINE_PERM.list, form, config, fetchImpl);
}
