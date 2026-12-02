/**
 * ============================================================================
 * VIP BETCOTE — RAPPELS DE FIN DE PLAN DANS LE GROUPE VIP DE LA PERSONNE (02/12, ADDITIF)
 * ----------------------------------------------------------------------------
 * Demande de James (02/12) : un message dans le groupe VIP de la personne, avec son tag Telegram.
 * L'e-mail de rappel J-3 (subscription-reminders.js) est GARDÉ pour l'instant (James, 02/12).
 * Exception VOULUE à la règle « aucune alerte dans les groupes VIP » : ces 2 messages seulement.
 *
 *  - « J-3 » : entre 72 h et 48 h avant la fin du plan.
 *      ⏰ [Nom], votre plan VIP 30 JOU se termine dans 3 jours (le 05/12). Renouvelez-le pour ne
 *      manquer aucune fiche 👉 vipbetcote.com/login
 *  - « jour de la fin » : entre 14 h et 30 min avant la fin du plan.
 *      ⏳ [Nom], votre plan VIP 30 JOU se termine aujourd'hui à 14h00 (heure d'Haïti). Renouvelez
 *      maintenant pour rester dans le groupe 👉 vipbetcote.com/login
 *    (« aujourd'hui », « cette nuit » ou « demain » selon l'heure réelle de fin.)
 *  Après la fin, la personne est retirée du groupe (telegram-sync) : aucun message « plan fini ».
 *
 * Aucune erreur ni confusion :
 *  - seulement les comptes reliés au groupe par le site (telegram_access « joined », identifiant
 *    Telegram connu) ; tag = lien vers la personne (fonctionne même sans @pseudo) ;
 *  - seulement dans SON groupe, et seulement si ce groupe est l'un des 4 groupes VIP configurés ;
 *  - jamais si la personne a déjà renouvelé (autre abonnement actif / en attente qui finit plus tard) ;
 *  - jamais la nuit : envois de 8h00 à 21h59 (heure d'Haïti) ;
 *  - une seule fois par abonnement et par type : réservation en base (telegram_rappels) AVANT
 *    l'envoi, confirmée ou annulée ensuite ; table absente = la fonction ne fait rien ;
 *  - jamais le mot « bot », aucun code interne ; variable Netlify TELEGRAM_RAPPELS=off : arrêt.
 * ============================================================================
 */
const TZ = 'America/Port-au-Prince';
const config = { schedule: '*/30 * * * *' };
const H = 3600 * 1000;
const FENETRES = {
  j3: { min: 48 * H, max: 72 * H },
  j0: { min: 0.5 * H, max: 14 * H }
};
const HEURE_DEBUT = 8, HEURE_FIN = 22; // envois de 8h00 à 21h59 (Haïti)
const MAX_PAR_PASSAGE = 20;
const PAUSE_MS = 1500;
const LIEN = 'vipbetcote.com/login';

const echapper = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const entetes = (cle, extra) => Object.assign({ apikey: cle, Authorization: `Bearer ${cle}`, 'Content-Type': 'application/json' }, extra || {});

function lireConfig(env) {
  const e = env || process.env;
  const groupes = new Set();
  for (let r = 1; r <= 4; r++) {
    const v = String(e['TELEGRAM_VIP_CHAT_P' + r] || '').trim();
    if (/^-?\d+$/.test(v)) groupes.add(String(Number(v)));
  }
  return { token: String(e.TELEGRAM_VIP_BOT_TOKEN || '').trim(), groupes,
    url: String(e.SUPABASE_URL || '').replace(/\/rest\/v1\/?$/, '').replace(/\/$/, ''), cle: e.SUPABASE_SERVICE_ROLE_KEY || '',
    actif: String(e.TELEGRAM_RAPPELS || '').toLowerCase() !== 'off' };
}

