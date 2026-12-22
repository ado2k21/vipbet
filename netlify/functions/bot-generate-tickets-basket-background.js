/**
 * ============================================================================
 * VIP BETCOTE — BOT DE GÉNÉRATION DES FICHES BASKETBALL (Netlify Background Function)
 * Fichier : netlify/functions/bot-generate-tickets-basket-background.js
 * ----------------------------------------------------------------------------
 * Session suivante, demande explicite de James, confirmée par le diagnostic
 * ?diag=basket du même jour (host v1.basketball.api-sports.io, quota
 * SÉPARÉ du football — 100/jour indépendant, jamais partagé).
 *
 * RÈGLES EXPLICITES DE JAMES POUR CE MOTEUR (différentes du foot, jamais
 * les mêmes règles bêtement recopiées) — CORRIGÉES une 2e fois par James
 * (session suivante, même jour) :
 *  1. Pas seulement NBA — tous les championnats que les bookmakers
 *     couvrent réellement (confirmé le jour même : NBA W, LNBP, VBA,
 *     compétitions internationales...). Aucune liste blanche de
 *     championnat, contrairement à ALLOWED_LEAGUES_FOOT.
 *  2. UNE SEULE FICHE COMBINÉE par jour (pas plusieurs fiches comme la
 *     première version) — plusieurs sélections DANS cette même fiche
 *     (comme un combiné foot), jamais un seul pick isolé.
 *  3. AUCUN plancher de cote obligatoire (contrairement au foot, où
 *     min_total_odd bloquait avant le correctif du même jour) — mais un
 *     PLAFOND strict à 25 pour cette fiche unique, quel que soit le
 *     nombre de sélections qu'il faut pour l'atteindre ou non.
 *  4. Fenêtre horaire jusqu'à 23h59 Haïti (juste avant minuit) INCLUSE —
 *     jamais coupée à 22h00 comme le foot. dateCible reste "demain" (même
 *     règle que le foot), donc un match à 23h50 Haïti reste bien un match
 *     de demain, jamais exclu.
 *  5. La fiche est partagée à TOUS les plans, peu importe sa cote —
 *     publiée une seule fois à min_plan_rank=1, la cascade d'accès déjà
 *     en place couvre tous les rangs au-dessus automatiquement.
 *  6. Générée à 19h00 Haïti — VOLONTAIREMENT différent des 18h30 du foot
 *     (demande explicite de James : éviter que les deux moteurs tournent
 *     en même temps et surchargent le site).
 *  7. sport='basket' sur la fiche → l'étiquette "Basketball" déjà câblée
 *     côté Dashboard/Admin (titreFicheDash/titreFiche, prime sur "Cote
 *     normal"/"Score exact") s'affiche automatiquement, sans rien changer
 *     côté front.
 *
 * ⚠️ HYPOTHÈSES NON ENCORE VÉRIFIÉES EN CONDITIONS RÉELLES (aucun match
 * basketball n'était en cours au moment du diagnostic — saison NBA en
 * pause fin août) :
 *  - g.status.short === 'NS' pour "pas encore commencé" — cohérent avec
 *    la convention déjà confirmée côté football sur cette même famille
 *    d'API, mais jamais vu explicitement pour le basketball.
 *  Si cette hypothèse est fausse, l'effet est SANS DANGER (best-effort) :
 *  au pire, un match déjà commencé serait filtré à tort (aucune fiche
 *  publiée ce jour-là), jamais l'inverse.
 *
 * Réutilise directement les briques déjà exportées par
 * bot-generate-tickets-background.js (config Supabase, fuseau horaire,
 * publierFiche) via require() — jamais une copie séparée.
 * ============================================================================
 */

// Fenêtre DÉLIBÉRÉMENT DIFFÉRENTE du foot (21h-23h59 UTC) — cible 19h00
// Haïti, décalée d'une heure par rapport aux 18h30 du foot pour ne jamais
// faire tourner les deux moteurs en même temps (demande explicite de
// James). 19h00 Haïti franchit minuit UTC selon la saison (23h00 UTC en
// heure d'été UTC-4, 00h00 UTC le jour suivant en heure standard UTC-5) —
// deux valeurs d'heures séparées par une virgule, jamais une plage
// unique (23-0 n'est pas une plage cron valide).
// CORRIGÉ (session diagnostic, 03/09, demande explicite de James) : ajout
// de l'heure UTC 1 (=20h-20h59 Haïti) — même raison exacte que le bot
// football (voir bot-generate-tickets-background.js) : le filet de
// secours interne ne pouvait jamais se déclencher tant que Netlify
// n'appelait pas la fonction pendant cette heure-là.
//
// MODIFIÉ (06/09, demande explicite de James) : secours déplacé de 20h à
// 22h Haïti. Traduction UTC pour les 2 décalages possibles (été UTC-4 /
// hiver UTC-5) : 22h Haïti = 02h UTC (été) ou 03h UTC (hiver) — d'où les
// heures 2 et 3 ci-dessous. L'heure 1 (ancien secours 20h Haïti en heure
// d'hiver) n'est plus nécessaire et est retirée ; 23 et 0 restent
// nécessaires à la fenêtre NORMALE (19h Haïti, été et hiver). RAPPEL :
// cette valeur n'est que documentaire — seule la déclaration dans
// netlify.toml est réellement prise en compte par Netlify.
const config = {
  schedule: '*/15 17-21,23,0,2,3 * * *'   // 02/12 : + 17-21 UTC = 13h-16h Haïti (été / hiver), fiche reportée
};

const bot = require('./bot-generate-tickets-background.js');
const {
  verifierConfigSupabase, sbSelect, sbInsert, sbRpc, partsHaiti, heureHaitiDuMatch,
  dateCibleDemainHaiti, publierFiche, attendre, API_SPORTS_KEY, BASKET_HOST,
  recupererFiabiliteMarches, annoterPoolAvecFiabilite
} = bot;
// Encodage id The Odds API (chaîne hexadécimale) -> entier négatif compatible
// avec ticket_legs.fixture_id (bigint). Module partagé avec le règlement.
const { oddsApiIdVersEntier } = require('./lib/id-source.js');
const oddsApiGarde = require('./lib/odds-api-garde.js'); // 20/11 : quota The Odds API (cache, compteur, marqueur)
// Garde-fous quota (30/09, suite à l'audit) — voir lib/quota-guard.js.
const garde = require('./lib/quota-guard.js');
const apprentissage = require('./lib/basket-apprentissage.js'); // 14/11 : apprentissage par segment + journal

// ============================================================================
// SUIVI DE QUOTA BASKETBALL — même principe que le foot (voir
// verifierEtIncrementerQuota dans bot-generate-tickets-background.js), mais
// completement independant : provider différent dans la MÊME table
// api_quota_usage (déjà générique, colonne provider en texte libre).
// ============================================================================
// CHANGÉ (30/09, audit) : 90 → 75. Le compteur basket est partagé avec le
// règlement (plafond 95 de son côté) : la génération laisse ainsi ~20 appels
// au règlement et aux diagnostics. Une génération normale en consomme ~30-45.
const QUOTA_MAX_JOUR_BASKET = 75;
let quotaInterneEpuiseBasket = false;
let compteur429Basket = 0; // refus de débit consécutifs de ce passage

// ----------------------------------------------------------------------------
// CACHE basket (30/09, audit) — même table et même RPC que le cache du foot
// (api_fixtures_cache / cache_api_fixtures_upsert), provider distinct. Jusqu'ici
// le basket n'avait AUCUN cache : chaque passage de la fenêtre (jusqu'à 4 par
// créneau) refaisait les mêmes appels, y compris quand il n'y a aucun match
// (intersaison NBA) — d'où ~44 appels/jour pour rien. Jamais bloquant : un
// échec de lecture/écriture retombe simplement sur l'appel réel, comme avant.
// ----------------------------------------------------------------------------
// Les MARQUEURS « rien trouvé » (aucun match / aucune cote) ne servent qu'au
// passage AUTOMATIQUE (handler). Une génération manuelle admin les ignore : elle
// est déclenchée volontairement, souvent justement parce que du nouveau est
// apparu, et ne doit jamais être bloquée par un « vide » vieux d'une heure.
let utiliserMarqueursVides = false;
let lectureDirecteOddsApi = false; // 02/12 : passages 13h-16h (fiche reportée) : The Odds API toujours relue en direct
const CACHE_PROVIDER_BASKET = 'api-sports-basketball';
const CACHE_TTL_BASKET_MS = 6 * 60 * 60 * 1000;      // réponse non vide
const CACHE_TTL_BASKET_VIDE_MS = 90 * 60 * 1000;      // réponse valide mais vide (aucun match)
const CACHE_TTL_ODDS_API_VIDE_MS = 60 * 60 * 1000;    // The Odds API : aucun match NBA ce jour-là
const CACHE_TTL_ODDS_API_COTES_MS = 20 * 60 * 60 * 1000; // 20/11 : The Odds API, cotes NBA du jour lues 1 fois/jour
async function lireCacheBasket(cle, ttlMs) {
  try {
    const rows = await sbSelect('api_fixtures_cache', `select=payload,fetched_at&provider=eq.${CACHE_PROVIDER_BASKET}&cle=eq.${encodeURIComponent(cle)}&limit=1`);
    if (rows && rows.length) {
      const age = Date.now() - new Date(rows[0].fetched_at).getTime();
      if (age >= 0 && age < ttlMs) return rows[0].payload;
    }
  } catch (e) { /* jamais bloquant — repli sur l'appel réel */ }
  return null;
}
async function ecrireCacheBasket(cle, payload) {
  try { await sbRpc('cache_api_fixtures_upsert', { p_provider: CACHE_PROVIDER_BASKET, p_cle: cle, p_payload: payload }); }
  catch (e) { /* jamais bloquant */ }
}

async function verifierEtIncrementerQuotaBasket(contexte) {
  if (quotaInterneEpuiseBasket) return false;
  try {
    const r = await sbRpc('increment_api_quota', { p_provider: 'api-sports-basketball', p_max: QUOTA_MAX_JOUR_BASKET });
    if (r && r.quota_restant <= 0) {
      quotaInterneEpuiseBasket = true;
      stats.erreurs.push(`[QUOTA INTERNE ÉPUISÉ] ${contexte || ''} — arrêt propre avant de cogner le vrai quota.`);
      return false;
    }
    return true;
  } catch (e) {
    stats.erreurs.push(`suivi_quota_basket: ${e.message}`);
    return true; // jamais bloquant sur un échec du suivi lui-même
  }
}

// ============================================================================
// SUIVI DU VRAI QUOTA API-SPORTS BASKETBALL (session suivante, demande
// explicite de James : "quota restant séparé foot/basket en temps réel") —
// même principe et mêmes en-têtes que enregistrerQuotaReel côté foot (voir
// bot-generate-tickets-background.js), mais écrit sous le provider
// 'api-sports-basketball' — football et basketball sont deux abonnements
// API-Sports RÉELLEMENT distincts (même clé d'API, mais deux produits
// séparés chez API-Sports, chacun avec son propre plafond de 100/jour),
// donc leurs en-têtes x-ratelimit-* ne reflètent JAMAIS le même compteur.
// Non-bloquant, comme côté foot : un échec ici n'empêche jamais l'appel
// API-Sports réel qui vient d'avoir lieu.
// ============================================================================
async function enregistrerQuotaReelBasket(resp) {
  try {
    const remaining = resp.headers.get('x-ratelimit-requests-remaining');
    const limite = resp.headers.get('x-ratelimit-requests-limit');
    if (remaining === null || limite === null) return;
    // COUPURE SUR LE VRAI QUOTA (30/09) — même règle que le foot.
    if (!quotaInterneEpuiseBasket && garde.resteReelSousReserve(remaining, garde.RESERVE_REEL_GENERATION)) {
      quotaInterneEpuiseBasket = true;
      stats.erreurs.push(`[COUPURE QUOTA RÉEL] il ne reste que ${remaining}/${limite} requêtes API-Sports basket aujourd'hui (réserve ${garde.RESERVE_REEL_GENERATION}) — arrêt des appels de génération.`);
    }
    await sbRpc('record_real_api_quota', {
      p_provider: 'api-sports-basketball',
      p_remaining: parseInt(remaining, 10),
      p_limit: parseInt(limite, 10)
    });
  } catch (e) {
    stats.erreurs.push(`suivi_quota_reel_basket: ${e.message}`);
  }
}

async function apiSportsGetBasketRaw(path, params) {
  // 21/11 (James : « aucun match NBA alors que la NBA doit passer d'abord ») : API-Sports range
  // les matchs par date UTC. Un match NBA du soir en Haïti (19:00-22:30) tombe le LENDEMAIN en
  // UTC : /games?date=J ne le renvoyait jamais. On demande donc la date en heure d'Haïti.
  if (path === '/games' && params && params.date && !params.timezone) params = Object.assign({}, params, { timezone: 'America/Port-au-Prince' });
  // Cache des listes de matchs par date (30/09) — vérifié AVANT le compteur :
  // une réponse en cache ne consomme aucune requête API-Sports.
  // 21/11 : clé « :hti » (date Haïti) — jamais une ancienne liste en date UTC.
  const cleCache = (path === '/games' && params && params.date) ? `games:${params.date}:hti` : null;
  if (cleCache) {
    const enCache = await lireCacheBasket(cleCache, CACHE_TTL_BASKET_MS);
    if (enCache && Array.isArray(enCache.response)) {
      if (enCache.response.length > 0) return { response: enCache.response };
      if (utiliserMarqueursVides && (await lireCacheBasket(cleCache, CACHE_TTL_BASKET_VIDE_MS))) return { response: [] };
    }
  }
  const ok = await verifierEtIncrementerQuotaBasket(`${path}`);
  if (!ok) return { response: [] };
  const url = new URL(`https://${BASKET_HOST}${path}`);
  Object.entries(params || {}).forEach(([k, v]) => url.searchParams.set(k, v));
  const resp = await fetch(url.toString(), { headers: { 'x-apisports-key': API_SPORTS_KEY } });
  await enregistrerQuotaReelBasket(resp);
  if (!resp.ok) throw new Error(`API-Sports basket ${path} → HTTP ${resp.status}`);
  const data = await resp.json();
  const messagesErreur = data.errors && (Array.isArray(data.errors) ? data.errors : Object.values(data.errors));
  if (messagesErreur && messagesErreur.length) {
    stats.erreurs.push(`API-Sports basket ${path}${/request limit|reached the.*limit/i.test(messagesErreur.join(' ')) ? ' [QUOTA JOURNALIER DÉPASSÉ]' : ''}: ${messagesErreur.join(' | ')}`);
    // COUPURE (30/09) : quota atteint ou compte suspendu → plus aucun appel
    // API-Sports pour ce passage (chacun échouerait de la même façon).
    const genre = garde.classerErreurApi(messagesErreur);
    if ((genre === 'quota' || genre === 'suspendu') && !quotaInterneEpuiseBasket) {
      quotaInterneEpuiseBasket = true;
      stats.erreurs.push(`[COUPURE API] ${genre === 'suspendu' ? 'compte/clé refusé par API-Sports' : 'quota journalier atteint'} — arrêt des appels API-Sports basket pour ce passage.`);
    }
  } else if (cleCache) {
    // Réponse VALIDE (même vide) : gardée pour les passages suivants du soir.
    await ecrireCacheBasket(cleCache, { response: data.response || [] });
  }
  return data;
}

// ============================================================================
// SOURCE DE REPLI — The Odds API (29/09, ajoutée pendant la suspension du
// compte API-Sports confirmée dans bot_run_log : "Your account is suspended,
// check on https://dashboard.api-football.com" sur CHAQUE passage depuis le
// 08/09, aucune fiche basket réellement publiée depuis le 25/09).
//
// Architecture volontairement en ADAPTATEUR (conforme au cahier des charges :
// "le moteur doit être indépendant de la source de données") : les fonctions
// ci-dessous ne changent RIEN à extraireMarchesBasket/construireFicheBasket/
// cascadeFicheBasket, qui restent strictement inchangées. Elles produisent
// seulement des objets à la MÊME forme que ceux qu'API-Sports renvoyait déjà
// (g.id/g.date/g.status.short/g.teams/g.league/g.country pour les matchs,
// bookmakers[].bets[id:2|4] pour les cotes) — tout le reste du moteur
// continue de fonctionner sans savoir d'où viennent les données.
//
// LIMITE CONNUE (testée en direct le 29/09 avec une vraie clé The Odds API) :
// le plan gratuit ne renvoie, pour la NBA, QUE les marchés 1X2 (h2h) et
// Plus/Moins (totals) — jamais de Handicap sur ce plan pour ce sport. Ce
// n'est PAS une régression : extraireMarchesBasket ne traite déjà que ces
// deux marchés (id=2/id=4) — "Handicap asiatique... volontairement laissé de
// côté pour l'instant", voir commentaire d'origine plus haut. Couverture donc
// strictement identique à ce qu'API-Sports fournissait déjà à ce moteur.
//
// UN SEUL APPEL réseau par passage (jamais un appel par match comme
// API-Sports) : The Odds API renvoie TOUS les matchs NBA à venir en une
// fois, avec leurs cotes. Résultat gardé en mémoire le temps du passage
// (_cacheOddsApiBasket) pour que recupererCoteParMatchBasket() n'ait jamais
// besoin d'un second appel réseau par candidat — l'API-Sports, elle, exige
// un appel par match, ce qui n'a plus de sens ici.
//
// RÉACTIVATION AUTOMATIQUE : dès qu'API-Sports recommence à répondre avec de
// vrais matchs (compte réactivé), recupererMatchsBasketJour reprend cette
// source EN PRIORITÉ (voir plus bas) — aucune bascule manuelle à faire.
// ============================================================================
const ODDS_API_KEY = (process.env.ODDS_API_KEY || '').trim();
const ODDS_API_HOST = 'api.the-odds-api.com';
let _sourceBasketActuelle = 'api-sports'; // trace pour recupererCoteParMatchBasket, jamais lue ailleurs
// 03/12 (James) : matchs NBA PRÉVUS selon API-Sports (source « mixte »). The Odds API ne liste que les
// matchs déjà cotés : le 02/12 au soir, 3 NBA prévus le 03/12 mais 1 seul chez The Odds API -> le report
// à 13h ne s'est pas déclenché. Lu seulement par la décision « reporter à 13h ».
let _nbaPrevusApiSports = [];
let _cacheOddsApiBasket = new Map(); // gameId ENTIER NÉGATIF (id The Odds API encodé, voir lib/id-source.js) -> oddsItem à la forme API-Sports

