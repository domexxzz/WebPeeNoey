/**
 * ตรวจว่าคุกกี้และ pine id ที่ตั้งไว้ใช้กับ TradingView ได้จริงไหม — **รันในเครื่องเจ้าของเท่านั้น**
 *
 *   npm run tv:verify                  → แค่ดูว่าคุกกี้ยังใช้ได้ (อ่านรายชื่ออย่างเดียว ไม่แก้อะไร)
 *   npm run tv:verify -- --user ชื่อ    → ดูว่าคนนั้นมีสิทธิ์อยู่ไหม (ยังไม่แก้อะไร)
 *   npm run tv:verify -- --user ชื่อ --grant-days 1
 *                                      → ทดลองเปิดสิทธิ์ 1 วันจริง แล้วบอกผล (ใช้กับบัญชีทดสอบของตัวเองเท่านั้น)
 *
 * สคริปต์นี้มีไว้เพื่อ "ดูของจริง" ก่อนเปิดบอท เพราะ endpoint ของ TradingView ไม่เป็นทางการ
 * ผลลัพธ์ที่ได้จะบอกว่าชื่อฟิลด์/รูปแบบที่เราเดาไว้ตรงกับของจริงหรือยัง
 *
 * ไม่พิมพ์คุกกี้ออกมาไม่ว่ากรณีใด — ถ้าจะส่งผลให้คนอื่นดู ให้ส่งเฉพาะข้อความที่สคริปต์พิมพ์
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { grantAccess, listAccess, readTradingViewConfig } from "../src/lib/tradingview/access-client";

/**
 * โหลดค่าจาก .env เอง — สคริปต์นี้รันผ่าน tsx ตรง ๆ ไม่ได้ผ่าน Next.js จึงไม่มีใครอ่าน .env ให้
 * (โปรเจกต์ไม่ได้ติดตั้ง dotenv ไว้ จึงอ่านเองแบบง่าย ๆ พอสำหรับไฟล์ .env ปกติ)
 * ค่าที่ตั้งไว้ใน environment จริงมาก่อนเสมอ ไม่เขียนทับ
 */
function loadEnvFile(): void {
  let raw: string;
  try {
    raw = readFileSync(path.resolve(process.cwd(), ".env"), "utf8");
  } catch {
    return;
  }
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const at = trimmed.indexOf("=");
    if (at === -1) continue;
    const key = trimmed.slice(0, at).trim();
    if (process.env[key] !== undefined) continue;
    const value = trimmed.slice(at + 1).trim();
    process.env[key] = value.replace(/^["']/, "").replace(/["']$/, "");
  }
}

loadEnvFile();

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

/** ตัดข้อมูลยาว ๆ ให้พออ่าน และไม่เผลอเทข้อมูลสมาชิกทั้งก้อนลง terminal */
function preview(data: unknown): string {
  const text = JSON.stringify(data, null, 2) ?? String(data);
  return text.length > 1200 ? `${text.slice(0, 1200)}\n… (ตัดส่วนที่เหลือ)` : text;
}

async function main(): Promise<void> {
  const config = readTradingViewConfig();
  if (!config) {
    console.error("ยังไม่ได้ตั้ง TRADINGVIEW_SESSION_ID หรือ TRADINGVIEW_PINE_ID ใน .env");
    process.exitCode = 1;
    return;
  }
  console.log(`pine id ที่ใช้: ${config.pineId}`);
  console.log(`คุกกี้ sessionid: ตั้งไว้แล้ว (${config.sessionId.length} ตัวอักษร)${config.sessionSign ? " + sessionid_sign" : ""}`);

  const username = arg("user");
  const grantDays = Number(arg("grant-days") ?? "0");

  console.log("\n— ขั้นที่ 1: อ่านรายชื่อผู้มีสิทธิ์ —");
  const list = await listAccess({ username }, config);
  if (!list.ok) {
    console.error(`ล้มเหลว (${list.failure}): ${list.detail}`);
    process.exitCode = 1;
    return;
  }
  console.log("สำเร็จ — TradingView ตอบกลับมาแบบนี้:");
  console.log(preview(list.data));

  if (!username || !Number.isFinite(grantDays) || grantDays <= 0) {
    console.log("\nจบแค่การอ่าน ไม่ได้แก้ไขอะไร");
    return;
  }

  const expiresAt = new Date(Date.now() + grantDays * 24 * 60 * 60 * 1000);
  console.log(`\n— ขั้นที่ 2: ทดลองเปิดสิทธิ์ให้ ${username} ถึง ${expiresAt.toISOString()} —`);
  const granted = await grantAccess({ username, expiresAt }, config);
  if (!granted.ok) {
    console.error(`ล้มเหลว (${granted.failure}): ${granted.detail}`);
    process.exitCode = 1;
    return;
  }
  console.log(granted.added ? "สำเร็จ — เพิ่งเพิ่มให้ตอนนี้" : "สำเร็จ — คนนี้มีสิทธิ์อยู่แล้ว");
  console.log("เปิดหน้าจัดการสิทธิ์ของสคริปต์เพื่อยืนยันด้วยตาอีกครั้ง");
}

main().catch((error) => {
  console.error("สคริปต์ล้มเหลว:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
