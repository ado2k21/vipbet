/**
 * ============================================================================
 * VIP BETCOTE — « COLLER UNE FICHE » : VÉRIFICATION (Netlify Function, HTTP, admin)
 * Fichier : netlify/functions/muse-fiche.js
 * ----------------------------------------------------------------------------
 * 21/12 (James, option A validée ; règles de Muse validées) : l'admin colle le
 * message de Muse ; cette fonction le lit (lib/muse-fiche.js), contrôle les
 * règles, retrouve chaque match dans la liste du jour DÉJÀ enregistrée par le
 * bot et compare la cote à celle déjà en mémoire. AUCUN appel API-Sports :
 * seulement des lectures de la base (api_fixtures_cache, tickets, ticket_legs).
 *
 * Ne publie RIEN : la publication se fait ensuite depuis le navigateur admin,
 * par la fonction de base admin_save_ticket (même chemin que « + Nouvelle fiche »),
 * avec les matchs confirmés ici.
 *
 * SÉCURITÉ : réservé à un compte admin (jeton de session vérifié auprès de
 * Supabase Auth + is_admin avec 2FA), comme bot-generate-tickets-manual.js.
 * Aucune donnée du texte collé n'est exécutée ni écrite.
 * ============================================================================
 */

const bot = require('./bot-generate-tickets-background.js');
const muse = require('./lib/muse-fiche.js');

const { verifierConfigSupabase, sbSelect, partsHaiti, ALLOWED_LEAGUES_FOOT } = bot;

const SUPABASE_URL = process.env.SUPABASE_URL;
// Clé anon PUBLIQUE (déjà dans index.html) : sert seulement à faire valider le jeton par Supabase Auth.
const SUPABASE_ANON_KEY = 'sb_publishable_AtGtgVlUNec--OpbCQ-t3A_nU9oCGUF';
const ECART_COTE_ALERTE = 0.08;   // cote de Muse plus haute que la cote connue de 0,08 ou plus -> avertissement
const TAILLE_MAX_TEXTE = 20000;

function json(statusCode, body) {
  return { statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(body) };
}

// Même vérification que bot-generate-tickets-manual.js : jamais de confiance dans un id/rôle envoyé par le client.
async function verifierAdmin(authHeader) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return { ok: false, code: 401, message: 'Authentification requise.' };
  const token = authHeader.slice(7).trim();
  const base = SUPABASE_URL.replace(/\/$/, '');
  const resp = await fetch(`${base}/auth/v1/user`, { headers: { Authorization: `Bearer ${token}`, apikey: SUPABASE_ANON_KEY } });
  if (!resp.ok) return { ok: false, code: 401, message: 'Session invalide ou expirée.' };
  const user = await resp.json();
  if (!user || !user.id) return { ok: false, code: 401, message: 'Session invalide.' };
  const profils = await sbSelect('profiles', `select=role&id=eq.${encodeURIComponent(user.id)}&limit=1`);
  if (!(profils && profils[0] && profils[0].role === 'admin')) return { ok: false, code: 403, message: 'Réservé aux administrateurs.' };
  const rpc = await fetch(`${base}/rest/v1/rpc/is_admin`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, apikey: SUPABASE_ANON_KEY, 'Content-Type': 'application/json' }, body: '{}'
  });
  const estAdmin = rpc.ok ? await rpc.json().catch(() => false) : false;
  if (estAdmin !== true) return { ok: false, code: 403, message: 'Validation 2FA requise.' };
  return { ok: true };
}

// 22/12 : toujours avec le fournisseur (foot et basket ont tous deux des clés « odds:<id> » : jamais mélangées).
const PROV_FOOT = 'api-sports-football', PROV_BASKET = 'api-sports-basketball';
async function lireCache(cle, provider) {
  const r = await sbSelect('api_fixtures_cache', `select=payload&provider=eq.${provider || PROV_FOOT}&cle=eq.${encodeURIComponent(cle)}&limit=1`);
  return r && r[0] ? r[0].payload : null;
}

// Informations d'un match de la liste, telles que l'admin les voit et que la fiche les enregistre.
function infoMatch(fx) {
  const d = new Date(fx.fixture.date), h = partsHaiti(d);
  const lid = fx.league && fx.league.id, pays = (fx.league && fx.league.country) || '';
  return {
    id: fx.fixture.id, domicile: fx.teams.home.name, exterieur: fx.teams.away.name,
    label: `${fx.teams.home.name} — ${fx.teams.away.name}`, heure: h.heure, date: h.iso, kickoffUtc: d.toISOString(),
    championnat: (fx.league && fx.league.name) || '', pays,
    ligueSuivie: ALLOWED_LEAGUES_FOOT.includes(lid) || pays === 'World'
  };
}

