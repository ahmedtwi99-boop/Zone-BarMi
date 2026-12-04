'use strict';
// تبويب سين: يتأكد قبل تشغيل السيرفر إن الطلعة فعلاً من نفس الآي بي اللي كتبته (client_ip).
// الآي بي الفعلي = آي بي جهاز الـhop (جوالك/لابتوبك). لو ما فيه hop أو الآي بي يختلف → يوقف الأكشن برسالة واضحة.
// ما يشتغل إلا إذا SIN_FORCE_HOP=true (يعني التزام الآي بي مفعّل).
const path = require('path');
try { require('dotenv').config({ path: path.join(__dirname, '..', '.env') }); } catch (_) {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ترجع { ok, exitIp, reason } — منفصلة عشان تنختبر بدون شبكة
async function check({ clientIp, myIps, attempts = 4, waitMs = 18000, log = console.log }) {
  let last = { actionIp: null, phoneIp: null, hasHop: false };
  for (let i = 1; i <= attempts; i++) {
    try { last = await myIps(); } catch (e) { log(`محاولة ${i}: خطأ ${e.message}`); }
    if (last.hasHop && last.phoneIp) break;
    if (i < attempts) { log(`محاولة ${i}/${attempts}: جهاز الـhop ما رد بعد، أعيد بعد ${Math.round(waitMs / 1000)} ثانية...`); await sleep(waitMs); }
  }
  if (!last.hasHop) return { ok: false, exitIp: null, reason: 'ما لقيت أي جهاز hop. شغّل hop-agent على جهازك، وحط EGRESS_HOPS (سر GitHub أو مدخل hop في الأكشن).' };
  if (!last.phoneIp) return { ok: false, exitIp: null, reason: 'الـhop موجود لكن ما رد (الجهاز مطفي أو ترمكس/النفق واقف).' };
  if (last.phoneIp !== clientIp) return { ok: false, exitIp: last.phoneIp, reason: `الجهاز طالع بآي بي ${last.phoneIp} مو ${clientIp}. تأكد إن الجهاز على نفس الشبكة اللي كتبت آيبيها (وبدون VPN).` };
  return { ok: true, exitIp: last.phoneIp, reason: '' };
}

async function main() {
  if (process.env.SIN_FORCE_HOP !== 'true') { console.log('التزام الآي بي مطفي (enforce_ip=false) — تخطي الفحص.'); return 0; }
  const clientIp = (process.env.CLIENT_IP || '').trim();
  if (!clientIp) { console.log('❌ CLIENT_IP فاضي'); return 1; }
  const { myIps } = require('../egress.js');
  const r = await check({ clientIp, myIps });
  if (r.ok) { console.log(`✅ الطلعة من نفس الآي بي: ${r.exitIp}`); return 0; }
  console.log(`❌ ${r.reason}`);
  return 1;
}

module.exports = { check };
if (require.main === module) main().then((c) => process.exit(c)).catch((e) => { console.log('❌ ' + e.message); process.exit(1); });
