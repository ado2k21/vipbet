/* 02/12 — Rappels de fin de plan dans le groupe VIP (J-3 et jour de la fin). Base et Telegram simulés.
   Lancer : node tests/telegram-rappels-plan.test.js */
'use strict';
const assert = require('assert');
const M = require('../netlify/functions/telegram-rappels-plan.js').__test;

const H = 3600 * 1000;
const U1 = 'aaaaaaaa-0000-4000-8000-000000000001', U2 = 'aaaaaaaa-0000-4000-8000-000000000002', U3 = 'aaaaaaaa-0000-4000-8000-000000000003';
const P7 = -1000000000071, P30 = -1000000000303;   // identifiants FICTIFS (jamais les vrais groupes : Netlify bloque le déploiement)
const env = { TELEGRAM_VIP_BOT_TOKEN: 't', TELEGRAM_VIP_CHAT_P1: String(P7), TELEGRAM_VIP_CHAT_P3: String(P30), SUPABASE_URL: 'https://sb', SUPABASE_SERVICE_ROLE_KEY: 'k' };
const json = (status, data) => ({ ok: status >= 200 && status < 300, status, json: async () => data });

function monde(o) {
  const st = Object.assign({ subs: [], acces: [], rappels: [], envois: [], tableAbsente: false, echec: false }, o);
  global.fetch = async (url, init) => {
    const u = decodeURIComponent(String(url)); const m = (init && init.method) || 'GET';
    if (u.startsWith('https://api.telegram.org')) {
      const b = JSON.parse(init.body); st.envois.push(b);
      return st.echec ? json(400, { ok: false, description: 'Bad Request: chat not found' }) : json(200, { ok: true, result: { message_id: 77 } });
    }
    if (u.includes('/rest/v1/telegram_rappels')) {
      if (st.tableAbsente) return json(404, { code: 'PGRST205' });
      if (m === 'GET') return json(200, []);
      if (m === 'POST') { const r = JSON.parse(init.body)[0]; if (st.rappels.some(x => x.subscription_id === r.subscription_id && x.type === r.type)) return json(201, []); st.rappels.push(r); return json(201, [r]); }
      const sid = (u.match(/subscription_id=eq\.([^&]+)/) || [])[1], ty = (u.match(/type=eq\.([^&]+)/) || [])[1];
      if (m === 'PATCH') { st.rappels.filter(x => x.subscription_id === sid && x.type === ty).forEach(x => Object.assign(x, JSON.parse(init.body))); return json(204, null); }
      if (m === 'DELETE') { st.rappels = st.rappels.filter(x => !(x.subscription_id === sid && x.type === ty && x.statut === 'envoi')); return json(204, null); }
    }
    if (u.includes('/rest/v1/subscriptions?') && u.includes('status=eq.active')) return json(200, st.subs.filter(s => s.status === 'active'));
    if (u.includes('/rest/v1/subscriptions?')) return json(200, st.subs.filter(s => ['active', 'pending'].includes(s.status)));
    if (u.includes('/rest/v1/telegram_access?')) return json(200, st.acces);
    if (u.includes('/rest/v1/plans?')) return json(200, [{ id: 'p1', name: 'VIP 7 JOU' }, { id: 'p3', name: 'VIP 30 JOU' }]);
    if (u.includes('/rest/v1/error_log')) return json(201, null);
    throw new Error('URL inattendue ' + u);
  };
  return st;
}
const sub = (id, user, plan, expMs, status) => ({ id, user_id: user, plan_id: plan, expires_at: new Date(expMs).toISOString(), status: status || 'active' });
// 02/12 14:00 Haïti = 19:00 UTC
const T14 = Date.UTC(2026, 11, 2, 19, 0);
const cfg = () => M.lireConfig(env);
const run = (t) => M.passage(cfg(), { maintenant: t, dormir: async () => {} });
let ok = 0;
async function cas(nom, f) { await f(); ok++; console.log('OK  ', nom); }