// 21/12 (James) : cote approximative quand le site ne connaît pas la cote : médiane de nos propres
// pronostics des 120 derniers jours pour le même pronostic (sinon valeur moyenne de lib/muse-fiche.js).
async function lireMedianes() {
  const depuis = new Date(Date.now() - 120 * 864e5).toISOString().slice(0, 10);
  const legs = await sbSelect('ticket_legs', `select=pick,odd,tickets!inner(play_date,sport)&tickets.play_date=gte.${depuis}&tickets.sport=eq.foot&odd=gt.1&limit=5000`);
  const par = {};
  (legs || []).forEach(x => { const o = Number(x.odd); if (o > 1 && x.pick) (par[x.pick] = par[x.pick] || []).push(o); });
  const med = {};
  Object.keys(par).forEach(k => { const v = par[k].sort((a, b) => a - b); if (v.length >= 5) med[k] = v[Math.floor(v.length / 2)]; });
  return med;
}

// 22/12 : même principe pour le basket, par TYPE de pari (lib/muse-fiche.js cleApproxBasket), 120 jours, 5 pronostics minimum.
async function lireMedianesBasket() {
  const depuis = new Date(Date.now() - 120 * 864e5).toISOString().slice(0, 10);
  const legs = await sbSelect('ticket_legs', `select=market,pick,odd,tickets!inner(play_date,sport)&tickets.play_date=gte.${depuis}&tickets.sport=eq.basket&odd=gt.1&limit=5000`);
  const par = {};
  (legs || []).forEach(x => { const o = Number(x.odd), k = muse.cleApproxBasket(x.market, x.pick); if (o > 1 && k) (par[k] = par[k] || []).push(o); });
  const med = {};
  Object.keys(par).forEach(k => { const v = par[k].sort((a, b) => a - b); if (v.length >= 5) med[k] = v[Math.floor(v.length / 2)]; });
  return med;
}

// 22/12 : match basket (API-Sports basketball, liste games:<date>:hti, déjà gardée par le bot basket).
function infoMatchBasket(g) {
  const d = new Date(g.date), h = partsHaiti(d);
  return {
    id: g.id, domicile: g.teams.home.name, exterieur: g.teams.away.name,
    label: `${g.teams.home.name} — ${g.teams.away.name}`, heure: h.heure, date: h.iso, kickoffUtc: d.toISOString(),
    championnat: (g.league && g.league.name) || '', pays: (g.country && g.country.name) || '', ligueSuivie: true
  };
}

