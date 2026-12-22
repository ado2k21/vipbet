/**
 * ============================================================================
 * VIP BETCOTE — PUBLICATION DES FICHES PROGRAMMÉES (Netlify Scheduled Function)
 * Fichier : netlify/functions/bot-publish-scheduled.js
 * ----------------------------------------------------------------------------
 * Concerne UNIQUEMENT les fiches générées manuellement en admin avec
 * publication "programmée" (voir bot-generate-tickets-manual.js) : elles
 * sont insérées avec published=false et scheduled_publish_at rempli. Cette
 * tâche les fait passer à published=true dès que l'heure arrive.
 *
 * Le bot quotidien (bot-generate-tickets.js) n'est JAMAIS concerné : il
 * publie toujours immédiatement, scheduled_publish_at reste NULL pour lui.
 *
 * Se réveille toutes les 5 min — assez fréquent pour qu'une programmation
 * "à 14h00" sorte à 14h00-14h05, sans jamais surcharger Supabase.
 * ============================================================================
 */

const config = { schedule: '*/5 * * * *' };
const { palierDeFiche } = require('./lib/palier-fiche.js');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

function sbHeaders(extra) {
  return Object.assign({
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    'Content-Type': 'application/json'
  }, extra || {});
}

// ============================================================================
// 21/12 (James) — SECOURS des fiches cachées du bot (« Publication automatique » éteinte pour un palier).
// À l'heure secours_at (21:00 Haïti, voir calculerSecoursAt dans le bot) :
//   - si une AUTRE fiche du même palier est déjà publiée (ou programmée) pour la même date -> la fiche du bot
//     reste cachée (secours_at remis à NULL : plus jamais reprise) ;
//   - si un match de la fiche a déjà commencé -> reste cachée (jamais une fiche publiée en retard) ;
//   - sinon -> publiée (published=true), une seule fois : le PATCH exige published=false.
// « Garder cachée » dans l'admin = secours_at NULL : cette tâche ne la voit plus.
// ============================================================================
async function traiterSecours(base, maintenant) {
  const bilan = { publiees: [], gardees: [], erreurs: [] };
  const url = `${base}/rest/v1/tickets?select=id,code,sport,play_date,total_odd,score_legs_count,bot_type,status&published=eq.false&secours_at=not.is.null&secours_at=lte.${encodeURIComponent(maintenant)}&limit=20`;
  const resp = await fetch(url, { headers: sbHeaders() });
  if (!resp.ok) throw new Error(`lecture secours: HTTP ${resp.status} — ${await resp.text()}`);
  const dues = await resp.json();
  const annuler = async (tk, raison) => {
    const r = await fetch(`${base}/rest/v1/tickets?id=eq.${tk.id}&published=eq.false`, {
      method: 'PATCH', headers: sbHeaders({ Prefer: 'return=minimal' }), body: JSON.stringify({ secours_at: null })
    });
    if (!r.ok) throw new Error(`annulation: HTTP ${r.status} — ${await r.text()}`);
    bilan.gardees.push(`${tk.code} (${raison})`);
  };
  for (const tk of dues) {
    try {
      if (tk.status !== 'pending') { await annuler(tk, 'fiche déjà réglée'); continue; }
      const palier = palierDeFiche(tk);
      // Autres fiches de la même date : publiées, ou programmées par l'admin (publiées plus tard).
      const ra = await fetch(`${base}/rest/v1/tickets?select=id,code,sport,total_odd,score_legs_count,bot_type,published,scheduled_publish_at&play_date=eq.${tk.play_date}&id=neq.${tk.id}&or=(published.eq.true,scheduled_publish_at.not.is.null)`, { headers: sbHeaders() });
      if (!ra.ok) throw new Error(`lecture autres fiches: HTTP ${ra.status}`);
      const autre = (await ra.json()).find(x => palierDeFiche(x) === palier);
      if (autre) { await annuler(tk, `palier déjà couvert par ${autre.code}`); continue; }
      const rl = await fetch(`${base}/rest/v1/ticket_legs?select=kickoff_at&ticket_id=eq.${tk.id}`, { headers: sbHeaders() });
      if (!rl.ok) throw new Error(`lecture matchs: HTTP ${rl.status}`);
      const debuts = (await rl.json()).map(l => Date.parse(l.kickoff_at)).filter(Number.isFinite);
      if (debuts.some(d => d <= Date.parse(maintenant))) { await annuler(tk, 'un match a déjà commencé'); continue; }
      const up = await fetch(`${base}/rest/v1/tickets?id=eq.${tk.id}&published=eq.false&secours_at=not.is.null`, {
        method: 'PATCH', headers: sbHeaders({ Prefer: 'return=representation' }), body: JSON.stringify({ published: true, secours_at: null })
      });
      if (!up.ok) throw new Error(`publication: HTTP ${up.status} — ${await up.text()}`);
      if ((await up.json()).length) bilan.publiees.push(tk.code);
    } catch (e) {
      bilan.erreurs.push(`${tk.code}: ${e.message}`);
    }
  }
  return bilan;
}

async function handler() {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    console.log('[PUBLISH-SCHEDULED] Configuration Supabase incomplète.');
    return { statusCode: 500, body: 'Configuration incomplète.' };
  }

  const base = SUPABASE_URL.replace(/\/$/, '');
  const maintenant = new Date().toISOString();

  // Secours d'abord, dans son propre try : une panne ici ne bloque jamais les publications programmées.
  try {
    const b = await traiterSecours(base, maintenant);
    if (b.publiees.length || b.gardees.length || b.erreurs.length) console.log('[PUBLISH-SCHEDULED] Secours :', JSON.stringify(b));
  } catch (e) {
    console.log('[PUBLISH-SCHEDULED] Secours en erreur :', e.message);
  }

  try {
    // Toute fiche pas encore publiée dont l'heure programmée est passée.
    const url = `${base}/rest/v1/tickets?select=id,code&published=eq.false&scheduled_publish_at=not.is.null&scheduled_publish_at=lte.${encodeURIComponent(maintenant)}`;
    const resp = await fetch(url, { headers: sbHeaders() });
    if (!resp.ok) throw new Error(`lecture: HTTP ${resp.status} — ${await resp.text()}`);
    const dues = await resp.json();

    if (!dues.length) {
      return { statusCode: 200, body: 'Rien à publier.' };
    }

    let publiees = 0;
    const erreurs = [];
    for (const tk of dues) {
      try {
        const upd = await fetch(`${base}/rest/v1/tickets?id=eq.${tk.id}`, {
          method: 'PATCH',
          headers: sbHeaders({ Prefer: 'return=minimal' }),
          body: JSON.stringify({ published: true })
        });
        if (!upd.ok) throw new Error(`HTTP ${upd.status} — ${await upd.text()}`);
        publiees++;
        console.log(`[PUBLISH-SCHEDULED] Publiée : ${tk.code}`);
      } catch (e) {
        erreurs.push(`${tk.code}: ${e.message}`);
      }
    }

    console.log(`[PUBLISH-SCHEDULED] ${publiees}/${dues.length} fiche(s) publiée(s).`, erreurs.length ? erreurs : '');
    return { statusCode: 200, body: `${publiees} fiche(s) publiée(s).` };
  } catch (e) {
    console.log('[PUBLISH-SCHEDULED] Erreur :', e.message);
    return { statusCode: 500, body: e.message };
  }
}

module.exports.handler = handler;
module.exports.config = config;
module.exports.traiterSecours = traiterSecours;