// Mêmes en-têtes de quota qu'API-Sports (x-requests-*, jamais x-ratelimit-*
// chez ce fournisseur) — même mécanisme générique record_real_api_quota,
// juste un provider différent ('odds-api-basketball') pour ne jamais
// mélanger les deux compteurs sur le tableau de bord admin.
async function enregistrerQuotaReelOddsApi(resp) {
  try {
    const remaining = resp.headers.get('x-requests-remaining');
    const used = resp.headers.get('x-requests-used');
    if (remaining === null) return;
    await sbRpc('record_real_api_quota', {
      p_provider: 'odds-api-basketball',
      p_remaining: parseInt(remaining, 10),
      p_limit: (used !== null) ? (parseInt(remaining, 10) + parseInt(used, 10)) : null
    });
  } catch (e) {
    stats.erreurs.push('suivi_quota_odds_api: ' + e.message);
  }
}

// Traduit un évènement The Odds API vers la forme "g" qu'API-Sports
// renvoyait déjà (voir boucle matchsJour.forEach dans handler) — mêmes noms
// de champs exacts, pour ne rien changer au reste du fichier.
function evenementOddsApiVersFormatApiSports(ev) {
  return {
    // CRITIQUE (30/09, second correctif) : ticket_legs.fixture_id est un
    // BIGINT en base. L'id The Odds API est une chaîne hexadécimale que
    // Postgres refuse d'insérer (22P02) — la fiche aurait été perdue à la
    // publication. On l'encode donc ici, à la source, en entier NÉGATIF
    // (voir lib/id-source.js) : tout le reste du pipeline (noms[], candidats,
    // anti-doublon, publication, règlement) le traite comme n'importe quel
    // id numérique, sans aucune autre modification. Les ids API-Sports sont
    // toujours positifs, donc jamais de collision entre les deux sources.
    id: oddsApiIdVersEntier(ev.id),
    date: ev.commence_time,
    status: { short: 'NS' }, // /odds ne renvoie jamais un match déjà commencé ou terminé, uniquement à venir
    teams: {
      home: { name: ev.home_team, id: null }, // pas d'id numérique côté Odds API — profils/projection retombent sur null (déjà géré, additif uniquement)
      away: { name: ev.away_team, id: null }
    },
    league: { name: 'NBA' },
    country: { name: 'USA' }
  };
}

// Construit l'objet "oddsItem" à la forme API-Sports (bookmakers[].bets[])
// à partir d'un seul évènement The Odds API — nécessaire pour qu'extraireMarchesBasket
// (jamais modifiée) continue de fonctionner à l'identique quelle que soit la source.
function evenementOddsApiVersOddsItem(ev) {
  const bookmakers = ev.bookmakers || [];
  const bk = bookmakers.find(b => (b.markets || []).some(m => m.key === 'h2h') && (b.markets || []).some(m => m.key === 'totals'))
          || bookmakers[0];
  if (!bk) return null;
  const bets = [];
  const mH2h = (bk.markets || []).find(m => m.key === 'h2h');
  if (mH2h) {
    // CRITIQUE (30/09) — The Odds API donne le NOM REEL de l'equipe dans
    // outcome.name (ex: "Boston Celtics"), jamais "Home"/"Away". Or
    // evaluerLegBasket() cote reglement (bot-settle-results.js) compare le
    // pick au litteral 'Home'/'Away' (convention API-Sports basketball,
    // jamais touchee). Sans cette traduction, un pick genere via The Odds
    // API contiendrait "Victoire : Boston Celtics" -> ne peut JAMAIS
    // egaler 'Home' ni 'Away' -> resultat FAUX garanti (toujours "lost")
    // au lieu d'un simple void/en-attente. On traduit donc ici, a la
    // source, pour que le pick stocke soit strictement identique quelle
    // que soit la source de la cote. Si un nom ne correspond a aucun des
    // deux camps annonces par l'evenement (donnee suspecte), on ecarte ce
    // marche entierement plutot que de risquer une equivalence fausse.
    const home = ev.home_team, away = ev.away_team;
    const traduits = (mH2h.outcomes || []).map(o => {
      if (o.name === home) return { value: 'Home', odd: o.price };
      if (o.name === away) return { value: 'Away', odd: o.price };
      return null;
    });
    if (traduits.every(Boolean) && traduits.length === 2) {
      bets.push({ id: 2, values: traduits });
    }
  }
  const mTotals = (bk.markets || []).find(m => m.key === 'totals');
  if (mTotals) {
    // format "Over 231.5" / "Under 231.5" — exactement ce qu'attend
    // traduirePointsBasket() plus bas, jamais touchée.
    bets.push({ id: 4, values: (mTotals.outcomes || []).map(o => ({ value: `${o.name} ${o.point}`, odd: o.price })) });
  }
  if (!bets.length) return null;
  return { bookmakers: [{ id: 8, bets }] };
}

async function recupererMatchsBasketJourOddsApi(dateCible) {
  if (!ODDS_API_KEY) {
    stats.erreurs.push('ODDS_API_KEY absente — repli The Odds API impossible.');
    return [];
  }
  // 30/09 : « aucun match NBA ce jour-là » déjà constaté il y a moins d'1h →
  // on ne redépense pas de crédits The Odds API (500/mois seulement).
  const marqueurVide = (utiliserMarqueursVides && !lectureDirecteOddsApi)
    ? await lireCacheBasket(`oddsapi-vide:${dateCible}`, CACHE_TTL_ODDS_API_VIDE_MS)
    : null;
  if (marqueurVide && marqueurVide.vide === true) {
    _cacheOddsApiBasket = new Map();
    return [];
  }
  // 20/11 : quota mensuel épuisé constaté (marqueur 12 h) → aucun appel, repli API-Sports.
  // Noté hors « erreurs » : ce n'est pas un refus de ce passage (le suivi des crédits restants
  // et l'alerte dédiée « Quota mensuel The Odds API » passent par api_quota_usage).
  const gOdds = oddsApiGarde.creer({ sbSelect, sbRpc, erreurs: stats.erreurs });
  if (await gOdds.quotaEpuise()) {
    stats.oddsApi = 'quota mensuel épuisé — appel évité (marqueur 12 h), repli API-Sports';
    _cacheOddsApiBasket = new Map();
    return [];
  }
  // 20/11 : cotes NBA lues UNE fois par jour (cache 20 h) au passage automatique, au lieu de
  // ≈2 crédits à chaque passage. Une génération manuelle admin relit toujours en direct.
  const cleCotesJour = `oddsapi-odds:${dateCible}`;
  let evenementsCache = (utiliserMarqueursVides && !lectureDirecteOddsApi) ? await gOdds.lireCache(cleCotesJour, CACHE_TTL_ODDS_API_COTES_MS) : null;
  if (Array.isArray(evenementsCache)) {
    stats.oddsApi = 'cotes NBA du jour lues depuis le cache (aucun crédit)';
    return traiterEvenementsOddsApi(evenementsCache, dateCible);
  }
  const url = new URL(`https://${ODDS_API_HOST}/v4/sports/basketball_nba/odds/`);
  url.searchParams.set('apiKey', ODDS_API_KEY);
  url.searchParams.set('regions', 'us');
  url.searchParams.set('markets', 'h2h,totals'); // jamais 'spreads' : extraireMarchesBasket ne sait déjà traiter que id=2/id=4, le demander coûterait des crédits pour rien
  url.searchParams.set('oddsFormat', 'decimal');
  url.searchParams.set('dateFormat', 'iso');

  let resp;
  try {
    resp = await fetch(url.toString());
  } catch (e) {
    stats.erreurs.push('odds-api basket/odds: ' + e.message);
    return [];
  }
  if (!resp.ok) {
    const texte = await resp.text().catch(() => '');
    await gOdds.apresAppel(resp, texte);   // compte l'appel + crédits restants + marqueur si quota épuisé
    stats.erreurs.push(`odds-api basket/odds: HTTP ${resp.status} ${texte.slice(0, 300)}`);
    return [];
  }
  await gOdds.apresAppel(resp);
  let evenements;
  try {
    evenements = await resp.json();
  } catch (e) {
    stats.erreurs.push('odds-api basket/odds: réponse JSON invalide');
    return [];
  }
  if (!Array.isArray(evenements)) return [];
  // Cache du jour : seulement les matchs de cette date (Haïti), jamais toute la saison.
  const duJour = evenements.filter(ev => {
    const h = ev && ev.commence_time ? heureHaitiDuMatch(ev.commence_time) : null;
    return !!(h && h.iso === dateCible);
  });
  if (duJour.length) await gOdds.ecrireCache(cleCotesJour, duJour);
  return traiterEvenementsOddsApi(evenements, dateCible);
}

async function traiterEvenementsOddsApi(evenements, dateCible) {
  _cacheOddsApiBasket = new Map(); // repart de zéro à chaque appel — jamais un résidu d'un passage précédent
  const resultats = [];
  evenements.forEach(ev => {
    if (!ev || !ev.id || !ev.commence_time) return;
    // Filtre date/heure Haïti ICI (The Odds API n'a pas de paramètre "date=",
    // contrairement à API-Sports, qui renvoyait déjà uniquement le jour
    // demandé) — même fenêtre exacte que le filtre redondant du handler plus
    // bas (BASKET_MIN_HOUR/BASKET_MAX_MINUTES) : les deux disent la même
        // chose, jamais en conflit.
    const h = heureHaitiDuMatch(ev.commence_time);
    if (!h || h.iso !== dateCible) return;
    const minutesJour = h.heureNum * 60 + h.minuteNum;
    if (minutesJour < BASKET_MIN_HOUR * 60 || minutesJour > BASKET_MAX_MINUTES) return;

    // Id encodé en entier (voir evenementOddsApiVersFormatApiSports). Un id
    // illisible n'est jamais publié : mieux vaut écarter ce match que
    // risquer une insertion refusée par la base qui ferait perdre la fiche.
    const idNumerique = oddsApiIdVersEntier(ev.id);
    if (idNumerique === null) {
      stats.erreurs.push(`odds-api basket: id de match illisible ("${String(ev.id).slice(0, 12)}…"), match écarté`);
      return;
    }
    // Collision de l'encodage (probabilité négligeable, 2^52 valeurs) : on
    // garde le premier match et on écarte le second plutôt que d'en
    // mélanger deux sous le même identifiant.
    if (_cacheOddsApiBasket.has(idNumerique)) {
      stats.erreurs.push(`odds-api basket: collision d'identifiant encodé (${idNumerique}), second match écarté`);
      return;
    }

    const oddsItem = evenementOddsApiVersOddsItem(ev);
    if (!oddsItem) return; // aucune cote exploitable pour ce match, jamais un candidat cassé plus loin dans le pipeline
    _cacheOddsApiBasket.set(idNumerique, oddsItem);
    resultats.push(evenementOddsApiVersFormatApiSports(ev));
  });
  // Réponse valide mais aucun match exploitable pour cette date : marqueur 1h.
  if (!resultats.length) await ecrireCacheBasket(`oddsapi-vide:${dateCible}`, { vide: true });
  return resultats;
}

// ============================================================================
// PROFILS RÉELS DE SCORING PAR ÉQUIPE (session suivante, demande explicite
// de James : "vraies statistiques pour une rentabilité réelle") — CE QUI
// EST RÉELLEMENT POSSIBLE, confirmé par ?diag=basket-stats du 30/08 :
// /statistics et /standings sont REFUSÉS sur le plan gratuit pour la
// saison en cours ("Free plans do not have access to this season, try
// from 2022 to 2024") — donc AUCUNE projection pace/efficacité n'est
// constructible. En revanche /games?date= (déjà utilisé partout ailleurs,
// confirmé SANS restriction de saison) contient déjà le score final
// complet (scores.home.total/away.total) de chaque match terminé — on
// peut donc calculer NOUS-MÊMES une vraie moyenne de points marqués/
// encaissés par équipe, à domicile et à l'extérieur, uniquement à partir
// de résultats réels déjà joués. Ce n'est PAS du pace/efficacité avancé
// (impossible aujourd'hui), mais c'est une vraie statistique, jamais
// inventée — utilisée plus bas comme signal supplémentaire, jamais un
// filtre qui bloque à lui seul.
// ============================================================================
// CORRIGÉ (session suivante, confirmé par un test réel le 30/08) : le plan
// gratuit API-Sports basketball restreint /games?date= à une fenêtre
// glissante de 3 jours autour d'aujourd'hui ("Free plans do not have
// access to this date, try from 2026-08-29 to 2026-08-31" testé le
// 2026-08-30) — jamais 10 jours en arrière comme supposé initialement.
// Réduit à 1 jour (hier, la seule vraie donnée accessible) pour ne plus
// gaspiller des appels voués à l'échec à coup sûr.
const HISTORIQUE_JOURS_BASKET = 1;
const HISTORIQUE_MIN_MATCHS_BASKET = 3; // en dessous, échantillon jugé trop faible — jamais utilisé

async function recupererProfilsEquipesBasket(dateCible) {
  const profils = new Map(); // teamId -> { n, ptsPour, ptsContre, nDom, ptsPourDom, ptsContreDom, nExt, ptsPourExt, ptsContreExt }
  function ajouter(teamId, pour, contre, domicile) {
    if (!profils.has(teamId)) profils.set(teamId, { n: 0, ptsPour: 0, ptsContre: 0, nDom: 0, ptsPourDom: 0, ptsContreDom: 0, nExt: 0, ptsPourExt: 0, ptsContreExt: 0 });
    const p = profils.get(teamId);
    p.n++; p.ptsPour += pour; p.ptsContre += contre;
    if (domicile) { p.nDom++; p.ptsPourDom += pour; p.ptsContreDom += contre; }
    else { p.nExt++; p.ptsPourExt += pour; p.ptsContreExt += contre; }
  }

  // 14/11 : historique maison en base (points de TOUS les matchs termines, enregistres par le
  // calcul des resultats, 45 derniers jours) — avant, seule la veille (1 jour) servait.
  const dejaVus = new Set();
  const histo = await apprentissage.lireHistoriquePoints(dateCible, 45, stats.erreurs);
  histo.forEach(r => {
    if (r.points_for == null || r.points_against == null) return;
    const cle = `${r.game_id}|${r.team_id}`;
    if (dejaVus.has(cle)) return;
    dejaVus.add(cle);
    ajouter(Number(r.team_id), Number(r.points_for), Number(r.points_against), !!r.is_home);
  });
  const base = new Date(dateCible + 'T00:00:00Z');
  for (let i = 1; i <= HISTORIQUE_JOURS_BASKET; i++) {
    const d = new Date(base.getTime() - i * 86400000);
    const iso = d.toISOString().slice(0, 10);
    let matchs;
    try {
      const data = await apiSportsGetBasketRaw('/games', { date: iso });
      matchs = data.response || [];
    } catch (e) {
      stats.erreurs.push(`historique_basket(${iso}): ${e.message}`);
      continue;
    }
    matchs.forEach(g => {
      if (!g || !g.status || g.status.short !== 'FT') return; // uniquement matchs réellement terminés, jamais un score partiel
      const ptsHome = g.scores && g.scores.home && g.scores.home.total;
      const ptsAway = g.scores && g.scores.away && g.scores.away.total;
      if (typeof ptsHome !== 'number' || typeof ptsAway !== 'number') return; // jamais une moyenne calculée sur une donnée absente
      const homeId = g.teams && g.teams.home && g.teams.home.id;
      const awayId = g.teams && g.teams.away && g.teams.away.id;
      if (homeId != null && !dejaVus.has(`${g.id}|${homeId}`)) { dejaVus.add(`${g.id}|${homeId}`); ajouter(homeId, ptsHome, ptsAway, true); }
      if (awayId != null && !dejaVus.has(`${g.id}|${awayId}`)) { dejaVus.add(`${g.id}|${awayId}`); ajouter(awayId, ptsAway, ptsHome, false); }
    });
  }
  return profils;
}