async function verifier(texte, maintenant, lang) {
  const T = muse.trad(lang);
  const aujourdhui = partsHaiti(maintenant).iso;
  const { fiches, erreurs } = muse.lireMessage(texte, aujourdhui, lang);
  // 22/12 : clés par SPORT et date (foot et basket : listes, identifiants et fiches séparés, jamais mélangés).
  const listes = {}, dejaPublies = {}, fichesMuse = {}, cotesCache = {}, oddsApiJour = {};
  let medianes = null;
  try { medianes = await lireMedianes(); } catch (e) { medianes = null; }
  let medianesB = null;
  if (fiches.some(f => f.sport === 'basket')) { try { medianesB = await lireMedianesBasket(); } catch (e) { medianesB = null; } }
  for (const f of fiches) {
    if (!f.date) continue;
    const basket = f.sport === 'basket', cle = f.sport + ':' + f.date;
    if (f.date < aujourdhui) f.erreurs.push(T('f_date_passee', { d: f.date }));
    if (!(cle in listes)) {
      try {
        if (basket) { const pl = await lireCache('games:' + f.date + ':hti', PROV_BASKET); listes[cle] = pl && Array.isArray(pl.response) && pl.response.length ? pl.response : null; }
        else listes[cle] = await lireCache('fixtures:' + f.date);
      } catch (e) { listes[cle] = null; }
      if (basket) { try { oddsApiJour[cle] = await lireCache('oddsapi-odds:' + f.date, PROV_BASKET); } catch (e) { oddsApiJour[cle] = null; } }
      // 28/12 : basket SANS liste API-Sports (compte suspendu) -> matchs NBA de la liste des cotes du jour (The Odds API),
      // numéros NÉGATIFS identiques à ceux du bot : le règlement automatique les reconnaît (lib/id-source.js).
      if (basket && !listes[cle]) listes[cle] = muse.matchsDepuisOddsApi(oddsApiJour[cle]);
      // Matchs déjà dans une fiche publiée ou en attente de ce jour (bot ou admin), du MÊME sport : avertissement.
      try {
        // 25/12 (James) : TOUTES les lignes du jour, même sans numéro de match (API suspendue -> comparaison par les noms).
        const legs = await sbSelect('ticket_legs', `select=fixture_id,match_label,market,pick,tickets!inner(code,play_date,published,sport,bot_type)&tickets.play_date=eq.${f.date}&tickets.sport=eq.${basket ? 'basket' : 'foot'}&limit=2000`);
        dejaPublies[cle] = (legs || []).map(x => { const tk = x.tickets || {};
          return { code: tk.code, published: tk.published, bot_type: tk.bot_type, fixture_id: x.fixture_id, match_label: x.match_label, market: x.market, pick: x.pick }; });
      } catch (e) { dejaPublies[cle] = []; }
      // Fiche MUSE déjà enregistrée ce jour-là (même type) -> alerte (une 2e fiche serait créée).
      try { fichesMuse[cle] = await sbSelect('tickets', `select=code,published,created_at,legs_count&play_date=eq.${f.date}&code=like.MUSE*&limit=50`) || []; }
      catch (e) { fichesMuse[cle] = []; }
    }
    const memeType = t => { const c = t.code || ''; return basket ? /-BASKET-/.test(c) : (!/-BASKET-/.test(c) && /-R1-P2$/.test(c) === (f.palier === 2)); };
    f.dejaMuse = (fichesMuse[cle] || []).filter(memeType)
      .map(t => ({ heure: t.created_at ? partsHaiti(new Date(t.created_at)).heure : null, matchs: t.legs_count || null, publiee: t.published !== false }));
    const liste = Array.isArray(listes[cle]) ? listes[cle] : null;
    if (!liste) f.avertissements.push(T(basket ? 'f_liste_b' : 'f_liste', { d: f.date }));
    const info = basket ? infoMatchBasket : infoMatch;
    const heureMatch = fx => partsHaiti(new Date(basket ? fx.date : fx.fixture.date)).heure;
    for (const l of f.lignes) {
      l.messages = [];
      if (!liste || !l.domicile) { l.statut = 'introuvable'; continue; }
      const r = muse.rapprocher(l, liste, heureMatch);
      l.statut = r.statut;
      if (r.statut === 'trouve') l.match = info(r.fixture);
      // 23/12 (James) : match inversé = choix à toucher (comme un nom proche) ; le pronostic est CONVERTI dans le sens du vrai match.
      if (r.statut === 'inverse') {
        l.match = info(r.fixture);
        l.inverse = l.market ? muse.inverserPari(l.market, l.pick) : null;
        if (l.market && !l.inverse) l.erreurs.push(T('f_inverse_np', { n: l.n, m: l.match.label }));
      }
      if (r.statut === 'choix') l.candidats = r.candidats.map(c => info(c.fixture));
      if (l.match && (r.statut === 'trouve' || (r.statut === 'inverse' && l.inverse))) {
        const m = l.match;
        // Contrôles faits avec le pari DANS LE SENS DU VRAI MATCH (converti pour une ligne inversée).
        const mk = l.inverse ? l.inverse.market : l.market, pk = l.inverse ? l.inverse.pick : l.pick;
        if (Date.parse(m.kickoffUtc) <= maintenant.getTime()) l.erreurs.push(T('f_commence', { n: l.n, m: m.label }));
        if (!m.ligueSuivie) l.messages.push({ niveau: 'orange', texte: T('f_hors_liste', { c: m.championnat, p: m.pays }) });
        if (m.heure !== l.heure) l.messages.push({ niveau: 'orange', texte: T('f_heure', { a: m.heure, b: l.heure }) });
        if (l.market) {
          const ck = f.sport + ':' + m.id;
          if (!(ck in cotesCache)) { try { cotesCache[ck] = await lireCache('odds:' + m.id, basket ? PROV_BASKET : PROV_FOOT); } catch (e) { cotesCache[ck] = null; } }
          const c = basket ? muse.coteConnueBasket(cotesCache[ck], oddsApiJour[cle], m, mk, pk) : muse.coteConnue(cotesCache[ck], mk, pk);
          if (c != null) {
            l.coteConnue = c;
            if (l.coteMuse != null && l.coteMuse - c >= ECART_COTE_ALERTE - 1e-9) l.messages.push({ niveau: 'orange', texte: T('f_cote_site', { c: c.toFixed(2), m: l.coteMuse.toFixed(2) }) });
          }
        }
      }
    }
    // 25/12 (James) : même match déjà dans une fiche du jour (par numéro OU par les noms, toutes les lignes).
    // MÊME pronostic -> ERREUR qui bloque (le match doit être retiré) ; contraire -> rouge ; autre pronostic -> orange.
    const controleDeja = (lc, matchId, nomMatch) => {
      const res = { erreurs: [], messages: [] };
      const autres = muse.autresFichesMemeMatch(lc, dejaPublies[cle], matchId);
      muse.messagesDejaPublie(lc, autres, lang).forEach((x, i) => {
        if (x.type === 'meme') {
          const o = autres[i];
          res.erreurs.push(T('f_meme_bloque', { n: lc.n, m: nomMatch, nom: muse.nomFiche(o.code, lang, o.bot_type) + (o.published === false ? T('cachee') : '') }));
        } else res.messages.push(x);
      });
      return res;
    };
    for (const l of f.lignes) {
      if (!l.domicile || !l.market) continue;
      const nomMuse = l.domicile + ' — ' + l.exterieur;
      if (l.statut === 'choix') {
        // 28/12 (James) : nom proche -> contrôle fait POUR CHAQUE match proposé (dans ses vrais noms) ; montré
        // après le choix. Le contrôle par les noms de Muse ne sert que si « Aucun (régler à la main) » est choisi.
        (l.candidats || []).forEach(cd => {
          cd.deja = controleDeja(Object.assign({}, l, { statut: 'trouve', match: cd, domicile: cd.domicile, exterieur: cd.exterieur }), cd.id, cd.label);
        });
        l.dejaManuel = controleDeja(l, null, nomMuse);
        continue;
      }
      const r = controleDeja(l, l.match && (l.statut === 'trouve' || l.statut === 'inverse') ? l.match.id : null, nomMuse);
      r.erreurs.forEach(e => l.erreurs.push(e)); r.messages.forEach(m => l.messages.push(m));
    }
    // Cote retenue : site (cache du bot) > cote donnée par Muse > cote approximative (foot ; basket par type de pari depuis le 22/12), à vérifier.
    for (const l of f.lignes) {
      if (!l.market) continue;
      if (l.coteConnue != null) { l.cote = l.coteConnue; l.coteSource = 'site'; }
      else if (l.coteMuse != null) { l.cote = l.coteMuse; l.coteSource = 'muse'; }
      else { l.cote = basket ? muse.coteApproxBasket(l.market, l.pick, medianesB) : muse.coteApprox(l.pick, medianes); l.coteSource = l.cote != null ? 'approx' : 'aucune'; }
    }
    muse.controlerRegles(f, lang);
  }
  // Un même vrai match deux fois dans les fiches collées (même sport).
  // 25/12 : aussi sans numéro de match (par les noms des deux équipes) — ex. même match collé dans la fiche P1 ET la fiche P2.
  const vuesLignes = [];
  fiches.forEach(f => f.lignes.forEach(l => {
    if (!l.domicile) return;
    const id = l.match && (l.statut === 'trouve' || (l.statut === 'inverse' && l.inverse)) ? l.match.id : null;
    const deja = vuesLignes.find(v => v.sport === f.sport && ((id != null && v.id === id) || muse.sensMemeMatch(l.domicile, l.exterieur, v.dom + ' — ' + v.ext)));
    if (deja) l.erreurs.push(muse.trad(lang)('f_doublon', { n: l.n, m: l.match && id != null ? l.match.label : l.domicile + ' — ' + l.exterieur, l: deja.n }));
    else vuesLignes.push({ sport: f.sport, id, dom: l.domicile, ext: l.exterieur, n: l.n });
  }));
  return {
    aujourdhui, erreurs,
    fiches: fiches.map(f => ({
      titre: f.titre, date: f.date, palier: f.palier, sport: f.sport || 'foot', coteTotale: f.coteTotale, coteAnnoncee: f.coteAnnoncee, dejaMuse: f.dejaMuse || [],
      erreurs: f.erreurs, avertissements: f.avertissements,
      lignes: f.lignes.map(l => ({
        n: l.n, domicile: l.domicile || null, exterieur: l.exterieur || null, heure: l.heure || null, championnat: l.championnat || null,
        marche: l.marche || null, prono: l.prono || null, cote: l.cote != null ? l.cote : null, coteSource: l.coteSource || 'aucune',
        coteMuse: l.coteMuse != null ? l.coteMuse : null, market: l.market || null, pick: l.pick || null,
        risque: !!l.risque, victoire: !!l.victoire, avant7: !!l.avant7,
        statut: l.statut || 'introuvable', match: l.match || null, candidats: l.candidats || [], dejaManuel: l.dejaManuel || null, inverse: l.inverse || null,
        coteConnue: l.coteConnue != null ? l.coteConnue : null, erreurs: l.erreurs, messages: l.messages || []
      }))
    }))
  };
}