(async () => {
  await cas('J-3 : message dans SON groupe, avec son tag, texte validé', async () => {
    const st = monde({ subs: [sub('s1', U1, 'p3', T14 + 70 * H)], acces: [{ user_id: U1, chat_id: P30, telegram_user_id: 5551, telegram_name: 'Jean <Pierre>' }] });
    const r = await run(T14);
    assert.strictEqual(r.envoyes, 1); assert.strictEqual(st.envois[0].chat_id, P30);
    assert.strictEqual(st.envois[0].text, '⏰ <a href="tg://user?id=5551">Jean &lt;Pierre&gt;</a>, votre plan <b>VIP 30 JOU</b> se termine dans 3 jours (le 05/12). Renouvelez-le pour ne manquer aucune fiche 👉 vipbetcote.com/login');
    assert.ok(!/bot/i.test(st.envois[0].text));
    console.log('      J-3 ->', st.envois[0].text);
  });
  await cas('jour de la fin : « aujourd\'hui à 20h00 »', async () => {
    const st = monde({ subs: [sub('s1', U1, 'p1', T14 + 6 * H)], acces: [{ user_id: U1, chat_id: P7, telegram_user_id: 5551, telegram_name: 'Jean' }] });
    await run(T14);
    assert.strictEqual(st.envois[0].text, '⏳ <a href="tg://user?id=5551">Jean</a>, votre plan <b>VIP 7 JOU</b> se termine aujourd\'hui à 20h00 (heure d\'Haïti). Renouvelez maintenant pour rester dans le groupe 👉 vipbetcote.com/login');
    console.log('      J0  ->', st.envois[0].text);
  });
  await cas('jour de la fin : « cette nuit à 02h00 » et « demain à 07h00 »', async () => {
    let st = monde({ subs: [sub('s1', U1, 'p1', T14 + 12 * H)], acces: [{ user_id: U1, chat_id: P7, telegram_user_id: 1, telegram_name: 'A' }] });
    await run(T14); assert.ok(/cette nuit à 02h00/.test(st.envois[0].text), st.envois[0].text);
    st = monde({ subs: [sub('s1', U1, 'p1', Date.UTC(2026, 11, 3, 12, 0))], acces: [{ user_id: U1, chat_id: P7, telegram_user_id: 1, telegram_name: 'A' }] });
    await run(Date.UTC(2026, 11, 2, 23, 0)); assert.ok(/demain à 07h00/.test(st.envois[0].text), st.envois[0].text);
  });
  await cas('une seule fois : 2e passage = rien', async () => {
    const st = monde({ subs: [sub('s1', U1, 'p3', T14 + 70 * H)], acces: [{ user_id: U1, chat_id: P30, telegram_user_id: 1, telegram_name: 'A' }] });
    await run(T14); const r = await run(T14 + 0.5 * H);
    assert.strictEqual(st.envois.length, 1); assert.strictEqual(r.ignores.deja_envoye, 1);
  });
  await cas('déjà renouvelé (autre plan plus long ou paiement en attente) : rien', async () => {
    const st = monde({ subs: [sub('s1', U1, 'p1', T14 + 60 * H), sub('s2', U1, 'p3', T14 + 900 * H), sub('s3', U2, 'p1', T14 + 60 * H), sub('s4', U2, 'p1', T14 + 1 * H, 'pending')],
      acces: [{ user_id: U1, chat_id: P7, telegram_user_id: 1, telegram_name: 'A' }, { user_id: U2, chat_id: P7, telegram_user_id: 2, telegram_name: 'B' }] });
    const r = await run(T14);
    assert.strictEqual(st.envois.length, 0); assert.strictEqual(r.ignores.deja_renouvele, 2);
  });
  await cas('pas relié à un groupe, ou groupe inconnu : rien', async () => {
    const st = monde({ subs: [sub('s1', U1, 'p1', T14 + 60 * H), sub('s2', U2, 'p1', T14 + 60 * H)], acces: [{ user_id: U2, chat_id: -100999, telegram_user_id: 2, telegram_name: 'B' }] });
    const r = await run(T14);
    assert.strictEqual(st.envois.length, 0); assert.strictEqual(r.ignores.pas_dans_un_groupe, 1); assert.strictEqual(r.ignores.groupe_inconnu, 1);
  });
  await cas('hors fenêtres (plus de 3 jours, entre 14 h et 48 h, moins de 30 min) : rien', async () => {
    const st = monde({ subs: [sub('s1', U1, 'p1', T14 + 80 * H), sub('s2', U2, 'p1', T14 + 30 * H), sub('s3', U3, 'p1', T14 + 0.2 * H)],
      acces: [U1, U2, U3].map((u, i) => ({ user_id: u, chat_id: P7, telegram_user_id: i + 1, telegram_name: 'X' })) });
    await run(T14); assert.strictEqual(st.envois.length, 0);
  });
  await cas('la nuit (23h Haïti) : aucun envoi', async () => {
    const st = monde({ subs: [sub('s1', U1, 'p1', Date.UTC(2026, 11, 3, 4, 0) + 6 * H)], acces: [{ user_id: U1, chat_id: P7, telegram_user_id: 1, telegram_name: 'A' }] });
    const r = await run(Date.UTC(2026, 11, 3, 4, 0)); assert.strictEqual(r.statut, 'nuit'); assert.strictEqual(st.envois.length, 0);
  });
  await cas('Telegram refuse : réservation annulée, nouvel essai au passage suivant', async () => {
    const st = monde({ subs: [sub('s1', U1, 'p1', T14 + 60 * H)], acces: [{ user_id: U1, chat_id: P7, telegram_user_id: 1, telegram_name: 'A' }], echec: true });
    const r = await run(T14); assert.strictEqual(r.envoyes, 0); assert.strictEqual(st.rappels.length, 0);
    st.echec = false; const r2 = await run(T14 + 0.5 * H); assert.strictEqual(r2.envoyes, 1);
  });
  await cas('table absente (migration non appliquée) : rien', async () => {
    const st = monde({ tableAbsente: true, subs: [sub('s1', U1, 'p1', T14 + 60 * H)], acces: [{ user_id: U1, chat_id: P7, telegram_user_id: 1, telegram_name: 'A' }] });
    const r = await run(T14); assert.strictEqual(r.statut, 'table_absente'); assert.strictEqual(st.envois.length, 0);
  });
  await cas('TELEGRAM_RAPPELS=off : arrêt', async () => {
    const st = monde({ subs: [sub('s1', U1, 'p1', T14 + 60 * H)] });
    const r = await M.passage(M.lireConfig(Object.assign({}, env, { TELEGRAM_RAPPELS: 'off' })), { maintenant: T14 });
    assert.strictEqual(r.statut, 'desactive'); assert.strictEqual(st.envois.length, 0);
  });
  console.log(`\n${ok} cas OK`);
})().catch(e => { console.error('ECHEC :', e.stack); process.exit(1); });