// Projection simple à partir des profils réels : moyenne de (attaque
// domicile de l'équipe A + défense extérieur de l'équipe B) et l'inverse,
// jamais un modèle avancé — juste une moyenne de vrais résultats passés.
// Retourne null si l'échantillon est insuffisant pour l'une des deux
// équipes (jamais une projection sur une base trop faible).
function projeterTotalBasket(profils, homeId, awayId) {
  const ph = profils.get(homeId), pa = profils.get(awayId);
  if (!ph || !pa || ph.n < HISTORIQUE_MIN_MATCHS_BASKET || pa.n < HISTORIQUE_MIN_MATCHS_BASKET) return null;
  // Repli sur la moyenne globale si moins de 2 matchs dans le sous-échantillon domicile/extérieur.
  const attHome = ph.nDom >= 2 ? ph.ptsPourDom / ph.nDom : ph.ptsPour / ph.n;
  const defHome = ph.nDom >= 2 ? ph.ptsContreDom / ph.nDom : ph.ptsContre / ph.n;
  const attAway = pa.nExt >= 2 ? pa.ptsPourExt / pa.nExt : pa.ptsPour / pa.n;
  const defAway = pa.nExt >= 2 ? pa.ptsContreExt / pa.nExt : pa.ptsContre / pa.n;
  return Math.round(((attHome + defAway) / 2 + (attAway + defHome) / 2));
}

// 20/11 (James : « points d'une équipe ») : projection des points de CHAQUE équipe, même formule
// que projeterTotalBasket (attaque de l'équipe + défense adverse, domicile/extérieur), séparée.
// null si l'une des deux équipes a moins de HISTORIQUE_MIN_MATCHS_BASKET matchs connus.
function projeterPointsEquipesBasket(profils, homeId, awayId) {
  const ph = profils.get(homeId), pa = profils.get(awayId);
  if (!ph || !pa || ph.n < HISTORIQUE_MIN_MATCHS_BASKET || pa.n < HISTORIQUE_MIN_MATCHS_BASKET) return null;
  const attHome = ph.nDom >= 2 ? ph.ptsPourDom / ph.nDom : ph.ptsPour / ph.n;
  const defHome = ph.nDom >= 2 ? ph.ptsContreDom / ph.nDom : ph.ptsContre / ph.n;
  const attAway = pa.nExt >= 2 ? pa.ptsPourExt / pa.nExt : pa.ptsPour / pa.n;
  const defAway = pa.nExt >= 2 ? pa.ptsContreExt / pa.nExt : pa.ptsContre / pa.n;
  return { home: Math.round((attHome + defAway) / 2), away: Math.round((attAway + defHome) / 2) };
}
// Marge minimale de la projection (en points) pour proposer « points d'une équipe ».
const ECART_MIN_PROJECTION_EQUIPE = 3;
const estMarchePointsBasket = m => m === 'mk_basket_total' || m === 'mk_basket_total_domicile' || m === 'mk_basket_total_exterieur';