// 22/12 (James) : « Copier la liste pour Muse ». Matchs des championnats SUIVIS pour une date, lus dans la liste
// déjà gardée par le bot (api_fixtures_cache, clé fixtures:<date>) : AUCUN appel API, AUCUNE cote.
const PAYS_FR = { England: 'Angleterre', Spain: 'Espagne', Italy: 'Italie', Germany: 'Allemagne', France: 'France', Netherlands: 'Pays-Bas',
  Portugal: 'Portugal', Belgium: 'Belgique', Scotland: 'Écosse', Turkey: 'Turquie', Brazil: 'Brésil', Argentina: 'Argentine', USA: 'États-Unis',
  Mexico: 'Mexique', 'Saudi-Arabia': 'Arabie saoudite', World: 'Monde', Switzerland: 'Suisse', Austria: 'Autriche', Greece: 'Grèce', Denmark: 'Danemark' };
function construireListeMuse(liste, dateIso, maintenant) {
  if (!Array.isArray(liste)) return null;
  const matchs = liste.map(infoMatch)
    .filter(m => m.ligueSuivie && m.date === dateIso && Date.parse(m.kickoffUtc) > maintenant.getTime());
  const groupes = new Map();
  matchs.forEach(m => {
    const pays = PAYS_FR[m.pays] || m.pays || '';
    const cle = (pays ? pays.toUpperCase() + ' · ' : '') + m.championnat;
    if (!groupes.has(cle)) groupes.set(cle, []);
    groupes.get(cle).push(m);
  });
  const cles = Array.from(groupes.keys()).sort((a, b) => a.localeCompare(b, 'fr'));
  const jjmm = dateIso.slice(8, 10) + '/' + dateIso.slice(5, 7);
  const lignes = [`LISTE DES MATCHS ${jjmm} · heure d'Haïti`, 'Championnats suivis seulement · sans cote', 'Tu peux aussi choisir un match hors liste.'];
  cles.forEach(cle => {
    lignes.push('', cle);
    groupes.get(cle).sort((a, b) => a.kickoffUtc.localeCompare(b.kickoffUtc))
      .forEach(m => lignes.push(`${m.heure}  ${m.domicile} - ${m.exterieur}`));
  });
  return { texte: lignes.join('\n'), matchs: matchs.length, championnats: cles.length };
}

