/**
 * ============================================================================
 * RAPPEL 20h00 (heure d'Haïti) — publication du lendemain (22/12, James : « oui privé comme alerte »)
 * Fichier : netlify/functions/rappel-publication.js
 * ----------------------------------------------------------------------------
 * Chaque soir à 20h00 Haïti, si AUCUNE fiche Muse (code MUSE…) n'est publiée ni programmée pour
 * le lendemain, un message privé part sur le MÊME canal que les alertes (TELEGRAM_CHAT_ID, garde
 * chatAlerte : jamais un groupe VIP). Il rappelle la publication de secours (foot 21h00, Service B 13h00 le jour des matchs) et liste les
 * fiches automatiques encore cachées pour cette date.
 *
 * Textes NEUTRES (même règle que les alertes) : aucun mot du domaine, aucun lien, aucun code interne.
 * Une seule fois par soir : alert_claim('RAPPEL_PUB') (anti-doublon atomique en base, rappel ≥ 3 h).
 * Lecture seule sur les fiches : rien n'est publié ni modifié ici. Aucun appel à une API de données.
 * Changement d'heure : planifié à 00h et 01h UTC, le code n'agit que s'il est 20h à Haïti.
 * ============================================================================
 */
const { chatAlerte } = require('./lib/garde-telegram-alertes');
const { palierDeFiche } = require('./lib/palier-fiche.js');

const config = { schedule: '0 0,1 * * *' };
const HEURE_RAPPEL_HAITI = 20;
const NOMS = { foot_p1: 'Palier 1', foot_p2: 'Palier 2', foot_p3: 'Palier 3', foot_exact: 'Palier 4', basket: 'Service B' };

function partiesHaiti(d) {
  const p = {};
  for (const x of new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Port-au-Prince', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(d)) p[x.type] = x.value;
  return { iso: `${p.year}-${p.month}-${p.day}`, heure: Number(p.hour) };
}
function heureMinuteHaiti(d) {
  const p = {};
  for (const x of new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Port-au-Prince', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d)) p[x.type] = x.value;
  return { iso: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}` };
}
function lendemain(iso) {
  const d = new Date(iso + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
const jjmm = iso => iso.slice(8, 10) + '/' + iso.slice(5, 7);

function sbHeaders() {
  const k = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return { apikey: k, Authorization: `Bearer ${k}`, 'Content-Type': 'application/json' };
}
async function lire(chemin) {
  const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/${chemin}`, { headers: sbHeaders() });
  if (!r.ok) throw new Error(`lecture HTTP ${r.status}`);
  return r.json();
}

// Construit le message (ou null si rien à rappeler). Pure : testée sans réseau.
function construireRappel(dateIso, fichesMuse, fichesCachees, fichesSansSecours) {
  if (fichesMuse.length) return null;
  const lignes = [`⏰ Rappel 20h00 — publications du ${jjmm(dateIso)}`, '', 'Ta publication du jour n\'est pas encore faite.'];
  if (fichesCachees.length) {
    // 22/12 : heure réelle du secours (foot 21h00 ce soir ; Service B 13h00 le jour des matchs), lue dans secours_at.
    const groupes = new Map();
    fichesCachees.forEach(tk => {
      const nom = NOMS[palierDeFiche(tk)] || 'Palier ?';
      let quand = 'à 21h00';
      const t = Date.parse(tk.secours_at);
      if (Number.isFinite(t)) {
        const q = heureMinuteHaiti(new Date(t));
        quand = (q.iso === dateIso ? `le ${jjmm(q.iso)} ` : '') + `à ${q.hm.replace(':', 'h')}`;
      } else if (palierDeFiche(tk) === 'basket') quand = `le ${jjmm(dateIso)} à 13h00`;
      if (!groupes.has(quand)) groupes.set(quand, []);
      if (!groupes.get(quand).includes(nom)) groupes.get(quand).push(nom);
    });
    const parts = [...groupes].map(([quand, noms]) => `${noms.join(', ')} ${quand}`);
    lignes.push(`Publication de secours automatique : ${parts.join(' ; ')}.`);
  } else {
    lignes.push('Aucune publication de secours n\'est prévue ce soir.');
  }
  // 22/12 : paliers réglés « Secours : Non » -> rien ne partira tout seul pour eux.
  const sans = [];
  (fichesSansSecours || []).forEach(tk => { const nom = NOMS[palierDeFiche(tk)]; if (nom && !sans.includes(nom)) sans.push(nom); });
  if (sans.length) lignes.push(`Sans secours (rien ne partira tout seul) : ${sans.join(', ')}.`);
  return lignes.join('\n');
}

async function handler(event) {
  const maintenant = new Date();
  const h = partiesHaiti(maintenant);
  const qs = (event && event.queryStringParameters) || {};
  const force = qs.test === '1' && process.env.BOT_TEST_TOKEN && qs.token === process.env.BOT_TEST_TOKEN;
  if (h.heure !== HEURE_RAPPEL_HAITI && !force) return { statusCode: 200, body: 'hors heure' };
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY || !process.env.TELEGRAM_BOT_TOKEN) {
    console.log('[RAPPEL] configuration incomplète');
    return { statusCode: 500, body: 'configuration incomplète' };
  }
  const garde = chatAlerte();
  if (!garde.ok) { console.error('[RAPPEL] ' + garde.raison); return { statusCode: 500, body: 'canal privé indisponible' }; }

  const date = lendemain(h.iso);
  try {
    const muse = await lire(`tickets?select=id&play_date=eq.${date}&code=like.MUSE*&or=(published.eq.true,scheduled_publish_at.not.is.null)&limit=1`);
    let cachees = [];
    try {
      cachees = await lire(`tickets?select=code,sport,total_odd,score_legs_count,bot_type,secours_at&play_date=eq.${date}&published=eq.false&secours_at=not.is.null`);
    } catch (_) { cachees = []; /* colonne secours_at absente : rappel quand même */ }
    let sansSecours = [];
    try {
      sansSecours = await lire(`tickets?select=code,sport,total_odd,score_legs_count,bot_type&play_date=eq.${date}&published=eq.false&secours_at=is.null&bot_type=not.is.null`);
    } catch (_) { sansSecours = []; }
    const texte = construireRappel(date, muse, cachees, sansSecours);
    if (!texte) return { statusCode: 200, body: 'publication déjà faite' };

    if (!force) {
      const rc = await fetch(`${process.env.SUPABASE_URL}/rest/v1/rpc/alert_claim`, {
        method: 'POST', headers: sbHeaders(), body: JSON.stringify({ p_type: 'RAPPEL_PUB', p_detail: date })
      });
      if (!rc.ok || (await rc.json()) !== true) return { statusCode: 200, body: 'déjà envoyé' };
    }
    const r = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: garde.chat, text: texte })
    });
    if (!r.ok) { console.log('[RAPPEL] Telegram HTTP', r.status); return { statusCode: 502, body: 'envoi échoué' }; }
    return { statusCode: 200, body: 'rappel envoyé' };
  } catch (e) {
    console.log('[RAPPEL] erreur', e.message);
    return { statusCode: 500, body: 'erreur' };
  }
}

module.exports = { handler, config, construireRappel, partiesHaiti, lendemain };