// ============================================================================
// LOG STRUCTURÉ — indépendant de celui du foot (fichier/process séparé).
// ============================================================================
const stats = {
  demarre: null,
  dateCible: null,
  urgence: false, // AJOUTÉ (04/09) : true uniquement si généré via le passage d'urgence 20h Haïti (voir handler)
  matchsTrouves: 0,
  candidatsExamines: 0,
  poolFinal: 0,
  fichesPubliees: 0,
  methodeFiche: null, // AJOUTÉ (20/09) : 'optimisee' | 'classique'
  nbSelectionsPossibles: null, // AJOUTÉ (20/09) : nombres de sélections envisageables, ex. [3,4,5] (le tirage choisit)
  apprentissage: null, // 14/11 : facteurs appris, segments exclus, pool renforcé, journal
  cibleTirage: null, // AJOUTÉ (20/09) : cote cible tirée pour le jour (2 à 25 depuis le 14/11), transparence pure
  cibleAtteinte: null, // AJOUTÉ (06/09) : palier de cote réellement atteint par la cascade, transparence pure, jamais utilisé pour décider
  sourceBasket: null, // AJOUTÉ (29/09) : 'api-sports' | 'odds-api' — quelle source a réellement servi ce passage, transparence pure
  erreurs: []
};
function resetStatsBasket() {
  stats.demarre = new Date().toISOString();
  _nbaPrevusApiSports = [];
  stats.oddsApi = null; // 20/11 : état The Odds API de CE passage (quota épuisé / cache)
  stats.dateCible = null;
  stats.urgence = false;
  stats.matchsTrouves = 0;
  stats.candidatsExamines = 0;
  stats.poolFinal = 0;
  stats.fichesPubliees = 0;
  stats.methodeFiche = null;
  stats.nbSelectionsPossibles = null;
  stats.cibleTirage = null;
  stats.apprentissage = null;
  stats.nba = null; // 20/11 : priorité NBA (transparence du passage)
  stats.cibleAtteinte = null;
  stats.choixFiabilite = null; // 05/12
  stats.sourceBasket = null;
  stats.sourceMixte = null;   // 30/11 : détail de la source « mixte »
  stats.passage13h = false;   // 02/12 : essai 13h-16h (fiche reportée)
  stats.dernierEssaiReport = false;
  stats.reportNBA = null;     // 02/12 : décision 19h/22h (matchs NBA vus / cotés / reporté)
  stats.reporte13h = null;    // 02/12 : date de la fiche reportée à 13h (lu par alert_check si accord)
  _sourceBasketActuelle = 'api-sports'; // repart toujours prioritaire sur API-Sports à chaque nouveau passage
  stats.erreurs = [];
  // 30/09 : drapeaux de module remis à zéro à chaque passage — sur un
  // conteneur Netlify « chaud », un drapeau resté vrai bloquait en silence
  // tous les appels des passages suivants.
  quotaInterneEpuiseBasket = false;
  compteur429Basket = 0;
  utiliserMarqueursVides = false; // seul le handler automatique le réactive (voir plus bas)
  lectureDirecteOddsApi = false;
  verrouCleBasket = null;
  verrouDetenteurBasket = null;
  // Diagnostic (31/08 v4, demande explicite de James après un log réel
  // montrant matchsTrouves:7 mais candidatsExamines:1 — 6 matchs exclus
  // AVANT même d'atteindre les cotes, sans qu'aucune trace n'explique
  // pourquoi) : répartition des matchs REÇUS par statut API-Sports brut
  // (g.status.short) — jamais utilisé pour décider quoi que ce soit,
  // uniquement pour voir dans le prochain log si le filtre statut==='NS'
  // (hypothèse jamais vérifiée en conditions réelles, voir commentaire
  // d'origine) exclut à tort des matchs valides (ex. 'TBD' = horaire pas
  // encore confirmé par la ligue, différent de 'NS' mais tout aussi
  // pariable la veille).
  stats.statutsRecus = {};
}
// CORRIGÉ (session diagnostic, demande explicite de James : "pourquoi le
// bot basket ne publie jamais rien ?") — en plus du console.log existant
// (jamais retiré, toujours visible dans le panneau de logs Netlify),
// persiste désormais le résumé complet de CHAQUE passage dans la table
// Supabase bot_run_log. Objectif unique : pouvoir diagnostiquer depuis la
// base de données, sans avoir besoin d'ouvrir les logs Netlify (jamais
// accessibles autrement que depuis le panneau Netlify lui-même). N'écrit
// JAMAIS rien qui influence la construction de la fiche — purement
// journalisation, après coup, et jamais bloquante : un échec d'écriture
// ici ne doit jamais empêcher le bot de rendre sa réponse normale.
async function logFinal() {
  console.log('[BOT-BASKET]', JSON.stringify(stats, null, 2));
  try {
    // Identifie le site Netlify qui a execute ce passage : les alertes ne regardent que le site de
    // production (les autres sites/equipes qui executent les memes taches sont ignores).
    stats.site = String(process.env.SITE_NAME || String(process.env.URL || process.env.DEPLOY_URL || '').replace(/^https?:\/\//, '') || 'inconnu').slice(0, 80);
    await sbInsert('bot_run_log', [{ bot: 'basket', stats }]);
  } catch (e) {
    // Jamais bloquant : une panne de journalisation ne doit jamais faire
    // échouer le bot lui-même, ni masquer le résultat déjà déterminé.
    console.log('[BOT-BASKET] échec écriture bot_run_log:', e.message);
  }
  await libererVerrouGenerationBasket(); // 30/09 : libère le verrou anti-chevauchement (no-op si non détenu)
}

// VERROU ANTI-CHEVAUCHEMENT (30/09, audit) — même principe que le foot (voir
// bot-generate-tickets-background.js) : un seul passage à la fois par date,
// verrou injoignable = on continue comme avant.
let verrouCleBasket = null;
let verrouDetenteurBasket = null;
async function acquerirVerrouGenerationBasket(dateCible) {
  const cle = `gen-basket:${dateCible}`;
  const detenteur = garde.nouveauDetenteur('basket');
  const r = await garde.acquerirVerrou(sbRpc, cle, detenteur, garde.TTL_VERROU_SECONDES);
  if (!r.acquis) return false;
  if (r.indisponible) {
    stats.erreurs.push(`verrou_indisponible: ${r.raison} — passage poursuivi sans verrou.`);
    return true;
  }
  verrouCleBasket = cle;
  verrouDetenteurBasket = detenteur;
  return true;
}
async function libererVerrouGenerationBasket() {
  if (!verrouCleBasket) return;
  const cle = verrouCleBasket, detenteur = verrouDetenteurBasket;
  verrouCleBasket = null; verrouDetenteurBasket = null;
  await garde.libererVerrou(sbRpc, cle, detenteur);
}

// Fenêtre horaire basketball : dès 08h00, jusqu'à 23h59 Haïti INCLUS — voir
// règle 3 en en-tête. Contrairement au foot (FOOT_MAX_MINUTES=22h00), pas
// de coupure haute — demande explicite de James.
const BASKET_MIN_HOUR = 8;
const BASKET_MAX_MINUTES = 23 * 60 + 59;

// Un seul appel : tous les matchs du jour cible, tous championnats
// confondus (aucune liste blanche — règle 1 en en-tête).
// CORRIGÉ (29/09, PUIS INVERSÉ le même jour, demande explicite de Don après
// comparaison des deux sources) : The Odds API est désormais la source
// PRIORITAIRE pour la NBA — un seul appel réseau (contre jusqu'à 30 chez
// API-Sports, un par match, avec pause de 6,5s entre chaque), jusqu'à 20
// bookmakers par match (contre 1 seul chez API-Sports), et strictement les
// mêmes marchés déjà extraits par extraireMarchesBasket (1X2 + Plus/Moins —
// jamais le Handicap, non branché ici de toute façon). API-Sports reste un
// repli si Odds API ne renvoie rien (clé absente/quota Odds API épuisé) —
// reprend automatiquement si Odds API redevient indisponible, sans bascule
// manuelle. _sourceBasketActuelle trace laquelle des deux a réellement servi
// pour ce passage — lue par recupererCoteParMatchBasket juste en dessous,
// jamais ailleurs. AUCUN changement au calcul de la fiche : extraireMarchesBasket/
// construireFicheBasket/cascadeFicheBasket ne savent pas d'où viennent les
// données, ils reçoivent toujours exactement la même forme d'objets, quelle
// que soit la source — testé de bout en bout (voir commit du 29/09).
// 30/11 (James : pas de fiche basket le 30/11) : The Odds API n'avait qu'UN match NBA coté la veille au
// soir ; le bot s'en contentait (sans appeler API-Sports) -> 1 match, aucune fiche possible. Désormais,
// SOUS ce seuil de matchs NBA, les matchs API-Sports (hors NBA, déjà fournie par The Odds API -> jamais de
// doublon) sont ajoutés. Au-dessus : comportement d'avant, inchangé (The Odds API seule).
const SEUIL_MATCHS_ODDS_API_SEULE = 4;
// 03/12 (James : « sans NBA c'est max 3 ») : le 03/12, la fiche n'avait AUCUN match NBA mais 5 matchs
// (le pool contenait 1 match NBA, donc la règle « jour sans NBA » ne s'appliquait pas). Toute fiche
// finale SANS match NBA est refaite avec 2 ou 3 matchs : même cote du jour, mêmes réglages que « jour
// sans NBA », sélections NBA retirées des pools. Fiche avec NBA, ou déjà <= 3 matchs : inchangée.
// Impossible (très rare) : la fiche d'origine est gardée et l'erreur est notée dans le journal.
// 08/12 (James : « un match NBA et 4 autres, cela ne doit pas dépasser trois autres ») : fiche finale AVEC
// NBA mais plus de 3 matchs hors NBA -> refaite (même cote du jour, mêmes pools) avec au plus 3 matchs hors
// NBA (option maxHorsNBA). Impossible (très rare) : fiche d'origine gardée, erreur notée dans le journal.
function limiterHorsNBAFicheMixte(cascade, pools, cible, hasard) {
  const f = cascade && cascade.fiche;
  if (!f || !f.selections.some(estLigueNBA)) return { cascade };
  const avant = f.selections.filter(b => !estLigueNBA(b)).length;
  if (avant <= MAX_HORS_NBA_FICHE_MIXTE) return { cascade };
  const essais = [[pools[0], { partTotaux: PART_MIN_TOTAUX, maxHorsNBA: MAX_HORS_NBA_FICHE_MIXTE }], [pools[0], { maxHorsNBA: MAX_HORS_NBA_FICHE_MIXTE }]];
  if (pools[1]) essais.push([pools[1], { maxHorsNBA: MAX_HORS_NBA_FICHE_MIXTE }]);
  for (const [pool, opt] of essais) {
    const c = cascadeFicheBasket(pool || [], cible, hasard(), opt);
    if (c.fiche && c.fiche.selections.filter(b => !estLigueNBA(b)).length <= MAX_HORS_NBA_FICHE_MIXTE) return { cascade: c, refaite: true, avant };
  }
  return { cascade, erreur: `fiche avec NBA : impossible de la refaire avec ${MAX_HORS_NBA_FICHE_MIXTE} matchs hors NBA au plus — fiche gardée (${avant} hors NBA).` };
}
function limiterFicheSansNBA(cascade, pools, cible, hasard) {
  const estNBAb = b => String((b && b.league) || '').trim().toUpperCase() === 'NBA';
  const f = cascade && cascade.fiche;
  if (!f || f.selections.some(estNBAb) || f.selections.length <= MAX_SELECTIONS_SANS_NBA) return { cascade };
  const essais = [[pools[0], { partTotaux: PART_MIN_TOTAUX, kMax: MAX_SELECTIONS_SANS_NBA }], [pools[0], { kMax: MAX_SELECTIONS_SANS_NBA }]];
  if (pools[1]) essais.push([pools[1], { kMax: MAX_SELECTIONS_SANS_NBA }]);
  for (const [pool, opt] of essais) {
    const c = cascadeFicheBasket((pool || []).filter(b => !estNBAb(b)), cible, hasard(), opt);
    if (c.fiche) return { cascade: c, refaite: true, avant: f.selections.length };
  }
  return { cascade, erreur: `fiche sans NBA : impossible de la refaire avec ${MAX_SELECTIONS_SANS_NBA} matchs — fiche de ${f.selections.length} matchs gardée.` };
}

async function recupererMatchsBasketJour(dateCible) {
  const reponseOdds = await recupererMatchsBasketJourOddsApi(dateCible);
  if (reponseOdds.length >= SEUIL_MATCHS_ODDS_API_SEULE) {
    _sourceBasketActuelle = 'odds-api';
    stats.sourceBasket = 'odds-api';
    return reponseOdds;
  }
  let reponseApi = [];
  try {
    const data = await apiSportsGetBasketRaw('/games', { date: dateCible });
    reponseApi = data.response || [];
  } catch (e) {
    stats.erreurs.push('basket/games(jour) [api-sports]: ' + e.message);
  }
  if (reponseOdds.length && reponseApi.length) {
    const autres = reponseApi.filter(g => String((g && g.league && g.league.name) || '').trim().toUpperCase() !== 'NBA');
    _nbaPrevusApiSports = reponseApi.filter(g => !autres.includes(g));   // 03/12 : comptage seulement (jamais candidats)
    _sourceBasketActuelle = 'mixte';   // cotes : The Odds API pour SES matchs (cache), API-Sports pour les autres
    stats.sourceBasket = 'mixte';
    stats.sourceMixte = { oddsApi: reponseOdds.length, apiSports: autres.length };
    return reponseOdds.concat(autres);
  }
  if (reponseOdds.length) {
    _sourceBasketActuelle = 'odds-api';
    stats.sourceBasket = 'odds-api';
    return reponseOdds;
  }
  if (reponseApi.length) {
    _sourceBasketActuelle = 'api-sports';
    stats.sourceBasket = 'api-sports';
    return reponseApi;
  }
  return [];
}

async function recupererCoteParMatchBasket(gameId) {
  // Repli actif pour ce passage : les cotes sont déjà en mémoire (un seul
  // appel réseau total, voir recupererMatchsBasketJourOddsApi), jamais un
  // second appel par match comme le fait API-Sports plus bas.
  // 30/11 : un match venu de The Odds API a TOUJOURS ses cotes en mémoire (jamais d'appel API-Sports pour
  // lui) ; en source « mixte », les autres matchs passent par API-Sports comme avant.
  if (_cacheOddsApiBasket.has(gameId)) return _cacheOddsApiBasket.get(gameId);
  if (_sourceBasketActuelle === 'odds-api') {
    return null;
  }
  // Cache par match (30/09) : cote déjà lue (3h) ou match sans cote (2h).
  const enCacheOdds = await lireCacheBasket(`odds:${gameId}`, CACHE_TTL_BASKET_MS);
  if (enCacheOdds) {
    if (garde.estMarqueurSansCote(enCacheOdds)) {
      if (utiliserMarqueursVides && (await lireCacheBasket(`odds:${gameId}`, garde.TTL_CACHE_SANS_COTE_MS))) return null;
    } else if (await lireCacheBasket(`odds:${gameId}`, 3 * 60 * 60 * 1000)) {
      return enCacheOdds;
    }
  }
  const ok = await verifierEtIncrementerQuotaBasket(`basket/odds(game=${gameId})`);
  if (!ok) return null;
  try {
    const url = new URL(`https://${BASKET_HOST}/odds`);
    url.searchParams.set('game', gameId);
    // CORRIGÉ (session suivante, après un test réel resté sans aucune
    // fiche malgré 27+ appels /odds réussis) : le filtre bookmaker=8
    // (Bet365) avait été copié du foot SANS jamais être vérifié pour le
    // basketball. Le diagnostic ?diag=basket du 29/08, qui a confirmé les
    // marchés, n'utilisait PAS ce filtre — si Bet365 ne couvre pas ces
    // championnats côté basketball (LNBP, VBA, etc.), chaque appel
    // renvoyait une liste de bookmakers VIDE, donc zéro sélection extraite
    // malgré des appels API réussis. Retiré : on prend le premier
    // bookmaker disponible (voir extraireMarchesBasket), jamais un
    // bookmaker précis supposé sans preuve.
    const resp = await fetch(url.toString(), { headers: { 'x-apisports-key': API_SPORTS_KEY } });
    await enregistrerQuotaReelBasket(resp);
    if (!resp.ok) {
      stats.erreurs.push(`basket/odds(game=${gameId}): HTTP ${resp.status}`);
      // COUPURE SUR 429 (30/09) : une pause, puis arrêt au 2e refus consécutif.
      if (resp.status === 429) {
        compteur429Basket++;
        if (compteur429Basket >= garde.MAX_429_CONSECUTIFS) {
          quotaInterneEpuiseBasket = true;
          stats.erreurs.push(`[COUPURE 429] ${compteur429Basket} refus de débit consécutifs (basket/odds) — arrêt des appels API-Sports basket pour ce passage.`);
        } else {
          stats.erreurs.push(`[PAUSE 429] basket/odds(game=${gameId}) — pause de ${Math.round(garde.PAUSE_APRES_429_MS / 1000)}s avant de continuer.`);
          await attendre(garde.PAUSE_APRES_429_MS);
        }
      }
      return null;
    }
    const data = await resp.json();
    const messagesOdds = garde.messagesErreur(data.errors);
    if (messagesOdds.length) {
      stats.erreurs.push(`basket/odds(game=${gameId}): ${messagesOdds.join(' | ')}`);
      const genre = garde.classerErreurApi(messagesOdds);
      if ((genre === 'quota' || genre === 'suspendu') && !quotaInterneEpuiseBasket) {
        quotaInterneEpuiseBasket = true;
        stats.erreurs.push(`[COUPURE API] ${genre === 'suspendu' ? 'compte/clé refusé par API-Sports' : 'quota journalier atteint'} — arrêt des appels API-Sports basket pour ce passage.`);
      }
      // Quota / suspension : réponse inutilisable, jamais mise en cache. Toute
      // AUTRE erreur garde le comportement d'avant (on utilise ce que la réponse
      // contient), sans jamais poser de marqueur « sans cote ».
      if (genre) return null;
    } else {
      compteur429Basket = 0;
    }
    const resultatOdds = (data.response && data.response[0]) || null;
    if (resultatOdds) await ecrireCacheBasket(`odds:${gameId}`, resultatOdds);
    else if (!messagesOdds.length) await ecrireCacheBasket(`odds:${gameId}`, garde.MARQUEUR_SANS_COTE);
    return resultatOdds;
  } catch (e) {
    stats.erreurs.push(`basket/odds(game=${gameId}): ${e.message}`);
    return null;
  }
}

// Traduit "Over X.X"/"Under X.X" en français, même logique que le foot
// (traduireButs dans bot-generate-tickets-background.js), mais autonome ici
// (le mot "buts" n'a pas de sens en basketball — "points").
function traduirePointsBasket(value) {
  const m = /^(Over|Under)\s+([\d.]+)$/i.exec(String(value).trim());
  if (!m) return value;
  const mot = m[1].toLowerCase() === 'over' ? 'Plus' : 'Moins';
  return `${mot} de ${m[2]} points`;
}

// ============================================================================
// EXTRACTION DES MARCHÉS — repli volontairement RESTREINT à 2 marchés pour
// cette première version (victoire directe + total de points), mêmes
// fourchettes de cote que le foot pour que la qualité ne dépende jamais du
// sport. Handicap asiatique (vu dans le diagnostic) volontairement laissé
// de côté pour l'instant — extension possible plus tard si James le
// demande, jamais imposée d'avance.
// CORRIGÉ (session suivante) : `profils` (recupererProfilsEquipesBasket)
// optionnel — quand fourni et l'échantillon suffisant pour les deux
// équipes, chaque candidat mk_basket_total est comparé à la projection
// réelle maison (projeterTotalBasket). `projectionConfirmee` est un
// signal ADDITIF, jamais un filtre : un candidat sans confirmation reste
// pleinement valide, juste sans le bonus de tri (voir construireFicheBasket).
// ============================================================================
// 16/12 puis 17/12 (James) : plafond des totaux de points (match, domicile, extérieur), voir extraireMarchesBasket.
// 22/12 (James / Muse) : 1,60 hors NBA (total « Plus de » et points d'une équipe ; « Moins de » hors NBA interdit dans
// lib/basket-v2.js) et 1,65 en NBA (avant : 1,50 et 1,70).
const PLAFOND_POINTS_HORS_NBA = 1.60;
const PLAFOND_POINTS_NBA = 1.65;
function extraireMarchesBasket(oddsItem, dateCible, infosMatch, profils) {
  const trouvees = [];
  const h = heureHaitiDuMatch(infosMatch.kickoffUtc);
  if (!h || h.iso !== dateCible) return [];
  const minutesJour = h.heureNum * 60 + h.minuteNum;
  if (minutesJour < BASKET_MIN_HOUR * 60 || minutesJour > BASKET_MAX_MINUTES) return [];

  const projectionTotal = (profils && infosMatch.equipeDomicileId != null && infosMatch.equipeExterieurId != null)
    ? projeterTotalBasket(profils, infosMatch.equipeDomicileId, infosMatch.equipeExterieurId)
    : null;
  const projectionEquipes = (profils && infosMatch.equipeDomicileId != null && infosMatch.equipeExterieurId != null)
    ? projeterPointsEquipesBasket(profils, infosMatch.equipeDomicileId, infosMatch.equipeExterieurId)
    : null;

  const bookmakers = oddsItem.bookmakers || [];
  const bk = bookmakers.find(b => Number(b.id) === 8) || bookmakers[0];
  const bets = (bk && bk.bets) || [];

  bets.forEach(betType => {
    // Victoire directe (id 2, "Home/Away" — pas de nul en basketball).
    // CHANGÉ (31/08 v4, demande explicite de James : "toujours même
    // principe min 1,19 max 2,90 pour odd d'un match") — remplace les deux
    // fourchettes SAFE/PREMIUM (qui avaient encore laissé passer une zone
    // morte avant le correctif précédent) par UNE seule fourchette
    // continue 1.19-2.90, sans aucun trou. 'tier' reste écrit à titre
    // informatif seulement (repère SAFE/PREMIUM pour le diagnostic) —
    // jamais lu par construireFicheBasket, qui ne filtre déjà que sur
    // scoreFiabilite/projectionConfirmee, jamais sur tier.
    const COTE_MIN_BASKET = 1.20, COTE_MAX_BASKET_LEG = 2.90; // 20/11 (James) : minimum 1,20 (avant 1,19)
    // 16/12 puis 17/12 (James : « total points NBA 1,70 plafond, total hors NBA 1,50 ») : totaux de points
    // (match, domicile, extérieur) plafonnés à 1,70 en NBA et 1,50 ailleurs ; victoires inchangées (2,90). Historique réel hors NBA : <= 1,45 : 72 % (73 % annoncés) ;
    // 1,46-1,55 : 55 % (67 %) ; 1,56-1,70 : 46 % (61 %) ; > 1,70 : 49 % (57 %). 
    const coteMaxPoints = estLigueNBA({ league: infosMatch.league }) ? PLAFOND_POINTS_NBA : PLAFOND_POINTS_HORS_NBA;
    if (betType.id === 2) {
      betType.values.forEach(v => {
        const c = parseFloat(v.odd);
        if (!['Home', 'Away'].includes(String(v.value || '').trim())) return;   // 18/11 : seulement Home / Away (jamais un pari illisible)
        if (c >= COTE_MIN_BASKET && c <= COTE_MAX_BASKET_LEG) {
          trouvees.push({
            gameId: infosMatch.gameId, league: infosMatch.league, leagueCountry: infosMatch.leagueCountry,
            market: 'mk_basket_1x2', pick: `Victoire : ${v.value}`, odd: c, tier: c <= 1.95 ? 'SAFE' : 'PREMIUM',
            kickoffUtc: infosMatch.kickoffUtc, matchTimeHaiti: h.heure
          });
        }
      });
    }
    // Total de points du match entier (id 4, "Over/Under").
    if (betType.id === 4) {
      // 16/10 (audit : totaux = pile ou face, négatifs) : pour une même ligne, on ne garde
      // que le côté NETTEMENT favori du bookmaker (cote inférieure d'au moins 0,15 à l'autre
      // côté). Over 1.90 / Under 1.90 = pile ou face -> ignoré. Ligne sans l'autre côté : inchangé.
      const ECART_MIN_TOTAL = 0.15;
      const parLigne = new Map();
      betType.values.forEach(v => {
        const m = String(v.value).match(/^(Over|Under)\s+(.+)$/i);
        if (!m) return;
        const e = parLigne.get(m[2].trim()) || {};
        e[m[1].toLowerCase()] = parseFloat(v.odd);
        parLigne.set(m[2].trim(), e);
      });
      betType.values.forEach(v => {
        const m = String(v.value).match(/^(Over|Under)\s+(.+)$/i);
        if (m) {
          const e = parLigne.get(m[2].trim()) || {};
          const autre = m[1].toLowerCase() === 'over' ? e.under : e.over;
          if (isFinite(autre) && !(parseFloat(v.odd) <= autre - ECART_MIN_TOTAL)) return;
        }
        const c = parseFloat(v.odd);
        const estOver = /^Over/i.test(String(v.value));
        const seuil = parseFloat(String(v.value).replace(/^(Over|Under)\s+/i, ''));
        // Vraie statistique (session suivante) : accord entre la
        // projection maison (vrais scores finaux des 10 derniers jours,
        // voir recupererProfilsEquipesBasket) et le sens du pari — jamais
        // calculé si l'échantillon est insuffisant (projectionTotal reste
        // null dans ce cas, projectionConfirmee retombe à false partout,
        // comportement identique à avant ce correctif).
        const projectionConfirmee = (projectionTotal != null && isFinite(seuil))
          ? (estOver ? projectionTotal > seuil : projectionTotal < seuil)
          : false;
        // 14/11 : marge de la projection dans le sens du pari (en points), pour ne garder que
        // les totaux NETTEMENT confirmes dans le pool renforce.
        const projectionEcart = (projectionTotal != null && isFinite(seuil))
          ? Math.round((estOver ? projectionTotal - seuil : seuil - projectionTotal) * 10) / 10
          : null;
        // Over ET Under acceptés à l'identique (correctif du même jour,
        // avant : Under systématiquement ignoré), même fourchette continue.
        if (c >= COTE_MIN_BASKET && c <= coteMaxPoints) {
          trouvees.push({
            gameId: infosMatch.gameId, league: infosMatch.league, leagueCountry: infosMatch.leagueCountry,
            market: 'mk_basket_total', pick: traduirePointsBasket(v.value), odd: c, tier: c <= 1.95 ? 'SAFE' : 'PREMIUM',
            kickoffUtc: infosMatch.kickoffUtc, matchTimeHaiti: h.heure,
            projectionTotal, projectionConfirmee, projectionEcart
          });
        }
      });
    }
    // 20/11 (James) : POINTS D'UNE ÉQUIPE (id 28 = équipe à domicile, id 29 = à l'extérieur,
    // prolongations comprises). Proposé SEULEMENT si la projection maison de cette équipe
    // confirme le pari d'au moins ECART_MIN_PROJECTION_EQUIPE points ; sans projection (moins de
    // 3 matchs connus) : jamais proposé. Même règle « côté nettement favori » que le total du match.
    if ((betType.id === 28 || betType.id === 29) && projectionEquipes) {
      const domicile = betType.id === 28;
      const proj = domicile ? projectionEquipes.home : projectionEquipes.away;
      const ECART_MIN_COTE = 0.15;
      const parLigne = new Map();
      (betType.values || []).forEach(v => {
        const m = String(v.value || '').trim().match(/^(Over|Under)\s+([\d.]+)$/i);
        if (!m) return;
        const e = parLigne.get(m[2]) || {};
        e[m[1].toLowerCase()] = parseFloat(v.odd);
        parLigne.set(m[2], e);
      });
      (betType.values || []).forEach(v => {
        const m = String(v.value || '').trim().match(/^(Over|Under)\s+([\d.]+)$/i);
        if (!m) return;   // libellé illisible : jamais publié
        if (!/\.5$/.test(m[2])) return;   // ligne entière (ex. 54) : égalité possible = pari remboursé, jamais proposée
        const c = parseFloat(v.odd), seuil = parseFloat(m[2]);
        const estOver = m[1].toLowerCase() === 'over';
        const e = parLigne.get(m[2]) || {};
        const autre = estOver ? e.under : e.over;
        if (isFinite(autre) && !(c <= autre - ECART_MIN_COTE)) return;
        if (!isFinite(seuil) || !(c >= COTE_MIN_BASKET && c <= coteMaxPoints)) return;
        const ecart = Math.round((estOver ? proj - seuil : seuil - proj) * 10) / 10;
        if (!(ecart >= ECART_MIN_PROJECTION_EQUIPE)) return;
        trouvees.push({
          gameId: infosMatch.gameId, league: infosMatch.league, leagueCountry: infosMatch.leagueCountry,
          market: domicile ? 'mk_basket_total_domicile' : 'mk_basket_total_exterieur',
          pick: `${domicile ? 'Domicile' : 'Extérieur'} : ${traduirePointsBasket(m[1] + ' ' + m[2])}`,
          odd: c, tier: c <= 1.95 ? 'SAFE' : 'PREMIUM',
          kickoffUtc: infosMatch.kickoffUtc, matchTimeHaiti: h.heure,
          projectionTotal: proj, projectionConfirmee: true, projectionEcart: ecart
        });
      });
    }
  });

  return trouvees;
}

// ============================================================================
// CONSTRUCTION DE FICHE — CORRIGÉ (règle 2/3 en en-tête, 2e passage de
// James le même jour) : UNE SEULE fiche combinée par jour (plus "1 fiche =
// 1 seule sélection, jusqu'à 3 fiches"), avec :
//  - aucun plancher de cote obligatoire (contrairement au foot) ;
//  - un plafond STRICT à 25, jamais dépassé ;
//  - au plus 1 sélection par match (anti-corrélation, même principe que
//    construireFiche côté foot) ;
//  - jamais moins de 2 sélections — sinon ce n'est plus un "combiné" mais
//    un pick isolé, contraire à la demande explicite.
// CORRIGÉ (session suivante, demande explicite de James : "vraies
// statistiques pour une rentabilité réelle") : trie désormais par
// scoreFiabilite (mélange 50/50 probabilité de marché + vrai taux de
// réussite observé par championnat+marché — même mécanisme déjà en place
// côté foot depuis le 28/08, market_reliability étant déjà générique par
// championnat+marché, sport confondu) au lieu de la seule cote (1/cote).
// Sans historique suffisant (marché tout neuf), retombe honnêtement sur
// 1/cote, jamais une valeur inventée.
// ============================================================================
// 22/12 (James / Muse) : nouvelle version du choix de la fiche basket (voir lib/basket-v2.js). false = ancienne version.
const BASKET_VERSION_2212 = true;
const basketV2 = require('./lib/basket-v2.js');
const CIBLE_MAX_BASKET = 20; // 20/11 (James) : cote du jour 2 à 20 (avant 25 : 1 fiche gagnée sur 27 au-dessus de 10)
const MAX_SELECTIONS_BASKET = 10;

// COTE CIBLE DU JOUR (20/09, demande explicite de James : « une seule cote basketball par
// jour, cote max 25, pas une grosse cote et ALÉATOIRE — une cote différente tous les jours,
// ça peut être 6 / 20 / 10 / 5 / 7 / 9 / 14… »). AVANT : le bot visait TOUJOURS 25 (8 à 10
// sélections, une fiche presque toujours perdante : constaté 2 gagnées sur 13). MAINTENANT :
// chaque jour tire un entier entre CIBLE_MIN_JOUR_BASKET et CIBLE_MAX_BASKET (2 à 25 depuis le 14/11), et la
// cascade existante vise CETTE cote (puis redescend par paliers si le pool ne le permet pas).
// Le tirage est déterministe pour une date donnée (même cote si le bot repasse le même jour
// ou tourne sur plusieurs sites Netlify — jamais deux fiches de cotes différentes), mais varie
// d'un jour à l'autre. Une cote basse (5-9) = 3-4 sélections ; une cote haute (20-25) = 8-10.
// 14/11 (James) : « pour le basket, cote 2 à 25 » — minimum abaissé de 5 à 2 (tirage toujours
// aléatoire, un entier par jour). La base n'impose aucun minimum aux fiches basket.
const CIBLE_MIN_JOUR_BASKET = 2;
const COTE_MIN_BASKET_OPT = 1.20; // 20/11 (James) : cote minimum 1,20 par sélection — même plancher de cote par sélection que l'extraction (COTE_MIN_BASKET)
function hash32Basket(texte) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < texte.length; i++) { h ^= texte.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h >>> 0;
}
function pseudoAleatoireBasket(graine) { // mulberry32 : suite pseudo-aléatoire reproductible
  let a = graine | 0;
  return function () {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function tirerCibleDuJourBasket(dateCible) {
  const r = pseudoAleatoireBasket(hash32Basket('basket-cible-' + String(dateCible)))();
  return CIBLE_MIN_JOUR_BASKET + Math.floor(r * (CIBLE_MAX_BASKET - CIBLE_MIN_JOUR_BASKET + 1));
}

// ============================================================================
// RÈGLE « PAS DE COTES IDENTIQUES RÉPÉTÉES » (20/09, demande explicite de James : « il ne faut pas
// que le bot choisisse des lignes de cote identique pour une fiche, par exemple 1.20 quatre ou
// cinq fois »). Même règle que le football (MAX_MEME_COTE_PAR_FICHE, 11/09) : jamais plus de 2
// sélections à la MÊME cote exacte (comparée en centièmes) dans une fiche. Elle ne fait jamais
// perdre un match : si le meilleur pick d'un match répète déjà une cote, le bot prend un AUTRE pick
// du même match (autre marché) ; et si vraiment rien n'est possible, l'ancienne méthode reste le
// dernier recours (une fiche existe toujours).
// ============================================================================
const MAX_MEME_COTE_PAR_FICHE_BASKET = 2;
const cleCoteBasket = odd => Math.round(odd * 100);

// Ancienne construction gloutonne, INCHANGÉE (dernier recours + comportement historique).
function construireFicheBasketClassique(pool, cibleMaxOverride) {
  // Plafond personnalisable (session suivante, génération manuelle avec
  // les mêmes options que le foot) — 25 par défaut (passage automatique
  // 19h00), ou la cote max choisie par l'admin en génération manuelle.
  const cibleMax = (cibleMaxOverride != null && isFinite(cibleMaxOverride)) ? cibleMaxOverride : CIBLE_MAX_BASKET;
  // Au plus 1 candidat par match (le meilleur, même principe que
  // meilleurParMatch côté foot) — jamais 2 legs corrélés du même match.
  // Bonus léger (session suivante) : +0.05 quand la vraie projection
  // maison (scores réels des 10 derniers jours) confirme le sens du pari
  // total de points — jamais assez pour renverser une grosse différence
  // de cote, juste un départage entre candidats sinon équivalents.
  const score = b => (b.scoreFiabilite != null ? b.scoreFiabilite : 1 / b.odd) + (b.projectionConfirmee ? 0.05 : 0);
  const parMatch = {};
  pool.forEach(b => {
    if (!parMatch[b.gameId] || score(b) > score(parMatch[b.gameId])) parMatch[b.gameId] = b;
  });
  const candidats = Object.values(parMatch).sort((a, b) => score(b) - score(a)); // meilleure fiabilité d'abord

  const selections = [];
  let coteTotale = 1.0;
  for (const b of candidats) {
    if (selections.length >= MAX_SELECTIONS_BASKET) break;
    // Marge de 5% comme côté foot — jamais dépasser franchement le
    // plafond, mais on continue d'essayer les candidats suivants (plus
    // chers) plutôt que de tout arrêter net : un petit candidat plus loin
    // dans la liste peut encore tenir sous le plafond.
    if (coteTotale * b.odd > cibleMax * 1.05) continue;
    selections.push(b);
    coteTotale *= b.odd;
  }

  const confiance = selections.length
    ? Math.round(100 * selections.reduce((s, b) => s + 1 / b.odd, 0) / selections.length)
    : 0;

  return {
    selections,
    coteTotale: Math.round(coteTotale * 100) / 100,
    confiance,
    // Pas de plancher (règle 3) — seul le nombre minimum de sélections
    // (2, pour que ce soit réellement un combiné) et le plafond comptent.
    valide: selections.length >= 2 && coteTotale <= cibleMax * 1.05,
    // Diagnostic (session suivante) — jamais utilisé pour décider quoi que
    // ce soit, juste pour comprendre un échec inattendu sans deviner.
    debugMatchsDistincts: candidats.length,
    debugMeilleuresCotes: candidats.slice(0, 6).map(b => ({ gameId: b.gameId, market: b.market, odd: b.odd, score: score(b) })),
    debugCibleMax: cibleMax
  };
}

// Construction gloutonne AVEC la règle des cotes répétées : un seul pick par match (le meilleur
// qui respecte la règle), triés par fiabilité, jamais plus de 'limite' sélections à la même cote.
function construireFicheBasketVarie(pool, cibleMax, limite) {
  const score = b => (b.scoreFiabilite != null ? b.scoreFiabilite : 1 / b.odd) + (b.projectionConfirmee ? 0.05 : 0);
  const parMatch = new Map();
  pool.forEach(b => { if (!parMatch.has(b.gameId)) parMatch.set(b.gameId, []); parMatch.get(b.gameId).push(b); });
  const matchs = Array.from(parMatch.values());
  matchs.forEach(l => l.sort((a, c) => score(c) - score(a)));
  matchs.sort((a, c) => score(c[0]) - score(a[0]));
  const selections = [];
  const compte = new Map();
  let coteTotale = 1.0;
  for (const cands of matchs) {
    if (selections.length >= MAX_SELECTIONS_BASKET) break;
    // premier pick de CE match qui tient sous le plafond ET ne répète pas trop une cote
    const b = cands.find(x => coteTotale * x.odd <= cibleMax * 1.05 && (compte.get(cleCoteBasket(x.odd)) || 0) < limite);
    if (!b) continue;
    selections.push(b);
    compte.set(cleCoteBasket(b.odd), (compte.get(cleCoteBasket(b.odd)) || 0) + 1);
    coteTotale *= b.odd;
  }
  const confiance = selections.length
    ? Math.round(100 * selections.reduce((sum, x) => sum + 1 / x.odd, 0) / selections.length) : 0;
  return {
    selections,
    coteTotale: Math.round(coteTotale * 100) / 100,
    confiance,
    valide: selections.length >= 2 && coteTotale <= cibleMax * 1.05,
    debugMatchsDistincts: matchs.length,
    debugCibleMax: cibleMax
  };
}

// Point d'entrée UNIQUE (génération automatique ET manuelle) : version « variée » d'abord, ancienne
// méthode seulement si elle ne peut pas former de combiné (moins de 2 sélections).
function construireFicheBasket(pool, cibleMaxOverride, options) {
  const cibleMax = (cibleMaxOverride != null && isFinite(cibleMaxOverride)) ? cibleMaxOverride : CIBLE_MAX_BASKET;
  const limite = (options && options.maxMemeCote != null) ? options.maxMemeCote : MAX_MEME_COTE_PAR_FICHE_BASKET;
  if (!isFinite(limite)) return construireFicheBasketClassique(pool, cibleMax);
  const varie = construireFicheBasketVarie(pool, cibleMax, limite);
  return varie.valide ? varie : construireFicheBasketClassique(pool, cibleMax);
}

// ============================================================================
// FICHE AVEC LE MOINS DE SÉLECTIONS POSSIBLE (20/09, demande explicite de James : « il n'y a
// pas de nombre de sélections exact pour la fiche, mais il faut éviter trop de combinés — par
// exemple 5 équipes pour une cote de 4 — la seule objectif, c'est de gagner »).
// AVANT : le constructeur glouton empilait les sélections les plus sûres (cotes 1,2-1,4) jusqu'à
// atteindre la cote cible, donc BEAUCOUP de sélections (7-8 pour une cote de 10). Or une fiche ne
// gagne que si TOUTES ses sélections passent, et chaque sélection perd un peu de chance (marge du
// bookmaker + écart constaté sur nos propres fiches : ~9 % de moins que la probabilité annoncée
// par la cote). Plus il y a de sélections, plus cette perte se cumule.
// MAINTENANT (génération AUTOMATIQUE uniquement ; le manuel garde construireFicheBasket) : parmi
// toutes les combinaisons d'au plus 1 pick par match dont la cote totale tombe dans la fourchette
// visée, le bot choisit celle qui a la MEILLEURE CHANCE ESTIMÉE DE GAGNER :
//     chance = produit sur les sélections de ( probabilité estimée x FACTEUR_MARGE )
// La probabilité estimée est la même que celle utilisée jusqu'ici pour trier (scoreFiabilite :
// mélange probabilité de la cote + réussite observée par championnat et marché). Le facteur de
// marge (0,91 par sélection, mesuré sur 67 sélections réglées) rend chaque sélection
// supplémentaire coûteuse : à cote égale, moins de sélections = plus de chances. Aucun nombre de
// sélections imposé : 2 pour une petite cote si des cotes ~2,0 existent, plus pour une grande.
// Garde-fous : minimum 2 sélections (un combiné), maximum MAX_SELECTIONS_BASKET, une seule pick
// par match, cote par sélection plafonnée (pas d'outsiders : favorite-longshot bias), et si aucune
// combinaison ne convient le bot retombe sur l'ancienne méthode (jamais « pas de fiche » de plus).
// Interrupteur : FICHE_BASKET_MOINS_DE_SELECTIONS = false rétablit exactement l'ancien comportement.
// ============================================================================
const FICHE_BASKET_MOINS_DE_SELECTIONS = true;
const COTE_MAX_SELECTION_OPTIMISEE = 2.2;   // pas d'outsiders au-delà
const FACTEUR_MARGE_PAR_SELECTION = 0.91;   // réussite observée / probabilité annoncée (66 % vs ~72 %)
const LIMITE_NOEUDS_OPTIMISATION = 300000;  // borne de calcul : jamais un temps d'exécution incontrôlé

// 14/11 : facteur appris par segment (type de pari x tranche de cote, voir lib/basket-apprentissage.js).
// Sans apprentissage (table absente, generation manuelle) : l'ancien facteur fixe 0,91.
// 10/12 (B3, James : « tu peux ») : victoire NBA à 1,60 ou plus = 50 % de réussite réelle sur le site (42 matchs), contre
// 81-82 % sous 1,60 ; la cote en annonce ~57 %. Chance estimée × 0,88 : le bot la choisit moins souvent, jamais exclue
// (un jour sans autre choix, elle reste possible). Les autres sélections : inchangées.
const MALUS_VICTOIRE_NBA_160 = 0.88;
function estVictoireNBARisquee(b) {
  return !!b && b.market === 'mk_basket_1x2' && Number(b.odd) >= 1.60 && String(b.league || '').trim().toUpperCase() === 'NBA';
}
function facteurSelectionBasket(b) {
  const base = (b && Number.isFinite(b.facteurSegment)) ? b.facteurSegment : FACTEUR_MARGE_PAR_SELECTION;
  return estVictoireNBARisquee(b) ? base * MALUS_VICTOIRE_NBA_160 : base;
}
// 20/11 (James : « les matchs NBA toujours en priorité ») : dans une fiche MIXTE (pas assez de NBA
// pour la cote du jour), une sélection NBA garde un léger avantage (+0,03) — la NBA réussit mieux
// que les autres ligues dans nos résultats réels (63 % contre 58 %).
const BONUS_PRIORITE_NBA = 0.03;
function probaSelectionBasket(b) {
  const p = (b.scoreFiabilite != null ? b.scoreFiabilite : 1 / b.odd) + (b.projectionConfirmee ? 0.05 : 0)
    + (b.prioriteNBA ? BONUS_PRIORITE_NBA : 0);
  return Math.min(0.97, Math.max(0.05, p));
}

// NOMBRE DE SÉLECTIONS ALÉATOIRE (20/09, précision de James : « je ne veux pas de chose exacte,
// c'est toujours aléatoire pour le nombre de matchs dans une fiche »). Le bot ne prend PAS
// toujours la combinaison au nombre de sélections minimal : il calcule, pour chaque nombre de
// sélections k possible, la meilleure combinaison dans la fourchette de cote, puis TIRE AU HASARD
// k parmi [kMin ; kMin + 2] (kMin = le plus petit nombre de sélections qui permet d'atteindre la
// cote). Limite contre le trop-combiné : au plus « kMin + 2 » ET une cote moyenne d'au moins 1,45
// par sélection (jamais 5 équipes pour une cote de 4). Poids du tirage : 40 % / 35 % / 25 % (un peu plus de chances pour les fiches courtes,
// qui gagnent plus souvent, mais aucun nombre n'est jamais garanti). Le tirage est déterministe pour
// une date donnée (même nombre si le bot repasse ou tourne sur plusieurs sites), varie d'un jour à l'autre.
// 16/10 (audit : 4 sélections et plus = 0 fiche gagnée sur 11) : le tirage reste ALÉATOIRE
// mais favorise nettement les fiches courtes — 60 % / 30 % / 10 % (avant 40 / 35 / 25).
const POIDS_NB_SELECTIONS = [0.60, 0.30, 0.10];   // kMin, kMin+1, kMin+2
const ECART_MAX_NB_SELECTIONS = 2;
// Limite contre le trop-combiné : la cote MOYENNE par sélection ne descend pas sous ce seuil
// (ex. « 5 équipes pour une cote de 4 » = 1,32 par équipe est refusé ; 3 équipes pour une cote de 4,
// ou 4 équipes pour une cote de 5, restent possibles). Si le pool du jour l'exige, kMin passe
// toujours : on ne bloque jamais la fiche.
// 16/10 : 1,45 -> 1,55 (« plus de gain ») : à cote égale, moins de sélections mais mieux payées.
const COTE_MOYENNE_MIN_PAR_SELECTION = 1.55;
// 05/12 (James : « la moyenne d'au moins 1,55 par match, c'est le gros problème qui fait échouer les fiches
// basket ; c'est la fiabilité qui compte ; rien n'oblige toujours des cotes de 6 »). Constat : 4 fiches
// gagnées sur 30 ; victoires < 1,40 : 79 % gagnées (78 % prévus), « Moins » 1,70+ : 52 % (57 %),
// victoires 1,70+ : 41 % (49 %). Avec la moyenne minimum et le tirage qui favorise le moins de matchs,
// le bot prenait presque toujours des 1,70-2,20. Désormais (FICHE_BASKET_FIABILITE) :
//  1. plus de moyenne minimum par match (COTE_MOYENNE_MIN_PAR_SELECTION n'est plus appliquée) ;
//  2. le nombre de matchs (entre kMin et kMin+2, plafonds inchangés : 3 sans NBA) est celui qui donne la
//     MEILLEURE CHANCE ESTIMÉE (cotes x apprentissage), au lieu d'un tirage 60/30/10 ;
//  3. la cote de la fiche peut descendre jusqu'à la MOITIÉ de la cote tirée (paliers 100/85/70/50 %)
//     quand c'est NETTEMENT plus sûr : valeur = chance estimée x cote, un palier plus bas n'est retenu
//     que s'il dépasse de 5 % la meilleure valeur au-dessus. Jamais une interdiction : une fiche à la cote
//     tirée reste choisie quand ses matchs sont aussi fiables. Sinon (rien de possible) : cascade d'avant.
const FICHE_BASKET_FIABILITE = true;
const FRACTION_MIN_FIABILITE = 0.5;
const ECART_DESCENTE_FIABILITE = 1.05;
// 14/11 : totaux de points (voir le handler) — marge minimale de la projection et part minimale
// de totaux dans la fiche du bot automatique (la generation manuelle n'est pas concernee).
const ECART_MIN_PROJECTION_TOTAL = 4;
const PART_MIN_TOTAUX = 1 / 3;
// 26/11 (James) : sur nos fiches reglees, 100 % NBA = 5 gagnees sur 17, fiches SANS NBA = 2 gagnees
// sur 43 (4,6 a 5,6 matchs). Jour SANS AUCUN match NBA : meme cote du jour (tirage 2 a 20, inchange),
// mais 2, 3 ou 4 matchs seulement (nombre toujours tire au hasard) — 30/11 : 2 ou 3 matchs. Jour avec NBA : systeme d'avant,
// inchange. Impossible -> ancienne fiche (jamais un jour sans fiche de plus qu'avant).
const MAX_SELECTIONS_SANS_NBA = 3;   // 30/11 (James) : « jour sans NBA : 2 ou 3 matchs »
// 08/12 (James, fiche du 08/12 : 1 match NBA + 4 autres) : « un match NBA et 4 autres, cela ne doit pas
// dépasser trois autres ». Dans une fiche AVEC NBA, au plus 3 matchs hors NBA (les matchs NBA, eux, ne
// sont pas limités par cette règle). Même plafond que la fiche sans NBA.
const MAX_HORS_NBA_FICHE_MIXTE = 3;
function estLigueNBA(b) { return String((b && b.league) || '').trim().toUpperCase() === 'NBA'; }

function meilleureCombinaisonPourK(jeux, cible, bas, haut, k, KF, maxMeme, minTotaux, maxHorsNBA) {
  const n = jeux.length;
  // 08/12 (James) : nombre MAXIMUM de matchs hors NBA dans la fiche (Infinity = libre).
  const plafondHors = Number.isFinite(maxHorsNBA) ? maxHorsNBA : Infinity;
  let hors = 0;
  minTotaux = minTotaux || 0; // 14/11 : nombre MINIMUM de totaux de points dans la fiche (0 = libre)
  let best = null, noeuds = 0;
  const nbTotaux = choix => choix.reduce((x, b) => x + (estMarchePointsBasket(b.market) ? 1 : 0), 0); // 20/11 : points d'une équipe comptent aussi
  function meilleurQue(chance, cote) {
    if (!best) return true;
    if (chance > best.chance * (1 + 1e-9)) return true;
    if (chance < best.chance * (1 - 1e-9)) return false;
    return Math.abs(cote - cible) < Math.abs(best.cote - cible);
  }
  const compte = new Map();                                        // cote (centièmes) -> nb de sélections déjà choisies
  function explorer(i, cote, chance, choix) {
    if (++noeuds > LIMITE_NOEUDS_OPTIMISATION) return;
    const restants = k - choix.length;
    if (restants === 0) {
      if (cote >= bas && cote <= haut && nbTotaux(choix) >= minTotaux && meilleurQue(chance, cote)) best = { chance, cote, selections: choix.slice() };
      return;
    }
    if (n - i < restants) return;                                   // pas assez de matchs restants
    let maxP = cote;                                                // meilleure cote atteignable avec les 'restants' plus grosses cotes
    for (let t = 0; t < restants; t++) maxP *= jeux[i + t][0].odd;
    if (maxP < bas) return;                                         // fourchette inatteignable
    if (cote * Math.pow(COTE_MIN_BASKET_OPT, restants) > haut) return; // même avec les plus petites cotes, on dépasse
    // Borne haute SÛRE de la chance finale (voir plus haut) : (KAPPA*F)^restants * cote/bas.
    if (best && KF < 1 && chance * (cote / bas) * Math.pow(KF, restants) < best.chance * (1 - 1e-9)) return;
    for (const b of jeux[i]) {
      const c = cote * b.odd;
      if (c > haut) continue;
      const cle = cleCoteBasket(b.odd);
      if ((compte.get(cle) || 0) >= maxMeme) continue;              // jamais plus de 'maxMeme' sélections à la même cote
      const horsNBA = !estLigueNBA(b);
      if (horsNBA && hors >= plafondHors) continue;                 // 08/12 : jamais plus de 'maxHorsNBA' matchs hors NBA
      compte.set(cle, (compte.get(cle) || 0) + 1);
      if (horsNBA) hors++;
      choix.push(b);
      explorer(i + 1, c, chance * probaSelectionBasket(b) * facteurSelectionBasket(b), choix);
      choix.pop();
      if (horsNBA) hors--;
      compte.set(cle, compte.get(cle) - 1);
    }
    explorer(i + 1, cote, chance, choix);                           // ne pas prendre ce match
  }
  explorer(0, 1, 1, []);
  return best;
}

function tirerNbSelectionsBasket(ksValides, rnd) {
  const candidats = ksValides.slice(0, POIDS_NB_SELECTIONS.length);
  const poids = candidats.map((k, i) => POIDS_NB_SELECTIONS[i]);
  const total = poids.reduce((a, c) => a + c, 0);
  let r = (typeof rnd === 'function' ? rnd() : Math.random()) * total;
  for (let i = 0; i < candidats.length; i++) { r -= poids[i]; if (r <= 0) return candidats[i]; }
  return candidats[candidats.length - 1];
}

function construireFicheBasketOptimisee(pool, cible, fractionBasse, rnd, maxMeme, options) {
  if (maxMeme == null) maxMeme = MAX_MEME_COTE_PAR_FICHE_BASKET;
  const partTotaux = (options && options.partTotaux) || 0; // 14/11 : part minimale de totaux (0 = libre)
  const bas = cible * fractionBasse, haut = cible * 1.05;
  const parMatch = new Map();
  pool.forEach(b => {
    if (!(b.odd >= COTE_MIN_BASKET_OPT && b.odd <= COTE_MAX_SELECTION_OPTIMISEE)) return;
    if (!parMatch.has(b.gameId)) parMatch.set(b.gameId, []);
    parMatch.get(b.gameId).push(b);
  });
  const jeux = Array.from(parMatch.values());
  jeux.forEach(l => l.sort((a, c) => c.odd - a.odd));
  jeux.sort((a, c) => c[0].odd - a[0].odd);
  if (jeux.length < 2) return null;
  // KAPPA = plus grand produit (chance x cote) parmi les sélections éligibles ; KF = KAPPA x marge.
  // 14/11 : le facteur de chaque selection entre dans la borne (KF = max chance x facteur x cote).
  let KF = 0;
  jeux.forEach(l => l.forEach(b => { KF = Math.max(KF, probaSelectionBasket(b) * facteurSelectionBasket(b) * b.odd); }));

  // Meilleure combinaison pour chaque nombre de sélections possible, en partant du plus petit.
  const parK = {};
  let kMin = null;
  const kMaxOption = (options && Number.isFinite(options.kMax)) ? options.kMax : MAX_SELECTIONS_BASKET; // 26/11 : fiche courte
  const kMaxAbsolu = Math.min(MAX_SELECTIONS_BASKET, kMaxOption, jeux.length);
  const kMaxCoteMoyenne = FICHE_BASKET_FIABILITE ? Infinity : Math.floor(Math.log(cible) / Math.log(COTE_MOYENNE_MIN_PAR_SELECTION));
  for (let k = 2; k <= kMaxAbsolu; k++) {
    // jamais trop de combiné : au plus kMin+2 sélections ET cote moyenne >= 1,45 par sélection
    // (sauf si kMin lui-même est déjà au-delà : la fiche doit toujours pouvoir exister).
    if (kMin !== null && k > Math.max(kMin, Math.min(kMin + ECART_MAX_NB_SELECTIONS, kMaxCoteMoyenne))) break;
    // 14/11 : au moins partTotaux x k totaux de points (au moins 1), dans la limite des matchs
    // qui proposent un total eligible.
    const matchsAvecTotal = jeux.filter(l => l.some(b => estMarchePointsBasket(b.market))).length;
    const minTot = partTotaux > 0 ? Math.min(matchsAvecTotal, Math.max(1, Math.floor(k * partTotaux))) : 0;
    const c = meilleureCombinaisonPourK(jeux, cible, bas, haut, k, KF, maxMeme, minTot, options && options.maxHorsNBA);
    if (c) { parK[k] = c; if (kMin === null) kMin = k; }
  }
  if (kMin === null) return null;
  const ksValides = Object.keys(parK).map(Number).sort((a, c) => a - c);
  // 05/12 : nombre de matchs = meilleure chance estimée (à égalité : le moins de matchs).
  const kChoisi = FICHE_BASKET_FIABILITE
    ? ksValides.reduce((m, k) => (parK[k].chance > parK[m].chance * (1 + 1e-9) ? k : m), ksValides[0])
    : tirerNbSelectionsBasket(ksValides, rnd);
  const meilleur = parK[kChoisi];
  const selections = meilleur.selections;
  const coteTotale = Math.round(meilleur.cote * 100) / 100;
  return {
    selections,
    coteTotale,
    confiance: Math.round(100 * selections.reduce((sum, b) => sum + 1 / b.odd, 0) / selections.length),
    valide: selections.length >= 2 && coteTotale <= cible * 1.05,
    chanceEstimee: meilleur.chance,
    kMin, kChoisi, ksPossibles: ksValides,
    debugCibleMax: cible
  };
}

// Cascade de paliers (100/85/70/50/30/15 % de la cote cible, jamais sous 2) — INCHANGÉE dans son
// principe (06/09) ; extraite en fonction pour être testable et réutilisée par le handler.
function cascadeFicheBasket(pool, cibleNominale, rnd, options) {
  const paliers = [1, 0.85, 0.7, 0.5, 0.3, 0.15]
    .map(frac => Math.max(2, Math.round(cibleNominale * frac * 100) / 100))
    .filter((v, i, arr) => arr.indexOf(v) === i); // dédoublonne les paliers qui convergent vers la même valeur
  let fiche = null, cibleRetenue = null, methode = 'classique';
  // 05/12 (FICHE_BASKET_FIABILITE) : entre la cote tirée et sa moitié, la fiche la plus SÛRE par rapport
  // à sa cote (chance estimée x cote) ; un palier plus bas doit faire nettement mieux (+5 %).
  if (FICHE_BASKET_FIABILITE && FICHE_BASKET_MOINS_DE_SELECTIONS) {
    let retenu = null;
    for (const cible of paliers) {
      if (cible < cibleNominale * FRACTION_MIN_FIABILITE - 1e-9) break;
      const essai = construireFicheBasketOptimisee(pool, cible, 0.93, rnd, 2, options) || construireFicheBasketOptimisee(pool, cible, 0.85, rnd, 2, options)
        || construireFicheBasketOptimisee(pool, cible, 0.93, rnd, 3, options) || construireFicheBasketOptimisee(pool, cible, 0.85, rnd, 3, options);
      if (!essai || !essai.valide || !(essai.coteTotale >= cible * 0.85) || !Number.isFinite(essai.chanceEstimee)) continue;
      const valeur = essai.chanceEstimee * essai.coteTotale;
      if (!retenu || valeur > retenu.valeur * ECART_DESCENTE_FIABILITE) retenu = { essai, cible, valeur };
    }
    if (retenu) return { fiche: retenu.essai, cibleRetenue: retenu.cible, paliers, methode: 'optimisee', choixFiabilite: true };
  }
  for (const cible of paliers) {
    // 20/09 : d'abord la combinaison avec le MOINS de sélections / la meilleure chance de gain
    // (fourchette 93-105 % de la cote visée, puis 85-105 %), sinon l'ancienne méthode gloutonne.
    let essai = null, methodeEssai = 'classique';
    if (FICHE_BASKET_MOINS_DE_SELECTIONS) {
      // règle des cotes répétées : d'abord max 2 identiques, puis (si rien) max 3, jamais plus
      essai = construireFicheBasketOptimisee(pool, cible, 0.93, rnd, 2, options) || construireFicheBasketOptimisee(pool, cible, 0.85, rnd, 2, options)
           || construireFicheBasketOptimisee(pool, cible, 0.93, rnd, 3, options) || construireFicheBasketOptimisee(pool, cible, 0.85, rnd, 3, options);
      if (essai) methodeEssai = 'optimisee';
    }
    // 26/11 : fiche courte (options.kMax) -> jamais l'ancienne methode gloutonne (elle empile les matchs)
    if (!essai) essai = (options && (Number.isFinite(options.kMax) || Number.isFinite(options.maxHorsNBA))) ? { valide: false } : construireFicheBasket(pool, cible);
    const dernierPalier = cible === paliers[paliers.length - 1];
    // Palier retenu si la cote atteinte s'approche vraiment de CE palier (>=85 % de sa valeur) ;
    // sur le tout dernier palier, on accepte le meilleur résultat valide même en dessous.
    if (essai.valide && (essai.coteTotale >= cible * 0.85 || dernierPalier)) {
      fiche = essai; cibleRetenue = cible; methode = methodeEssai;
      break;
    }
  }
  return { fiche, cibleRetenue, paliers, methode };
}

// ============================================================================
// 02/12 (James : « quand il y a des matchs NBA sans cote, on laisse la fiche pour 13h ; à
// l'inverse la fiche est créée comme d'habitude »). Constat en base (22/11 -> 02/12) : à 19h la
// veille, les cotes NBA du lendemain ne sont presque jamais publiées (8 à 11 matchs NBA vus, 0 ou 1
// coté) -> fiche sans NBA 8 jours sur 10.
//  - 19h (et 22h) : au moins 2 matchs NBA demain mais moins de 2 avec une cote -> AUCUNE fiche ce
//    soir-là, la fiche est REPORTÉE au lendemain 13h (marqueur en cache + journal). Les cotes NBA
//    sont lues en premier ; la décision est prise AVANT de lire les autres cotes (quota épargné).
//  - Sinon : fiche créée à 19h exactement comme avant.
//  - De 13h à 16h, jour des matchs, toutes les 30 min, SEULEMENT si la fiche a été reportée et
//    n'existe pas encore : dès qu'au moins 2 matchs NBA ont une cote, la fiche UNIQUE du jour est
//    créée par le MÊME chemin que 19h (mêmes règles, NBA en priorité, cote du jour), avec des matchs
//    qui commencent au moins 60 min plus tard. Sinon on réessaie 30 min plus tard. Au dernier essai
//    (16h), la fiche est faite avec ce qui existe (souvent rien hors NBA : 94 % des autres matchs
//    commencent avant 14h) ; jamais un 2e report.
//    Quota : The Odds API relue en direct à chaque essai (1 appel) ; API-Sports garde ses caches
//    habituels (cote absente : 2 h) ; les statistiques d'équipes ne sont lues qu'une fois la fiche
//    décidée. Plafond interne inchangé (75/jour).
// ============================================================================
const HEURE_REPORT_DEBUT = 13;
const HEURE_REPORT_FIN = 16;     // dernier essai : 16h00
const MARGE_AVANT_MATCH_REPORT_MIN = 60;
const MIN_MATCHS_NBA_REPORT = 2;
const CACHE_TTL_REPORT_MS = 30 * 60 * 60 * 1000;
const cleReportNBA = date => `report-nba-13h:${date}`;
const coteUtilisable = o => !!(o && Array.isArray(o.bookmakers) && o.bookmakers.length);

async function handler(event) {
  resetStatsBasket();
  utiliserMarqueursVides = true; // passage AUTOMATIQUE : les marqueurs « rien trouvé » (1h/90 min/2h) sont autorisés

  const jetonTest = process.env.BOT_TEST_TOKEN || '';
  const jetonFourni = (event.queryStringParameters && event.queryStringParameters.token) || '';
  const modeTest = jetonTest && jetonFourni && jetonFourni === jetonTest;

  const maintenant = partsHaiti(new Date());
  // CORRIGÉ (04/09, bug réel confirmé — même famille que le foot) :
  // l'ancienne condition n'autorisait l'exécution QUE pendant l'heure 19
  // (heureNum!==19 → abandon), donc seulement 4 passages/soir (19h00 à
  // 19h45) — alors que le cron ('*/15 23,0 * * *') couvre déjà jusqu'à
  // 20h59 Haïti. Si les 4 passages de l'heure 19 échouaient tous, les
  // passages de 20h00-20h45 (pourtant déjà couverts par le cron)
  // s'arrêtaient aussitôt pour rien.
  //
  // FILET D'URGENCE — MODIFIÉ (06/09, demande explicite de James) : heure
  // de secours déplacée de 20h00-20h59 à 22h00-22h59 Haïti. Le créneau
  // 20h-21h59 Haïti devient un trou volontaire sans passage.
  // MÊMES RÈGLES STRICTES que côté foot pour ne jamais créer de bug :
  //  1. Aucun nouveau chemin de construction — le handler() est identique,
  //     rien de dupliqué.
  //  2. Protection anti-doublon INCHANGÉE (vérification "existantes" juste
  //     en dessous) : si 19h a déjà publié une fiche basket pour dateCible,
  //     ce passage s'arrête immédiatement sans rien recréer.
  //  3. Aucun match disponible = aucune fiche créée, sans code
  //     supplémentaire : déjà garanti par les vérifications existantes
  //     (matchsTrouves, poolFinal) plus bas dans le handler.
  //  4. stats.urgence=true uniquement pour la traçabilité dans les logs.
  const dansLaFenetreNormale = maintenant.heureNum === 19;
  const dansLaFenetreUrgence = maintenant.heureNum === 22;
  // 02/12 : essais 13h-16h (fiche reportée), à :00 et :30 ; test manuel : ?token=...&report=13h
  // (ou report=16h pour simuler le dernier essai).
  const qReport = event.queryStringParameters && event.queryStringParameters.report;
  const dansFenetreReport = (maintenant.heureNum >= HEURE_REPORT_DEBUT && maintenant.heureNum < HEURE_REPORT_FIN)
    || (maintenant.heureNum === HEURE_REPORT_FIN && maintenant.minuteNum < 15);
  const passage13h = modeTest ? (qReport === '13h' || qReport === '16h') : dansFenetreReport;
  const dernierEssaiReport = modeTest ? qReport === '16h' : maintenant.heureNum === HEURE_REPORT_FIN;
  if (passage13h) {
    if (!modeTest && maintenant.minuteNum % 30 >= 15) return { statusCode: 200, body: 'Fiche reportée : essais à :00 et :30 seulement.' };
    let report = null;
    try { report = await lireCacheBasket(cleReportNBA(maintenant.iso), CACHE_TTL_REPORT_MS); } catch (e) { report = null; }
    if (!report) return { statusCode: 200, body: '13h-16h : aucune fiche basket reportée pour aujourd\'hui — rien à faire.' };
    stats.passage13h = true;
    stats.dernierEssaiReport = dernierEssaiReport;
    lectureDirecteOddsApi = true; // cotes NBA publiées depuis la veille : jamais le cache de la veille
  }
  if (!modeTest && !passage13h && !(dansLaFenetreNormale || dansLaFenetreUrgence)) {
    return { statusCode: 200, body: 'Hors fenêtre 19h00–19h59 ou 22h00–22h59 Haïti — rien à faire. (ajoutez ?token=... pour tester manuellement)' };
  }
  if (dansLaFenetreUrgence) {
    stats.urgence = true;
    console.log('[BOT-BASKET] === PASSAGE D\'URGENCE 22h Haïti (la fenêtre normale 19h n\'a rien publié) ===');
  }
  if (modeTest) console.log('[BOT-BASKET] === MODE TEST déclenché manuellement ===');

  // CORRIGÉ (29/09) : AVANT, l'absence d'API_SPORTS_KEY arrêtait tout ici,
  // avant même d'avoir une chance d'essayer le repli The Odds API — un bug
  // réel trouvé en testant ce repli (API_SPORTS_KEY manquante ou révoquée
  // aurait alors bloqué le moteur basketball même avec Odds API disponible
  // et fonctionnel). Il faut désormais au moins UNE des deux clés pour
  // continuer ; recupererMatchsBasketJour gère lui-même l'absence de l'une
  // ou l'autre (voir ses propres messages d'erreur, jamais un plantage).
  if (!API_SPORTS_KEY && !ODDS_API_KEY) {
    stats.erreurs.push('Ni API_SPORTS_KEY ni ODDS_API_KEY présentes dans les variables Netlify — aucune source de données possible.');
    await logFinal();
    return { statusCode: 500, body: 'Configuration incomplète.' };
  }
  try { verifierConfigSupabase(); }
  catch (e) { stats.erreurs.push(e.message); await logFinal(); return { statusCode: 500, body: e.message }; }

  const dateCible = passage13h ? maintenant.iso : dateCibleDemainHaiti();
  stats.dateCible = dateCible;

  // Idempotence (même principe que le foot) : évite une double génération
  // si le cron se déclenche plusieurs fois dans la fenêtre 21h-23h59 UTC.
  try {
    const existantes = await sbSelect('tickets',
      `select=id&sport=eq.basket&play_date=eq.${dateCible}&source=eq.bot&limit=1`);
    if (existantes.length && !modeTest) {
      await logFinal();
      return { statusCode: 200, body: 'Déjà généré aujourd\'hui pour cette date — rien à refaire.' };
    }
  } catch (e) {
    stats.erreurs.push('vérif idempotence: ' + e.message);
  }

  // 02/12 : fiche déjà reportée à 13h pour cette date -> les autres passages du soir ne refont rien
  // (aucun appel API, aucun journal).
  if (!passage13h && !modeTest) {
    let dejaReporte = null;
    try { dejaReporte = await lireCacheBasket(cleReportNBA(dateCible), CACHE_TTL_REPORT_MS); } catch (e) { dejaReporte = null; }
    if (dejaReporte) return { statusCode: 200, body: `Fiche basket du ${dateCible} reportée à 13h (cotes NBA pas encore publiées) — rien à faire ce soir.` };
  }

  // Verrou anti-chevauchement (30/09) : APRÈS le contrôle « déjà généré »
  // (gratuit) et AVANT tout appel API — voir acquerirVerrouGenerationBasket.
  if (!(await acquerirVerrouGenerationBasket(dateCible))) {
    stats.erreurs.push(`passage_ignore: une autre exécution de génération basket est déjà en cours pour ${dateCible}.`);
    await logFinal();
    return { statusCode: 200, body: `Une génération basket est déjà en cours pour ${dateCible} — abandon (aucun appel API).` };
  }

  // Rang 1 : synthétique, jamais lu depuis la table plans — un basketball
  // n'a ni cible min ni cible max (règle 4 en en-tête), min_plan_rank=1
  // suffit pour que la cascade d'accès couvre tous les rangs au-dessus.
  const planPartage = { rank: 1, min_total_odd: null, max_total_odd: null };

  const matchsJour = await recupererMatchsBasketJour(dateCible);
  stats.matchsTrouves = matchsJour.length;
  if (!matchsJour.length) {
    await logFinal();
    return { statusCode: 200, body: 'Aucun match basketball disponible — aucune fiche publiée.' };
  }

  // Filtrage local : statut "pas encore commencé" + fenêtre horaire. AUCUNE
  // liste de championnat (règle 1 en en-tête) — tout ce que l'API renvoie
  // avec un statut valide est candidat.
  // CHANGÉ (31/08 v4) : élargi à 'NS' ET 'TBD' — un log réel a montré
  // matchsTrouves:7 mais seulement 1 accepté par le filtre statut==='NS'
  // strict (hypothèse jamais vérifiée jusqu'ici, voir stats.statutsRecus
  // pour confirmer précisément la répartition au prochain passage). 'TBD'
  // ("time to be defined") est un statut API-Sports courant pour un match
  // du LENDEMAIN dont l'heure exacte n'est pas encore confirmée par la
  // ligue — le match reste bien à venir et pariable, jamais commencé.
  const STATUTS_ACCEPTES = ['NS', 'TBD'];
  // 02/12 : à 13h, seulement des matchs qui commencent au moins 60 min plus tard.
  const minutesMinMatch = passage13h
    ? Math.max(BASKET_MIN_HOUR * 60, maintenant.heureNum * 60 + maintenant.minuteNum + MARGE_AVANT_MATCH_REPORT_MIN)
    : BASKET_MIN_HOUR * 60;
  const noms = {};
  let candidats = [];
  matchsJour.forEach(g => {
    if (!g || !g.id || !g.date) return;
    const statut = g.status && g.status.short;
    stats.statutsRecus[statut || '(vide)'] = (stats.statutsRecus[statut || '(vide)'] || 0) + 1;
    if (STATUTS_ACCEPTES.indexOf(statut) === -1) return;
    const h = heureHaitiDuMatch(g.date);
    if (!h || h.iso !== dateCible) return;
    const minutesJour = h.heureNum * 60 + h.minuteNum;
    if (minutesJour < minutesMinMatch || minutesJour > BASKET_MAX_MINUTES) return;
    noms[g.id] = {
      gameId: g.id,
      label: g.teams ? `${(g.teams.home && g.teams.home.name) || '?'} — ${(g.teams.away && g.teams.away.name) || '?'}` : `Match ${g.id}`,
      kickoffUtc: g.date,
      league: (g.league && g.league.name) || 'Basketball',
      leagueCountry: (g.country && g.country.name) || null,
      // Session suivante (vraies statistiques) : nécessaires à
      // projeterTotalBasket, jamais disponibles autrement pour ce match
      // précis une fois qu'on n'a plus la réponse /games brute sous la main.
      equipeDomicileId: g.teams && g.teams.home && g.teams.home.id,
      equipeExterieurId: g.teams && g.teams.away && g.teams.away.id
    };
    candidats.push(g.id);
  });

  // Plafond de sécurité (même logique que le foot : ne pas épuiser le
  // quota interne sur un jour anormalement chargé) — 30 candidats
  // examinés donnent largement de quoi construire un combiné jusqu'à 10
  // sélections (MAX_SELECTIONS_BASKET) sous le plafond de cote 25.
  const PLAFOND_CANDIDATS = 30;
  // 23/11 (James : « des matchs NBA aujourd'hui mais aucun dans la fiche ») : 114 matchs reçus,
  // les 10 NBA (le soir) étaient après le 30e et leurs cotes n'étaient jamais lues (The Odds API
  // épuisé ce jour-là). Les matchs NBA passent donc EN TÊTE avant le plafond ; les autres gardent
  // leur ordre (tri stable). Même nombre d'appels.
  const estMatchNBA = id => String((noms[id] && noms[id].league) || '').trim().toUpperCase() === 'NBA';
  candidats = candidats.filter(estMatchNBA).concat(candidats.filter(id => !estMatchNBA(id)));
  stats.candidatsNBA = candidats.filter(estMatchNBA).length;
  if (candidats.length > PLAFOND_CANDIDATS) candidats = candidats.slice(0, PLAFOND_CANDIDATS);

  // 02/12 : décision « reporter à 13h » (19h/22h seulement, jamais à 13h). Cotes NBA lues d'abord
  // (même fonction, mêmes caches : relues gratuitement plus bas si la fiche est faite ce soir).
  const idsNBA = candidats.filter(estMatchNBA);
  // 03/12 : matchs NBA PRÉVUS = le plus grand des deux comptes (The Odds API ne liste que les matchs
  // déjà cotés ; API-Sports les liste tous). Mêmes filtres que les candidats : à venir, ce jour-là, heures.
  const nbaPrevusApiSports = _nbaPrevusApiSports.filter(g => {
    if (!g || !g.date || STATUTS_ACCEPTES.indexOf(g.status && g.status.short) === -1) return false;
    const h = heureHaitiDuMatch(g.date);
    if (!h || h.iso !== dateCible) return false;
    const mn = h.heureNum * 60 + h.minuteNum;
    return mn >= minutesMinMatch && mn <= BASKET_MAX_MINUTES;
  }).length;
  const nbMatchsNBAPrevus = Math.max(idsNBA.length, nbaPrevusApiSports);
  if ((!passage13h && nbMatchsNBAPrevus >= MIN_MATCHS_NBA_REPORT) || (passage13h && !dernierEssaiReport)) {
    let nbaCotes = 0;
    for (let i = 0; i < idsNBA.length && nbaCotes < MIN_MATCHS_NBA_REPORT; i++) {
      if (quotaInterneEpuiseBasket) break;
      const sansAppel = _cacheOddsApiBasket.has(idsNBA[i]);
      if (coteUtilisable(await recupererCoteParMatchBasket(idsNBA[i]))) nbaCotes++;
      if (!sansAppel && nbaCotes < MIN_MATCHS_NBA_REPORT && i < idsNBA.length - 1) await attendre(6500);
    }
    stats.reportNBA = { matchsNBA: nbMatchsNBAPrevus, matchsNBAOddsApi: idsNBA.length, matchsNBACotes: nbaCotes, reporte: false };
    if (passage13h) {
      // Essai 13h-15h30 : fiche seulement si au moins 2 matchs NBA sont cotés, sinon on réessaie.
      if (nbaCotes < MIN_MATCHS_NBA_REPORT) {
        await logFinal();
        return { statusCode: 200, body: `Fiche reportée : ${nbaCotes} match NBA coté sur ${nbMatchsNBAPrevus} — nouvel essai dans 30 min (dernier à 16h).` };
      }
    } else if (nbaCotes < MIN_MATCHS_NBA_REPORT && !quotaInterneEpuiseBasket) {
      await ecrireCacheBasket(cleReportNBA(dateCible), { reporte: true, matchsNBA: nbMatchsNBAPrevus, matchsNBACotes: nbaCotes, at: new Date().toISOString() });
      // Sécurité : sans marqueur relu, 13h ne saurait pas qu'il faut faire la fiche -> on ne reporte
      // PAS (fiche faite ce soir comme d'habitude). Jamais une journée sans fiche à cause du report.
      let relu = null;
      try { relu = await lireCacheBasket(cleReportNBA(dateCible), CACHE_TTL_REPORT_MS); } catch (e) { relu = null; }
      if (relu) {
        stats.reportNBA.reporte = true;
        stats.reporte13h = dateCible;
        await logFinal();
        return { statusCode: 200, body: `${nbMatchsNBAPrevus} matchs NBA le ${dateCible} mais ${nbaCotes} avec une cote — fiche basket reportée à 13h.` };
      }
      stats.erreurs.push('report 13h impossible (marqueur non enregistré) — fiche faite ce soir comme d\'habitude.');
    }
  }

  let poolBasket = [];
  // Vraies statistiques (session suivante) : récupérées UNE SEULE fois
  // avant la boucle (10 appels /games?date=, coût fixe indépendant du
  // nombre de candidats). Jamais bloquant si ça échoue — repli silencieux
  // sur le comportement d'avant (projectionConfirmee toujours false).
  const profilsEquipes = await recupererProfilsEquipesBasket(dateCible);
  const DELAI_ENTRE_APPELS_MS = 6500; // même rythme que le foot, même contrainte API-Sports
  for (let i = 0; i < candidats.length; i++) {
    if (quotaInterneEpuiseBasket) {
      console.log(`[BOT-BASKET] Arrêt anticipé (quota interne épuisé) après ${i}/${candidats.length} candidats.`);
      break;
    }
    stats.candidatsExamines++;
    const gameId = candidats[i];
    const oddsItem = await recupererCoteParMatchBasket(gameId);
    if (oddsItem) poolBasket = poolBasket.concat(extraireMarchesBasket(oddsItem, dateCible, noms[gameId], profilsEquipes));
    if (i < candidats.length - 1 && !quotaInterneEpuiseBasket) await attendre(DELAI_ENTRE_APPELS_MS);
  }
  stats.poolFinal = poolBasket.length;

  if (!poolBasket.length) {
    await logFinal();
    return { statusCode: 200, body: 'Aucune sélection basketball ne passe les filtres — aucune fiche publiée.' };
  }

  // Apprentissage réel (session suivante) : market_reliability est déjà
  // générique par championnat+marché, sport confondu — jamais bloquant si
  // pas encore assez d'historique (retombe sur 1/cote, voir construireFicheBasket).
  const carteFiabilite = await recupererFiabiliteMarches();
  annoterPoolAvecFiabilite(poolBasket, carteFiabilite);

  // 14/11 — APPRENTISSAGE (accord de James) : facteur appris par segment + journal de TOUT le
  // pool (choisies ou non), regle ensuite par le calcul des resultats. Jamais bloquant.
  const calibration = await apprentissage.lireCalibration(stats.erreurs);
  apprentissage.appliquerCalibration(poolBasket, calibration);
  stats.apprentissage = {
    resultats: calibration ? calibration.resultats : 0,
    facteurGlobal: calibration ? calibration.global : apprentissage.FACTEUR_DEFAUT,
    segmentsExclus: calibration ? Object.keys(calibration.segments).filter(k => calibration.segments[k].exclu) : [],
    journalises: await apprentissage.journaliserPool(poolBasket, dateCible, noms, stats.erreurs)
  };

  // ANTI-DOUBLON RÉEL (session suivante, demande explicite de James : "pas
  // de doublons") — CORRIGÉ : l'ancienne vérification d'idempotence
  // (quelques lignes plus haut) ne regardait que "le BOT a-t-il déjà
  // généré aujourd'hui", jamais "cette sélection précise existe-t-elle
  // déjà" — un match+marché+pronostic déjà publié par une génération
  // MANUELLE admin plus tôt le même jour aurait pu être repris tel quel
  // ici. Exclut maintenant toute sélection basketball déjà publiée
  // aujourd'hui, peu importe la source (bot ou admin).
  const cleSelectionBasket = s => `${s.gameId}|${s.market}|${s.pick}`;
  const selectionsExcluesBasket = new Set();
  try {
    const legsExistants = await sbSelect('ticket_legs',
      `select=fixture_id,market,pick,tickets!inner(play_date,sport)&tickets.play_date=eq.${dateCible}&tickets.sport=eq.basket`);
    legsExistants.forEach(l => selectionsExcluesBasket.add(`${l.fixture_id}|${l.market}|${l.pick}`));
  } catch (e) {
    stats.erreurs.push('vérif anti-doublon basket: ' + e.message);
  }
  const poolBasketFiltre = poolBasket.filter(b => !selectionsExcluesBasket.has(cleSelectionBasket(b)));

  // MODIFIÉ (06/09, demande explicite de James : "même effort pour auto") —
  // AVANT : un seul essai à cibleMax=25 (comportement par défaut de
  // construireFicheBasket) — si le pool triable par fiabilité s'épuisait
  // avant d'approcher 25 (ex. beaucoup de matchs mais tous à cote proche,
  // ou MAX_SELECTIONS_BASKET=10 atteint trop tôt), la fiche publiée
  // pouvait rester très en dessous de 25 sans qu'aucune tentative
  // supplémentaire ne soit faite — même avec beaucoup de matchs
  // disponibles ce jour-là. REMPLACE par la MÊME cascade par paliers que
  // la génération manuelle (voir bot-generate-tickets-manual-background.js/
  // genererFicheBasketManuelle) : essaie d'abord le plafond plein (25),
  // et seulement si le pool du jour ne permet pas de s'en approcher (moins
  // de 85% atteint), redescend par paliers (100/85/70/50/30/15% de 25,
  // jamais sous 2) — jamais un plafond fixe unique qui abandonne
  // silencieusement en dessous de ce qui était réellement possible.
  // Aucun nouveau chemin de construction : construireFicheBasket() reste
  // strictement identique, seul le nombre d'appels change.
  // 20/09 : la cascade vise la COTE CIBLE DU JOUR (tirée entre 2 et 25 depuis le 14/11, voir
  // tirerCibleDuJourBasket) au lieu du plafond fixe de 25.
  const cibleDuJour = tirerCibleDuJourBasket(dateCible);
  stats.cibleTirage = cibleDuJour;
  console.log(`[BOT-BASKET] Cote cible du jour tirée pour ${dateCible} : ${cibleDuJour}`);
  // Le NOMBRE de sélections est aussi tiré au hasard (voir POIDS_NB_SELECTIONS), graine = la date.
  const hasardNbSelections = pseudoAleatoireBasket(hash32Basket('basket-nb-' + String(dateCible)));
  // 14/11 — POOL RENFORCE : sans les segments qui perdent nettement plus que leur cote
  // (apprentissage) et sans les totaux de points que la projection maison ne confirme pas.
  // Si ce pool ne permet aucune fiche, repli sur le pool complet (comportement d'avant).
  // 14/11 (James : « privilégier les points aussi, pas seulement victoire ») : un total de points
  // NETTEMENT confirmé par la projection maison est gardé même si son segment est écarté (les
  // mauvais chiffres passés viennent de totaux SANS projection fiable) ; la fiche contient au
  // moins 1/3 de totaux quand c'est possible (sinon : fiche libre, puis pool complet).
  //   - projection qui CONTREDIT le pari -> écarté ;
  //   - projection nettement favorable (marge >= 4 points) -> gardé, même si son segment est écarté ;
  //   - pas de projection (historique encore trop court pour ces équipes) ou marge faible ->
  //     gardé seulement si son segment (type x tranche de cote) n'est pas perdant.
  const totalGarde = b => {
    const ec = Number(b.projectionEcart);
    if (b.projectionEcart != null && Number.isFinite(ec)) {
      if (ec < 0) return false;
      if (ec >= ECART_MIN_PROJECTION_TOTAL) return true;
    }
    return !b.segmentExclu;
  };
  // 26/11 (James : « exclure ceux qui echouent toujours ») : sans les championnats qui perdent nettement
  // plus que leurs cotes (apprentissage par championnat, jamais la NBA).
  const poolRenforce = poolBasketFiltre.filter(b => !b.ligueExclue && (estMarchePointsBasket(b.market) ? totalGarde(b) : !b.segmentExclu));
  stats.apprentissage.liguesExclues = calibration && calibration.ligues ? Object.keys(calibration.ligues).filter(k => calibration.ligues[k].exclu) : [];
  stats.apprentissage.selectionsLiguesExclues = poolBasketFiltre.filter(b => b.ligueExclue).length;
  stats.apprentissage.poolComplet = poolBasketFiltre.length;
  stats.apprentissage.poolRenforce = poolRenforce.length;
  stats.apprentissage.totauxGardes = poolRenforce.filter(b => estMarchePointsBasket(b.market)).length;
  stats.apprentissage.pointsEquipeGardes = poolRenforce.filter(b => b.market !== 'mk_basket_total' && estMarchePointsBasket(b.market)).length;
  // 22/12 (James / Muse, « le gain est la priorité ») : NOUVELLE VERSION du choix de la fiche (lib/basket-v2.js).
  // Mêmes données qu'avant (pool renforcé par l'apprentissage, NBA en priorité, pénalité victoire NBA 1,60+, report 13h-16h,
  // 2 pronostics au plus à la même cote) ; règles de cote, de marchés et de nombre de matchs : celles du 22/12, à tous
  // les niveaux de secours. Pool renforcé d'abord ; s'il ne donne rien, pool complet AVEC LES MÊMES INTERDITS.
  // L'ancienne construction (cote tirée 2 à 20) reste en dessous, désactivée (BASKET_VERSION_2212 = false pour revenir).
  let cascadeBasket;
  if (BASKET_VERSION_2212) {
    const estNBAv2 = b => String(b.league || '').trim().toUpperCase() === 'NBA';
    const avecNBAv2 = pool => pool.map(b => (estNBAv2(b) ? Object.assign({}, b, { prioriteNBA: true }) : b));
    const chanceDe = b => probaSelectionBasket(b) * facteurSelectionBasket(b);
    let r = basketV2.construireFicheBasketV2(avecNBAv2(poolRenforce), chanceDe);
    let poolUtilise = 'renforce';
    if (!r.fiche) { r = basketV2.construireFicheBasketV2(avecNBAv2(poolBasketFiltre), chanceDe); poolUtilise = 'complet'; }
    stats.v2 = { niveau: r.niveau, pool: poolUtilise, autorisees: r.autorisees, jourSansNBA: r.jourSansNBA, refus: r.refus,
      matchs: r.fiche ? r.fiche.selections.length : 0, cote: r.fiche ? r.fiche.coteTotale : null };
    stats.nba = { selections: poolRenforce.filter(estNBAv2).length, matchs: new Set(poolRenforce.filter(estNBAv2).map(b => b.gameId)).size,
      ficheNBA: !!(r.fiche && r.fiche.selections.every(estNBAv2)) };
    cascadeBasket = { fiche: r.fiche, cibleRetenue: r.fiche ? r.fiche.coteTotale : null, paliers: [], methode: r.fiche ? 'v2-niveau' + r.niveau : 'v2' };
  } else {
    // 20/11 (James : « NBA toujours en priorité, selon la cote du jour ») : si les matchs NBA
    // suffisent à atteindre la cote du jour (au moins 2 matchs NBA, premier palier de la cascade),
    // la fiche est 100 % NBA. Sinon : fiche mixte, où la NBA garde un léger avantage (prioriteNBA).
    // Chiffres réels au 20/11 : fiches 100 % NBA 4 gagnées sur 15, fiches mixtes 2 sur 37.
    const estNBA = b => String(b.league || '').trim().toUpperCase() === 'NBA';
    const poolNBA = poolRenforce.filter(estNBA);
    stats.nba = { selections: poolNBA.length, matchs: new Set(poolNBA.map(b => b.gameId)).size, ficheNBA: false };
    cascadeBasket = { fiche: null, cibleRetenue: null, paliers: [], methode: 'classique' };
    if (stats.nba.matchs >= 2) {
      const essaisNBA = [
        cascadeFicheBasket(poolNBA, cibleDuJour, pseudoAleatoireBasket(hash32Basket('basket-nb-' + String(dateCible))), { partTotaux: PART_MIN_TOTAUX }),
        cascadeFicheBasket(poolNBA, cibleDuJour, pseudoAleatoireBasket(hash32Basket('basket-nb-' + String(dateCible))))
      ];
      const ok = essaisNBA.find(c => c.fiche && (c.cibleRetenue === c.paliers[0] || c.choixFiabilite)); // 05/12 : ou choix fiabilité (>= moitié de la cote)
      if (ok) { cascadeBasket = ok; stats.nba.ficheNBA = true; }
    }
    const avecPrioriteNBA = pool => pool.map(b => (estNBA(b) ? Object.assign({}, b, { prioriteNBA: true }) : b));
    const poolRenforceMixte = avecPrioriteNBA(poolRenforce);
    // 26/11 (James) : jour SANS AUCUN match NBA -> 2, 3 ou 4 matchs seulement, meme cote du jour.
    stats.sansNBA = null;
    if (!cascadeBasket.fiche && !poolBasketFiltre.some(estNBA)) {
      const hasardSans = () => pseudoAleatoireBasket(hash32Basket('basket-nb-' + String(dateCible)));
      for (const opt of [{ partTotaux: PART_MIN_TOTAUX, kMax: MAX_SELECTIONS_SANS_NBA }, { kMax: MAX_SELECTIONS_SANS_NBA }]) {
        const c = cascadeFicheBasket(poolRenforceMixte, cibleDuJour, hasardSans(), opt);
        if (c.fiche) { cascadeBasket = c; stats.sansNBA = { maxMatchs: MAX_SELECTIONS_SANS_NBA, cible: cibleDuJour, cibleAtteinte: c.cibleRetenue }; break; }
      }
    }
    const hasardMixte = pseudoAleatoireBasket(hash32Basket('basket-nb-' + String(dateCible)));
    if (!cascadeBasket.fiche) cascadeBasket = cascadeFicheBasket(poolRenforceMixte, cibleDuJour, hasardMixte, { partTotaux: PART_MIN_TOTAUX });
    stats.apprentissage.avecTotaux = !!cascadeBasket.fiche;
    if (!cascadeBasket.fiche) cascadeBasket = cascadeFicheBasket(poolRenforceMixte, cibleDuJour, hasardNbSelections);
    stats.apprentissage.repliPoolComplet = !cascadeBasket.fiche;
    if (!cascadeBasket.fiche) {
      const hasardRepli = pseudoAleatoireBasket(hash32Basket('basket-nb-' + String(dateCible)));
      cascadeBasket = cascadeFicheBasket(avecPrioriteNBA(poolBasketFiltre), cibleDuJour, hasardRepli);
    }
    // 03/12 (James : « sans NBA c'est max 3 ») : le 03/12, la fiche n'avait AUCUN match NBA mais 5 matchs
    // (le pool contenait 1 match NBA, donc la règle « jour sans NBA » ne s'appliquait pas). Toute fiche
    // finale SANS match NBA est donc refaite avec 2 ou 3 matchs (même cote du jour, mêmes réglages que
    // « jour sans NBA », sélections NBA retirées du pool). Fiche avec NBA : inchangée.
    {
      const l = limiterFicheSansNBA(cascadeBasket, [poolRenforceMixte, poolBasketFiltre], cibleDuJour, () => pseudoAleatoireBasket(hash32Basket('basket-nb-' + String(dateCible))));
      if (l.refaite) stats.sansNBA = { maxMatchs: MAX_SELECTIONS_SANS_NBA, cible: cibleDuJour, cibleAtteinte: l.cascade.cibleRetenue, refaite: l.avant };
      if (l.erreur) stats.erreurs.push(l.erreur);
      cascadeBasket = l.cascade;
    }
    // 08/12 (James) : fiche AVEC NBA -> au plus 3 matchs hors NBA.
    {
      const l = limiterHorsNBAFicheMixte(cascadeBasket, [poolRenforceMixte, avecPrioriteNBA(poolBasketFiltre)], cibleDuJour, () => pseudoAleatoireBasket(hash32Basket('basket-nb-' + String(dateCible))));
      if (l.refaite) stats.horsNBAMixte = { max: MAX_HORS_NBA_FICHE_MIXTE, avant: l.avant, cibleAtteinte: l.cascade.cibleRetenue };
      if (l.erreur) stats.erreurs.push(l.erreur);
      cascadeBasket = l.cascade;
    }
  }
  const paliersCascadeBasket = cascadeBasket.paliers;
  let fiche = cascadeBasket.fiche, cibleRetenueBasket = cascadeBasket.cibleRetenue;
  stats.methodeFiche = cascadeBasket.methode; // 'optimisee' (peu de sélections) ou 'classique' — transparence pure
  if (cascadeBasket.fiche && cascadeBasket.fiche.ksPossibles) stats.nbSelectionsPossibles = cascadeBasket.fiche.ksPossibles;
  // Transparence (même principe que le manuel) — n'influence jamais la
  // décision, uniquement visible dans bot_run_log pour comprendre le
  // résultat obtenu vs la cote cible tirée pour ce jour.
  stats.cibleAtteinte = cibleRetenueBasket;
  // 05/12 : transparence du choix « fiabilité » (cote tirée -> cote retenue, chance estimée).
  stats.choixFiabilite = cascadeBasket.choixFiabilite && fiche
    ? { cibleTirage: cibleDuJour, cibleRetenue: cibleRetenueBasket, cote: fiche.coteTotale, matchs: fiche.selections.length, chance: Math.round(1000 * fiche.chanceEstimee) / 1000 }
    : null;

  if (!fiche) {
    stats.erreurs.push(`DIAGNOSTIC échec fiche : paliers essayés=${paliersCascadeBasket.join(', ')}, matchsDistincts=${poolBasketFiltre.length ? new Set(poolBasketFiltre.map(b => b.gameId)).size : 0}`);
    await logFinal();
    return { statusCode: 200, body: 'Pas assez de sélections NOUVELLES pour un combiné (minimum 2), même en réduisant la cote — contenu déjà publié aujourd\'hui, ou pool trop pauvre.' };
  }
  // publierFiche attend fixtureId sur chaque selection (champ générique,
  // partagé avec le foot) — gameId basketball y est placé directement.
  // noms couvre TOUTES les sélections retenues (potentiellement plusieurs
  // matchs distincts, contrairement à la version à 1 seule sélection).
  const nomsPourPublication = {};
  fiche.selections.forEach(s => {
    s.fixtureId = s.gameId;
    nomsPourPublication[s.gameId] = { label: noms[s.gameId] && noms[s.gameId].label };
  });
  // CORRIGÉ (31/08, bug identifié suite au signalement de James : "essayé
  // deux fois, sans résultat") : publierFiche() est importée du module
  // foot (bot-generate-tickets-background.js) et pousse SES erreurs dans
  // SON PROPRE tableau bot.stats.erreurs — jamais dans le stats.erreurs
  // du présent fichier basket. Résultat : un vrai échec d'insertion (ex.
  // rejet par le trigger Postgres trg_valider_cote_plan) restait invisible
  // dans le log basket ("erreurs": [] malgré fichesPubliees:0). On capture
  // désormais explicitement la dernière erreur du module foot si publierFiche
  // échoue, pour qu'elle apparaisse enfin dans CE log.
  const nbErreursFootAvant = bot.stats.erreurs.length;
  const ok = await publierFiche(planPartage, fiche, dateCible, 'basket', nomsPourPublication, '', { typePause: 'basket' });   // 21/12 : interrupteur « Publication automatique »
  if (ok) {
    stats.fichesPubliees++;
    // 14/11 : marque les selections choisies dans le journal (jamais bloquant).
    let ticketId = null;
    try {
      const t = await sbSelect('tickets', `select=id&sport=eq.basket&play_date=eq.${dateCible}&source=eq.bot&order=created_at.desc&limit=1`);
      ticketId = t && t[0] ? t[0].id : null;
    } catch (e) { /* sans id : la selection reste marquee choisie */ }
    await apprentissage.marquerChoisies(fiche.selections, dateCible, ticketId, stats.erreurs);
  } else {
    const nouvelles = bot.stats.erreurs.slice(nbErreursFootAvant);
    stats.erreurs.push(`publierFiche a échoué (basket) : ${nouvelles.length ? nouvelles.join(' | ') : 'raison inconnue, aucune erreur remontée par le module foot'}`);
  }

  await logFinal();
  return {
    statusCode: 200,
    body: `Terminé. ${stats.fichesPubliees} fiche(s) basketball publiée(s) pour ${dateCible} (cote ${fiche.coteTotale}, ${fiche.selections.length} sélections).`
  };
}

module.exports.handler = handler;
module.exports.config = config;

// ============================================================================
// EXPORTS RÉUTILISABLES (session suivante, pour la génération manuelle
// bot-generate-tickets-basket-manual-background.js) — jamais une copie
// séparée de la logique d'extraction/construction.
// ============================================================================
module.exports.recupererMatchsBasketJour = recupererMatchsBasketJour;
module.exports.recupererProfilsEquipesBasket = recupererProfilsEquipesBasket;
module.exports.projeterTotalBasket = projeterTotalBasket;
module.exports.recupererCoteParMatchBasket = recupererCoteParMatchBasket;
module.exports.extraireMarchesBasket = extraireMarchesBasket;
module.exports.PLAFOND_POINTS_HORS_NBA = PLAFOND_POINTS_HORS_NBA;
module.exports.PLAFOND_POINTS_NBA = PLAFOND_POINTS_NBA;
module.exports.construireFicheBasket = construireFicheBasket;
module.exports.BASKET_MIN_HOUR = BASKET_MIN_HOUR;
module.exports.BASKET_MAX_MINUTES = BASKET_MAX_MINUTES;
module.exports.CIBLE_MAX_BASKET = CIBLE_MAX_BASKET;
module.exports.CIBLE_MIN_JOUR_BASKET = CIBLE_MIN_JOUR_BASKET;
module.exports.tirerCibleDuJourBasket = tirerCibleDuJourBasket;
module.exports.construireFicheBasket = construireFicheBasket;
module.exports.cascadeFicheBasket = cascadeFicheBasket;
module.exports.FICHE_BASKET_FIABILITE = FICHE_BASKET_FIABILITE;
module.exports.MAX_SELECTIONS_SANS_NBA = MAX_SELECTIONS_SANS_NBA;
module.exports.limiterFicheSansNBA = limiterFicheSansNBA;
module.exports.estVictoireNBARisquee = estVictoireNBARisquee;
module.exports.facteurSelectionBasket = facteurSelectionBasket;
module.exports.limiterHorsNBAFicheMixte = limiterHorsNBAFicheMixte;
module.exports.MAX_HORS_NBA_FICHE_MIXTE = MAX_HORS_NBA_FICHE_MIXTE;
module.exports.SEUIL_MATCHS_ODDS_API_SEULE = SEUIL_MATCHS_ODDS_API_SEULE;
module.exports.construireFicheBasketOptimisee = construireFicheBasketOptimisee;
module.exports.construireFicheBasketClassique = construireFicheBasketClassique;
module.exports.construireFicheBasketVarie = construireFicheBasketVarie;
module.exports.stats = stats;
module.exports.resetStatsBasket = resetStatsBasket;
module.exports.logFinal = logFinal;
// Exports supplémentaires (30/09) — même convention que ci-dessus, exposés
// uniquement pour permettre des tests unitaires ciblés sur l'adaptateur
// The Odds API, jamais utilisés par le handler lui-même autrement qu'en
// interne.
module.exports.evenementOddsApiVersOddsItem = evenementOddsApiVersOddsItem;
module.exports.evenementOddsApiVersFormatApiSports = evenementOddsApiVersFormatApiSports;
module.exports.recupererMatchsBasketJourOddsApi = recupererMatchsBasketJourOddsApi;