async function handler(event) {
  if (event.httpMethod !== 'POST') return json(405, { erreur: muse.trad()('h_methode') });
  try { verifierConfigSupabase(); } catch (e) { return json(500, { erreur: e.message }); }
  let auth;
  try { auth = await verifierAdmin(event.headers && (event.headers.authorization || event.headers.Authorization)); }
  catch (e) { return json(500, { erreur: muse.trad()('h_admin') }); }
  if (!auth.ok) return json(auth.code, { erreur: auth.message });
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch (e) { return json(400, { erreur: muse.trad()('h_json') }); }
  if (body.action === 'liste') {
    const date = String(body.date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json(400, { erreur: 'date' });
    try {
      const r = construireListeMuse(await lireCache('fixtures:' + date), date, new Date());
      return json(200, r && r.matchs ? r : { vide: true });
    } catch (e) { return json(500, { erreur: String(e.message || e).slice(0, 200) }); }
  }
  const texte = String(body.texte || '');
  // 21/12 : langue de l'admin (fr / en / ht seulement ; sinon français).
  const lang = ['fr', 'en', 'ht'].includes(body.lang) ? body.lang : 'fr', T = muse.trad(lang);
  if (!texte.trim()) return json(400, { erreur: T('h_vide') });
  if (texte.length > TAILLE_MAX_TEXTE) return json(400, { erreur: T('h_long') });
  try { return json(200, await verifier(texte, new Date(), lang)); }
  catch (e) { return json(500, { erreur: T('h_impossible') + String(e.message || e).slice(0, 200) }); }
}

module.exports = { handler, verifier, construireListeMuse };