function partsHaiti(d) {
  const p = {};
  new Intl.DateTimeFormat('en-GB', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(d).forEach(x => { p[x.type] = x.value; });
  return { iso: `${p.year}-${p.month}-${p.day}`, jj: `${p.day}/${p.month}`, h: Number(p.hour), hm: `${p.hour}h${p.minute}` };
}

// Type de rappel dû pour un abonnement à l'instant « maintenant » (ms), ou null.
function typeDu(expiresMs, maintenant) {
  const reste = expiresMs - maintenant;
  if (reste > FENETRES.j0.min && reste <= FENETRES.j0.max) return 'j0';
  if (reste > FENETRES.j3.min && reste <= FENETRES.j3.max) return 'j3';
  return null;
}

function tag(telegramUserId, nom) {
  const n = String(nom || '').trim() || 'Abonné';
  return `<a href="tg://user?id=${Number(telegramUserId)}">${echapper(n.slice(0, 60))}</a>`;
}

function texteRappel(type, info, maintenant) {
  const fin = new Date(info.expiresMs);
  const f = partsHaiti(fin), n = partsHaiti(new Date(maintenant));
  const plan = `<b>${echapper(info.plan)}</b>`;
  if (type === 'j3') {
    const jours = Math.max(1, Math.ceil((info.expiresMs - maintenant) / (24 * H)));
    return `⏰ ${tag(info.tgId, info.nom)}, votre plan ${plan} se termine dans ${jours} jours (le ${f.jj}). ` +
      `Renouvelez-le pour ne manquer aucune fiche 👉 ${LIEN}`;
  }
  const demain = partsHaiti(new Date(maintenant + 24 * H)).iso;
  const quand = f.iso === n.iso ? `aujourd'hui à ${f.hm}` : (f.iso === demain && f.h < 6 ? `cette nuit à ${f.hm}` : `demain à ${f.hm}`);
  return `⏳ ${tag(info.tgId, info.nom)}, votre plan ${plan} se termine ${quand} (heure d'Haïti). ` +
    `Renouvelez maintenant pour rester dans le groupe 👉 ${LIEN}`;
}

async function sbGet(cfg, chemin) {
  const r = await fetch(`${cfg.url}/rest/v1/${chemin}`, { headers: entetes(cfg.cle) });
  if (!r.ok) { const e = new Error(`HTTP ${r.status}`); e.status = r.status; throw e; }
  return r.json();
}

async function envoyer(cfg, chat, texte) {
  const r = await fetch(`https://api.telegram.org/bot${cfg.token}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chat, text: texte, parse_mode: 'HTML', disable_web_page_preview: true })
  });
  let j = null; try { j = await r.json(); } catch (_) { /* ignoré */ }
  if (r.ok && j && j.ok) return { ok: true, messageId: j.result && j.result.message_id };
  return { ok: false, status: r.status, description: String((j && j.description) || '').slice(0, 200), retryAfter: j && j.parameters && j.parameters.retry_after };
}

async function passage(cfg, opts) {
  opts = opts || {};
  const maintenant = opts.maintenant || Date.now();
  const dormir = opts.dormir || (ms => new Promise(r => setTimeout(r, ms)));
  if (!cfg.actif) return { statut: 'desactive' };
  if (!cfg.token || !cfg.groupes.size || !cfg.url || !cfg.cle) return { statut: 'non_configure' };
  const h = partsHaiti(new Date(maintenant)).h;
  if (h < HEURE_DEBUT || h >= HEURE_FIN) return { statut: 'nuit' };

  // Table de suivi absente (migration pas appliquée) : rien.
  try { await sbGet(cfg, 'telegram_rappels?select=subscription_id&limit=1'); }
  catch (e) { if (e.status === 404) return { statut: 'table_absente' }; throw e; }

  const depuis = new Date(maintenant + FENETRES.j0.min).toISOString();
  const jusqua = new Date(maintenant + FENETRES.j3.max).toISOString();
  const subs = await sbGet(cfg, `subscriptions?select=id,user_id,plan_id,expires_at&status=eq.active&expires_at=gt.${depuis}&expires_at=lte.${jusqua}&order=expires_at.asc&limit=200`);
  const dus = subs.map(s => ({ s, type: typeDu(Date.parse(s.expires_at), maintenant) })).filter(x => x.type);
  if (!dus.length) return { statut: 'ok', envoyes: 0 };

  const ids = [...new Set(dus.map(x => x.s.user_id))];
  const acces = await sbGet(cfg, `telegram_access?select=user_id,chat_id,telegram_user_id,telegram_name&status=eq.joined&user_id=in.(${ids.join(',')})`);
  const accesPar = {}; acces.forEach(a => { if (a.telegram_user_id) accesPar[a.user_id] = a; });
  const autres = await sbGet(cfg, `subscriptions?select=id,user_id,expires_at,status&status=in.(active,pending)&user_id=in.(${ids.join(',')})`);
  const plans = {}; (await sbGet(cfg, 'plans?select=id,name')).forEach(p => { plans[p.id] = p.name; });

  let envoyes = 0; const ignores = {}; const erreurs = [];
  const ignorer = r => { ignores[r] = (ignores[r] || 0) + 1; };
  for (const { s, type } of dus) {
    if (envoyes >= MAX_PAR_PASSAGE) break;
    const a = accesPar[s.user_id];
    if (!a) { ignorer('pas_dans_un_groupe'); continue; }
    if (!cfg.groupes.has(String(Number(a.chat_id)))) { ignorer('groupe_inconnu'); continue; }
    const exp = Date.parse(s.expires_at);
    // Déjà renouvelé : un autre abonnement actif ou en attente (paiement en cours) qui finit plus tard.
    if (autres.some(o => o.id !== s.id && o.user_id === s.user_id && (o.status === 'pending' || !o.expires_at || Date.parse(o.expires_at) > exp))) { ignorer('deja_renouvele'); continue; }

    // Réservation (une seule fois par abonnement et par type)
    const rr = await fetch(`${cfg.url}/rest/v1/telegram_rappels`, {
      method: 'POST', headers: entetes(cfg.cle, { Prefer: 'return=representation,resolution=ignore-duplicates' }),
      body: JSON.stringify([{ subscription_id: s.id, type, user_id: s.user_id, chat_id: Number(a.chat_id), statut: 'envoi' }])
    });
    if (!rr.ok) { erreurs.push(`réservation ${type}: HTTP ${rr.status}`); continue; }
    if (!(await rr.json()).length) { ignorer('deja_envoye'); continue; }

    const texte = texteRappel(type, { expiresMs: exp, plan: plans[s.plan_id] || 'VIP', tgId: a.telegram_user_id, nom: a.telegram_name }, maintenant);
    let out;
    try { out = await envoyer(cfg, a.chat_id, texte); } catch (e) { out = { ok: false, description: 'réseau: ' + e.message }; }
    const cible = `${cfg.url}/rest/v1/telegram_rappels?subscription_id=eq.${s.id}&type=eq.${type}`;
    if (out.ok) {
      await fetch(cible, { method: 'PATCH', headers: entetes(cfg.cle, { Prefer: 'return=minimal' }),
        body: JSON.stringify({ statut: 'envoye', message_id: out.messageId || null, sent_at: new Date(maintenant).toISOString() }) }).catch(() => {});
      envoyes++;
      await dormir(PAUSE_MS);
    } else {
      // Échec : réservation annulée, nouvel essai au passage suivant (tant que la fenêtre est ouverte).
      await fetch(`${cible}&statut=eq.envoi`, { method: 'DELETE', headers: entetes(cfg.cle, { Prefer: 'return=minimal' }) }).catch(() => {});
      erreurs.push(`${type}: HTTP ${out.status || '?'} ${out.description || ''}`);
      if (out.retryAfter) break;
    }
  }
  if (erreurs.length) {
    try {
      await fetch(`${cfg.url}/rest/v1/error_log`, { method: 'POST', headers: entetes(cfg.cle, { Prefer: 'return=minimal' }),
        body: JSON.stringify({ context: 'telegram_rappels_plan', message: erreurs.slice(0, 5).join(' | ').slice(0, 500) }) });
    } catch (_) { /* jamais bloquant */ }
  }
  return { statut: 'ok', envoyes, ignores, erreurs };
}

async function handler() {
  try {
    const r = await passage(lireConfig());
    return { statusCode: 200, body: JSON.stringify(r) };
  } catch (e) {
    return { statusCode: 200, body: JSON.stringify({ statut: 'erreur', message: String(e.message).slice(0, 200) }) };
  }
}

module.exports = { handler, config };
module.exports.__test = { lireConfig, typeDu, texteRappel, passage, partsHaiti, FENETRES };
