/**
 * ============================================================================
 * VIP BETCOTE — BOT DE GÉNÉRATION DES FICHES (Netlify Scheduled Function)
 * Fichier : netlify/functions/bot-generate-tickets.js
 * ----------------------------------------------------------------------------
 * Ne touche NI index.html NI admin.html. Écrit directement dans Supabase
 * (tables `tickets` et `ticket_legs`) via la clé service_role — exactement
 * les mêmes tables que celles lues par le Dashboard client et l'admin.
 *
 * DÉCLENCHEMENT
 * L'heure d'Haïti change de décalage UTC selon la saison (heure d'été/hiver,
 * comme aux USA). Plutôt que de figer un cron UTC qui se déréglerait deux
 * fois par an, cette fonction se réveille toutes les 15 min dans une large
 * fenêtre (21h00–23h59 UTC, qui couvre 18h30 Haïti quel que soit le
 * décalage — session suivante, changé de 17h00 à 18h30 sur demande
 * explicite de James : la cible (dateCible) est déjà le lendemain, donc ce
 * décalage n'exclut aucun match, contrairement à un décalage qui aurait
 * touché le jour même) et ne génère RÉELLEMENT qu'au quart d'heure où il
 * est effectivement 18h30 en Haïti. Une vérification en base empêche toute
 * double génération si le cron se déclenche plusieurs fois dans la fenêtre.
 * ============================================================================
 */

// PAS de dépendance @supabase/supabase-js : ce paquet n'est pas déclaré dans
// le package.json du repo (les autres fonctions Netlify du site parlent à
// Supabase en fetch() direct sur l'API REST). On fait pareil ici pour éviter
// tout échec de build lié à une dépendance manquante.

const config = {
  // CORRIGÉ (session diagnostic, 03/09, demande explicite de James) :
  // l'ancienne plage '21-23,0 UTC' ne couvrait que 16h00-19h59 Haïti (UTC-5,
  // pas d'heure d'été en Haïti) — le filet de secours interne du handler
  // (dansLaFenetreUrgence) existait dans le CODE mais Netlify n'appelait
  // JAMAIS la fonction pendant l'heure de secours Haïti : du code mort
  // depuis son ajout.
  //
  // MODIFIÉ (06/09, demande explicite de James) : secours déplacé de 20h à
  // 21h Haïti. Traduction UTC pour les 2 décalages possibles (été UTC-4 /
  // hiver UTC-5, jamais un seul supposé à l'avance) : 21h Haïti = 01h UTC
  // (été) ou 02h UTC (hiver) — d'où les heures 1 et 2 ci-dessous. L'heure 0
  // est CONSERVÉE : nécessaire à la fenêtre NORMALE (18h30-19h59 Haïti) en
  // heure d'hiver (19h59 Haïti hiver = 00h59 UTC le jour suivant), sans
  // lien avec le secours — ne jamais la retirer sous peine de casser
  // silencieusement la fenêtre normale au changement d'heure du 1er
  // novembre 2026. RAPPEL : cette valeur n'est que documentaire — seule la
  // déclaration dans netlify.toml est réellement prise en compte par
  // Netlify (voir l'en-tête de ce fichier plus bas et le commentaire
  // correspondant dans netlify.toml).
  schedule: '*/15 21-23,0,1,2 * * *'
};

// ============================================================================
// 1. CONFIGURATION
// ============================================================================

const TZ_HAITI = 'America/Port-au-Prince';

// API-Sports EN DIRECT (dashboard.api-football.com) — PAS RapidAPI.
// Deux abonnements gratuits séparés (100 req/jour chacun), même clé.
const API_SPORTS_KEY = process.env.API_SPORTS_KEY || '';
const FOOT_HOST = 'v3.football.api-sports.io';
const NBA_HOST = 'v2.nba.api-sports.io';
// API basketball GENERIQUE — service DIFFERENT de l'API NBA. Couvre les
// championnats non-NBA (EuroLeague, Liga ACB, Lega A, BBL, NCAA...).
// Teste le 25/08 : l'API NBA (v2) n'expose AUCUN endpoint /odds
// ("This endpoint do not exist."), d'ou le recours a ce service pour
// esperer obtenir de vraies cotes de bookmaker sur le basket.
const BASKET_HOST = 'v1.basketball.api-sports.io';

// Big Balls Sports Data (25/08) — service DISTINCT d'API-Sports, exploré en
// complément d'ANALYSE uniquement (compositions, stats), jamais comme
// source de cotes (leur offre gratuite ne couvre pas les cotes — voir
// diagnostiquerBBSD). Authentification par bearer token, pas par
// x-apisports-key. Clé stockée séparément pour ne jamais la confondre avec
// API_SPORTS_KEY. Cette config n'est utilisée QUE par le mode diagnostic
// (?diag=bbsd) — aucune ligne de la génération réelle des fiches n'y touche.
const BBS_API_KEY = process.env.BBS_API_KEY || '';
const BBS_HOST = 'api.bigballsdata.com';
const BOOKMAKER_ID = 8; // Bet365 — référence large et stable

// Garde-fous quota (30/09, suite à l'audit) : seuils, détection des erreurs
// API, verrou anti-chevauchement. Aucune logique de génération ici.
const garde = require('./lib/quota-guard.js');
// Relais BSD (30/09) : liste des matchs depuis BSD UNIQUEMENT quand API-Sports
// ne peut pas fournir /fixtures (suspension ou quota). Voir lib/bsd-relais.js.
const bsdRelais = require('./lib/bsd-relais.js');

// Bzzoiro Sports Data / "BSD" (25/08, demande explicite de James) — 2e
// source INDÉPENDANTE d'API-Football, utilisée en complément, jamais en
// remplacement (voir point 18 de son cahier des charges : ne rien casser
// de l'existant). Contrairement à BBS_* ci-dessus (service différent,
// jamais retenu faute de cotes gratuites), BSD offre un vrai plan gratuit
// avec cotes ET prédictions ML — vérifié le 25/08 sur sports.bzzoiro.com.
// Rôle STRICT et volontairement limité au départ ("commencer petit") :
// uniquement une vérification de convergence sur les picks 1X2 (marché le
// plus simple à comparer objectivement, deux sources → deux probabilités
// implicites). N'affecte JAMAIS la cote publiée (toujours celle d'API-
// Football, jamais inventée) — seulement une pondération légère du score
// de confiance. Aucun impact sur double_chance/total_buts/btts/buteur/
// score_exact pour l'instant — extension possible plus tard si James le
// souhaite, une fois ce premier étage validé en conditions réelles.
const BSD_API_KEY = process.env.BSD_API_KEY || '';
const BSD_HOST = 'sports.bzzoiro.com';

// Championnats autorisés — uniquement des compétitions couvertes par les
// grands bookmakers en ligne (pour que l'utilisateur retrouve facilement
// le match ailleurs et puisse parier rapidement). Deux niveaux :
// TOP = 10 plus gros championnats + grandes compétitions internationales
// (prioritaires dans la construction des fiches) ; SECONDAIRE = autres
// 1ʳᵉ divisions reconnues, utilisées en complément si pas assez de matchs
// TOP un jour donné. Jamais de division inférieure (2ᵉ, 3ᵉ, 4ᵉ...).
//
// IDs confirmés par un vrai test le 23/08 : 71, 128, 113. Les autres
// proviennent de la documentation publique API-Sports (identifiants
// stables et largement utilisés dans la communauté) — à confirmer/ajuster
// au fil des prochains tests via le diagnostic championnatsVus des logs,
// comme on l'a fait jusqu'ici.
const TOP_LEAGUES_FOOT = [
  39,   // Premier League (Angleterre)
  140,  // La Liga (Espagne)
  135,  // Serie A (Italie)
  78,   // Bundesliga (Allemagne)
  61,   // Ligue 1 (France)
  71,   // Serie A (Brésil) — confirmé réel le 23/08
  128,  // Liga Profesional (Argentine) — confirmé réel le 23/08
  94,   // Primeira Liga (Portugal)
  88,   // Eredivisie (Pays-Bas)
  203,  // Süper Lig (Turquie)
  307,  // Saudi Pro League — confirmé via diagnostic le 25/08 (Al-Nassr/Al-Ittihad, CR7/Benzema)
  2,    // Ligue des champions UEFA
  3,    // Europa League UEFA
  13,   // CONMEBOL Libertadores — confirmé par un vrai match le 24/08
  1,    // Coupe du Monde
  4,    // Championnat d'Europe des Nations (Euro)
  9     // Copa America
];
const SECONDARY_LEAGUES_FOOT = [
  113,  // Allsvenskan (Suède) — confirmé réel le 23/08
  253,  // MLS (USA)
  262,  // Liga MX (Mexique)
  144,  // Pro League (Belgique)
  32,   // Qualifications Coupe du Monde — zone Europe
  34,   // Qualifications Coupe du Monde — zone Amérique du Sud
  31,   // Qualifications Coupe du Monde — zone CONCACAF
  1028, // CONCACAF Central American Cup — confirmé par un vrai match le 24/08
  // --- Ajouts du 25/08, confirmés via diagnostic /leagues ---
  95,   // Segunda Liga (Portugal, 2ᵉ div)
  701,  // Liga Revelação U23 (Portugal) — ajoutée à la demande explicite de James
  40,   // Championship (Angleterre, 2ᵉ div)
  141,  // Segunda División (Espagne, 2ᵉ div)
  136,  // Serie B (Italie, 2ᵉ div)
  79,   // 2. Bundesliga (Allemagne, 2ᵉ div)
  62,   // Ligue 2 (France, 2ᵉ div)
  89,   // Eerste Divisie (Pays-Bas, 2ᵉ div)
  145,  // Challenger Pro League (Belgique, 2ᵉ div)
  308,  // Division 1 (Arabie Saoudite, 2ᵉ tier)
  305,  // Stars League (Qatar)
  239,  // Primera A (Colombie)
  759,  // Liga Mayor (République Dominicaine)
  288,  // Premier Soccer League (Afrique du Sud)
  // --- Ajouts du 27/08, demande explicite de James (matchs vus ce jour
  // sur des championnats absents de la liste) — IDs issus de la
  // documentation publique API-Sports, PAS confirmés par un vrai match
  // comme les autres entrées ci-dessus : à vérifier au premier passage via
  // le diagnostic stats.championnatsVus, comme fait jusqu'ici pour toute
  // nouvelle ligue.
  48,   // EFL Cup / Carabao Cup (Angleterre) — à confirmer
  848   // UEFA Europa Conference League — à confirmer
];

// ============================================================================
// COMPÉTITIONS ÉLARGIES (10-12/11, demande explicite de James : « toutes les compétitions que
// les bookmakers proposent : matchs internationaux, coupes de clubs ») — trêve du 10/11 :
// 112 matchs reçus, 1 seul utilisable. Servies EN DERNIER (voir rangCompetition) : un jour
// normal, les championnats ci-dessus sont choisis EXACTEMENT comme avant ; ces compétitions
// ne prennent que les places restantes sous le plafond d'appels /odds. Un match n'entre de
// toute façon dans une fiche que si le bookmaker propose réellement des cotes (/odds).
// Volontairement EXCLUS : amicaux de clubs, réserves, jeunes, divisions amateurs (EFL Trophy,
// Non League...) — trop imprévisibles. IDs « vu » = confirmés par stats.championnatsVus ;
// les autres viennent de la documentation API-Sports, à confirmer au premier passage.
// ============================================================================
const COMPETITIONS_ELARGIES_FOOT = [
  // --- Sélections nationales ---
  10,   // Matchs amicaux internationaux (sélections A) — vu le 09/11
  5,    // UEFA Nations League
  536,  // CONCACAF Nations League
  6,    // Coupe d'Afrique des Nations (CAN)
  36,   // CAN — Qualifications
  7,    // Coupe d'Asie (AFC Asian Cup)
  22,   // CONCACAF Gold Cup
  960,  // Euro — Qualifications
  29,   // Coupe du Monde — Qualifications Afrique
  30,   // Coupe du Monde — Qualifications Asie
  37,   // Coupe du Monde — Barrages intercontinentaux
  // --- Coupes nationales de clubs ---
  143,  // Copa del Rey (Espagne) — vu le 09/11
  45,   // FA Cup (Angleterre)
  66,   // Coupe de France
  81,   // DFB-Pokal (Allemagne)
  137,  // Coppa Italia
  96,   // Taça de Portugal
  90,   // KNVB Beker (Pays-Bas)
  206,  // Coupe de Turquie
  147,  // Coupe de Belgique
  // --- Supercoupes ---
  531,  // Supercoupe de l'UEFA
  528,  // Community Shield (Angleterre)
  556,  // Supercopa de España
  547,  // Supercoppa Italiana
  526,  // Trophée des Champions (France)
  529,  // Supercoupe d'Allemagne
  // --- Coupes continentales de clubs ---
  11,   // CONMEBOL Sudamericana
  16,   // CONCACAF Champions Cup
  12,   // CAF Champions League
  17,   // AFC Champions League
  15,   // Coupe du Monde des Clubs FIFA
  525   // UEFA Champions League féminine — vu le 09/11 (demande explicite de James)
];

const ALLOWED_LEAGUES_FOOT = [...new Set([...TOP_LEAGUES_FOOT, ...SECONDARY_LEAGUES_FOOT, ...COMPETITIONS_ELARGIES_FOOT])];
// 12/11 (demande explicite de James : « si une compétition arrive sans que son nom soit dans la
// liste, par exemple les Jeux olympiques ») : toute compétition INTERNATIONALE (pays « World »
// chez API-Sports) est acceptée automatiquement, sauf féminines, jeunes, réserves, amateurs,
// futsal, beach soccer, virtuels, vétérans, universitaires et amicaux de clubs. Servie au rang 2
// comme les compétitions élargies. La Ligue des champions féminine reste acceptée (liste ci-dessus).
const EXCLUS_AUTO_FOOT = /wom[ae]n|f[eé]min|ladies|girls|\bu-?\d{2}\b|under[ -]?\d|youth|junior|club|reserve|amateur|futsal|beach|e-?soccer|virtual|indoor|legend|veteran|master|student|univers|military|school|regional|olympic(s)? women/i;
function competitionAutorisee(league) {
  if (!league) return false;
  if (ALLOWED_LEAGUES_FOOT.includes(league.id)) return true;
  return String(league.country || '').trim().toLowerCase() === 'world' && !EXCLUS_AUTO_FOOT.test(String(league.name || ''));
}

// Ordre de service sous le plafond d'appels /odds : grands championnats (0), puis la liste
// habituelle (1), puis les compétitions élargies (2). Tri stable : à l'intérieur d'un même
// rang, l'ordre reste celui d'avant.
function rangCompetition(id) {
  if (TOP_LEAGUES_FOOT.includes(id)) return 0;
  if (SECONDARY_LEAGUES_FOOT.includes(id)) return 1;
  return 2;
}

// Ligues domestiques où le marché buteur est activé — grands championnats
// uniquement, jamais les compétitions continentales/qualifications (clubs
// parfois mineurs en phase préliminaire) ni les divisions secondaires.
// Règle confirmée par James (25/08) : un vrai buteur reconnu (Haaland,
// Mbappé, Kane, Benzema/CR7 type Saudi Pro League), jamais un joueur
// choisi au hasard dans un petit club. Saudi Pro League et Qatar Stars
// League à ajouter ici une fois leurs IDs confirmés (diagnostic en cours).
const LEAGUES_BUTEUR_AUTORISEES = [
  39, 140, 135, 78, 61,  // Big 5 européens
  94, 88, 203,           // Portugal, Pays-Bas, Turquie
  71, 128,               // Brésil, Argentine
  307,                   // Saudi Pro League (CR7, Benzema) — confirmé le 25/08
  253                    // MLS — inclus pour permettre Inter Miami (Messi), voir GRANDS_CLUBS_BUTEUR
];

// Liste des IDs des grands clubs où le buteur est activé (règle du 25/08 :
// pas n'importe quelle équipe d'un grand championnat, seulement les clubs
// avec de vrais grands buteurs reconnus). Le marché buteur n'est propose
// que si AU MOINS UNE des deux equipes du match figure ici.
//
// TOUS ces IDs ont ete confirmes par le diagnostic ?diag=teams (25/08),
// jamais devines. Attention : la recherche renvoie aussi les equipes
// feminines (suffixe W), reserves (II, B, Res.) et jeunes (U19/U21/U23) —
// seuls les IDs des equipes PREMIERES masculines sont retenus ici.
//
// Une fiche n'a PAS toujours besoin d'un buteur : si aucun match du jour
// n'implique un de ces clubs, aucune selection buteur n'est generee, et
// c'est le comportement voulu (regle explicite de James).
const GRANDS_CLUBS_BUTEUR = [
  541,   // Real Madrid (Espagne)
  529,   // Barcelona (Espagne)
  157,   // Bayern München (Allemagne)
  50,    // Manchester City (Angleterre)
  33,    // Manchester United (Angleterre)
  40,    // Liverpool (Angleterre)
  42,    // Arsenal (Angleterre)
  49,    // Chelsea (Angleterre)
  47,    // Tottenham (Angleterre)
  505,   // Inter (Italie)
  496,   // Juventus (Italie)
  489,   // AC Milan (Italie)
  492,   // Napoli (Italie)
  85,    // Paris Saint Germain (France)
  9568,  // Inter Miami (MLS) — Messi
  2939,  // Al-Nassr (Arabie Saoudite) — CR7
  2932,  // Al-Hilal Saudi FC (Arabie Saoudite)
  2938   // Al-Ittihad FC (Arabie Saoudite) — Benzema
];

// Buteurs RÉELLEMENT reconnus par grand club (règle du 25/08 réaffirmée le
// 04/09, retour explicite de James : "le bot met des buteurs dans des
// équipes un peu faibles, il faut éviter n'importe quel joueur"). AVANT ce
// correctif, seul le CLUB était vérifié (voir clubAutorise plus bas) — le
// joueur choisi pouvait être n'importe qui dans le match, y compris un
// joueur de l'équipe ADVERSE non listée, dès lors que sa cote était la
// plus basse du match. Chaque nom ci-dessous doit appartenir au vrai
// effectif actuel du club listé dans GRANDS_CLUBS_BUTEUR — LISTE À
// VÉRIFIER/COMPLÉTER PAR JAMES : les effectifs changent (transferts,
// blessures longue durée), cette liste doit être tenue à jour
// manuellement, jamais devinée automatiquement. Comparaison insensible à
// la casse et aux accents (normaliserNom). Un nom absent de cette liste
// n'est JAMAIS retenu, même si son club et son odd sont valides — mieux
// vaut aucun buteur qu'un joueur non vérifié.
const BUTEURS_RECONNUS_PAR_CLUB = {
  541:  ['Mbappe', 'Mbappé', 'Vinicius Junior', 'Vinicius', 'Rodrygo', 'Bellingham'],           // Real Madrid
  529:  ['Lewandowski', 'Robert Lewandowski', 'Raphinha', 'Yamal', 'Lamine Yamal'],             // Barcelona
  157:  ['Kane', 'Harry Kane'],                                                                  // Bayern München
  50:   ['Haaland', 'Erling Haaland'],                                                           // Manchester City
  33:   ['Hojlund', 'Højlund', 'Rasmus Hojlund'],                                                 // Manchester United
  40:   ['Salah', 'Mohamed Salah', 'Nunez', 'Darwin Nunez'],                                     // Liverpool
  42:   ['Saka', 'Bukayo Saka', 'Havertz', 'Kai Havertz'],                                       // Arsenal
  49:   ['Jackson', 'Nicolas Jackson', 'Palmer', 'Cole Palmer'],                                 // Chelsea
  47:   ['Son', 'Son Heung-min', 'Solanke', 'Dominic Solanke'],                                  // Tottenham
  505:  ['Lautaro Martinez', 'Lautaro', 'Thuram', 'Marcus Thuram'],                              // Inter
  496:  ['Vlahovic', 'Dusan Vlahovic'],                                                           // Juventus
  489:  ['Leao', 'Rafael Leao'],                                                                  // AC Milan
  492:  ['Osimhen', 'Victor Osimhen', 'Lukaku', 'Romelu Lukaku'],                                // Napoli
  85:   ['Dembele', 'Ousmane Dembele', 'Dembélé'],                                               // Paris Saint Germain
  9568: ['Messi', 'Lionel Messi'],                                                                // Inter Miami
  2939: ['Ronaldo', 'Cristiano Ronaldo'],                                                         // Al-Nassr
  2932: ['Mitrovic', 'Aleksandar Mitrovic', 'Neves', 'Ruben Neves'],                             // Al-Hilal
  2938: ['Benzema', 'Karim Benzema']                                                              // Al-Ittihad
};
function normaliserNom(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
}
// CORRIGÉ (revue de code, 04/09) : la comparaison précédente était une
// simple sous-chaîne (n.includes(ref)), ce qui faisait correspondre à tort
// "Kane" à "Kanel Joseph", ou "Son" à "Anderson"/"Johnson" — n'importe quel
// nom contenant la référence comme fragment était accepté. Compare
// désormais par MOTS ENTIERS uniquement : tous les mots de la référence
// doivent apparaître, chacun identique de bout en bout, parmi les mots du
// nom retourné par l'API — jamais un simple fragment.
function nomsCorrespondent(nomJoueur, nomReference) {
  const motsJoueur = new Set(normaliserNom(nomJoueur).split(/\s+/).filter(Boolean));
  const motsReference = normaliserNom(nomReference).split(/\s+/).filter(Boolean);
  if (!motsReference.length || !motsJoueur.size) return false;
  return motsReference.every(mot => motsJoueur.has(mot));
}
// Vérifie que le joueur appartient à l'un des DEUX clubs du match s'ils
// sont dans GRANDS_CLUBS_BUTEUR — jamais juste "un des deux clubs est
// grand", il faut que ce SOIT ce club-là qui ait ce joueur précis.
function estButeurReconnu(nomJoueur, equipeDomicileId, equipeExterieurId) {
  for (const clubId of [equipeDomicileId, equipeExterieurId]) {
    const liste = BUTEURS_RECONNUS_PAR_CLUB[clubId];
    if (!liste) continue;
    if (liste.some(ref => nomsCorrespondent(nomJoueur, ref))) return true;
  }
  return false;
}

// Fenêtre horaire football en heure Haïti (règle métier stricte)
const FOOT_MIN_HOUR = 7;   // 07:00 accepté (28/08 v3, demande explicite de James — était 08:00)
const FOOT_MAX_MINUTES = 22 * 60; // 22:00 accepté, 22:01 refusé
// Le basketball n'a AUCUNE limite horaire haute.

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

function verifierConfigSupabase() {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('SUPABASE_URL ou SUPABASE_SERVICE_ROLE_KEY manquant dans les variables Netlify');
  }
}

function sbHeaders(extra) {
  return Object.assign({
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    'Content-Type': 'application/json'
  }, extra || {});
}

// SELECT via l'API REST PostgREST de Supabase (jamais SUPABASE_URL avec /rest/v1 en dur ici,
// on le construit une seule fois — évite le bug PGRST125 déjà documenté sur ce projet)
async function sbSelect(table, query) {
  const url = `${SUPABASE_URL.replace(/\/$/, '')}/rest/v1/${table}?${query}`;
  const resp = await fetch(url, { headers: sbHeaders() });
  if (!resp.ok) throw new Error(`Supabase SELECT ${table} → HTTP ${resp.status} : ${await resp.text()}`);
  return resp.json();
}

async function sbInsert(table, rows) {
  const url = `${SUPABASE_URL.replace(/\/$/, '')}/rest/v1/${table}`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: sbHeaders({ Prefer: 'return=representation' }),
    body: JSON.stringify(rows)
  });
  if (!resp.ok) throw new Error(`Supabase INSERT ${table} → HTTP ${resp.status} : ${await resp.text()}`);
  return resp.json();
}

async function sbDelete(table, query) {
  const url = `${SUPABASE_URL.replace(/\/$/, '')}/rest/v1/${table}?${query}`;
  const resp = await fetch(url, { method: 'DELETE', headers: sbHeaders() });
  if (!resp.ok) throw new Error(`Supabase DELETE ${table} → HTTP ${resp.status} : ${await resp.text()}`);
  return true;
}

// Appel d'une fonction RPC Postgres (29/08, suivi de quota) — renvoie le
// premier élément du tableau (les RPC "returns table(...)" renvoient
// toujours un tableau via PostgREST, même avec une seule ligne).
async function sbRpc(name, params) {
  const url = `${SUPABASE_URL.replace(/\/$/, '')}/rest/v1/rpc/${name}`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: sbHeaders(),
    body: JSON.stringify(params || {})
  });
  if (!resp.ok) throw new Error(`Supabase RPC ${name} → HTTP ${resp.status} : ${await resp.text()}`);
  // CORRIGÉ (31/08 v4, bug introduit le même jour avec
  // enregistrerQuotaReel/enregistrerQuotaReelBasket) : les RPC qui ne
  // retournent rien (ex. record_real_api_quota, RETURNS void) répondent
  // avec un corps VIDE (HTTP 204 ou 200 sans contenu) — resp.json()
  // plantait dessus ("Unexpected end of JSON input"), rattrapé par le
  // try/catch appelant mais polluant stats.erreurs à chaque appel réel.
  // Lire le texte brut d'abord, ne parser en JSON QUE s'il y a vraiment
  // quelque chose à parser.
  const texte = await resp.text();
  if (!texte) return null;
  const data = JSON.parse(texte);
  return Array.isArray(data) ? data[0] : data;
}

// ============================================================================
// SUIVI DE QUOTA API-SPORTS (29/08, demande explicite de James) — table
// api_quota_usage + RPC increment_api_quota (migration Supabase du 29/08).
// Appelée AVANT chaque appel réel à API-Sports (foot) : incrémente le
// compteur interne et dit si on a encore de la marge. QUOTA_MAX_JOUR fixé
// à 95 plutôt que 100 (marge de sécurité — le vrai plafond API-Sports est
// 100/jour, mais notre compteur interne peut légèrement dériver si un
// appel échoue avant d'atteindre l'incrémentation, ou si un autre outil
// hors de ce code appelle l'API directement).
// ============================================================================
// CHANGÉ (31/08 v3, demande explicite de James : "le bot peut prendre son
// temps... utiliser au maximum le quota pour donner de meilleures cotes
// selon le nombre de matchs"). Football et basketball sont désormais deux
// quotas API-Sports RÉELLEMENT séparés (confirmé le même jour) — les 100
// requêtes/jour du produit football sont donc intégralement disponibles
// pour la génération football, sans jamais être partagées avec le
// basketball. Marge de sécurité réduite à 3 (au lieu de 5) : assez pour
// absorber un diagnostic ponctuel (?diag=...) le même jour sans jamais
// cogner le vrai mur à 100.
// CHANGÉ (30/09, audit de l'intégration API-Sports) : 97 → 80. Le compteur
// est PARTAGÉ avec le règlement des résultats (plafond 95 de son côté) : la
// génération s'arrête donc à 80, et les ~15-20 appels restants sont réservés
// au règlement et aux diagnostics — jamais ils ne peuvent être affamés, et
// jamais le total ne s'approche des 100 du plan gratuit. Une génération
// normale consomme ~50 appels (relevé api_quota_usage), donc cette coupure
// ne la gêne pas. Ce seuil s'ajoute à la coupure sur le VRAI quota restant
// (voir enregistrerQuotaReel) et à l'arrêt sur 429 / quota / suspension.
const QUOTA_MAX_JOUR = 80;
let quotaInterneEpuise = false; // drapeau local au run : une fois vrai, plus aucun appel tenté
// Relais BSD : vrai seulement si /fixtures a ÉCHOUÉ (erreur réseau/HTTP, quota, suspension).
// Une vraie réponse « aucun match » ne l'active JAMAIS.
let fixturesEnEchec = false;

async function verifierEtIncrementerQuota(contexte) {
  if (quotaInterneEpuise) return false;
  try {
    const r = await sbRpc('increment_api_quota', { p_provider: 'api-sports-football', p_max: QUOTA_MAX_JOUR });
    if (r && r.quota_restant <= 0) {
      quotaInterneEpuise = true;
      stats.erreurs.push(`[QUOTA INTERNE ÉPUISÉ] ${contexte || ''} — ${r.call_count}/${r.quota_max} appels aujourd'hui, arrêt propre avant de cogner le vrai quota API-Sports.`);
      return false;
    }
    return true;
  } catch (e) {
    // Non bloquant : si le suivi lui-même échoue (Supabase indisponible),
    // on laisse passer l'appel API-Sports plutôt que de tout bloquer sur
    // un problème de suivi — jamais une raison d'empêcher la génération.
    stats.erreurs.push(`suivi_quota: ${e.message}`);
    return true;
  }
}

// ============================================================================
// SUIVI DU VRAI QUOTA API-SPORTS (session suivante, complète le compteur
// interne ci-dessus) — capture les en-têtes x-ratelimit-requests-remaining/
// -limit renvoyées par API-Sports sur CHAQUE appel réel réussi ou échoué,
// et les écrit via record_real_api_quota (migration Supabase du même jour).
// Remplace la piste /status (diag=quota-status du 29/08), qui s'est révélée
// peu fiable sur le plan gratuit — les en-têtes, elles, sont documentées
// comme présentes sur toute réponse. Non-bloquant : un échec ici (Supabase
// indisponible, etc.) ne doit jamais faire échouer l'appel API-Sports réel
// qui vient d'avoir lieu.
// ============================================================================
async function enregistrerQuotaReel(resp) {
  try {
    const remaining = resp.headers.get('x-ratelimit-requests-remaining');
    const limite = resp.headers.get('x-ratelimit-requests-limit');
    if (remaining === null || limite === null) return;
    // COUPURE SUR LE VRAI QUOTA (30/09) : le compteur interne ne voit pas les
    // appels des autres fonctions (règlement, autre site éventuel...). L'en-tête
    // API-Sports, lui, dit ce qui reste RÉELLEMENT. Sous la réserve, la
    // génération s'arrête (le repli BSD prend le relais pour les candidats
    // restants, voir la boucle du handler). Une valeur illisible ne coupe jamais.
    if (!quotaInterneEpuise && garde.resteReelSousReserve(remaining, garde.RESERVE_REEL_GENERATION)) {
      quotaInterneEpuise = true;
      stats.erreurs.push(`[COUPURE QUOTA RÉEL] il ne reste que ${remaining}/${limite} requêtes API-Sports aujourd'hui (réserve ${garde.RESERVE_REEL_GENERATION}) — arrêt des appels de génération.`);
    }
    await sbRpc('record_real_api_quota', {
      p_provider: 'api-sports-football',
      p_remaining: parseInt(remaining, 10),
      p_limit: parseInt(limite, 10)
    });
  } catch (e) {
    // Jamais remonté comme une erreur de génération — c'est un suivi
    // annexe, pas une condition d'arrêt.
    stats.erreurs.push(`suivi_quota_reel: ${e.message}`);
  }
}

// ============================================================================
// 2. OUTILS FUSEAU HORAIRE HAÏTI (même logique que admin.html : Intl natif)
// ============================================================================

function partsHaiti(date) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ_HAITI, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false
  });
  const o = {};
  f.formatToParts(date).forEach(p => { o[p.type] = p.value; });
  return {
    iso: `${o.year}-${o.month}-${o.day}`,
    heure: (o.hour === '24' ? '00' : o.hour) + ':' + o.minute,
    heureNum: parseInt(o.hour === '24' ? '0' : o.hour, 10),
    minuteNum: parseInt(o.minute, 10)
  };
}

// Date cible = demain, en heure Haïti (règle : le 23 à 17h prépare le 24)
function dateCibleDemainHaiti() {
  const maintenant = new Date();
  const demain = new Date(maintenant.getTime() + 24 * 3600 * 1000);
  return partsHaiti(demain).iso;
}

// L'API renvoie souvent la date/heure du match en UTC (ISO avec offset) —
// on la reconvertit systématiquement en heure Haïti nous-mêmes, jamais
// en se fiant à un éventuel paramètre timezone de l'API (défense en profondeur).
function heureHaitiDuMatch(isoUtc) {
  const d = new Date(isoUtc);
  if (isNaN(d.getTime())) return null;
  return partsHaiti(d);
}

// ============================================================================
// 3. LOG STRUCTURÉ (règle 35 du cahier des charges)
// ============================================================================

const stats = {
  demarre: null,
  fuseauUtilise: TZ_HAITI,
  dateCible: null,
  urgence: false, // AJOUTÉ (04/09) : true uniquement si généré via le passage d'urgence 20h Haïti (voir handler)
  pagesOddsRecuperees: 0,
  pagesOddsTotal: 0,
  matchsTrouves: 0,
  matchsRetenus: 0,
  matchsRejetes: 0,
  raisonsRejet: {},
  championnatsVus: {}, // diagnostic : quels league.id/name l'API renvoie réellement
  marchesInconnus: {}, // diagnostic : quels types de marché on ne gère pas encore
  echantillonsValeurs: {}, // diagnostic : format réel des valeurs pour les marchés ajoutés récemment
  fichesGenerees: 0,
  fichesPubliees: 0,
  doublonsDetectes: false,
  poolFinal: null,
  bsd: { actif: false, evenementsRecuperes: 0, correspondances: 0, repliTente: 0, repliReussi: 0, erreur: null },
  erreurs: []
};
// BUG CORRIGÉ : sur un conteneur Netlify "chaud" (réutilisé entre deux
// invocations rapprochées), un objet déclaré au niveau du module n'est PAS
// réinitialisé automatiquement — les compteurs s'accumulaient d'un run à
// l'autre. On réinitialise donc explicitement stats en tout début de handler.
function resetStats() {
  stats.demarre = new Date().toISOString();
  stats.fichesCacheesPause = [];   // 21/12 : fiches créées cachées (interrupteur « Publication automatique »)
  stats.fichesSansSecours = [];   // 22/12 : parmi elles, celles réglées « Secours : Non » (aucune publication de secours)
  stats.pauseLecture = null;
  stats.dateCible = null;
  stats.urgence = false;
  stats.pagesOddsRecuperees = 0;
  stats.pagesOddsTotal = 0;
  stats.matchsTrouves = 0;
  stats.matchsRetenus = 0;
  stats.matchsRejetes = 0;
  stats.raisonsRejet = {};
  stats.championnatsVus = {};
  stats.marchesInconnus = {};
  stats.echantillonsValeurs = {};
  stats.fichesGenerees = 0;
  stats.fichesPubliees = 0;
  stats.doublonsDetectes = false;
  stats.poolFinal = null;
  stats.bsd = { actif: false, evenementsRecuperes: 0, correspondances: 0, repliTente: 0, repliReussi: 0, erreur: null };
  stats.relaisBSD = null;
  stats.erreurs = [];
  // 05/12 : journal de la fiche du jour vidé à chaque passage (jamais une valeur d'un passage précédent).
  stats.ficheDuJour = null; stats.gardesFicheDuJour = null; stats.varieteFicheDuJour = null; stats.palier12 = null;
  stats.ciblesDuJour = null;     // 14/11 : cotes visees + style du jour (classique / varie)
  stats.stylesPaliers = [];      // 14/11 : style reellement retenu par palier (avec secours)
  // 30/09 : ces drapeaux vivent au niveau du module. Sur un conteneur Netlify
  // « chaud » réutilisé d'une invocation à l'autre, un drapeau resté vrai
  // bloquait TOUS les appels API-Sports des passages suivants sans le dire
  // (même piège que celui décrit plus haut pour stats).
  quotaInterneEpuise = false;
  fixturesEnEchec = false;
  compteur429Consecutifs = 0;
  verrouCle = null;
  verrouDetenteur = null;
}
function rejeter(raison) {
  stats.matchsRejetes++;
  stats.raisonsRejet[raison] = (stats.raisonsRejet[raison] || 0) + 1;
}
// CORRIGÉ (session diagnostic, 03/09, demande explicite de James : "verifie
// en base pourquoi aucune fiche n'a ete creee automatiquement") — meme
// correctif exact que bot-generate-tickets-basket-background.js : le
// console.log seul est invisible sans acces aux logs Netlify. Persiste
// desormais le resume de CHAQUE passage dans bot_run_log (bot='foot'),
// jamais bloquant, jamais utilise pour influencer la construction de la
// fiche -- uniquement de la journalisation, apres coup.
async function logFinal() {
  console.log('[BOT]', JSON.stringify(stats, null, 2));
  try {
    // Identifie le site Netlify qui a execute ce passage : les alertes ne regardent que le site de
    // production (les autres sites/equipes qui executent les memes taches sont ignores).
    stats.site = String(process.env.SITE_NAME || String(process.env.URL || process.env.DEPLOY_URL || '').replace(/^https?:\/\//, '') || 'inconnu').slice(0, 80);
    await sbInsert('bot_run_log', [{ bot: 'foot', stats }]);
  } catch (e) {
    console.log('[BOT] échec écriture bot_run_log:', e.message);
  }
  await libererVerrouGeneration(); // 30/09 : libère le verrou anti-chevauchement (no-op si non détenu)
}

// VERROU ANTI-CHEVAUCHEMENT (30/09, audit) : un passage peut durer ~9-10 min
// (85 appels espacés de 6,5s) alors que le cron repart toutes les 15 min — et
// une fiche n'est publiée qu'à la FIN. Deux passages pouvaient donc tourner en
// même temps sur la même date, chacun appelant l'API à son rythme : le débit
// doublait (429) et les appels étaient dupliqués. Le verrou (RPC atomique
// try_acquire_bot_lock, une ligne par date) garantit un seul passage à la fois,
// y compris entre deux sites Netlify qui partageraient ce même Supabase. Si le
// verrou est injoignable (RPC absente, panne), on continue COMME AVANT.
let verrouCle = null;
let verrouDetenteur = null;
async function acquerirVerrouGeneration(dateCible) {
  const cle = `gen-foot:${dateCible}`;
  const detenteur = garde.nouveauDetenteur('foot');
  const r = await garde.acquerirVerrou(sbRpc, cle, detenteur, garde.TTL_VERROU_SECONDES);
  if (!r.acquis) return false;
  if (r.indisponible) {
    stats.erreurs.push(`verrou_indisponible: ${r.raison} — passage poursuivi sans verrou.`);
    return true;
  }
  verrouCle = cle;
  verrouDetenteur = detenteur;
  return true;
}
async function libererVerrouGeneration() {
  if (!verrouCle) return;
  const cle = verrouCle, detenteur = verrouDetenteur;
  verrouCle = null; verrouDetenteur = null;
  await garde.libererVerrou(sbRpc, cle, detenteur);
}

// ============================================================================
// 4. APPELS API-SPORTS (foot)
// ============================================================================

async function apiSportsGetRaw(host, path, params) {
  // Suivi de quota (29/08) : vérifié AVANT l'appel réel. Si le quota
  // interne est épuisé, on ne tente même pas l'appel — évite de cogner le
  // vrai mur API-Sports (429/erreur silencieuse) pour rien.
  const ok = await verifierEtIncrementerQuota(`${host}${path}`);
  if (!ok) {
    return { response: [], errors: { quota: 'Quota interne épuisé, appel évité.' } };
  }
  const url = new URL(`https://${host}${path}`);
  Object.entries(params || {}).forEach(([k, v]) => url.searchParams.set(k, v));
  const resp = await fetch(url.toString(), {
    headers: { 'x-apisports-key': API_SPORTS_KEY }
  });
  await enregistrerQuotaReel(resp);
  if (!resp.ok) {
    throw new Error(`API-Sports ${host}${path} → HTTP ${resp.status}`);
  }
  const data = await resp.json();
  const messagesErreur = data.errors && (Array.isArray(data.errors) ? data.errors : Object.values(data.errors));
  if (messagesErreur && messagesErreur.length) {
    // CORRIGÉ (29/08) : l'API-Sports répond souvent HTTP 200 même en cas de
    // quota journalier dépassé — seul data.errors le révèle (ex. "You have
    // reached the maximum number of requests..."), avec response=[]
    // silencieux (c'est exactement ce qui a produit "0 match trouvé" le
    // 29/08 sur une date où on savait qu'il y avait de vrais matchs).
    // Avant ce correctif, seulement loggé en console.warn — perdu vu la
    // panne des logs Netlify ("Function logs are currently unavailable").
    // Maintenant aussi remonté dans stats.erreurs, donc visible dans tous
    // les diagnostics ET dans le corps de réponse final du bot.
    stats.erreurs.push(`API-Sports ${host}${path}${/request limit|reached the.*limit/i.test(messagesErreur.join(' ')) ? ' [QUOTA JOURNALIER DÉPASSÉ]' : ''}: ${messagesErreur.join(' | ')}`);
    // COUPURE (30/09) : quota journalier atteint ou compte suspendu → inutile
    // d'envoyer d'autres requêtes pendant ce passage (chacune échouerait de
    // la même façon et ne ferait qu'ajouter du bruit côté API-Sports).
    const genre = garde.classerErreurApi(messagesErreur);
    if ((genre === 'quota' || genre === 'suspendu') && !quotaInterneEpuise) {
      quotaInterneEpuise = true;
      stats.erreurs.push(`[COUPURE API] ${genre === 'suspendu' ? 'compte/clé refusé par API-Sports' : 'quota journalier atteint'} — arrêt des appels API-Sports pour ce passage.`);
    }
  }
  return data;
}

async function apiSportsGet(host, path, params) {
  const data = await apiSportsGetRaw(host, path, params);
  return data.response || [];
}

// CACHE DE DONNÉES (session diagnostic, 04/09, demande explicite de James :
// "évite qu'une nouvelle tentative retélécharge tout, ça gaspille le
// quota") — ne change RIEN à la logique de sélection ni de construction
// des fiches, uniquement à la façon dont les données brutes API-Sports
// sont récupérées. Une tentative dans les 6h suivant un appel réussi
// réutilise la même réponse au lieu de rappeler l'API — cible précisément
// le cas d'usage réel (plusieurs passages toutes les 15 min dans la même
// soirée, fenêtre normale + urgence comprises). Jamais bloquant : un échec
// de lecture/écriture cache retombe simplement sur un appel réel, comme
// avant ce correctif.
const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6h — couvre toute la fenêtre du soir (normale + urgence) sans jamais réutiliser les données de la veille
async function lireCache(cle) {
  try {
    const rows = await sbSelect('api_fixtures_cache', `select=payload,fetched_at&provider=eq.api-sports-football&cle=eq.${encodeURIComponent(cle)}&limit=1`);
    if (rows && rows.length) {
      const age = Date.now() - new Date(rows[0].fetched_at).getTime();
      // 30/09 : un marqueur « match sans cote » a une durée de vie plus courte
      // (2h) qu'une vraie réponse (6h) — une cote peut apparaître plus tard.
      if (garde.estMarqueurSansCote(rows[0].payload)) {
        if (garde.marqueurSansCoteEncoreValable(age)) return rows[0].payload;
      } else if (age >= 0 && age < CACHE_TTL_MS) return rows[0].payload;
    }
  } catch (e) { /* jamais bloquant — repli sur l'appel réel */ }
  return null;
}
async function ecrireCache(cle, payload) {
  try { await sbRpc('cache_api_fixtures_upsert', { p_provider: 'api-sports-football', p_cle: cle, p_payload: payload }); }
  catch (e) { /* jamais bloquant — la prochaine tentative retentera l'écriture */ }
}

// STRATÉGIE DÉFINITIVEMENT FIXÉE (24/08, 5ᵉ et dernière révision) :
// la requête par championnat (date + league) sur /odds est une IMPASSE sur
// le plan gratuit (season obligatoire, rejetée pour la saison en cours).
// La pagination générique par date sur /odds est limitée à 3 pages/10 et
// ne garantit pas de voir les grands championnats.
// SOLUTION : /fixtures?date=...&timezone=... n'a AUCUNE de ces
// restrictions et renvoie TOUS les matchs du jour en un seul appel — on
// filtre localement par championnat autorisé, fenêtre horaire et statut,
// PUIS on demande la cote UNIQUEMENT pour ces matchs-là via
// /odds?fixture=<id> (pas de "league", donc pas de "season" requis).
// Garantit qu'un grand championnat apparaît dès qu'il joue ce jour-là.
async function recupererFixturesJour(dateCible) {
  const cle = `fixtures:${dateCible}`;
  const enCache = await lireCache(cle);
  if (enCache) return enCache;
  try {
    const data = await apiSportsGetRaw(FOOT_HOST, '/fixtures', { date: dateCible, timezone: TZ_HAITI });
    const reponse = data.response || [];
    if (reponse.length) await ecrireCache(cle, reponse); // jamais mis en cache un resultat vide -- une prochaine tentative doit pouvoir reessayer un vrai appel
    // Relais BSD : réponse vide ACCOMPAGNÉE d'une erreur API (quota, suspension...) = échec.
    if (!reponse.length && garde.messagesErreur(data.errors).length) fixturesEnEchec = true;
    return reponse;
  } catch (e) {
    stats.erreurs.push('foot/fixtures(jour): ' + e.message);
    fixturesEnEchec = true;
    return [];
  }
}

// Pause simple, en millisecondes — utilisée pour respecter la limite de
// requêtes/minute du plan API-Sports gratuit (28/08 v5, voir plus bas).
function attendre(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Échecs de DÉBIT (429 / « too many requests ») consécutifs de ce passage.
// Remis à zéro par resetStats() ET après chaque vrai succès.
let compteur429Consecutifs = 0;
async function gererEchecDebit(contexte) {
  compteur429Consecutifs++;
  if (compteur429Consecutifs >= garde.MAX_429_CONSECUTIFS) {
    if (!quotaInterneEpuise) {
      quotaInterneEpuise = true;
      stats.erreurs.push(`[COUPURE 429] ${compteur429Consecutifs} refus de débit consécutifs (${contexte}) — arrêt des appels API-Sports pour ce passage.`);
    }
    return;
  }
  stats.erreurs.push(`[PAUSE 429] ${contexte} — pause de ${Math.round(garde.PAUSE_APRES_429_MS / 1000)}s avant de continuer.`);
  await attendre(garde.PAUSE_APRES_429_MS);
}

async function recupererCoteParFixture(fixtureId, essai) {
  essai = essai || 1;
  // Cache (voir lireCache/ecrireCache plus haut) — uniquement vérifié au
  // 1er essai, jamais lors d'un réessai après 429 (le cache était déjà
  // vide/périmé au 1er essai, le revérifier ne changerait rien).
  if (essai === 1) {
    const enCache = await lireCache(`odds:${fixtureId}`);
    // 30/09 : marqueur « match sans cote » encore valable (2h) → pas d'appel,
    // pas de quota consommé ; le repli BSD de l'appelant s'applique comme
    // avant (résultat null = « aucune cote Bet365 »).
    if (garde.estMarqueurSansCote(enCache)) return null;
    if (enCache) return enCache;
  }
  // Suivi de quota (29/08) : vérifié avant CHAQUE appel /odds — c'est ici
  // que se joue l'essentiel de la consommation (jusqu'à 60/passage). Ne
  // décompte jamais deux fois un même essai (le réessai après 429 plus bas
  // n'incrémente pas une seconde fois, il réutilise la même tentative).
  if (essai === 1) {
    const ok = await verifierEtIncrementerQuota(`foot/odds(fixture=${fixtureId})`);
    if (!ok) return null;
  }
  try {
    const url = new URL(`https://${FOOT_HOST}/odds`);
    url.searchParams.set('fixture', fixtureId);
    url.searchParams.set('bookmaker', BOOKMAKER_ID);
    const resp = await fetch(url.toString(), { headers: { 'x-apisports-key': API_SPORTS_KEY } });
    await enregistrerQuotaReel(resp);
    // Filet de sécurité (28/08 v5) : même avec le rythme normal
    // (attendre() dans la boucle appelante), un 429 isolé peut survenir
    // (horloge légèrement décalée, autre invocation concurrente...). Un
    // seul réessai après une pause plus longue, jamais plus — pour ne pas
    // transformer un vrai problème persistant en boucle interminable.
    if (resp.status === 429 && essai < 2) {
      stats.erreurs.push(`foot/odds(fixture=${fixtureId}): HTTP 429, nouvelle tentative dans 15s`);
      await attendre(15000);
      return recupererCoteParFixture(fixtureId, essai + 1);
    }
    if (!resp.ok) {
      stats.erreurs.push(`foot/odds(fixture=${fixtureId}): HTTP ${resp.status}`);
      // COUPURE SUR 429 (30/09) : le réessai de 15s a échoué aussi. Une pause
      // plus longue (la fenêtre « par minute » se vide) puis on continue ; au
      // 2e échec consécutif on ARRÊTE tous les appels de ce passage — inutile
      // de marteler l'API, le repli BSD prend le relais pour le reste.
      if (resp.status === 429) await gererEchecDebit(`foot/odds(fixture=${fixtureId})`);
      return null;
    }
    const data = await resp.json();
    const messagesErreur = data.errors && (Array.isArray(data.errors) ? data.errors : Object.values(data.errors));
    if (messagesErreur && messagesErreur.length) {
      // CORRIGÉ (29/08) : même piège que /fixtures (voir apiSportsGetRaw) —
      // HTTP 200 mais quota dépassé, response vide, seul data.errors le
      // révèle. Absorbé silencieusement avant ce correctif.
      stats.erreurs.push(`foot/odds(fixture=${fixtureId})${/request limit|reached the.*limit/i.test(messagesErreur.join(' ')) ? ' [QUOTA JOURNALIER DÉPASSÉ]' : ''}: ${messagesErreur.join(' | ')}`);
      const genre = garde.classerErreurApi(messagesErreur);
      if (genre === 'quota' || genre === 'suspendu') {
        if (!quotaInterneEpuise) {
          quotaInterneEpuise = true;
          stats.erreurs.push(`[COUPURE API] ${genre === 'suspendu' ? 'compte/clé refusé par API-Sports' : 'quota journalier atteint'} — arrêt des appels API-Sports pour ce passage.`);
        }
      } else if (genre === 'debit') {
        await gererEchecDebit(`foot/odds(fixture=${fixtureId})`);
      }
      // Quota / suspension / débit : réponse inutilisable, jamais mise en cache
      // ni lue comme « sans cote ». Une AUTRE erreur (non classée) garde
      // exactement le comportement d'avant : on utilise ce que la réponse
      // contient (voir plus bas), simplement sans jamais poser de marqueur.
      if (genre) return null;
    } else {
      compteur429Consecutifs = 0; // un vrai succès remet le compteur à zéro
    }
    const resultat = (data.response && data.response[0]) || null;
    if (resultat) await ecrireCache(`odds:${fixtureId}`, resultat); // jamais mis en cache un resultat vide -- une prochaine tentative doit pouvoir reessayer un vrai appel
    // 30/09 : réponse VALIDE (sans aucune erreur) mais vide = ce match n'a pas de
    // cote Bet365. On le note 2h pour que les passages de secours du même soir
    // ne repaient pas un appel par match sans cote (jusqu'à ~5 passages × 85 appels).
    else if (!(messagesErreur && messagesErreur.length)) await ecrireCache(`odds:${fixtureId}`, garde.MARQUEUR_SANS_COTE);
    return resultat;
  } catch (e) {
    stats.erreurs.push(`foot/odds(fixture=${fixtureId}): ${e.message}`);
    return null;
  }
}

// Filtrage local des fixtures du jour : championnat autorisé, fenêtre
// horaire Haïti, statut programmé, puis priorisation + plafond de quota.
// FACTORISÉ (28/08 v3) depuis le handler principal, pour être réutilisé
// tel quel par le nouveau diagnostic diag=poolpreview (voir plus bas) —
// jamais deux copies qui pourraient diverger silencieusement.
function filtrerCandidatsJour(fixturesJour, dateCible) {
  const noms = {};
  let candidats = [];
  fixturesJour.forEach(f => {
    const league = f.league;
    const fixture = f.fixture;
    if (!league || !fixture) return;
    if (!competitionAutorisee(league)) {
      const clef = `${league.id} — ${league.name} (${league.country || '?'})`;
      stats.championnatsVus[clef] = (stats.championnatsVus[clef] || 0) + 1;
      return;
    }
    const h = heureHaitiDuMatch(fixture.date);
    if (!h || h.iso !== dateCible) return;
    const minutesJour = h.heureNum * 60 + h.minuteNum;
    if (minutesJour < FOOT_MIN_HOUR * 60 || minutesJour > FOOT_MAX_MINUTES) return;
    if (!['NS', 'TBD'].includes(fixture.status.short)) return;

    noms[fixture.id] = {
      // AJOUTE (17/09, correction du bug "Match undefined") : ce champ
      // manquait alors que tous les autres identifiants du match etaient
      // deja presents. extraireMarchesBSD lit infosFixture.fixtureId pour
      // construire chaque candidat BSD (voir son `base` plus bas) — sans
      // cette ligne, TOUTE selection issue du repli BSD recevait
      // fixtureId=undefined, qui se propageait jusqu'a l'affichage final
      // ("Match undefined" constate par James en capture d'ecran) et
      // jusqu'au regroupement par match (candidatsParMatch groupe par
      // fixtureId+marche : plusieurs matchs BSD auraient pu fusionner sous
      // la meme cle "undefined|mk_btts", corrompant la selection au-dela
      // du seul probleme d'affichage).
      fixtureId: fixture.id,
      label: `${f.teams.home.name} — ${f.teams.away.name}`,
      statut: fixture.status.short,
      kickoffUtc: fixture.date,
      equipeDomicileId: f.teams.home.id,
      equipeExterieurId: f.teams.away.id,
      // Ajouté (session suivante, repli BSD) : /fixtures a déjà league.id/
      // name/country, mais candidats[]/noms[] les jetaient jusqu'ici (plus
      // besoin une fois filtré). Le repli BSD n'a AUCUN autre moyen de
      // connaître le vrai championnat (BSD n'a pas d'ID commun avec
      // API-Sports) — sans ce champ, une sélection BSD n'aurait aucun
      // championnat réel à afficher, jamais acceptable (règle : jamais
      // inventer une donnée).
      league: { id: league.id, name: league.name, country: league.country || null }
    };
    candidats.push({
      fixtureId: fixture.id,
      prioritaire: TOP_LEAGUES_FOOT.includes(league.id),
      rang: rangCompetition(league.id)
    });
  });

  // Garde-fou quota : priorité aux grands championnats si trop de matchs
  // candidats un même jour (1 appel /odds par match candidat).
  // CHANGÉ (31/08 v3, demande explicite de James : "le bot peut utiliser
  // au maximum le quota pour donner de meilleures cotes selon le nombre de
  // matchs, et essayer toujours de répondre aux exigences des fiches pour
  // les plans") — 60 → 85 : avec QUOTA_MAX_JOUR=97 et ~1 appel /fixtures
  // en amont, 85 appels /odds laisse encore une marge réelle sans jamais
  // risquer de cogner le vrai mur à 100. Un jour riche en matchs alimente
  // donc un pool nettement plus large, avec plus de choix pour satisfaire
  // les cibles de chaque plan (et la diversification inter-fiches du même
  // jour, voir marchesUtiliseesJour) — jamais au détriment du rythme entre
  // appels (toujours 6.5s, la vraie contrainte étant le débit ~10/min de
  // l'API, pas le temps total disponible : 85 appels à 6.5s tiennent
  // largement dans le budget de 15 min d'une fonction Background).
  const PLAFOND_APPELS_COTES = 85;
  candidats.sort((a, b) => a.rang - b.rang);
  if (candidats.length > PLAFOND_APPELS_COTES) candidats = candidats.slice(0, PLAFOND_APPELS_COTES);
  return { noms, candidats };
}

// DIAGNOSTIC (25/08) : retrouve les vrais id/nom/pays d'un championnat via
// /leagues?search=... — utilisé uniquement en mode test (?diag=leagues) pour
// confirmer un ID avant de l'ajouter à TOP_LEAGUES_FOOT/SECONDARY_LEAGUES_FOOT,
// jamais deviné à la main (leçon du 23-24/08 : un ID faux échoue en silence).
async function recupererLigues(recherche) {
  const url = `https://${FOOT_HOST}/leagues?search=${encodeURIComponent(recherche)}`;
  const resp = await fetch(url, { headers: { 'x-apisports-key': API_SPORTS_KEY } });
  if (!resp.ok) return { erreur: `HTTP ${resp.status}` };
  const data = await resp.json();
  const messagesErreur = data.errors && (Array.isArray(data.errors) ? data.errors : Object.values(data.errors));
  if (messagesErreur && messagesErreur.length) {
    return { erreurApi: messagesErreur, resultats: (data.response || []).map(item => ({
      id: item.league.id, nom: item.league.name, type: item.league.type,
      pays: item.country && item.country.name,
      saisonActuelle: (item.seasons || []).find(s => s.current) ? item.seasons.find(s => s.current).year : null
    })) };
  }
  return (data.response || []).map(item => ({
    id: item.league.id,
    nom: item.league.name,
    type: item.league.type,
    pays: item.country && item.country.name,
    saisonActuelle: (item.seasons || []).find(s => s.current)
      ? item.seasons.find(s => s.current).year : null
  }));
}

// DIAGNOSTIC (25/08) : retrouve les vrais id/nom/pays d'une équipe via
// /teams?search=... — utilisé en mode test (?diag=teams) pour confirmer les
// IDs des "grands clubs" avant de les ajouter à GRANDS_CLUBS_BUTEUR.
async function recupererEquipes(recherche) {
  const url = `https://${FOOT_HOST}/teams?search=${encodeURIComponent(recherche)}`;
  const resp = await fetch(url, { headers: { 'x-apisports-key': API_SPORTS_KEY } });
  if (!resp.ok) return { erreur: `HTTP ${resp.status}` };
  const data = await resp.json();
  const messagesErreur = data.errors && (Array.isArray(data.errors) ? data.errors : Object.values(data.errors));
  if (messagesErreur && messagesErreur.length) {
    return { erreurApi: messagesErreur, resultats: (data.response || []).map(item => ({
      id: item.team.id, nom: item.team.name, pays: item.team.country
    })) };
  }
  return (data.response || []).map(item => ({
    id: item.team.id,
    nom: item.team.name,
    pays: item.team.country
  }));
}

// ============================================================================
// 4bis. BSD (Bzzoiro Sports Data) — 2e SOURCE, VÉRIFICATION 1X2 UNIQUEMENT
// ============================================================================
// Voir commentaire de config plus haut pour le rôle exact. Trois fonctions :
// récupération (1 seul appel/jour, même philosophie que fixturesJour),
// appariement par nom d'équipe (aucun identifiant commun entre les deux
// fournisseurs), puis annotation du pool déjà construit.

async function recupererEvenementsBSD(dateCible) {
  if (!BSD_API_KEY) return []; // pas de clé configurée → source simplement absente, jamais bloquant
  try {
    const url = `https://${BSD_HOST}/api/events/?date=${dateCible}`;
    const resp = await fetch(url, { headers: { Authorization: `Token ${BSD_API_KEY}` } });
    if (!resp.ok) {
      stats.bsd.erreur = `HTTP ${resp.status}`;
      return [];
    }
    const data = await resp.json();
    return (data.results || data || []);
  } catch (e) {
    stats.bsd.erreur = e.message;
    return [];
  }
}

// Normalisation minimale pour comparer un nom d'équipe API-Football à un nom
// BSD : accents retirés, ponctuation retirée, suffixes génériques (FC/CF/SC/
// AFC) retirés — jamais de suffixe porteur d'identité (United, Real, Club...)
// pour ne pas créer de faux positifs entre deux clubs différents.
function normaliserNomEquipe(nom) {
  return String(nom || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter(mot => mot && !['fc', 'cf', 'sc', 'afc'].includes(mot))
    .join(' ')
    .trim();
}

// Apparie un match API-Football (via son label "Domicile — Exterieur") à un
// évènement BSD. Comparaison sur les DEUX noms d'équipe, jamais un seul —
// réduit fortement le risque de faux appariement un jour à beaucoup de matchs.
function trouverEvenementBSD(labelMatch, evenementsBSD) {
  const [dom, ext] = String(labelMatch || '').split(' — ');
  if (!dom || !ext) return null;
  const domN = normaliserNomEquipe(dom), extN = normaliserNomEquipe(ext);
  if (!domN || !extN) return null;
  return evenementsBSD.find(e => {
    const eDom = normaliserNomEquipe(e.home_team), eExt = normaliserNomEquipe(e.away_team);
    if (!eDom || !eExt) return false;
    const domOk = eDom === domN || eDom.includes(domN) || domN.includes(eDom);
    const extOk = eExt === extN || eExt.includes(extN) || extN.includes(eExt);
    return domOk && extOk;
  }) || null;
}

// Annote EN PLACE les entrées mk_1x2 du pool déjà construit avec la
// probabilité implicite BSD du même côté (Home ou Away). Ne touche à AUCUNE
// cote publiée, uniquement à un champ interne (bsdProbImplicite) lu ensuite
// par le calcul de confiance dans construireFiche. Silencieux et jamais
// bloquant si BSD est indisponible, vide, ou ne connaît pas le match.
function annoterPoolAvecBSD(poolFoot, noms, evenementsBSD) {
  if (!evenementsBSD.length) return;
  for (const bet of poolFoot) {
    if (bet.market !== 'mk_1x2') continue;
    const info = noms[bet.fixtureId];
    if (!info) continue;
    const evt = trouverEvenementBSD(info.label, evenementsBSD);
    if (!evt) continue;
    const cote = bet.pick.endsWith('Home') ? evt.odds_home : bet.pick.endsWith('Away') ? evt.odds_away : null;
    if (!cote || !isFinite(cote) || cote <= 1) continue;
    bet.bsdProbImplicite = 1 / cote;
    stats.bsd.correspondances++;
  }
}

// ============================================================================
// REPLI BSD (session suivante) — repli PARTIEL déclenché UNIQUEMENT quand
// Bet365/API-Sports n'a renvoyé AUCUNE cote pour un match candidat
// (recupererCoteParFixture → null). Ne couvre QUE ce que BSD expose
// réellement (confirmé par diag=bsd-markets, 29/08) : 1X2 (Home/Away),
// total de buts du match (Over 1.5 et Over 2.5 seulement — BSD n'a pas
// d'équivalent "Under 4.5"), BTTS. JAMAIS double chance, total par équipe,
// buteur, score exact — ces marchés restent simplement absents pour ce
// match si Bet365 est vide, jamais inventés ni déduits d'un autre marché
// BSD. Mêmes seuils de cote et mêmes tiers que extraireMarchesFoot (id
// 1/5/8), pour que la qualité d'une sélection ne dépende jamais de sa
// source. `infosFixture` doit venir de noms[fixtureId] (contient déjà
// league.id/name/country depuis /fixtures — BSD n'a aucun ID commun avec
// API-Sports, jamais de championnat deviné).
// ============================================================================
function extraireMarchesBSD(evenementBSD, dateCible, infosFixture, prioritaire, optionsCollecte) {
  if (!infosFixture || !infosFixture.league) return [];
  const h = heureHaitiDuMatch(infosFixture.kickoffUtc);
  if (!h || h.iso !== dateCible) return [];
  const minutesJour = h.heureNum * 60 + h.minuteNum;
  if (minutesJour < FOOT_MIN_HOUR * 60 || minutesJour > FOOT_MAX_MINUTES) return [];

  const league = infosFixture.league;
  const trouvees = [];
  const base = {
    fixtureId: infosFixture.fixtureId, league: league.name, leagueCountry: league.country || null,
    equipeDomicileId: infosFixture.equipeDomicileId, equipeExterieurId: infosFixture.equipeExterieurId,
    kickoffUtc: infosFixture.kickoffUtc, matchTimeHaiti: h.heure, prioritaire: !!prioritaire,
    viaBSD: true
  };

  // Victoire directe (PREMIUM) — mêmes bornes que extraireMarchesFoot (id 1).
  const cHome = parseFloat(evenementBSD.odds_home), cAway = parseFloat(evenementBSD.odds_away);
  if (isFinite(cHome) && cHome >= 1.95 && cHome <= 2.50) {
    trouvees.push(Object.assign({}, base, { market: 'mk_1x2', pick: 'Victoire : Home', odd: cHome, tier: 'PREMIUM' }));
  }
  if (isFinite(cAway) && cAway >= 1.95 && cAway <= 2.50) {
    trouvees.push(Object.assign({}, base, { market: 'mk_1x2', pick: 'Victoire : Away', odd: cAway, tier: 'PREMIUM' }));
  }

  // Total buts — SAFE (Over 1.5) et PREMIUM (Over 2.5), mêmes bornes que
  // extraireMarchesFoot (id 5). Pas d'équivalent BSD pour "Under 4.5".
  const cOver15 = parseFloat(evenementBSD.odds_over_15);
  if (isFinite(cOver15) && cOver15 >= 1.20 && cOver15 <= PLAFOND_PLUS15_MATCH) {
    trouvees.push(Object.assign({}, base, { market: 'mk_total_buts', pick: traduireButs('Over 1.5'), odd: cOver15, tier: 'SAFE' }));
  }
  const cOver25 = parseFloat(evenementBSD.odds_over_25);
  if (isFinite(cOver25) && cOver25 >= 1.95 && cOver25 <= 2.40) {
    trouvees.push(Object.assign({}, base, { market: 'mk_total_buts', pick: 'Plus de 2.5 buts', odd: cOver25, tier: 'PREMIUM' }));
  }
  // 05/12 : « Plus de 2.5 » plus fiable (1,30-1,94), seulement à la demande du bot automatique (voir PLUS25_FIABLE_MIN).
  if (optionsCollecte && optionsCollecte.plus25Fiable && isFinite(cOver25) && cOver25 >= PLUS25_FIABLE_MIN && cOver25 < 1.95) {
    trouvees.push(Object.assign({}, base, { market: 'mk_total_buts', pick: 'Plus de 2.5 buts', odd: cOver25, tier: 'PREMIUM', plus25Fiable: true }));
  }

  // BTTS — mêmes bornes que extraireMarchesFoot (id 8).
  const cBttsOui = parseFloat(evenementBSD.odds_btts_yes);
  if (isFinite(cBttsOui) && cBttsOui >= 1.20 && cBttsOui <= 2.20) {
    trouvees.push(Object.assign({}, base, {
      market: 'mk_btts', pick: 'Les deux équipes marquent : Oui', odd: cBttsOui,
      tier: cBttsOui <= 1.70 ? 'SAFE' : 'PREMIUM'
    }));
  }

  return trouvees;
}

// ============================================================================
// FIABILITÉ RÉELLE PAR CHAMPIONNAT+MARCHÉ (28/08, demande explicite de
// James : "l'algorithme doit privilégier les résultats réels pour
// augmenter chaque jour les gains, pas choisir les cotes au hasard").
// Lit la vue SQL market_reliability (voir migration du 28/08) — un taux de
// réussite calculé UNIQUEMENT à partir de vrais résultats déjà réglés par
// bot-settle-results.js, jamais une statistique inventée ou estimée. Sous
// SEUIL_MIN_FIABILITE légs réglés, un championnat+marché est ignoré (pas
// assez d'historique pour en tirer une vraie conclusion) — le score retombe
// alors sur la seule probabilité implicite du marché (1/cote), jamais une
// valeur bricolée pour compenser.
// ============================================================================
const SEUIL_MIN_FIABILITE = 8;

async function recupererFiabiliteMarches() {
  const carte = new Map(); // clé "league|market" -> { taux, echantillon, gagnes }
  // 06/11 (lissage) : les couples AVEC MOINS de SEUIL_MIN_FIABILITE résultats sont gardés à part
  // (carte.faibles) et servent UNIQUEMENT au score lissé (voir annoterPoolAvecFiabilite). La
  // carte principale, sa taille et toutes les règles qui en dépendent (A-E, repli historique,
  // real_sample_size, value_score) restent STRICTEMENT identiques.
  const faibles = new Map();
  carte.faibles = faibles;
  try {
    const lignes = await sbSelect('market_reliability', 'select=league,market,echantillon,gagnes,taux_reussite');
    lignes.forEach(l => {
      const n = Number(l.echantillon) || 0;
      const g = l.gagnes != null ? Number(l.gagnes) : null;
      if (n >= SEUIL_MIN_FIABILITE && l.taux_reussite != null) {
        carte.set(`${l.league}|${l.market}`, { taux: Number(l.taux_reussite), echantillon: n, gagnes: g });
      } else if (n > 0 && g != null && g >= 0 && g <= n) {
        faibles.set(`${l.league}|${l.market}`, { echantillon: n, gagnes: g });
      }
    });
  } catch (e) {
    // Non bloquant : sans cette donnée, tout retombe sur la probabilité de
    // marché seule (comportement précédent) — jamais une raison de bloquer
    // la génération.
  }
  return carte;
}

// 03/12 (James) — FICHE DU JOUR : nombre de matchs raisonnable pour une cote de 2 à 15.
// Bornes des anciens paliers (2 a 6 ; 2 a 4 pour une cote de 4 ou moins) et cote moyenne par match
// entre 1,30 et 1,90. Ex. : 3 -> 2-4 ; 6 -> 3-6 ; 10 -> 4-6 ; 14 -> 5-6.
function bornesMatchsFicheDuJour(cote) {
  const c = Math.max(1.01, Number(cote) || 2);
  const plafond = c <= 4 ? 4 : 6;
  const nMin = Math.min(plafond, Math.max(2, Math.ceil(Math.log(c) / Math.log(1.90) - 1e-9)));
  const nMax = Math.max(nMin, Math.min(plafond, Math.floor(Math.log(c) / Math.log(1.30) + 1e-9)));
  return [nMin, nMax];
}

// 04/12 (James) — GARDE-FOUS DE LA FICHE DU JOUR (jamais une interdiction). Type de pronostic x tranche
// de cote ; facteur = réussite réelle / annoncée sur les 90 derniers jours (foot, sans score exact), lissé
// vers 1 (K 20) et borné 0,80-1,10 : un type qui perd plus que sa cote pèse moins, et inversement.
// Recalculé à chaque passage : si un type se met à passer, il revient tout seul.
const K_GARDE_FDJ = 20, FACTEUR_GARDE_MIN = 0.80, FACTEUR_GARDE_MAX = 1.10, MALUS_MEME_TYPE_FDJ = 0.90;
// 17/12 (James : « apprentissage à modifier ») — BLOCAGE APPRIS (paliers 1 et 2) : un type x tranche de cote qui a au
// moins MIN_BLOCAGE_FDJ résultats sur 90 jours ET gagne au moins ECART_BLOCAGE_FDJ (8 points) de moins que ce que
// promettent ses cotes n'est plus proposé. Recalculé à chaque passage : il revient tout seul s'il se reprend.
// Filet : si le blocage laisse moins de MIN_MATCHS_APRES_BLOCAGE matchs, il n'est pas appliqué ce jour-là.
const MIN_BLOCAGE_FDJ = 30, ECART_BLOCAGE_FDJ = 0.08, MIN_MATCHS_APRES_BLOCAGE = 8;
// 05/12 (James : « les matchs de CLUB après 20h, en dernier lieu : pas en priorité, rarement choisis ») —
// jamais une interdiction : à la construction, ils passent APRÈS tous les autres (même un grand championnat),
// et la fiche du jour préfère la version qui en a le moins. Sélections nationales jamais concernées.
// (Nos résultats réels 20h-22h : 74,5 % gagnés pour 75 % prévus, 51 pronostics — choix pratique de James.)
const HEURE_CLUB_TARDIF = 20;
const RE_COMPETITION_NATIONALE = /(world cup|nations league|qualification|qualifiers|friendlies|euro championship|copa am[eé]rica|africa cup of nations|asian cup|gold cup|olympic)/i;
function estMatchClubTardif(b) {
  const h = parseInt(String((b && b.matchTimeHaiti) || '').split(':')[0], 10);
  if (!(h >= HEURE_CLUB_TARDIF)) return false;
  const ligue = String((b && b.league) || '');
  return /club/i.test(ligue) || !RE_COMPETITION_NATIONALE.test(ligue);
}
// 05/12 (James) — palier 1/2 réuni : nombre de matchs raisonnable pour la cote. Cote 2 : 2 ou 3 matchs (jamais 4) ;
// 3 à 6 : 3 ou 4 (jamais 5/6) ; 6 à 9 : 4 ou 5 (jamais 7) ; 9 à 12 : 5 ou 6 ; 12 à 15 : 5 à 7.
function bornesMatchsPalier12(c) {
  if (c < 2.6) return [2, 3];
  if (c < 4) return [3, 4];
  if (c < 6) return [3, 5];
  // 05/12 (choix A, James : « toujours 15 comme max, augmente le nombre de matchs à 8 ») : fourchettes plus larges pour
  // les cotes hautes, jamais un nombre fixe — le nombre retenu dépend de la chance estimée de chaque version.
  if (c < 9) return [4, 6];
  if (c < 12) return [5, 7];
  return [6, 8];
}
// 05/12 (choix A) — paris « hauts par nature » (victoire, BTTS, Plus 2.5 et plus, Moins 2.5 et moins) : leur nombre
// maximum par fiche du palier 1/2 réuni est tiré chaque jour (1, 2 ou 3), jamais un format fixe ; le bot peut en
// prendre moins (ou aucun) selon la fiabilité.
function estHautParNature(x) {
  if (!x) return false;
  if (x.market === 'mk_1x2' || x.market === 'mk_btts') return true;
  if (x.market !== 'mk_total_buts') return false;
  const m = /^(Plus|Moins) de ([\d.]+)/i.exec(String(x.pick || ''));
  return !!m && (/^Plus/i.test(m[1]) ? Number(m[2]) >= 2.5 : Number(m[2]) <= 2.5);
}
// 05/12 — « Plus de 2.5 » fiable : cote la plus basse collectée en plus (jusqu'à 1,94 ; de 1,95 à 2,40 inchangé).
const PLUS25_FIABLE_MIN = 1.30;
// 14/12 (#9 « REGLE -4,5 », James : « 1.45 plutôt ») : cote max d'un « Moins de 3.5 / 4.5 buts » sur le match ENTIER.
const PLAFOND_MOINS_MATCH = 1.45;
// 14/12 (#9, James : « 1,5 plafond 1.60 ») : cote max d'un « Plus de 1.5 buts » sur le match entier (avant 1,70).
const PLAFOND_PLUS15_MATCH = 1.60;
// 17/12 (James : « palier 1 avec 4/5 matchs je trouve mal ») : palier 1 = 3 matchs au maximum (avant jusqu'à 4-5).
// Réel 60 j : fiches de 3 matchs 34 % gagnées, 4 matchs 27 %, 5-6 matchs 15 %. Les autres paliers : inchangés.
const MAX_MATCHS_PALIER1 = 3;
const VICTOIRE_FIABLE_MIN = 1.30; // 05/12 : victoire de grand favori 1,30-1,54 (palier 1/2 réuni)
// 05/12 (James, captures du 04/12 : 4 victoires perdues sur 4) — garde-fous victoire du palier 1/2 réuni, jamais une
// interdiction : une seule victoire par fiche (`unVictoireParFiche`) et fiabilité × 0,85 pour la victoire À L'EXTÉRIEUR
// à 1,60 ou plus (historique réel 10/27 gagnées = 37 % pour ~58 % annoncés ; l'apprentissage, borné à −20 %, ne suffit pas).
const MALUS_VICTOIRE_EXT = 0.85;
function estVictoire(x) { return !!x && x.market === 'mk_1x2'; }
function estVictoireExtRisquee(x) { return estVictoire(x) && /Away$/.test(String(x.pick || '')) && Number(x.odd) >= 1.60; }
// 05/12 (James : « la configuration d'avant doit toujours suivre ; certains pronos sont le plus souvent entre 1,20 et
// 1,40 ; un Plus 1.5 à 1,72 ce n'est pas logique ; la fiabilité doit toujours primer ») — palier 1/2 réuni : les paris
// « sûrs » restent dans la zone où l'ancien palier 1/2 les prenait réellement (fiches publiées avant le 04/12 :
// Plus 1.5 médiane 1,22 / 90 % ≤ 1,33 ; double chance 1,22 / 1,33 ; Moins 4.5 max 1,44 ; Moins 3.5 90 % ≤ 1,50).
// Victoire, BTTS, Plus 2.5, Moins 2.5 (cotes hautes par nature) et totaux d'équipe (déjà ≤ 1,30) : inchangés.
function plafondSurPalier12(x) {
  if (!x) return Infinity;
  if (x.market === 'mk_double_chance') return 1.40;
  if (x.market !== 'mk_total_buts') return Infinity;
  const m = /^(Plus|Moins) de ([\d.]+)/i.exec(String(x.pick || ''));
  if (!m) return Infinity;
  const ligne = Number(m[2]);
  if (/^Plus/i.test(m[1])) return ligne <= 1.5 ? 1.40 : Infinity;
  if (ligne >= 4.5) return 1.45;
  if (ligne === 3.5) return 1.50;
  return Infinity;
}
const ROTATION_PLUS25_VEILLE = 0.93; // fiabilité × 0,93 le lendemain d'un « Plus de 2.5 » (rotation, jamais une exclusion)
// 19/12 (James : « je veux pas de fixe ») : famille d'un pronostic = son texte sans les chiffres
// (« Plus de 1.5 buts » et « Plus de 2.5 buts » -> « plus de n buts » ; « Double chance : 12 » et « X2 » -> « double chance »).
// Palier 1 : une seule fois chaque famille par fiche, et léger malus pour les familles jouées la veille au palier 1.
function famillePronostic(x) {
  return String((x && x.pick) || '').toLowerCase().replace(/double chance\s*:.*$/, 'double chance').replace(/victoire\s*:.*$/, 'victoire')
    .replace(/[0-9]+([.,][0-9]+)?/g, 'n').replace(/\s+/g, ' ').trim();
}
const MALUS_FAMILLE_VEILLE_PALIER1 = 0.05;
function estPlus25(x) { return !!x && x.market === 'mk_total_buts' && /^Plus de 2\.5/i.test(String(x.pick || '')); }
// 05/12 — palier 1/2 réuni actif (le bot automatique collecte alors aussi les « Plus de 2.5 » 1,30-1,94).
const PALIER_12_REUNI_ACTIF = true;
// 10/12 (James : « les deux paliers séparés ont donné plus de résultats ; on revient aux deux paliers, avec les
// configurations comme elles étaient, et on corrige seulement le petit bug qui faisait qu'il n'atteignait jamais le
// max » ; garde-fous des victoires GARDÉS) : 20/10 -> 02/12, 24 jours sur 42 avec au moins une fiche gagnée (deux
// paliers) contre 1 sur 7 depuis le 03/12 (une seule fiche). Palier 1/2 réuni éteint (code gardé), grosse cote inchangée.
const DEUX_PALIERS_ACTIF = true;
// Garde-fous des VICTOIRES gardés dans les deux paliers : une victoire voit sa fiabilité multipliée par le facteur appris
// (domicile / extérieur × tranche de cote, 90 jours, 0,80-1,10), et × 0,85 à l'extérieur à 1,60+ (37 % réels). Les autres
// paris : inchangés. Rejeu sur 875 vrais pronostics du bot (15/10 -> 10/12, appris chaque jour avec les jours d'avant
// seulement) : victoires apprises + malus = la meilleure prévision (log-loss 0,5720, AUC 0,631 ; cotes seules 0,5758 /
// 0,628) ; apprendre TOUS les types la dégrade (0,5805 / 0,610), y compris la double chance « 12 » à part (0,623) —
// donc non retenu. Seul l'ORDRE de préférence change ; rien n'est jamais exclu.
// 21/12 (test de 30 jours Muse contre bot, décision de James après rejeu des 10 vrais jours, version « B ») —
// paliers 1 et 2 SEULEMENT (ce pool n'est utilisé que par eux ; grosse cote, score exact, buteur, basket inchangés) :
//   • « buts extérieur » retirés : 30 j réels 22/37 = 59 % pour 80 % promis (Plus de 0,5 : 6/11 ; Moins de 1,5 : 9/14) ;
//     le bot n'a aucune stat d'équipe pour savoir si l'équipe marque à l'extérieur ;
//   • victoire extérieure seulement à 1,40 au plus : 30 j réels 3/10 = 30 % pour 59 % promis.
// Aucune règle du bot ne change pendant les 30 jours du test sans preuve chiffrée et accord de James.
const COTE_MAX_VICTOIRE_EXT_PALIERS = 1.40;
function estExclueDesPaliers(b) {
  if (!b) return false;
  if (b.market === 'mk_total_exterieur') return true;
  return estVictoire(b) && /Away$/.test(String(b.pick || '')) && Number(b.odd) > COTE_MAX_VICTOIRE_EXT_PALIERS + 1e-9;
}
function poolAvecGardesPaliers(pool, gardes) {
  // 21/12 : buts extérieur et victoire extérieure au-dessus de 1,40 retirés (voir estExclueDesPaliers).
  let base = (pool || []).filter(b => !estExclueDesPaliers(b));
  // 17/12 : blocage appris d'abord (voir MIN_BLOCAGE_FDJ), avec son filet.
  if (gardes) {
    const garde = base.filter(b => !estBloqueAppris(gardes, b));
    const nMatchs = new Set(garde.map(b => b.fixtureId)).size;
    if (garde.length < base.length && nMatchs >= MIN_MATCHS_APRES_BLOCAGE) {
      stats.blocageAppris = { retires: base.length - garde.length, matchsRestants: nMatchs,
        types: Object.keys(gardes).filter(k => gardes[k].bloque) };
      base = garde;
    } else if (garde.length < base.length) {
      stats.blocageAppris = { nonApplique: true, matchsRestants: nMatchs };
    }
  }
  return base.map(b => {
    if (!estVictoire(b)) return b;
    // Facteur complet (0,80-1,10) : une victoire qui réussit mieux que sa cote passe un peu devant (rejeu : 0,5720 contre
    // 0,5737 en malus seulement).
    const f = facteurGardeFdj(gardes, b) * (estVictoireExtRisquee(b) ? MALUS_VICTOIRE_EXT : 1);
    if (f === 1) return b;
    return Object.assign({}, b, { scoreFiabilite: (b.scoreFiabilite != null ? b.scoreFiabilite : 1 / b.odd) * f });
  });
}
const SEUIL_VARIETE_FDJ = 0.95; // 05/12 : « presque aussi sûre » = au plus 5 % de chance x cote en moins
function familleGardeFdj(x) {
  const m = String(x && x.market || ''), p = String(x && x.pick || '');
  if (m === 'mk_1x2') return 'VICTOIRE';
  if (m === 'mk_btts') return 'BTTS';
  if (m === 'mk_double_chance') return 'DC';
  if (m === 'mk_total_buts') return /^Moins/i.test(p) ? 'MOINS' : 'PLUS';
  if (m === 'mk_total_domicile' || m === 'mk_total_exterieur') return 'EQUIPE';
  return m;
}
function typeGardeFdj(x) {
  const f = familleGardeFdj(x);
  if (f === 'VICTOIRE') return /away/i.test(String(x.pick || '')) ? 'VICTOIRE_EXT' : 'VICTOIRE_DOM';
  // 05/12 (James : « les moins de 4.5 à surveiller selon l'apprentissage du site ») : chaque ligne de « Moins » apprise
  // à part (Moins de 2.5 / 3.5 / 4.5 ne réussissent pas pareil).
  if (f === 'MOINS') { const m = /Moins de ([\d.]+)/i.exec(String(x.pick || '')); return m ? 'MOINS_' + m[1] : f; }
  // 05/12 : idem pour « Plus de 1.5 » / « Plus de 2.5 » (le 2.5 ne profite jamais des bons résultats du 1.5).
  if (f === 'PLUS') { const m = /Plus de ([\d.]+)/i.exec(String(x.pick || '')); return m ? 'PLUS_' + m[1] : f; }
  return f;
}
function trancheGardeFdj(odd) { return odd < 1.45 ? 0 : odd < 1.60 ? 1 : 2; }
function calculerGardesFicheDuJour(lignes) {
  const t = new Map();
  (lignes || []).forEach(l => {
    const o = Number(l.odd);
    if (!(o > 1) || (l.result !== 'won' && l.result !== 'lost') || l.market === 'mk_score_exact') return;
    const k = typeGardeFdj(l) + '|' + trancheGardeFdj(o);
    const x = t.get(k) || { n: 0, g: 0, imp: 0 };
    x.n++; if (l.result === 'won') x.g++; x.imp += 1 / o; t.set(k, x);
  });
  const res = {};
  t.forEach((x, k) => {
    const annonce = x.imp / x.n, lisse = (x.g + K_GARDE_FDJ * annonce) / (x.n + K_GARDE_FDJ);
    res[k] = { n: x.n, g: x.g, facteur: Math.round(1000 * Math.min(FACTEUR_GARDE_MAX, Math.max(FACTEUR_GARDE_MIN, lisse / annonce))) / 1000,
      reel: Math.round(1000 * x.g / x.n) / 10, annonce: Math.round(1000 * annonce) / 10,
      bloque: x.n >= MIN_BLOCAGE_FDJ && x.g / x.n <= annonce - ECART_BLOCAGE_FDJ + 1e-9 };
  });
  return res;
}
function estBloqueAppris(gardes, x) {
  if (!gardes || !x) return false;
  const g = gardes[typeGardeFdj(x) + '|' + trancheGardeFdj(Number(x.odd))];
  return !!(g && g.bloque);
}
function facteurGardeFdj(gardes, x) {
  if (!gardes || !x) return 1;
  const g = gardes[typeGardeFdj(x) + '|' + trancheGardeFdj(Number(x.odd))];
  return g ? g.facteur : 1;
}
// 19/12 (James : « oui, je veux cela ») — GROSSE COTE : nombre maximum de victoires APPRIS. Sur les fiches grosse cote
// réglées des 90 derniers jours (code -FOOT-R2, cote >= 16) : si celles avec 2 victoires ou plus sont au moins 10 et ne
// gagnent pas mieux que celles avec 0 ou 1 victoire, la grosse cote passe à UNE victoire maximum tous les jours. Sinon,
// tirage d'avant (1 victoire 6 jours sur 10, sinon 2). Revient tout seul quand les chiffres changent. Lecture seule ;
// en cas d'échec : tirage d'avant.
const MIN_FICHES_VICTOIRES_GROSSE = 10;
function calculerVictoiresGrosse(lignes) {
  const parFiche = new Map();
  (lignes || []).forEach(l => {
    const t = l.tickets || {};
    if (!/-FOOT-R2$/.test(String(t.code || '')) || !(Number(t.total_odd) >= 16) || (t.status !== 'won' && t.status !== 'lost')) return;
    const f = parFiche.get(l.ticket_id) || { gagne: t.status === 'won', v: 0 };
    if (l.market === 'mk_1x2') f.v++;
    parFiche.set(l.ticket_id, f);
  });
  let n1 = 0, g1 = 0, n2 = 0, g2 = 0;
  parFiche.forEach(f => { if (f.v >= 2) { n2++; if (f.gagne) g2++; } else { n1++; if (f.gagne) g1++; } });
  const taux = (g, n) => n ? g / n : 0;
  const limite = n2 >= MIN_FICHES_VICTOIRES_GROSSE && taux(g2, n2) <= taux(g1, n1) + 1e-9;
  return { n1, g1, n2, g2, limite };
}
async function recupererVictoiresGrosse() {
  const depuis = new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10);
  const lignes = [];
  try {
    for (let offset = 0; offset < 20000; offset += 1000) {
      const page = await sbSelect('ticket_legs', `select=ticket_id,market,tickets!inner(code,status,total_odd,play_date)&tickets.code=like.BOT-*-FOOT-R2&tickets.status=in.(won,lost)&tickets.total_odd=gte.16&tickets.play_date=gte.${depuis}&order=id.asc&limit=1000&offset=${offset}`);
      lignes.push(...(page || []));
      if (!page || page.length < 1000) break;
    }
  } catch (e) { stats.erreurs.push('victoires_grosse: ' + e.message); return null; }
  return calculerVictoiresGrosse(lignes);
}
async function recupererGardesFicheDuJour() {
  const depuis = new Date(Date.now() - 90 * 864e5).toISOString();
  const lignes = [];
  try {
    for (let offset = 0; offset < 20000; offset += 1000) {
      const page = await sbSelect('ticket_legs', `select=market,pick,odd,result,tickets!inner(code)&result=in.(won,lost)&market=neq.mk_score_exact&settled_at=gte.${depuis}&tickets.code=like.BOT-*-FOOT-*&order=id.asc&limit=1000&offset=${offset}`);
      lignes.push(...(page || []));
      if (!page || page.length < 1000) break;
    }
  } catch (e) { stats.erreurs.push('gardes_fiche_du_jour: ' + e.message); return null; }
  return calculerGardesFicheDuJour(lignes);
}

// Score de sélection = mélange entre la probabilité implicite du
// bookmaker pour CE MATCH précis (1/cote — toujours disponible, vraie
// donnée de marché) et le taux de réussite RÉEL observé pour ce
// championnat+marché (quand assez d'historique existe).
// CORRIGÉ (retour explicite de James, 04/09 : "le bot choisit toujours
// BTTS à 1.75 même dans des matchs qui n'ont pas une vraie possibilité
// de BTTS — ça doit être selon l'analyse du match précis, pas une
// habitude") — l'ancien mélange 50/50 pouvait faire remonter un marché
// juste parce que le CHAMPIONNAT ENTIER a un bon historique dessus, même
// si CE match précis ne le justifie pas franchement. La cote réelle de
// CE match reflète déjà l'évaluation du bookmaker sur CES deux équipes
// précises (forme récente, tendance offensive/défensive, championnat
// réputé serré comme certains championnats sud-américains, etc.) — c'est
// donc désormais le signal DOMINANT (70%), le taux historique du
// championnat restant un vrai correctif (30%), jamais ignoré, mais jamais
// prioritaire sur ce que CE match précis annonce.
// LISSAGE (06/11, accord de l'utilisateur) : au lieu d'un seuil tout-ou-rien (rien sous 8
// résultats, 100 % du taux brut au-delà), le taux réel est « tiré » vers la probabilité de la
// cote, d'autant moins que l'échantillon est grand : (gagnés + K × 1/cote) / (résultats + K).
// Sans aucun historique : exactement 1/cote, comme avant. Mesuré en rejouant les 980 résultats
// réglés (06/11) : tri gagnants/perdants 0,7334 -> 0,7369 (gain léger, jamais une régression).
// Les pondérations 70 % cote / 30 % historique du 04/09 sont conservées.
const K_LISSAGE = 8;
function annoterPoolAvecFiabilite(poolFoot, carteFiabilite) {
  const faibles = (carteFiabilite && carteFiabilite.faibles) || new Map();
  poolFoot.forEach(bet => {
    const probMarche = 1 / bet.odd;
    const cle = `${bet.league}|${bet.market}`;
    const info = carteFiabilite.get(cle);
    const tauxReel = info ? info.taux : null;
    const faible = info ? null : faibles.get(cle);
    const n = info ? info.echantillon : (faible ? faible.echantillon : 0);
    const g = info ? (info.gagnes != null ? info.gagnes : info.taux * info.echantillon) : (faible ? faible.gagnes : 0);
    const tauxLisse = (n > 0 && Number.isFinite(probMarche)) ? (g + K_LISSAGE * probMarche) / (n + K_LISSAGE) : null;
    bet.scoreFiabilite = (tauxLisse != null && Number.isFinite(tauxLisse)) ? (probMarche * 0.7 + tauxLisse * 0.3) : probMarche;
    bet.tauxReel = tauxReel;
    bet.echantillonReel = info ? info.echantillon : null;
    // VALUE BET (session suivante, roadmap "amélioration continue") :
    // probabilité RÉELLE observée × cote proposée — jamais calculée sur la
    // seule cote (qui donnerait toujours ~1.0 par construction, aucune
    // information). Reste null tant qu'aucun historique suffisant n'existe
    // pour ce championnat+marché (voir SEUIL_MIN_FIABILITE) — jamais une
    // value inventée à partir d'une probabilité non fiable. Purement
    // informatif : n'entre dans AUCUN filtre de sélection pour l'instant.
    bet.valueScore = (tauxReel != null) ? Math.round(tauxReel * bet.odd * 100) / 100 : null;
  });
}

// ============================================================================
// SCORE DE CONFIANCE A-E (session suivante, roadmap "amélioration
// continue") — étiquette purement informative de bet.scoreFiabilite (déjà
// utilisé pour la SÉLECTION des légs, inchangé). Ne décide rien ici,
// n'existe que pour l'affichage admin et pour se valider soi-même dans le
// temps (voir get_rapport_apprentissage : si "A" ne gagne pas vraiment
// plus souvent que "E" une fois assez de fiches réglées, ces seuils
// devront être resserrés — jamais supposés corrects définitivement).
// A/B réservés aux cas où un VRAI historique (échantillon ≥
// SEUIL_MIN_FIABILITE) soutient le score ; sans historique réel, plafonné
// à C au mieux, quelle que soit la cote — une cote basse seule ne prouve
// jamais une vraie fiabilité.
// ============================================================================
const SEUILS_CONFIANCE = { A: 0.68, B: 0.55, C: 0.45, D: 0.35 };
function classerConfiance(bet) {
  const s = bet.scoreFiabilite != null ? bet.scoreFiabilite : (1 / bet.odd);
  const aHistorique = bet.echantillonReel != null && bet.echantillonReel >= SEUIL_MIN_FIABILITE;
  if (aHistorique && s >= SEUILS_CONFIANCE.A) return 'A';
  if (aHistorique && s >= SEUILS_CONFIANCE.B) return 'B';
  if (s >= SEUILS_CONFIANCE.C) return 'C';
  if (s >= SEUILS_CONFIANCE.D) return 'D';
  return 'E';
}


// Traduit les libellés bruts "Over X.X" / "Under X.X" de l'API en français
// ("Plus de X.X buts" / "Moins de X.X buts") — demande de James (25/08).
// Si le format ne correspond pas au motif attendu, on garde la valeur brute
// plutôt que de casser l'affichage (garde-fou).
function traduireButs(value) {
  const m = /^(Over|Under)\s+([\d.]+)$/i.exec(String(value).trim());
  if (!m) return value;
  const mot = m[1].toLowerCase() === 'over' ? 'Plus' : 'Moins';
  return `${mot} de ${m[2]} buts`;
}

function extraireMarchesFoot(oddsItem, dateCible, infosFixture, optionsCollecte) {
  const fixture = oddsItem.fixture;
  const league = oddsItem.league;
  if (!fixture || !league) { rejeter('donnees_incompletes'); return []; }
  if (!competitionAutorisee(league)) {
    rejeter('championnat_non_autorise');
    const clef = `${league.id} — ${league.name} (${league.country || '?'})`;
    stats.championnatsVus[clef] = (stats.championnatsVus[clef] || 0) + 1;
    return [];
  }
  const prioritaire = TOP_LEAGUES_FOOT.includes(league.id);

  // Fenêtre horaire Haïti stricte pour le foot (règle 4)
  const h = heureHaitiDuMatch(fixture.date);
  if (!h) { rejeter('date_invalide'); return []; }
  if (h.iso !== dateCible) { rejeter('mauvaise_date_locale'); return []; }
  const minutesJour = h.heureNum * 60 + h.minuteNum;
  if (minutesJour < FOOT_MIN_HOUR * 60 || minutesJour > FOOT_MAX_MINUTES) {
    rejeter('hors_fenetre_horaire_foot');
    return [];
  }

  const bets = (oddsItem.bookmakers && oddsItem.bookmakers[0] && oddsItem.bookmakers[0].bets) || [];
  const trouvees = [];

  // PRINCIPE : la cote du marché reflète la probabilité implicite estimée
  // par le bookmaker (1/cote) — plus la cote est basse, plus la probabilité
  // de réussite est jugée élevée. C'est cette logique qui guide tous les
  // seuils ci-dessous (SAFE = cotes basses = forte probabilité). Plancher
  // absolu à 1.20 (valeur confirmée par James le 11/09 — 1.19 était une
  // approximation du code, jamais une règle) : en dessous, la marge de
  // sécurité devient trop faible
  // pour justifier une sélection.
  bets.forEach(betType => {
    // Score exact (id 10) — probabilité raisonnable (cote 4.0–15.0).
    // CORRECTIF (25/08, retour de James) : on ne garde plus SEULEMENT la
    // cote la plus basse (qui donne quasi toujours 1-1/1-0/2-1, les scores
    // les plus fréquents statistiquement, peu importe le match) — on garde
    // jusqu'à 5 candidats par match, et c'est construireFicheScoreExact qui
    // choisira celui cohérent avec le profil réel du match (BTTS/totaux
    // déjà récupérés pour ce même match, voir plus bas).
    if (betType.id === 10) {
      const candidats = betType.values
        .map(v => ({ value: v.value, odd: parseFloat(v.odd) }))
        .filter(v => isFinite(v.odd) && v.odd >= 4.0 && v.odd <= 15.0)
        .sort((a, b) => a.odd - b.odd)
        // ÉLARGI 5 -> 8 (11/09). Les 5 scores les moins chers d'un match sont
        // presque toujours 1:1 / 1:0 / 2:1 / 0:0 / 2:0 — dont SEULS 1:1 et 2:1
        // survivent au profil BTTS (home>0 && away>0). Avec la nouvelle règle
        // "jamais deux fois le même score dans une fiche", cela plafonnait la
        // fiche à 2 sélections, sous le minimum structurel de 3. Aller
        // jusqu'à 8 fait entrer 1:2 / 2:2 / 3:1, sans aucun appel API
        // supplémentaire (même réponse /odds déjà en main) et sans toucher
        // aux bornes de cote 4.0-15.0.
        .slice(0, 8);
      candidats.forEach(c => {
        trouvees.push({
          fixtureId: fixture.id, league: league.name, leagueCountry: league.country || null, equipeDomicileId: infosFixture.equipeDomicileId, equipeExterieurId: infosFixture.equipeExterieurId, market: 'mk_score_exact',
          pick: `Score exact : ${c.value}`, odd: c.odd, tier: 'EXACT_SCORE',
          kickoffUtc: fixture.date, matchTimeHaiti: h.heure, prioritaire
        });
      });
    }
    // Double chance (id 12) — profil "safe"
    if (betType.id === 12) {
      // Notation standard des paris (25/08, demande explicite de James) :
      // l'API renvoie "Home/Draw" / "Home/Away" / "Draw/Away" en anglais,
      // jamais reconnu par le grand public haïtien — converti en 1X/12/X2,
      // la notation utilisée partout ailleurs (bookmakers, paryajpam.com).
      // 18/11 : le fournisseur donne parfois les issues dans l'AUTRE ordre (« Away/Home », cas reel du
      // 17/11 : pari illisible pour le calcul, fiche bloquee). L'ordre ne compte plus ; un libelle
      // inconnu n'est JAMAIS publie (la selection est ignoree).
      const LIBELLE_DOUBLE_CHANCE = { 'Home/Draw': 'X1', 'Draw/Home': 'X1', 'Home/Away': '12', 'Away/Home': '12', 'Draw/Away': 'X2', 'Away/Draw': 'X2' };
      betType.values.forEach(v => {
        const c = parseFloat(v.odd);
        if (!LIBELLE_DOUBLE_CHANCE[String(v.value || '').trim()]) return;   // 18/11 : libelle inconnu -> ignore
        if (c >= 1.20 && c <= 1.70) {
          trouvees.push({
            fixtureId: fixture.id, league: league.name, leagueCountry: league.country || null, equipeDomicileId: infosFixture.equipeDomicileId, equipeExterieurId: infosFixture.equipeExterieurId, market: 'mk_double_chance',
            pick: `Double chance : ${LIBELLE_DOUBLE_CHANCE[String(v.value || '').trim()]}`, odd: c, tier: 'SAFE',
            kickoffUtc: fixture.date, matchTimeHaiti: h.heure, prioritaire
          });
        }
      });
    }
    // Victoire directe (id 1) — profil "premium"
    // ÉLARGI VERS LE BAS (11/09, correctif répétition de cotes) : la plage
    // commençait à 1.95, ce qui laissait un TROU RÉEL dans le pool entre
    // 1.70 (plafond double chance / total buts) et 1.95 — aucune sélection
    // ne pouvait exister entre ces deux valeurs, quel que soit le match.
    // L'algorithme de sélection n'avait donc structurellement aucune cote
    // intermédiaire à proposer, d'où les enchaînements au plancher (1.20).
    // Abaisser le minimum à 1.55 ne rend RIEN plus risqué : une cote plus
    // basse = probabilité implicite PLUS FORTE (favori plus net). Le tier
    // suit la cote réelle — SAFE en dessous de 1.80, PREMIUM au-dessus,
    // exactement la même convention que mk_total_buts et mk_btts.
    if (betType.id === 1) {
      betType.values.forEach(v => {
        const c = parseFloat(v.odd);
        // 05/12 (James : « victoire à 1,30-1,54 aussi, c'est logique ») : grand favori, sur demande du bot automatique
        // seulement (marqué victoireFiable, réservé au palier 1/2 réuni) — bot manuel, diagnostic, autres fiches inchangés.
        if (optionsCollecte && optionsCollecte.plus25Fiable && c >= VICTOIRE_FIABLE_MIN && c < 1.55 && (v.value === 'Home' || v.value === 'Away')) {
          trouvees.push({
            fixtureId: fixture.id, league: league.name, leagueCountry: league.country || null, equipeDomicileId: infosFixture.equipeDomicileId, equipeExterieurId: infosFixture.equipeExterieurId, market: 'mk_1x2',
            pick: `Victoire : ${v.value}`, odd: c, tier: 'SAFE', victoireFiable: true,
            kickoffUtc: fixture.date, matchTimeHaiti: h.heure, prioritaire
          });
        }
        if (c >= 1.55 && c <= 2.50 && (v.value === 'Home' || v.value === 'Away')) {
          trouvees.push({
            fixtureId: fixture.id, league: league.name, leagueCountry: league.country || null, equipeDomicileId: infosFixture.equipeDomicileId, equipeExterieurId: infosFixture.equipeExterieurId, market: 'mk_1x2',
            pick: `Victoire : ${v.value}`, odd: c, tier: c <= 1.80 ? 'SAFE' : 'PREMIUM',
            kickoffUtc: fixture.date, matchTimeHaiti: h.heure, prioritaire
          });
        }
      });
    }
    // Total buts (id 5) — safe + exception premium sur Over 2.5
    if (betType.id === 5) {
      betType.values.forEach(v => {
        const c = parseFloat(v.odd);
        // 14/12 (#9 « REGLE -4,5 », James, après Real Madrid – Osasuna « Moins de 4.5 buts » à 1,50 perdu :
        // « 1.45 plutôt ») : « Moins de » du MATCH ENTIER plafonné à 1,45 (PLAFOND_MOINS_MATCH) ; « Plus de 1.5 »
        // plafonné à 1,60 (PLAFOND_PLUS15_MATCH, avant 1,70). « Moins de » par ÉQUIPE inchangé (1,30). Avant : Under 4.5 jusqu'à 1,70.
        if (c >= 1.20 && ((v.value === 'Over 1.5' && c <= PLAFOND_PLUS15_MATCH) || (v.value === 'Under 4.5' && c <= PLAFOND_MOINS_MATCH))) {
          trouvees.push({
            fixtureId: fixture.id, league: league.name, leagueCountry: league.country || null, equipeDomicileId: infosFixture.equipeDomicileId, equipeExterieurId: infosFixture.equipeExterieurId, market: 'mk_total_buts',
            pick: traduireButs(v.value), odd: c, tier: 'SAFE',
            kickoffUtc: fixture.date, matchTimeHaiti: h.heure, prioritaire
          });
        }
        if (c >= 1.95 && c <= 2.40 && v.value === 'Over 2.5') {
          trouvees.push({
            fixtureId: fixture.id, league: league.name, leagueCountry: league.country || null, equipeDomicileId: infosFixture.equipeDomicileId, equipeExterieurId: infosFixture.equipeExterieurId, market: 'mk_total_buts',
            pick: 'Plus de 2.5 buts', odd: c, tier: 'PREMIUM',
            kickoffUtc: fixture.date, matchTimeHaiti: h.heure, prioritaire
          });
        }
        // 05/12 (James : « le plus de 2.5 total, je le vois presque pas ; option très bonne aussi, à ajouter avec toute
        // la fiabilité possible, mais jamais chaque jour si l'analyse ne le juge pas fiable ») : jusqu'ici collecté
        // seulement entre 1,95 et 2,40 (sa zone la plus risquée). En plus, sur demande du bot automatique : de 1,30 à
        // 1,94 (matchs où beaucoup de buts sont attendus), marqué plus25Fiable — réservé au palier 1/2 réuni, où
        // l'apprentissage (ligne « Plus de 2.5 » apprise à part) décide. Bot manuel, diagnostic, score exact et autres
        // fiches : inchangés.
        if (optionsCollecte && optionsCollecte.plus25Fiable && c >= PLUS25_FIABLE_MIN && c < 1.95 && v.value === 'Over 2.5') {
          trouvees.push({
            fixtureId: fixture.id, league: league.name, leagueCountry: league.country || null, equipeDomicileId: infosFixture.equipeDomicileId, equipeExterieurId: infosFixture.equipeExterieurId, market: 'mk_total_buts',
            pick: 'Plus de 2.5 buts', odd: c, tier: 'PREMIUM', plus25Fiable: true,
            kickoffUtc: fixture.date, matchTimeHaiti: h.heure, prioritaire
          });
        }
        // AJOUTÉ (retour explicite de James, 04/09) : "Moins de 3.5 buts"
        // (match ENTIER, jamais confondu avec le total par équipe déjà géré
        // plus bas) — pour les matchs annoncés serrés, ou les championnats
        // réputés peu prolifiques (certains championnats sud-américains,
        // par exemple). AUCUNE restriction par championnat ni par match :
        // seule la cote réelle proposée décide s'il est retenu (jamais une
        // interdiction, toujours selon l'analyse) — même donnée déjà
        // récupérée via ce même appel /odds, aucun coût de quota
        // supplémentaire.
        // 14/12 (#9) : plafond 1,45 (PLAFOND_MOINS_MATCH) au lieu de 1,90.
        if (c >= 1.20 && c <= PLAFOND_MOINS_MATCH && v.value === 'Under 3.5') {
          trouvees.push({
            fixtureId: fixture.id, league: league.name, leagueCountry: league.country || null, equipeDomicileId: infosFixture.equipeDomicileId, equipeExterieurId: infosFixture.equipeExterieurId, market: 'mk_total_buts',
            pick: 'Moins de 3.5 buts', odd: c, tier: c <= 1.30 ? 'SAFE' : 'PREMIUM',
            kickoffUtc: fixture.date, matchTimeHaiti: h.heure, prioritaire
          });
        }
        // RETIRÉ (18/09, demande explicite de James, capture d'écran d'une
        // fiche avec "TOTAL GÒL : Moins de 2.5 buts") : ce bloc, ajouté le
        // 11/09, poussait "Moins de 2.5 buts" sur le match ENTIER (plage
        // 1.30-2.00). James ne veut plus jamais ce choix précis — "Plus de
        // 2.5 buts" (bloc juste au-dessus) N'EST PAS concerné et reste
        // inchangé, de même que "Moins de 3.5 buts" et le total par équipe.
        // Bloc conservé en commentaire, jamais supprimé physiquement,
        // pour qu'une réintroduction future n'ait qu'à décommenter plutôt
        // que ré-écrire depuis zéro s'il fallait un jour y revenir.
        // if (c >= 1.30 && c <= 2.00 && v.value === 'Under 2.5') {
        //   trouvees.push({
        //     fixtureId: fixture.id, league: league.name, leagueCountry: league.country || null, equipeDomicileId: infosFixture.equipeDomicileId, equipeExterieurId: infosFixture.equipeExterieurId, market: 'mk_total_buts',
        //     pick: 'Moins de 2.5 buts', odd: c, tier: c <= 1.60 ? 'SAFE' : 'PREMIUM',
        //     kickoffUtc: fixture.date, matchTimeHaiti: h.heure, prioritaire
        //   });
        // }
      });
    }
    // BTTS (id 8, "Both Teams Score") — profil safe/premium selon la cote
    if (betType.id === 8) {
      betType.values.forEach(v => {
        const c = parseFloat(v.odd);
        if (v.value === 'Yes' && c >= 1.20 && c <= 2.20) {
          trouvees.push({
            fixtureId: fixture.id, league: league.name, leagueCountry: league.country || null, equipeDomicileId: infosFixture.equipeDomicileId, equipeExterieurId: infosFixture.equipeExterieurId, market: 'mk_btts',
            pick: 'Les deux équipes marquent : Oui', odd: c,
            tier: c <= 1.70 ? 'SAFE' : 'PREMIUM',
            kickoffUtc: fixture.date, matchTimeHaiti: h.heure, prioritaire
          });
        }
      });
    }
    // Buteur à tout moment (id 92 — "Anytime Goal Scorer", confirmé via le
    // diagnostic marchesInconnus du 24/08 ; id 42 utilisé avant était FAUX,
    // ses valeurs numériques "0/1/2" ne sont pas des noms de joueur et ont
    // produit 2 fiches erronées, supprimées). CORRIGÉ (24/08, 2ᵉ incident) :
    // ce marché liste 20-30 joueurs par match ; ne garder QUE le buteur le
    // PLUS PROBABLE (cote la plus basse dans la plage fiable) — jamais tous
    // les joueurs, sinon l'algorithme peut attraper un remplaçant à cote 6.0
    // (a produit une fiche à cote 6.0 sur 1 seule sélection, supprimée).
    // Plage resserrée à 1.90–3.00 : au-delà, probabilité jugée trop faible
    // pour un "buteur fiable après analyse". Garde-fou : on rejette toute
    // valeur qui ressemble à un nombre pur (protection contre un ID à
    // nouveau mal identifié). Tier PREMIUM, exempté du plafond 1.90 du
    // plan, limité à 1 par fiche (règle 14 du cahier des charges).
    // Règle du 25/08 : pas n'importe quelle équipe d'un grand championnat —
    // seulement les grands clubs avec de vrais buteurs reconnus (voir
    // GRANDS_CLUBS_BUTEUR). Tant que cette liste est vide, seul le filtre
    // championnat s'applique (voir commentaire à sa définition). Aucun
    // appel API supplémentaire : les IDs équipe viennent déjà de /fixtures.
    const clubAutorise = GRANDS_CLUBS_BUTEUR.length === 0
      || (infosFixture && (
        GRANDS_CLUBS_BUTEUR.includes(infosFixture.equipeDomicileId) ||
        GRANDS_CLUBS_BUTEUR.includes(infosFixture.equipeExterieurId)
      ));
    if (betType.id === 92 && LEAGUES_BUTEUR_AUTORISEES.includes(league.id) && clubAutorise) {
      let meilleurButeur = null, meilleureCote = 999;
      betType.values.forEach(v => {
        const c = parseFloat(v.odd);
        const ressembleANombre = /^-?\d+(\.\d+)?$/.test(String(v.value).trim());
        // CORRIGÉ (04/09, retour explicite de James) : clubAutorise
        // vérifiait seulement qu'UN DES DEUX clubs du match était grand —
        // n'importe quel joueur du match (y compris l'adversaire, souvent
        // plus faible) pouvait être choisi si sa cote était la plus basse.
        // Exige désormais que ce SOIT le joueur reconnu de ce grand club
        // précis (voir BUTEURS_RECONNUS_PAR_CLUB) — jamais un joueur non
        // vérifié, même à cote très basse.
        const estReconnu = estButeurReconnu(v.value, infosFixture && infosFixture.equipeDomicileId, infosFixture && infosFixture.equipeExterieurId);
        // EXCEPTION RARE (15/09, demande explicite de James : "le bot peut
        // choisir des autres bons buteurs rarement selon des données
        // réelles") — un joueur ABSENT de BUTEURS_RECONNUS_PAR_CLUB reste
        // éligible si (1) son club est déjà dans GRANDS_CLUBS_BUTEUR
        // (jamais un club quelconque : le garde-fou "grand club" reste
        // entier), ET (2) sa cote est très basse (≤1.60, donc une
        // probabilité implicite réelle forte — "les données réelles" dont
        // parle James, pas une supposition), ET (3) un tirage à faible
        // probabilité pour que ça reste rare comme demandé, jamais aussi
        // fréquent que la liste nommée.
        const CHANCE_AUTRE_BON_BUTEUR = 0.12;
        const autreBonButeurRare = !estReconnu && clubAutorise && c <= 1.60
          && Math.random() < CHANCE_AUTRE_BON_BUTEUR;
        if (!ressembleANombre && (estReconnu || autreBonButeurRare) && c >= 1.30 && c <= 3.00 && c < meilleureCote) {
          meilleureCote = c;
          meilleurButeur = v;
        }
      });
      if (meilleurButeur) {
        trouvees.push({
          fixtureId: fixture.id, league: league.name, leagueCountry: league.country || null, equipeDomicileId: infosFixture.equipeDomicileId, equipeExterieurId: infosFixture.equipeExterieurId, market: 'mk_buteur',
          pick: `Buteur : ${meilleurButeur.value}`, odd: meilleureCote, tier: 'PREMIUM',
          kickoffUtc: fixture.date, matchTimeHaiti: h.heure, prioritaire
        });
      }
    }
    // Total buts par équipe (id 16 = domicile, id 17 = extérieur).
    // RÈGLE DURCIE LE 25/08 (James) : ce marché est jugé plus risqué qu'un
    // total sur le match entier — un but suffit à faire basculer une seule
    // équipe, alors que le total du match lisse ce risque sur les deux. Le
    // "Plus de X buts" doit se jouer sur le match ENTIER (mk_total_buts,
    // ci-dessus) en priorité ; le total par équipe n'est conservé qu'à
    // cote très basse et quasi garantie (≤1.30) — le palier PREMIUM
    // (1.90–2.60) est purement et simplement retiré, jugé trop risqué.
    if (betType.id === 16 || betType.id === 17) {
      const cote = betType.id === 16 ? 'mk_total_domicile' : 'mk_total_exterieur';
      const label = betType.id === 16 ? 'Domicile' : 'Extérieur';
      betType.values.forEach(v => {
        const c = parseFloat(v.odd);
        // Plancher remonté de 1.10 à 1.20 (28/08, porté à 1.20 le 11/09 —
        // règle stricte : aucune sélection individuelle sous 1.20, quel que
        // soit le marché — une
        // cote plus basse n'ajoute pas de fiabilité réelle, seulement une
        // fausse sécurité, et dilue la cote totale sans justification).
        if (!/^(Over|Under)\s+[\d.]+$/i.test(String(v.value || '').trim())) return;   // 18/11 : libelle inconnu -> ignore (jamais un pari illisible)
        if (c >= 1.20 && c <= 1.30) {
          trouvees.push({
            fixtureId: fixture.id, league: league.name, leagueCountry: league.country || null, equipeDomicileId: infosFixture.equipeDomicileId, equipeExterieurId: infosFixture.equipeExterieurId, market: cote,
            pick: `${label} : ${traduireButs(v.value)}`, odd: c, tier: 'SAFE',
            kickoffUtc: fixture.date, matchTimeHaiti: h.heure, prioritaire
          });
        }
      });
    }
    // Diagnostic : tout type de marché non encore géré ci-dessus, pour
    // repérer d'autres marchés à ajouter plus tard.
    const ID_CONNUS = [1, 5, 8, 10, 12, 16, 17, 92];
    if (!ID_CONNUS.includes(betType.id)) {
      const clef = `${betType.id} — ${betType.name || '?'}`;
      stats.marchesInconnus[clef] = (stats.marchesInconnus[clef] || 0) + 1;
    }
    // Échantillon de valeurs brutes pour les marchés ajoutés cette session,
    // pour confirmer le format réel (ex: "Over 1.5" vs autre chose) avant
    // de leur faire pleinement confiance au prochain test.
    if ([9, 16, 17, 92].includes(betType.id) && !stats.echantillonsValeurs[betType.id]) {
      stats.echantillonsValeurs[betType.id] = betType.values.slice(0, 3).map(v => `${v.value} @ ${v.odd}`);
    }
  });

  if (trouvees.length) stats.matchsRetenus++;
  return trouvees;
}

// ============================================================================
// 6. CONSTRUCTION DES FICHES PAR PLAN (diversification + anti-corrélation)
// ============================================================================

/**
 * Choisit les sélections d'une fiche pour un plan donné.
 * Priorité stricte : fiabilité > diversification > cote finale > nombre de matchs
 * (jamais l'inverse — règle 40 du cahier des charges).
 *
 * Classement de fiabilité (défini par James, 24/08) :
 * 🟢 très fiable = SAFE (double chance, over/under buts modérés, totaux équipe bas)
 * 🟡 fiabilité moyenne = PREMIUM hors buteur (victoire directe, +2.5 buts, BTTS, totaux équipe hauts)
 * 🔴 très risqué, usage exceptionnel = score exact ET buteur — tous deux réservés
 * aux plans qui autorisent explicitement le score exact (includes_exact_score),
 * jamais au Plan 1/2. Le buteur ne doit jamais être réutilisé dans une autre
 * fiche le même jour (passé via options.buteursUtilises, partagé entre tous
 * les appels de la génération du jour).
 */
/**
 * Détection de contradiction réelle entre deux sélections du MÊME match,
 * publiées dans deux fiches normales différentes le même jour (28/08 v2,
 * demande explicite de James : "même match dans jusqu'à 2 fiches
 * normales, c'est normal, mais pas contradictoire — par exemple Plus de
 * 1.5 buts dans une fiche et Moins de 1.5 buts dans une autre sur le même
 * match, ÇA c'est contradictoire"). Ne bloque QUE les cas où les deux
 * sélections ne peuvent JAMAIS être vraies en même temps — jamais des cas
 * simplement différents ou redondants (ex. "Plus de 1.5" et "Plus de 2.5"
 * sur le même match restent autorisés ensemble, ils peuvent coexister).
 */
function extrairePlusMoins(pick) {
  const m = /(Plus|Moins) de ([\d.]+) buts/i.exec(String(pick || '').trim());
  if (!m) return null;
  return { sens: m[1].toLowerCase() === 'plus' ? 'plus' : 'moins', seuil: parseFloat(m[2]) };
}
function contredictionPlusMoins(pickA, pickB) {
  const a = extrairePlusMoins(pickA), b = extrairePlusMoins(pickB);
  if (!a || !b || a.sens === b.sens) return false; // même sens (2x Plus ou 2x Moins) : jamais contradictoire ici
  const plus = a.sens === 'plus' ? a : b;
  const moins = a.sens === 'moins' ? a : b;
  // Aucun total entier ne peut satisfaire "Plus de X" ET "Moins de Y" à
  // la fois si Y <= X (ex. Plus de 1.5 [total>=2] et Moins de 1.5
  // [total<=1] : aucun total commun -> contradiction). Si Y > X (ex.
  // Plus de 1.5 et Moins de 2.5 -> total=2 satisfait les deux), les deux
  // peuvent être vraies ensemble : pas une contradiction.
  return moins.seuil <= plus.seuil;
}
function estContradictoire(marketA, pickA, marketB, pickB) {
  // Victoire directe : Home et Away sur le même match sont mutuellement exclusifs.
  if (marketA === 'mk_1x2' && marketB === 'mk_1x2') {
    return String(pickA).replace('Victoire : ', '').trim() !== String(pickB).replace('Victoire : ', '').trim();
  }
  // Double chance vs Victoire directe : X1 exclut une victoire extérieure,
  // X2 exclut une victoire à domicile (12 n'exclut que le nul, jamais
  // publié seul par ce bot, donc rien à vérifier ici pour 12).
  const contreDoubleChance = (dc, victoire) => {
    const val = String(dc).replace('Double chance : ', '').trim();
    const camp = String(victoire).replace('Victoire : ', '').trim();
    return (val === 'X1' && camp === 'Away') || (val === 'X2' && camp === 'Home');
  };
  if (marketA === 'mk_double_chance' && marketB === 'mk_1x2') return contreDoubleChance(pickA, pickB);
  if (marketB === 'mk_double_chance' && marketA === 'mk_1x2') return contreDoubleChance(pickB, pickA);
  // Total de buts du match entier : voir contredictionPlusMoins ci-dessus.
  if (marketA === 'mk_total_buts' && marketB === 'mk_total_buts') return contredictionPlusMoins(pickA, pickB);
  // Total de buts d'une même équipe (domicile ou extérieur) : même
  // logique Plus/Moins, mais uniquement comparé au sein du MÊME marché
  // (domicile avec domicile, extérieur avec extérieur — jamais l'un
  // contre l'autre, ce sont deux équipes différentes).
  if (marketA === marketB && (marketA === 'mk_total_domicile' || marketA === 'mk_total_exterieur')) {
    const nettoie = p => String(p).replace(/^(Domicile|Extérieur)\s*:\s*/, '');
    return contredictionPlusMoins(nettoie(pickA), nettoie(pickB));
  }
  return false;
}

/**
 * COMPATIBILITÉ AVEC UN SCORE EXACT (20/09, demande explicite de James : les fiches
 * normales et la fiche score exact PEUVENT partager les mêmes matchs, mais JAMAIS de
 * contradiction — ex. score exact 2:0 pour l'équipe 1 dans une fiche, et « Victoire
 * équipe 2 » / « X2 » sur le même match dans une fiche normale : c'est LA chose à contrôler).
 * Règle : une sélection normale n'est acceptée sur un match qui a un score exact que si elle
 * serait VRAIE avec ce score (home:away). On évalue le vrai résultat de chaque marché
 * (1X2, double chance, les deux équipes marquent, total de buts, total par équipe).
 * Tout marché non reconnu est refusé : sans certitude, jamais de mélange. Ne lève jamais
 * d'exception (une erreur = refus, jamais un plantage de la génération).
 */
function pickCompatibleAvecScore(market, pick, home, away) {
  try {
    const p = String(pick || '').trim();
    const h = Number(home), a = Number(away), total = h + a;
    if (!isFinite(h) || !isFinite(a)) return false;
    const seuilPlusMoins = texte => {
      const m = /(Plus|Moins) de ([\d.]+) buts/i.exec(texte);
      return m ? { plus: m[1].toLowerCase() === 'plus', x: parseFloat(m[2]) } : null;
    };
    switch (market) {
      case 'mk_1x2': {
        const v = p.replace(/^Victoire\s*:\s*/i, '').trim().toLowerCase();
        if (v === 'home') return h > a;
        if (v === 'away') return a > h;
        if (v === 'draw' || v === 'nul') return h === a;
        return false;
      }
      case 'mk_double_chance': {
        const v = p.replace(/^Double chance\s*:\s*/i, '').trim().toUpperCase();
        if (v === 'X1' || v === '1X') return h >= a;     // domicile ou nul
        if (v === 'X2' || v === '2X') return a >= h;     // extérieur ou nul
        if (v === '12') return h !== a;                  // pas de nul
        return false;
      }
      case 'mk_btts': {
        if (/oui\s*$/i.test(p)) return h > 0 && a > 0;
        if (/non\s*$/i.test(p)) return h === 0 || a === 0;
        return false;
      }
      case 'mk_total_buts': {
        const t = seuilPlusMoins(p);
        return t ? (t.plus ? total > t.x : total < t.x) : false;
      }
      case 'mk_total_domicile': {
        const t = seuilPlusMoins(p);
        return t ? (t.plus ? h > t.x : h < t.x) : false;
      }
      case 'mk_total_exterieur': {
        const t = seuilPlusMoins(p);
        return t ? (t.plus ? a > t.x : a < t.x) : false;
      }
      default:
        return false;
    }
  } catch (e) {
    return false;
  }
}

function construireFiche(pool, plan, options) {
  options = options || {};
  const tardifsEnDernier = !!options.matchsClubTardifsEnDernier; // 05/12 : bot automatique seulement
  const buteursUtilises = options.buteursUtilises || new Set();
  const nbMatchsDisponibles = options.nbMatchsDisponibles || 0;
  // Partie 1/2 (27/08, spec anti-doublon de James) : clé logique
  // fixtureId|market|pick déjà utilisée AILLEURS aujourd'hui (autre plan de
  // ce même lot, OU fiche déjà publiée en base — voir le code appelant qui
  // alimente ce Set avant l'appel). Une sélection ici exclue ne peut PLUS
  // être choisie, point final — pas de repli qui la réintroduirait, pour
  // qu'un doublon exact devienne structurellement impossible plutôt que
  // simplement découragé.
  const selectionsExclues = options.selectionsExclues || new Set();
  // Legacy (26/08, génération manuelle admin uniquement — un seul appel à
  // la fois, la notion de "jusqu'à 2 fiches par match" n'a pas de sens
  // pour une fiche unique) : exclusion totale du match si fourni,
  // comportement inchangé pour bot-generate-tickets-manual.js.
  const fixturesExclues = options.fixturesExclues || new Set();
  // Scores exacts déjà retenus AUJOURD'HUI dans la fiche score exact de ce run (Map
  // fixtureId -> [{home, away}]). Une sélection normale n'est acceptée sur ces matchs que si
  // elle est compatible avec le score exact (voir pickCompatibleAvecScore).
  const scoresExactsParFixture = options.scoresExactsParFixture || null;
  // REMPLACE l'ancienne exclusion totale du match pour le bot automatique
  // (28/08 v2, retour explicite de James : "même match dans jusqu'à 2
  // fiches normales, c'est normal, tant que ce n'est pas contradictoire —
  // par exemple Plus de 1.5 buts dans une fiche et Moins de 1.5 buts dans
  // une autre sur le même match, ÇA c'est contradictoire"). Deux
  // mécanismes distincts :
  //  - matchUsageCount : nombre de fiches NORMALES distinctes ayant déjà
  //    utilisé ce match aujourd'hui, plafonné à MAX_FICHES_PAR_MATCH.
  //  - selectionsParFixture : toutes les sélections déjà publiées
  //    aujourd'hui pour ce match, comparées via estContradictoire() avant
  //    d'accepter une nouvelle sélection sur ce même match ailleurs.
  const selectionsParFixture = options.selectionsParFixture || new Map();
  const matchUsageCount = options.matchUsageCount || new Map();
  const MAX_FICHES_PAR_MATCH = 2;
  // Partie 3/4 : compteur d'apparitions par équipe, PARTAGÉ sur toute la
  // génération du jour (comme buteursUtilises) — jamais appliqué aux
  // fiches score exact (elles passent par construireFicheScoreExact, qui
  // ne reçoit jamais cette option — exemption structurelle, Partie 4).
  const equipesUtilisees = options.equipesUtilisees || new Map();
  const MAX_APPARITIONS_EQUIPE = 2;
  // CORRIGÉ (session diagnostic, 04/09, retour explicite de James : "je
  // vois le plus souvent BTTS, je ne veux pas des habitudes qui peuvent
  // causer des échecs") — marchesUtiliseesJour était déjà CALCULÉ et
  // TRANSMIS (voir bot-generate-tickets-manual-background.js) mais jamais
  // LU ici : rien n'empêchait un même marché de dominer toutes les fiches
  // de la journée quand son scoreFiabilite ressort en tête sur presque
  // chaque match. Plafond appliqué à l'échelle du jour entier (toutes
  // fiches confondues, bot ET génération manuelle) — jamais à l'intérieur
  // d'une seule fiche, où PLAFOND_PAR_MARCHE s'applique déjà séparément.
  // N'empêche jamais un marché réellement performant d'être choisi, juste
  // sa RÉPÉTITION excessive au-delà d'un seuil raisonnable.
  const marchesUtiliseesJour = options.marchesUtiliseesJour || new Map();
  // CORRIGÉ (retour explicite de James, 04/09) — deux versions successives
  // avant celle-ci : d'abord un plafond de 3 (trop permissif, BTTS restait
  // systématique dans les 2 fiches basses du jour), puis un plafond de 1
  // (trop strict — James : "pas jamais, si BTTS est évidente deux fois,
  // pas de problème, le principe reste de primer la réussite, aucune
  // interdiction"). REMPLACÉ par un LÉGER MALUS dans le tri de
  // meilleurParMatch ci-dessous, jamais un blocage : un marché déjà
  // retenu ailleurs aujourd'hui devient un peu moins prioritaire face à
  // une alternative de fiabilité proche, mais s'il reste clairement le
  // meilleur choix pour un match donné, il est choisi quand même — la
  // qualité réelle prime toujours sur la diversité forcée.
  const MALUS_MARCHE_DEJA_UTILISE = 0.06;
  // ---------------------------------------------------------------------------
  // AJUSTEMENTS DU 16/10 (bilan réel de toutes les fiches publiées, validé par James).
  // Toujours des MALUS / BONUS de classement, JAMAIS une interdiction : un pick
  // nettement meilleur passe quand même.
  //  - BTTS « Oui » à cote basse : à éviter (réel 50 % contre 62 % promis par la cote,
  //    seul match perdant de 11 fiches). Sous 1.40 : malus fort ; 1.40-1.49 : malus léger.
  //  - Victoire 1X2 à 1.55-2.50 (réel 67 % contre 51 % attendus) et « Plus de 1.5 buts »
  //    (83 % contre 78 %) : léger bonus.
  //  - Anti-répétition (fiches « humaines », jamais la même formule) : malus proportionnel
  //    au nombre de fois qu'un marché a déjà servi AUJOURD'HUI (toutes fiches), et malus
  //    pour les marchés très utilisés dans les fiches de la VEILLE (options.marchesHier).
  const MALUS_BTTS_TRES_BAS = 0.10;   // BTTS Oui < 1.40
  const MALUS_BTTS_BAS = 0.04;        // BTTS Oui 1.40-1.49
  const BONUS_1X2_VALEUR = 0.06;      // Victoire 1X2 entre 1.55 et 2.50
  const BONUS_PLUS_15 = 0.02;         // Plus de 1.5 buts
  const MALUS_MARCHE_VEILLE = 0.02;   // par usage au-delà du premier, la veille (max 3)
  const marchesHier = options.marchesHier || new Map();

  // ============================================================================
  // AMERIQUE DU SUD (15/09, ajuste le 16/09, demande explicite de James) —
  // les championnats sud-americains (hors MLS, nord-americaine malgre ses
  // clubs a stars) produisent historiquement PEU de buts par match.
  //
  // 16/09 : James a confirme vouloir une EXCLUSION TOTALE (pas un malus)
  // sur trois marches precis — plus de 2.5 buts au total, BTTS "Oui", plus
  // de 1.5 buts pour une equipe (domicile ou exterieur). Ces candidats sont
  // retires du pool AVANT candidatsParMatch (voir plus bas) : ils ne
  // peuvent jamais etre choisis pour un match sud-americain hors MLS, meme
  // en dernier recours absolu, meme si c'est la seule option du match.
  //
  // Le malus "derniere option" du 15/09 (MALUS_PRIORITE_SUD_AMERICAIN)
  // reste lui INCHANGE et s'applique toujours a TOUS LES AUTRES marches
  // sud-americains (double chance, moins de X buts, 1X2...) — celui-la
  // reste un simple departage, jamais une exclusion.
  //
  // Detection par leagueCountry (deja rempli sur chaque candidat du pool,
  // voir `base` plus haut : league.country tel que retourne par API-Sports,
  // jamais une association devinee). MLS explicitement absente de la liste.
  // ============================================================================
  const PAYS_AMERIQUE_DU_SUD = [
    'Argentina', 'Brazil', 'Chile', 'Colombia', 'Ecuador', 'Peru',
    'Bolivia', 'Paraguay', 'Uruguay', 'Venezuela', 'Guyana', 'Suriname'
  ];
  // MALUS_PEU_DE_BUTS_SUD_AMERICAIN (15/09) RETIRE le 16/09 : les 3
  // marches qu'il ciblait sont maintenant EXCLUS avant meme d'atteindre le
  // score (voir le filtre sur `pool`) — un malus sur des candidats qui
  // n'existent plus n'aurait servi a rien.
  // MALUS_PRIORITE_SUD_AMERICAIN reste inchange : "derniere option" sur
  // tous les AUTRES marches sud-americains, jamais une exclusion.
  const MALUS_PRIORITE_SUD_AMERICAIN = 0.02;
  function estMarcheOffensifRisque(b) {
    if (b.market === 'mk_btts') return /Oui/i.test(b.pick);
    if (b.market === 'mk_total_buts') return /^Plus de 2\.5/.test(b.pick);
    if (b.market === 'mk_total_domicile' || b.market === 'mk_total_exterieur') return /Plus de 1\.5/.test(b.pick);
    return false;
  }

  let cibleMin = options.cibleMinOverride != null
    ? Number(options.cibleMinOverride)
    : (plan.min_total_odd != null ? Number(plan.min_total_odd) : 1.5);
  // cibleMaxOverride (26/08) : uniquement utilisé par la génération
  // manuelle admin, quand l'admin choisit lui-même une cote max propre à
  // la fiche (déjà clampée au max réel du plan avant l'appel — voir
  // bot-generate-tickets-manual.js). Aucun appelant existant ne le passe,
  // donc le bot quotidien garde exactement le même comportement.
  const cibleMax = options.cibleMaxOverride != null
    ? Number(options.cibleMaxOverride)
    : (plan.max_total_odd != null ? Number(plan.max_total_odd) : 999);
  const maxLeg = plan.max_leg_odd != null ? Number(plan.max_leg_odd) : 2.5;
  const autoriseScoreExact = !!plan.includes_exact_score;

  // EXCEPTION (règle confirmée par James, seuil < 4 matchs valides) : les
  // jours avec peu de matchs, les plans à cote cible élevée (rang ≥3)
  // acceptent une cote réduite (~15) plutôt que de ne jamais publier.
  // Ne s'applique jamais à la baisse au-delà de la cible d'origine.
  if (plan.rank >= 3 && nbMatchsDisponibles < 4 && cibleMin > 15) {
    cibleMin = 15;
  }

  // CORRIGÉ (28/08, demande explicite de James) : gardait avant
  // systématiquement la cote LA PLUS HAUTE par match, triée décroissante —
  // ignorait toujours les cotes basses même quand elles étaient la
  // sélection la plus fiable pour ce match. Utilise maintenant
  // scoreFiabilite (mélange probabilité de marché + taux de réussite réel
  // par championnat/marché, voir annoterPoolAvecFiabilite) — peut
  // parfaitement retenir une cote de 1.20 si son championnat+marché a un
  // vrai historique de réussite, jamais un choix arbitraire haut ou bas.
  // b.scoreFiabilite absent (pas encore annoté, ex. appel direct sans
  // passer par le handler) → repli sur 1/cote, jamais une erreur.
  // REDESIGN (retour explicite de James, 04/09, en concertation avant
  // implementation) : remplace les categories a quota fixe (2 premium max
  // quelle que soit la cible) par une analyse unifiee. Chaque selection
  // (SAFE ou PREMIUM) est evaluee par son score de fiabilite reel PLUS un
  // poids de progression qui grandit avec l'ambition de la cible visee --
  // jamais l'inverse (jamais l'odd seul qui decide). Un match "serre" ou
  // peu fiable pour un pari a odd elevee reste ecarte par son propre
  // scoreFiabilite (implicite dans la cote + historique reel), meme si ce
  // poids de progression le rendrait tentant. Pour une petite cible
  // (<20), le poids reste faible : la prudence deja actee reste la
  // norme, mais un pick premium genuinement evident peut quand meme
  // ressortir -- plus jamais un plafond dur a 1 seul.
  const POIDS_PROGRESSION = cibleMax < 20 ? 0.015 : cibleMax < 50 ? 0.05 : cibleMax < 90 ? 0.09 : 0.13;
  // Score de base, INCHANGÉ dans sa formule (fiabilité réelle + poids de
  // progression + malus de marché déjà utilisé dans la journée). Simplement
  // hissé hors de meilleurParMatch (11/09) pour être réutilisé aussi par
  // candidatsParMatch et par le classement dynamique de la boucle greedy.
  const score = b => {
    let s = (b.scoreFiabilite != null ? b.scoreFiabilite : 1 / b.odd);
    // Malus léger (voir MALUS_MARCHE_DEJA_UTILISE ci-dessus) — jamais
    // appliqué au buteur (déjà régi par son propre système), jamais aux
    // fiches à cote haute (Palier 3+, où le pool est déjà tendu).
    // 16/10 : proportionnel au nombre d'usages du jour (max 3) et appliqué à TOUTES les
    // fiches (moitié pour les grosses cotes, où le pool est plus tendu).
    if (b.market !== 'mk_buteur') {
      const nJour = marchesUtiliseesJour.get(b.market) || 0;
      if (nJour > 0) s -= (cibleMax < 16 ? MALUS_MARCHE_DEJA_UTILISE : MALUS_MARCHE_DEJA_UTILISE / 2) * Math.min(nJour, 3);
      const nHier = marchesHier.get(b.market) || 0;
      if (nHier >= 2) s -= MALUS_MARCHE_VEILLE * Math.min(nHier - 1, 3);
      if (options.famillesVeille && options.famillesVeille.has(famillePronostic(b))) s -= MALUS_FAMILLE_VEILLE_PALIER1;   // 19/12
    }
    if (b.market === 'mk_btts') {
      if (b.odd < 1.40) s -= MALUS_BTTS_TRES_BAS;
      else if (b.odd < 1.50) s -= MALUS_BTTS_BAS;
    }
    // 05/12 (James, fiche du jour seulement) : bonus réservé à la victoire À DOMICILE (réel 63,7 % contre
    // 55,3 % prévus) ; à l'extérieur (49 % contre 56,6 %) plus de bonus — ce n'est PAS un malus ni une interdiction.
    if (b.market === 'mk_1x2' && b.odd >= 1.55 && b.odd <= 2.50 && !(options.bonus1x2DomicileSeulement && /away/i.test(String(b.pick || '')))) s += BONUS_1X2_VALEUR;
    if (b.market === 'mk_total_buts' && /Plus de 1\.5/i.test(String(b.pick || ''))) s += BONUS_PLUS_15;
    // Amérique du Sud — DEUX mécanismes distincts, désormais de nature
    // différente (16/09, décision explicite de James : "je supprime
    // précisément ces odd seulement", remplace le malus spécifique du 15/09) :
    //   1. EXCLUSION TOTALE des 3 marchés offensifs (plus de 2.5 buts total,
    //      BTTS Oui, plus de 1.5 buts par équipe) — ces candidats ne
    //      passent même plus jusqu'ici, voir le filtre sur `pool` avant
    //      candidatsParMatch. Rien à faire dans score() pour eux : ils
    //      n'existent tout simplement plus dans `candidats`.
    //   2. Malus GÉNÉRAL (15/09, inchangé) : léger, sur TOUS LES AUTRES
    //      marchés d'un match sud-américain (double chance, moins de X
    //      buts, 1X2, etc.) — "dernière option", jamais une exclusion.
    // MLS explicitement exclue des deux (championnat nord-américain, voir
    // PAYS_AMERIQUE_DU_SUD).
    if (PAYS_AMERIQUE_DU_SUD.includes(b.leagueCountry)) {
      s -= MALUS_PRIORITE_SUD_AMERICAIN;
    }
    s += POIDS_PROGRESSION * Math.log(b.odd);
    return s;
  };
  function meilleurParMatch(liste) {
    const meilleur = {};
    liste.forEach(b => {
      if (!meilleur[b.fixtureId] || score(b) > score(meilleur[b.fixtureId])) meilleur[b.fixtureId] = b;
    });
    return Object.values(meilleur).sort((a, b) => {
      if (tardifsEnDernier && estMatchClubTardif(a) !== estMatchClubTardif(b)) return estMatchClubTardif(a) ? 1 : -1; // 05/12
      if (a.prioritaire !== b.prioritaire) return a.prioritaire ? -1 : 1;
      return score(b) - score(a);
    });
  }

  // AJOUTÉ (11/09, correctif répétition de cotes — cause racine n°1).
  // meilleurParMatch ne renvoyait QU'UNE seule sélection par match : celle
  // qui maximise `scoreFiabilite + POIDS_PROGRESSION*ln(cote)`. Or
  // scoreFiabilite vaut ~1/cote, et la dérivée de `1/x + k*ln(x)` reste
  // NÉGATIVE tant que x < 1/k (soit x < 66 avec k=0.015) : la cote LA PLUS
  // BASSE du match gagnait donc systématiquement, sur tous les matchs, quel
  // que soit le championnat. Comme le plancher d'extraction est 1.20, chaque
  // match livrait sa sélection au plancher — d'où les suites 1.20 / 1.20 /
  // 1.20 / 1.22 constatées en production.
  // Avec un seul candidat par match, toute règle anti-doublon aurait
  // simplement SUPPRIMÉ le match au lieu de le varier. On garde donc
  // maintenant le meilleur candidat PAR MARCHÉ, puis les MAX_CANDIDATS_PAR_MATCH
  // meilleurs de ce match : la règle anti-doublon a désormais une vraie
  // alternative à proposer sur le même match. tenterAjout continue
  // d'interdire deux légs du même match dans une même fiche (matchsUtilises),
  // donc ces candidats supplémentaires sont uniquement des REPLIS, jamais
  // des sélections en plus.
  const MAX_CANDIDATS_PAR_MATCH = 3;
  function candidatsParMatch(liste) {
    const meilleurParCle = {};
    liste.forEach(b => {
      const cle = `${b.fixtureId}|${b.market}`;
      if (!meilleurParCle[cle] || score(b) > score(meilleurParCle[cle])) meilleurParCle[cle] = b;
    });
    const parFixture = {};
    Object.values(meilleurParCle).forEach(b => {
      (parFixture[b.fixtureId] = parFixture[b.fixtureId] || []).push(b);
    });
    const sortie = [];
    Object.values(parFixture).forEach(l => {
      l.sort((a, b) => score(b) - score(a));
      l.slice(0, MAX_CANDIDATS_PAR_MATCH).forEach(b => sortie.push(b));
    });
    return sortie.sort((a, b) => {
      if (tardifsEnDernier && estMatchClubTardif(a) !== estMatchClubTardif(b)) return estMatchClubTardif(a) ? 1 : -1; // 05/12
      if (a.prioritaire !== b.prioritaire) return a.prioritaire ? -1 : 1;
      return score(b) - score(a);
    });
  }

  // ---- Variation réelle des cotes (11/09) ---------------------------------
  // AUCUN hasard : les cotes restent exactement celles du bookmaker, jamais
  // inventées ni tirées au sort (règle posée par James le 28/08 — "je ne
  // veux pas du hasard si ce n'est pas choisi avec des données réelles").
  // Ce qui change, c'est que le classement tient désormais compte de l'état
  // RÉEL de la fiche en cours de construction : une sélection dont la bande
  // de cote est déjà représentée devient légèrement moins prioritaire face à
  // une alternative de fiabilité comparable. Un pick nettement meilleur
  // passe quand même — même philosophie que MALUS_MARCHE_DEJA_UTILISE,
  // jamais une interdiction.
  const BORNES_BANDES = [1.30, 1.42, 1.55, 1.70, 1.90, 2.15];
  function bandeCote(odd) {
    let i = 0;
    while (i < BORNES_BANDES.length && odd >= BORNES_BANDES[i]) i++;
    return i;
  }
  const MALUS_BANDE_REPETEE = 0.045;
  // Malus progressif par marché DANS LA FICHE (distinct de
  // MALUS_MARCHE_DEJA_UTILISE, qui porte sur la journée entière). Répond au
  // 3ᵉ point : alterner réellement entre Double chance, totaux et 1X2 au
  // lieu d'empiler le même marché jusqu'au plafond MAX_PAR_MARCHE.
  const MALUS_MARCHE_DANS_FICHE = 0.08;   // 16/10 : 0.05 -> 0.08 (éviter BTTS, BTTS, 1.5, 1.5)
  // Anti-doublon en chaîne (2ᵉ point, demande explicite) : jamais plus de
  // deux sélections D'AFFILÉE à la cote identique, et jamais plus de deux
  // occurrences de la même cote exacte dans toute la fiche. Comparaison en
  // centièmes entiers pour éviter toute imprécision de flottant.
  const MAX_MEME_COTE_PAR_FICHE = 2;
  const MAX_MEME_COTE_CONSECUTIVES = 2;
  const clefCote = odd => Math.round(odd * 100);
  const bandesUtilisees = new Map();
  const cotesUtilisees = new Map();
  // CORRIGÉ (11/09, retour explicite de James : "pour éviter des répétitions
  // c'est mieux, mais cela ne doit pas causer l'enlèvement des matchs").
  // Première version : refus SEC. Si le seul candidat exploitable d'un match
  // portait une cote déjà présente deux fois, le match entier sortait de la
  // fiche — une règle cosmétique faisait perdre une vraie sélection, ce qui
  // est exactement l'inverse de la priorité du système (le gain d'abord).
  // MAINTENANT : la boucle greedy fait un premier passage avec ces règles
  // actives, et si AUCUN candidat du pool ne passe, elle refait un passage
  // avec varieteSouple=true qui les neutralise. Les vraies contraintes
  // (contradiction, plafond de cote, apparitions d'équipe, sélection déjà
  // publiée...) ne sont JAMAIS neutralisées, elles — seules les deux règles
  // de répétition de cote le sont. Conséquence : une cote peut se répéter
  // trois fois si et seulement si c'était ça ou perdre le match.
  let varieteSouple = false;
  // Un seul bassin, SAFE et PREMIUM combinés : pour chaque match,
  // meilleurParMatch choisit désormais LUI-MÊME laquelle des deux options
  // (si les deux existent) sert le mieux la fiche, selon l'analyse
  // ci-dessus — jamais une catégorie qui décide à la place de l'analyse.
  // Buteur (🔴) exclu de ce bassin général — réservé aux plans score-exact,
  // et jamais un joueur déjà utilisé dans une fiche publiée plus tôt ce jour.
  // EXCLUSION TOTALE (16/09, decision explicite de James apres confirmation :
  // "je supprime precisement ces odd seulement" — remplace le malus du
  // 15/09 sur CES TROIS MARCHES PRECIS, pour l'Amerique du Sud hors MLS.
  // Ces trois picks ne sont plus des candidats DU TOUT : ils ne peuvent
  // jamais etre choisis, meme si aucune autre option n'existe pour ce
  // match. Filtre au niveau du POOL, avant tout calcul de score — le plus
  // en amont possible, jamais contournable par un ajustement de score
  // ulterieur. N'affecte PAS le malus general "derniere option"
  // (MALUS_PRIORITE_SUD_AMERICAIN, inchange, s'applique toujours a tous
  // les AUTRES marches sud-americains). N'affecte pas non plus le score
  // exact (mk_score_exact n'est jamais concerne par ce filtre).
  const candidats = candidatsParMatch(pool.filter(b => (b.tier === 'SAFE' || b.tier === 'PREMIUM') && b.market !== 'mk_buteur'
    && !(PAYS_AMERIQUE_DU_SUD.includes(b.leagueCountry) && estMarcheOffensifRisque(b))));
  // Le score exact n'apparaît JAMAIS dans la fiche normale — uniquement
  // dans la fiche dédiée (construireFicheScoreExact, "jamais mélangée avec
  // d'autres marchés"). Bug corrigé le 25/08 : une ancienne ligne insérait
  // encore une sélection score-exact ici, mélangée à des marchés normaux
  // (ex. fiche R3 avec "Score exact : 0:2" + "Domicile : Plus de 1.5 buts"
  // dans la même fiche) — contraire à la règle documentée.
  // ============================================================================
  // TROIS REGLES BUTEUR AJOUTEES LE 15/09 (demande explicite de James) :
  //
  //  1. "Pas de deux buteurs dans un même jour, auto ou manuel" — deux
  //     niveaux de protection, chacun couvrant un cas que l'autre ne peut
  //     pas voir :
  //       - buteursUtilises.size>0 : au moins un buteur a DEJA ete ajoute
  //         PENDANT CE RUN (palier precedent, meme execution) ;
  //       - options.buteurBloqueAutreFiche : au moins un buteur existe deja
  //         en base pour AUJOURD'HUI, publie par une execution ANTERIEURE
  //         (le bot manuel, ou un run automatique precedent le meme jour).
  //     Les deux ENSEMBLE couvrent tous les cas ; aucun des deux seul n'y
  //     suffit (buteursUtilises est remis a zero a chaque nouvelle
  //     invocation de fonction, options.buteurBloqueAutreFiche ne voit pas
  //     ce qui se passe DANS le run en cours).
  //
  //  2. "Le bot ne doit pas toujours choisir un buteur" — meme quand tout
  //     le reste autorise un buteur, CHANCE_BUTEUR fixe une probabilite de
  //     l'envisager pour CE palier, jamais une certitude. Un jour sans
  //     buteur alors qu'un grand club joue est donc un comportement normal
  //     et voulu, pas un defaut.
  //
  //  3. Independant de ces deux regles : voir estButeurReconnu/l'extraction
  //     plus haut pour l'exception rare "autre bon buteur" (donnees reelles
  //     via une cote tres basse), toujours limitee aux grands clubs deja
  //     whitelistes.
  // ============================================================================
  const CHANCE_BUTEUR = 0.55;
  const buteurAutorisePourCePalier = autoriseScoreExact
    && buteursUtilises.size === 0
    && !options.buteurBloqueAutreFiche
    && Math.random() < CHANCE_BUTEUR;
  const buteurs = buteurAutorisePourCePalier
    ? meilleurParMatch(pool.filter(b => b.market === 'mk_buteur' && !buteursUtilises.has(b.pick)))
    : [];

  const selections = [];
  const matchsUtilises = new Set();
  const championnatsUtilises = {};
  const marchesUtilises = {};
  let coteTotale = 1.0;

  const MAX_PAR_MARCHE = 2;   // diversification des marchés
  const MAX_PAR_CHAMPIONNAT = 3; // diversification des championnats
  // AJOUTÉ (06/09, demande explicite de James : "garantie de cote 50+ si
  // beaucoup de matchs") — maxSelectionsOverride permet au palier "garantie"
  // de dépasser 10 sélections quand assez de matchs fiables sont
  // disponibles. Jamais utilisé par défaut (10 reste la valeur normale,
  // protection contre la dilution du taux de réussite réel) — seul le
  // palier 3 en jour très riche l'utilise (voir plus bas).
  // REDUIT (15/09, demande explicite de James, avec sa propre reserve
  // vue sur une fiche reelle : "8 matchs combines pour une cote 6, je
  // trouve ca risque, chaque match ajoute augmente le risque de perdre
  // meme a cote safe"). J'ai verifie deux pistes AVANT de choisir celle-ci :
  //   - Pousser artificiellement vers des cotes 1.40-1.60 en modifiant le
  //     score de fiabilite (POIDS_PROGRESSION) : ECARTE. L'ecart de
  //     fiabilite reel entre un pick a 1.20 (~83%) et un pick a 1.55
  //     (~65% si le marche est efficient) est trop large pour qu'un poids
  //     de score raisonnable les egalise SANS aussi risquer de faire
  //     gagner ailleurs un pick reellement moins fiable qu'une meilleure
  //     alternative — ce qui violerait "en gardant toujours la
  //     fiabilité", contrainte que James pose lui-meme dans la meme
  //     phrase. Aucune modification de score() : chaque pick individuel
  //     garde EXACTEMENT la meme qualite qu'avant.
  //   - Plafonner le NOMBRE de legs pour les petites cibles : RETENU.
  //     C'est directement ce que James decrit comme le probleme ("trop de
  //     matchs combines"), pas la qualite de chaque pick. Verifie par
  //     calcul : 8 legs a ~1.24 de moyenne donnent ~5.6 (le cas reel
  //     observe, cote 6.17/8 legs) ; 6 legs a la meme moyenne donnent
  //     ~3.6 — la fiche s'arrete plus tot, quitte a viser une cote plus
  //     modeste, plutot que d'empiler plus de matchs pour forcer le
  //     meme palier. Les cotes 1.40/1.50/1.60 restent evidemment choisies
  //     quand elles sont reellement les plus fiables pour un match donne
  //     (rien ne change dans meilleurParMatch/score) — seulement moins de
  //     BESOIN d'en accumuler beaucoup pour "faire du volume".
  //   - Seuil a 15 (pas 20) : coherent avec cibleMax<=15 deja utilise pour
  //     activer PLAFOND_PAR_MARCHE ailleurs dans cette fonction — meme
  //     frontiere "petite fiche" partout, jamais deux definitions
  //     differentes du meme concept.
  //   - N'affecte jamais palier 3 (effort max) ni maxSelectionsOverride
  //     (jour riche, deja gere separement) : seuls les paliers 1 et 2
  //     sont concernes, exactement la ou le probleme a ete signale.
  const MAX_SELECTIONS = options.maxSelectionsOverride != null
    ? Number(options.maxSelectionsOverride)
    : (cibleMax < 16 ? 7 : 10);   // 16/10 (James) : cote 15 -> 6/7 matchs logique ; c'est un MAXIMUM, jamais une obligation
  // PLAFOND_PAR_MARCHE dynamique selon la cible : pour une fiche <20, le
  // document d'optimisation (point 11) demande explicitement d'éviter
  // plusieurs "Domicile Plus de X buts"/"Extérieur Plus de X buts" dans la
  // même fiche, même à cote basse — un seul suffit, le reste doit venir
  // d'un marché différent pour rester diversifié.
  // 04/12 : la fiche du jour peut demander des plafonds PLUS STRICTS (jamais plus larges) pour une version
  // « mélangée » (ex. une seule victoire) ; sans cette option, rien ne change.
  const PLAFOND_PAR_MARCHE = Object.assign(cibleMax < 20
    ? { mk_buteur: 1, mk_total_domicile: 1, mk_total_exterieur: 1 }
    : { mk_buteur: 1 }, (options && options.plafondsMarchePlusStricts) || {});

  function tenterAjout(bet) {
    if (matchsUtilises.has(bet.fixtureId)) return false; // anti-corrélation : jamais 2 legs du même match dans LA MÊME fiche
    // Legacy (génération manuelle uniquement, voir plus haut) : exclusion totale si fournie.
    if (fixturesExclues.has(bet.fixtureId)) return false;
    // Partage autorisé avec la fiche score exact (20/09) — MAIS jamais de contradiction :
    // la sélection doit rester vraie avec CHAQUE score exact retenu pour ce match.
    if (scoresExactsParFixture && scoresExactsParFixture.has(bet.fixtureId)) {
      const scores = scoresExactsParFixture.get(bet.fixtureId) || [];
      if (!scores.every(sc => pickCompatibleAvecScore(bet.market, bet.pick, sc.home, sc.away))) return false;
    }
    // Plafond de 2 fiches normales par match (28/08 v2) — à ce stade,
    // bet.fixtureId n'est PAS encore dans matchsUtilises (sinon la ligne
    // ci-dessus aurait déjà bloqué), donc l'accepter compterait comme une
    // NOUVELLE fiche pour ce match.
    if ((matchUsageCount.get(bet.fixtureId) || 0) >= MAX_FICHES_PAR_MATCH) return false;
    // Contradiction logique réelle avec une sélection déjà publiée
    // ailleurs aujourd'hui sur ce même match (28/08 v2, ex. donné par
    // James : "Plus de 1.5 buts" dans une fiche et "Moins de 1.5 buts"
    // dans une autre, même match — ça, c'est contradictoire ; deux
    // marchés différents mais compatibles restent autorisés).
    const dejaPubliees = selectionsParFixture.get(bet.fixtureId);
    if (dejaPubliees && dejaPubliees.some(p => estContradictoire(p.market, p.pick, bet.market, bet.pick))) return false;
    // Partie 1/2 : jamais une sélection déjà publiée ailleurs aujourd'hui.
    if (selectionsExclues.has(`${bet.fixtureId}|${bet.market}|${bet.pick}`)) return false;
    // Partie 3 : une équipe (domicile OU extérieur) ne peut pas dépasser
    // MAX_APPARITIONS_EQUIPE fiches dans la même journée. IDs absents
    // (anciennes données) → aucune restriction, jamais bloquant.
    if (bet.equipeDomicileId != null && (equipesUtilisees.get(bet.equipeDomicileId) || 0) >= MAX_APPARITIONS_EQUIPE) return false;
    if (bet.equipeExterieurId != null && (equipesUtilisees.get(bet.equipeExterieurId) || 0) >= MAX_APPARITIONS_EQUIPE) return false;
    // Plus de blocage ici (voir meilleurParMatch : malus léger, jamais une
    // interdiction — retour explicite de James, 04/09).
    // Cotes ≥1.90 acceptées pour les marchés SAFE/PREMIUM déjà bien établis
    // et encadrés (victoire directe, plus de 2.5 buts, BTTS) — le plafond
    // strict du plan ne s'applique qu'aux cotes hors de ces plages
    // contrôlées. EXACT_SCORE et PREMIUM sont donc tous deux exemptés.
    if (bet.odd > maxLeg && bet.tier !== 'EXACT_SCORE' && bet.tier !== 'PREMIUM') return false;
    // 14/11 (James) : palier 3 (grosse cote) — chaque selection a au moins cette cote (1,25), pour
    // viser 20+ avec des pronostics plus grands (2,10 · 1,70 · 1,90…) au lieu d'empiler des 1,20. Parmi ces
    // cotes, la fiabilite decide toujours (meme tri). Absent = comportement d'avant (paliers 1 et 2).
    if (options.coteMinSelection && bet.odd < options.coteMinSelection && bet.tier !== 'EXACT_SCORE') return false;
    // 05/12 : palier 1/2 réuni — un seul « Plus de 2.5 buts » par fiche.
    if (options.unPlus25ParFiche && estPlus25(bet) && selections.some(estPlus25)) return false;
    if (options.uneFamilleParFiche && selections.some(s => famillePronostic(s) === famillePronostic(bet))) return false;   // 19/12
    if (options.unVictoireParFiche && estVictoire(bet) && selections.some(estVictoire)) return false;
    if (options.maxVictoiresParFiche && estVictoire(bet) && selections.filter(estVictoire).length >= options.maxVictoiresParFiche) return false;
    if (options.maxHautsParFiche && estHautParNature(bet) && selections.filter(estHautParNature).length >= options.maxHautsParFiche) return false;
    // 19/12 (James : « avec 3 matchs pas de victoire ou BTTS », puis « que des sûrs dans 3 matchs palier 1 ») : au palier 1,
    // un pronostic haut (victoire, BTTS, plus/moins de 2,5) seulement dans une fiche de 2 matchs — jamais en 3e pronostic,
    // et jamais de 3e pronostic à côté d'un haut. Une fiche de 3 matchs = 3 pronostics sûrs.
    // 19/12 (James : « avec deux matchs BTTS ou victoire ou 2.5+ cote max 1.60 », puis « 1.65 max plutôt ») : au palier 1, un
    // pronostic haut ne dépasse jamais coteMaxHaut (1,65), secours compris.
    if (options.coteMaxHaut && estHautParNature(bet) && bet.odd > options.coteMaxHaut + 1e-9) return false;
    // 21/12 (règles de Muse validées par James) : paliers 1 et 2 — cote de chaque pronostic 2,00 au plus, victoire 2,20 au plus.
    if (options.coteMaxPari && bet.odd > (estVictoire(bet) ? (options.coteMaxVictoire || options.coteMaxPari) : options.coteMaxPari) + 1e-9) return false;
    if (options.hautsADeuxSeulement && selections.length >= 2 && (estHautParNature(bet) || selections.some(estHautParNature))) return false;
    // 19/12 (palier 1, formats « duo » / « mixte ») : exactement UN pronostic haut, d'au moins coteMinHaut ; la dernière place
    // lui est réservée s'il n'est pas encore là. Les autres sont des pronostics sûrs (jamais un deuxième haut).
    if (options.unHautObligatoire) {
      const haut = estHautParNature(bet), dejaHaut = selections.some(estHautParNature);
      if (haut && (dejaHaut || bet.odd < (options.coteMinHaut || 0))) return false;
      if (!haut && !dejaHaut && selections.length >= MAX_SELECTIONS - 1) return false;
      if (!haut && options.coteMinSur && bet.odd < options.coteMinSur - 1e-9) return false;
      // le pronostic sûr doit laisser la cote 2 atteignable avec un haut d'au plus coteMaxHaut (2 / 1,65 -> sûr d'au moins 1,22).
      if (!haut && !dejaHaut && options.coteMaxHaut && selections.length === MAX_SELECTIONS - 2 && coteTotale * bet.odd * options.coteMaxHaut < cibleMin - 1e-9) return false;
      // dernière place : elle doit amener la fiche à sa cote minimale (2), sinon on cherche un autre pronostic.
      if (selections.length >= MAX_SELECTIONS - 1 && coteTotale * bet.odd < cibleMin - 1e-9) return false;
    }
    // ANTI-DOUBLON EN CHAÎNE (11/09, demande explicite de James) — deux
    // règles distinctes, toutes deux dures (jamais un simple malus, la
    // répétition visible de cotes identiques est un défaut d'affichage, pas
    // un arbitrage de fiabilité) :
    //   1. jamais plus de MAX_MEME_COTE_PAR_FICHE occurrences de la même
    //      cote exacte dans une fiche ;
    //   2. jamais plus de MAX_MEME_COTE_CONSECUTIVES sélections d'affilée à
    //      la même cote (les légs sont affichés dans l'ordre d'ajout).
    const cleCote = clefCote(bet.odd);
    if (!varieteSouple) {
      if ((cotesUtilisees.get(cleCote) || 0) >= MAX_MEME_COTE_PAR_FICHE) return false;
      let consecutives = 0;
      for (let i = selections.length - 1; i >= 0 && clefCote(selections[i].odd) === cleCote; i--) consecutives++;
      if (consecutives >= MAX_MEME_COTE_CONSECUTIVES) return false;
    }
    const plafondMarche = PLAFOND_PAR_MARCHE[bet.market] || MAX_PAR_MARCHE;
    if ((marchesUtilises[bet.market] || 0) >= plafondMarche) return false;
    if ((championnatsUtilises[bet.league] || 0) >= MAX_PAR_CHAMPIONNAT) return false;
    if (selections.length >= MAX_SELECTIONS) return false;
    if (coteTotale * bet.odd > cibleMax * 1.05) return false; // petite marge, jamais dépasser franchement
    selections.push(bet);
    matchsUtilises.add(bet.fixtureId);
    marchesUtilises[bet.market] = (marchesUtilises[bet.market] || 0) + 1;
    championnatsUtilises[bet.league] = (championnatsUtilises[bet.league] || 0) + 1;
    if (bet.equipeDomicileId != null) equipesUtilisees.set(bet.equipeDomicileId, (equipesUtilisees.get(bet.equipeDomicileId) || 0) + 1);
    if (bet.equipeExterieurId != null) equipesUtilisees.set(bet.equipeExterieurId, (equipesUtilisees.get(bet.equipeExterieurId) || 0) + 1);
    // État de variation de la fiche en cours — lu par scoreDynamique au
    // tour suivant de la boucle greedy, jamais persisté au-delà de la fiche.
    cotesUtilisees.set(cleCote, (cotesUtilisees.get(cleCote) || 0) + 1);
    const bande = bandeCote(bet.odd);
    bandesUtilisees.set(bande, (bandesUtilisees.get(bande) || 0) + 1);
    // Incrément cohérent avec la restriction ci-dessus : ne compte que
    // l'usage en zone Palier 1/2, jamais pollué par les fiches à cote
    // haute (exemptées du plafond, elles ne doivent pas non plus fausser
    // le compteur d'une future fiche Palier 1/2 dans la même journée).
    marchesUtiliseesJour.set(bet.market, (marchesUtiliseesJour.get(bet.market) || 0) + 1);   // 16/10 : toutes fiches
    coteTotale *= bet.odd;
    return true;
  }

  // NOTE : plus d'insertion de score exact ici (voir commentaire plus haut).
  // 1 buteur max, seulement si le plan l'autorise et joueur pas déjà utilisé
  // ailleurs aujourd'hui
  if (autoriseScoreExact) {
    for (const b of buteurs) {
      if (tenterAjout(b)) { buteursUtilises.add(b.pick); break; }
    }
  }
  // Boucle UNIQUE (retour explicite de James, 04/09, en concertation avant
  // implémentation) — remplace les deux phases précédentes (premium puis
  // safe, quotas fixes). L'ordre est décidé par meilleurParMatch
  // ci-dessus (fiabilité réelle + poids de progression selon la cible) —
  // jamais une catégorie qui décide à la place de l'analyse. Le garde-fou
  // sur le nombre de sélections PREMIUM (petites cibles) a été retiré le
  // 06/09 (voir plus bas) — la fiabilité seule décide désormais, sans
  // compteur arbitraire.
  // RETIRÉ (06/09, demande explicite de James : "il faut enlever les
  // restrictions aussi pour le nombre de sélection premium dans une
  // fiche" — "dans chaque match il y a toujours des gros cotes un peu
  // fiable aussi"). AVANT, au-delà de MAX_PREMIUM_PETITE_CIBLE (2)
  // sélections PREMIUM sur une petite cible, les candidats PREMIUM
  // suivants étaient sautés. Ce garde-fou est supprimé : un candidat
  // PREMIUM est choisi ou non uniquement sur sa fiabilité réelle
  // (meilleurParMatch, scoreFiabilite par équipe/match/championnat,
  // inchangé) — jamais sur un simple compteur arbitraire.
  let premCount = 0;
  // MODIFIÉ (06/09, demande explicite de James) : AVANT, la boucle
  // s'arrêtait dès que coteTotale atteignait cibleMin (15 pour le palier
  // 3) — c'est la VRAIE raison pour laquelle la cote ne dépassait quasi
  // jamais 15-20, même avec beaucoup de matchs disponibles : rien ne la
  // poussait plus loin. Avec options.pousserVersCibleMax=true (utilisé
  // uniquement par le palier "garantie 50+", voir plus bas, jamais par
  // défaut), cet arrêt anticipé est désactivé : la boucle continue
  // d'ajouter des sélections DÉJÀ TRIÉES PAR FIABILITÉ (aucune sélection
  // de moindre qualité ajoutée pour "faire du chiffre" — c'est le même
  // pool analysé, juste utilisé plus en profondeur) jusqu'à cibleMax, la
  // limite de sélections, ou l'épuisement du pool.
  const arretAnticipeActif = !options.pousserVersCibleMax;
  // REMPLACÉ (11/09, correctif répétition de cotes) : la boucle parcourait
  // UNE SEULE FOIS une liste triée d'avance, donc l'ordre ne pouvait pas
  // tenir compte de ce qui venait déjà d'être retenu dans la fiche. Elle est
  // maintenant re-classée à chaque itération avec scoreDynamique, qui ajoute
  // au score de base deux malus dépendant de l'état RÉEL de la fiche en
  // cours (bande de cote déjà représentée, marché déjà représenté). Le
  // critère de fond reste identique — la fiabilité mesurée décide toujours,
  // ces malus ne font que départager des candidats de qualité proche.
  // Coût : O(n²) sur un pool de quelques dizaines de candidats, négligeable
  // devant un seul appel réseau /odds.
  const restants = candidats.slice();
  const scoreDynamique = b => {
    let s = score(b);
    s -= MALUS_BANDE_REPETEE * (bandesUtilisees.get(bandeCote(b.odd)) || 0);
    s -= MALUS_MARCHE_DANS_FICHE * (marchesUtilises[b.market] || 0);
    return s;
  };
  while (selections.length < MAX_SELECTIONS) {
    if (arretAnticipeActif && selections.length >= Math.max(2, options.minSelections || 0) && coteTotale >= cibleMin) break;
    restants.sort((a, b) => {
      if (tardifsEnDernier && estMatchClubTardif(a) !== estMatchClubTardif(b)) return estMatchClubTardif(a) ? 1 : -1; // 05/12
      if (a.prioritaire !== b.prioritaire) return a.prioritaire ? -1 : 1;
      return scoreDynamique(b) - scoreDynamique(a);
    });
    let ajoute = false;
    // Passage 1 : règles de variation actives. Passage 2 (uniquement si le
    // premier n'a rien pu retenir) : règles de variation neutralisées, pour
    // ne jamais perdre un match à cause d'une simple répétition de cote.
    // 05/12 : palier 1/2 réuni (poussé vers 15) — jamais de passage souple : la fiche s'arrête plutôt que de répéter une cote.
    for (const souple of (options.coteJamaisRepetee ? [false] : [false, true])) {
      varieteSouple = souple;
      for (let i = 0; i < restants.length; i++) {
        if (tenterAjout(restants[i])) {
          if (restants[i].tier === 'PREMIUM') premCount++;
          restants.splice(i, 1);
          ajoute = true;
          break;
        }
      }
      if (ajoute) break;
    }
    varieteSouple = false;
    // Aucun candidat du pool n'a pu être accepté, même règles de variation
    // neutralisées : ce sont donc les vraies contraintes qui bloquent, et
    // aucun passage suivant ne pourrait réussir non plus. Garantit la
    // terminaison sans compteur d'itérations arbitraire.
    if (!ajoute) break;
  }

  // Score de confiance = moyenne des scoreFiabilite des légs retenus.
  // AMÉLIORÉ (session suivante) : utilisait avant uniquement 1/cote (+
  // léger mélange BSD pour le 1X2) — ignorait complètement le vrai taux de
  // réussite historique déjà calculé pour la SÉLECTION des légs
  // (scoreFiabilite, voir annoterPoolAvecFiabilite). Le chiffre affiché à
  // l'abonné reflète maintenant la même donnée que celle qui a guidé le
  // choix des légs — jamais deux confiances différentes pour une même
  // fiche. bet.scoreFiabilite absent (repli 1/cote) → comportement
  // identique à avant pour ce leg précis.
  const confiance = selections.length
    ? Math.round(100 * selections.reduce((s, b) => {
        const base = (b.scoreFiabilite != null) ? b.scoreFiabilite : (1 / b.odd);
        const prob = (b.bsdProbImplicite != null)
          ? (base * 0.75 + b.bsdProbImplicite * 0.25)
          : base;
        return s + prob;
      }, 0) / selections.length)
    : 0;

  return {
    selections,
    coteTotale: Math.round(coteTotale * 100) / 100,
    confiance,
    // CHANGÉ (session suivante, décision explicite de James — inverse la
    // règle du 28/08) : cibleMin reste utilisé PLUS HAUT pour VISER la
    // vraie cote cible pendant la construction (boucle unique guidée par
    // l'analyse ci-dessus, inchangée dans son principe) — un jour riche en
    // matchs, le résultat atteint donc toujours sa vraie plage
    // normalement. Mais cibleMin ne REJETTE plus le résultat s'il n'est
    // pas atteint : seul le plafond du plan (cibleMax) reste une limite
    // stricte. La seule vraie raison qu'un plan reste sans fiche devient
    // "moins de 2 sélections utilisables dans tout le pool", jamais "la
    // cote atteinte est jugée trop basse". min_odd_exempted (publierFiche)
    // continue de signaler honnêtement quand ce cas se produit.
    valide: selections.length >= Math.max(2, options.minSelections || 0) && coteTotale <= cibleMax && (!options.unHautObligatoire || selections.filter(estHautParNature).length === 1)
  };
}

/**
 * Fiche "score exact" dédiée — jamais mélangée avec d'autres marchés.
 * 3 à 6 sélections, toutes score exact, une par match distinct.
 * Réservée aux plans score-exact ; s'ajoute à la fiche normale du même
 * plan (ne la remplace pas — confirmé par James).
 */
// ============================================================================
// FRÉQUENCES RÉELLES DES SCORES EXACTS (ajouté 11/09)
// ----------------------------------------------------------------------------
// Distribution empirique des scores finals en football de clubs (grands
// championnats européens et sud-américains, toutes compétitions confondues).
// Valeurs stables d'une saison à l'autre — c'est une propriété du sport, pas
// une donnée de marché, donc aucune source externe ni quota API n'est requis.
// Utilisée UNIQUEMENT pour départager des scores déjà validés par le profil
// réel du match (BTTS / totaux effectivement récupérés pour CE match) :
// jamais pour créer un pronostic à elle seule.
//
// MOTIF : construireFicheScoreExact retenait `correspondants[0]`, c'est-à-dire
// la cote la plus basse parmi les scores compatibles avec le profil. Or le
// profil "BTTS" impose home>0 && away>0, et le score compatible le moins cher
// est TOUJOURS 1:1 — coté ~6.50 par presque tous les bookmakers. D'où les
// fiches observées en production : 1:1 @ 6.50, 1:1 @ 6.50, 1:1 @ 6.50.
// Le score le moins cher n'est pas forcément le plus probable pour un match
// donné ; pondérer par la fréquence réelle rétablit un vrai arbitrage.
const FREQUENCE_SCORES = {
  '1:1': 0.115, '1:0': 0.095, '2:1': 0.090, '0:0': 0.075, '2:0': 0.070,
  '0:1': 0.062, '1:2': 0.055, '2:2': 0.040, '3:1': 0.035, '0:2': 0.030,
  '3:0': 0.030, '1:3': 0.022, '3:2': 0.018, '2:3': 0.015, '4:1': 0.012,
  '4:0': 0.012, '0:3': 0.012, '1:4': 0.006, '3:3': 0.006, '4:2': 0.007,
  '2:4': 0.005, '0:4': 0.004, '5:0': 0.004, '5:1': 0.004
};
const FREQUENCE_SCORE_MAX = 0.115; // 1:1, le score le plus fréquent
const FREQUENCE_SCORE_INCONNUE = 0.003; // score hors table (très rare) — jamais 0, jamais surévalué

function libelleScoreExact(pick) {
  const m = /(\d+):(\d+)/.exec(String(pick || ''));
  return m ? `${m[1]}:${m[2]}` : null;
}
function frequenceScoreExact(pick) {
  const cle = libelleScoreExact(pick);
  return (cle && FREQUENCE_SCORES[cle] != null) ? FREQUENCE_SCORES[cle] : FREQUENCE_SCORE_INCONNUE;
}
// Arbitrage entre deux signaux indépendants, jamais un seul :
//  - 60 % la fréquence statistique réelle du score (normalisée sur 1:1) ;
//  - 40 % la probabilité implicite du bookmaker pour CE match précis
//    (1/cote, normalisée sur la borne haute de la plage retenue, cote 4.0).
// Un score rare reste donc écartable même si sa cote est attractive, et un
// score fréquent reste écartable si le bookmaker le juge improbable ici.
function scoreScoreExact(b) {
  const freq = frequenceScoreExact(b.pick) / FREQUENCE_SCORE_MAX;
  const probImplicite = Math.min(1, (1 / b.odd) / 0.25);
  return 0.6 * freq + 0.4 * probImplicite;
}

function construireFicheScoreExact(pool, plan, options) {
  options = options || {};
  if (!plan.includes_exact_score) return { selections: [], coteTotale: 0, confiance: 0, valide: false };

  // cibleMinOverride (26/08, demande explicite de James : "toujours au
  // moins une fiche par plan, meme les jours pauvres, sans respecter le
  // minimum — SEULEMENT les jours pauvres"). Meme mecanisme que pour la
  // fiche normale (voir essayer() dans le handler) : 1er essai avec la
  // vraie cible du plan, repli sur un plancher tres bas si invalide. Le
  // nombre MINIMUM de selections (3) et le MAXIMUM du plan, eux, restent
  // toujours stricts — jamais assouplis, meme en repli.
  const cibleMin = options.cibleMinOverride != null
    ? Number(options.cibleMinOverride)
    : (plan.min_total_odd != null ? Number(plan.min_total_odd) : 1.5);
  const cibleMax = options.cibleMaxOverride != null
    ? Number(options.cibleMaxOverride)
    : (plan.max_total_odd != null ? Number(plan.max_total_odd) : 999);

  // Extrait home/away d'un pick "Score exact : X:Y".
  function parseScore(pick) {
    const m = /(\d+):(\d+)/.exec(String(pick));
    return m ? { home: parseInt(m[1], 10), away: parseInt(m[2], 10) } : null;
  }

  // ============================================================================
  // PROFIL COMPOSITE DU MATCH (13/09) — REMPLACE l'ancien profil() à label
  // unique. Trois défauts structurels de l'ancienne version, tous constatés
  // sur les fiches réellement publiées les 11, 12 et 13/09 (100 % perdantes) :
  //
  //  1) Il renvoyait UN SEUL label et s'arrêtait au premier trouvé (BTTS,
  //     sinon Moins, sinon Plus). Un match ayant à la fois BTTS et "Moins de
  //     2.5 buts" retournait 'BTTS', et l'information "peu de buts" était
  //     jetée : correspond() n'imposait plus que home>0 && away>0, ce qui
  //     laisse passer 3:2, 2:3, 4:1.
  //  2) Il ignorait TOTALEMENT mk_1x2 et mk_double_chance, pourtant déjà
  //     présents dans le pool pour le même match. C'est la cause directe de
  //     la contradiction du 13/09 : le bot avait lu "Victoire : Home" sur
  //     Independiente — San Lorenzo et a quand même choisi 0:1.
  //  3) correspond() filtrait très peu : 'PEU_DE_BUTS' acceptait tout total
  //     <= 2, soit six scores distincts (0:0, 1:0, 0:1, 1:1, 2:0, 0:2).
  //
  // La version composite lit TOUS les axes disponibles pour ce match — et
  // uniquement des données DÉJÀ récupérées (aucun appel API, aucun quota
  // supplémentaire) :
  //   direction  <- mk_1x2 puis, à défaut, mk_double_chance
  //   btts       <- mk_btts SAFE
  //   volumeMax  <- mk_total_buts SAFE "Moins de X"    (total <= floor(X))
  //   volumeMin  <- mk_total_buts PREMIUM "Plus de X"  (total >= ceil(X))
  //   homeMax    <- mk_total_domicile "Moins de X"     (buts domicile <= floor(X))
  //   awayMax    <- mk_total_exterieur "Moins de X"    (buts extérieur <= floor(X))
  //
  // CHAQUE AXE EST OPTIONNEL et indépendant : un match n'est JAMAIS écarté
  // parce qu'il manque un axe. C'est le point capital pour la contrainte
  // posée par James ("il faut pas causer un problème de manque de match, je
  // dois toujours avoir une fiche lorsque des matchs sont dispo") — le
  // composite réduit les SCORES candidats à l'intérieur d'un match, jamais
  // le nombre de matchs exploitables.
  // ============================================================================
  function seuilsMoins(marche, fixtureId, prefixe) {
    const re = prefixe ? new RegExp('^' + prefixe + '\\s*:\\s*Moins') : /^Moins/;
    const vals = pool
      .filter(b => b.fixtureId === fixtureId && b.market === marche && re.test(b.pick))
      .map(b => { const m = /Moins de ([\d.]+) buts/.exec(String(b.pick)); return m ? parseFloat(m[1]) : null; })
      .filter(v => v != null);
    return vals.length ? Math.min.apply(null, vals) : null;
  }

  function profilComposite(fixtureId) {
    const p = { direction: null, btts: false, volumeMax: null, volumeMin: null, homeMax: null, awayMax: null, reel: false };
    const dans = m => pool.filter(b => b.fixtureId === fixtureId && b.market === m);

    const victoire = dans('mk_1x2').find(b => /Victoire\s*:\s*(Home|Away)/i.test(b.pick));
    if (victoire) {
      p.direction = /Home/i.test(victoire.pick) ? 'HOME' : 'AWAY';
      p.reel = true;
    } else {
      const dc = dans('mk_double_chance')[0];
      if (dc) {
        const val = String(dc.pick).replace('Double chance : ', '').trim();
        if (val === 'X1') { p.direction = 'NON_AWAY'; p.reel = true; }
        else if (val === 'X2') { p.direction = 'NON_HOME'; p.reel = true; }
      }
    }

    if (dans('mk_btts').some(b => b.tier === 'SAFE' && /Oui/i.test(b.pick))) { p.btts = true; p.reel = true; }

    const under = seuilsMoins('mk_total_buts', fixtureId, null);
    if (under != null) { p.volumeMax = Math.floor(under); p.reel = true; }

    const over = dans('mk_total_buts')
      .filter(b => b.tier === 'PREMIUM' && /^Plus/.test(b.pick))
      .map(b => { const m = /Plus de ([\d.]+) buts/.exec(String(b.pick)); return m ? parseFloat(m[1]) : null; })
      .filter(v => v != null);
    if (over.length) { p.volumeMin = Math.ceil(Math.max.apply(null, over)); p.reel = true; }

    const hMax = seuilsMoins('mk_total_domicile', fixtureId, 'Domicile');
    if (hMax != null) { p.homeMax = Math.floor(hMax); p.reel = true; }
    const aMax = seuilsMoins('mk_total_exterieur', fixtureId, 'Extérieur');
    if (aMax != null) { p.awayMax = Math.floor(aMax); p.reel = true; }

    return p;
  }

  function correspondComposite(score, p, strict) {
    if (!score || !p) return true;
    if (p.direction) {
      if (p.direction === 'HOME' && !(score.home > score.away)) return false;
      if (p.direction === 'AWAY' && !(score.away > score.home)) return false;
      if (p.direction === 'NON_AWAY' && !(score.home >= score.away)) return false;
      if (p.direction === 'NON_HOME' && !(score.away >= score.home)) return false;
    }
    if (!strict) return true;
    const total = score.home + score.away;
    if (p.btts && !(score.home > 0 && score.away > 0)) return false;
    if (p.volumeMax != null && total > p.volumeMax) return false;
    if (p.volumeMin != null && total < p.volumeMin) return false;
    if (p.homeMax != null && score.home > p.homeMax) return false;
    if (p.awayMax != null && score.away > p.awayMax) return false;
    return true;
  }

  // ============================================================================
  // BANDE DE COTE PRÉFÉRENTIELLE (13/09, point "3c") — les candidats extraits
  // vont de 4.0 à 15.0. Un score coté 12.00 vaut ~8 % de probabilité
  // implicite : le retenir fait mécaniquement chuter la fiche entière. La
  // bande 4.0-8.0 garde les scores les plus probables. C'est une
  // PRÉFÉRENCE de passe, jamais un filtre d'extraction.
  // ============================================================================
  const BANDE_COTE_MIN = 4.0;
  const BANDE_COTE_MAX = 8.0;
  const dansBande = b => b.odd >= BANDE_COTE_MIN && b.odd <= BANDE_COTE_MAX;

  const parFixture = {};
  // Match déjà utilisé dans une AUTRE fiche publiée aujourd'hui (28/08,
  // même règle que construireFiche) — un score exact sur un match déjà
  // "V1" ou "X2" ailleurs serait tout aussi contradictoire aux yeux d'un
  // abonné. Filtré ici, avant même le calcul du profil BTTS/totaux.
  const fixturesExclues = options.fixturesExclues || new Set();
  pool.filter(b => b.tier === 'EXACT_SCORE' && !fixturesExclues.has(b.fixtureId)).forEach(b => {
    (parFixture[b.fixtureId] = parFixture[b.fixtureId] || []).push(b);
  });
  // CHANGÉ (11/09) : `meilleur` ne retient plus UN candidat par match mais
  // jusqu'à MAX_SCORES_PAR_MATCH, classés par scoreScoreExact — la règle
  // "jamais deux fois le même score dans une fiche" (plus bas) a ainsi une
  // vraie alternative sur le même match au lieu d'exclure le match.
  // 5 = exactement le nombre de candidats que extraireMarchesFoot conserve
  // par match (slice(0, 5)) : on n'en jette donc aucun ici. Descendre plus
  // bas réduisait mécaniquement le nombre de matchs exploitables dès que les
  // scores les mieux classés étaient déjà pris ailleurs dans la fiche.
  const MAX_SCORES_PAR_MATCH = 5;
  const meilleur = {};

  // ============================================================================
  // NIVEAUX DE CORROBORATION (13/09) — REMPLACE l'exclusion anticipée du match.
  //
  // ANCIEN COMPORTEMENT : un match sans profil (et sans historique suffisant)
  // était supprimé de `meilleur`, donc définitivement perdu pour la fiche.
  // C'est ce qui pouvait aboutir à zéro fiche publiable certains jours.
  //
  // NOUVEAU : AUCUN match n'est jamais supprimé ici. Chaque candidat reçoit
  // un niveau, et ce sont les PASSES de remplissage (plus bas) qui décident
  // jusqu'où descendre. La dernière passe accepte le niveau 4, c'est-à-dire
  // exactement ce que l'ancien code acceptait en dernier recours — la
  // garantie demandée par James ("je dois toujours avoir une fiche lorsque
  // des matchs sont dispo") est donc structurelle, pas espérée.
  //
  //   niveau 0 : profil composite complet respecté ET cote dans la bande 4-8
  //   niveau 1 : profil composite complet respecté, cote hors bande
  //   niveau 2 : seule la direction (1X2 / double chance) est respectée
  //   niveau 3 : aucun profil du match, mais VRAI historique mesuré
  //              (echantillonReel >= SEUIL_MIN_FIABILITE) — c'est le "repli
  //              historique" du 04/09, désormais isolé (voir maxSansProfil)
  //   niveau 4 : aucune corroboration — dernier recours
  //   niveau 5 : le score CONTREDIT la direction lue sur ce match — relégué
  //              à l'ultime passe, atteinte uniquement quand c'est publier
  //              ça ou ne rien publier du tout (mesuré sur 3000 pools
  //              simulés : les interdire complètement coûtait 92 fiches sur
  //              3000, soit 3 % des jours sans fiche score exact).
  //
  // `_sansProfil` marque les niveaux 3 et 4 : la fiabilité invoquée est celle
  // du couple championnat+marché, PAS celle de ce score sur ce match précis.
  // C'est le point "3b" : les passes limitent combien de telles sélections
  // peuvent entrer dans une même fiche.
  // ============================================================================
  function niveauCandidat(b, prof) {
    const score = parseScore(b.pick);
    if (prof && prof.reel) {
      if (correspondComposite(score, prof, true)) return dansBande(b) ? 0 : 1;
      if (correspondComposite(score, prof, false)) return 2;
    }
    if (prof && prof.direction && !correspondComposite(score, prof, false)) return 5;
    const aHistorique = b.tauxReel != null && b.echantillonReel != null
      && b.echantillonReel >= SEUIL_MIN_FIABILITE;
    return aHistorique ? 3 : 4;
  }

  Object.entries(parFixture).forEach(([fixtureId, candidats]) => {
    const prof = profilComposite(Number(fixtureId));
    meilleur[fixtureId] = candidats
      .map(b => {
        const niveau = niveauCandidat(b, prof);
        return Object.assign({}, b, { _niveau: niveau, _sansProfil: niveau >= 3 });
      })
      .sort((a, b) => (a._niveau - b._niveau) || (scoreScoreExact(b) - scoreScoreExact(a)))
      .slice(0, MAX_SCORES_PAR_MATCH);
  });

  const groupes = Object.values(meilleur)
    .filter(g => Array.isArray(g) && g.length)
    .sort((a, b) => scoreScoreExact(b[0]) - scoreScoreExact(a[0]));

  // Partie 1/2/4 : "même fiche exacte répétée plusieurs fois → toujours
  // interdit" (contrairement à la limite d'apparition par équipe, cette
  // règle-ci S'APPLIQUE au score exact — seule la Partie 3 est exemptée).
  const selectionsExclues = options.selectionsExclues || new Set();

  // Mode "nombre de matchs" (27/08, demande explicite de James pour le
  // bouton admin GÉNÉRER SCORE EXACT) : l'admin choisit directement COMBIEN
  // de matchs inclure (3 à 6), au lieu d'une cote cible — le principe de
  // sélection reste identique (profil du match, cote la plus basse dans ce
  // profil, jamais de sélection déjà utilisée). cibleMax reste un plafond
  // de SÉCURITÉ (le trigger base le refuserait de toute façon), jamais le
  // critère d'arrêt dans ce mode. Comportement PAR COTE (défaut) inchangé
  // quand cette option est absente.
  // PLAFOND ABAISSÉ À 3 (13/09, décision explicite de James après constat que
  // 100 % des fiches score exact publiées échouaient). Motif purement
  // arithmétique, pas un défaut de sélection : chaque sélection score exact
  // vaut au mieux ~12-16 % de probabilité réelle (1:1, le score le plus
  // fréquent du football, coté ~6.00). Une fiche de 5 sélections vaut donc
  // ~0,01 % (1 chance sur 10 000, cote observée 30 240 le 12/09) ; à 3
  // sélections on remonte à ~0,3 % (1 sur 350), soit ~30x plus de fiches
  // validées pour une cote qui reste attractive (~250-350).
  // Le minimum structurel de 3 est INCHANGÉ : min et max coïncident
  // désormais, la fiche fait exactement 3 sélections ou n'est pas publiée.
  // Le mode admin "nombre de matchs" est borné au même plafond — demander 5
  // ou 6 depuis le panneau admin donne 3 (le libellé "3 à 6" de l'interface
  // admin a déjà été corrigé dans index.html, hors périmètre ici).
  const nombreCible = options.nombreMatchsOverride != null
    ? Math.max(3, Math.min(3, Math.round(Number(options.nombreMatchsOverride))))
    : null;

  const selections = [];
  let coteTotale = 1.0;
  // RÉÉCRIT (11/09, demande explicite : "des scores exacts variés selon de
  // vraies probabilités statistiques"). Deux règles de variation s'ajoutent
  // à la construction incrémentale existante, sans rien changer aux bornes
  // du plan ni au minimum structurel de 3 sélections :
  //   - un même score (ex. 1:1) n'apparaît qu'UNE fois par fiche ;
  //   - une même cote exacte n'apparaît qu'une fois (assoupli à deux dans la
  //     seconde passe ci-dessous si la fiche n'atteint pas 3 sélections —
  //     mieux vaut une légère répétition qu'aucune fiche publiée, principe
  //     déjà retenu partout ailleurs dans ce bot).
  const scoresUtilises = new Set();
  const cotesUtiliseesSE = new Map();
  const clefCoteSE = odd => Math.round(odd * 100);

  function remplir(maxMemeCote, autoriserScoreRepete, limite, niveauMax, maxSansProfil) {
    if (niveauMax == null) niveauMax = 4;
    if (maxSansProfil == null) maxSansProfil = 99;
    for (const groupe of groupes) {
      if (selections.length >= limite) break;
      for (const b of groupe) {
        if (selections.indexOf(b) !== -1) continue;
        if ((b._niveau != null ? b._niveau : 4) > niveauMax) continue;
        if (b._sansProfil && selections.filter(x => x._sansProfil).length >= maxSansProfil) continue;
        if (selectionsExclues.has(`${b.fixtureId}|${b.market}|${b.pick}`)) continue;
        if (selections.some(x => x.fixtureId === b.fixtureId)) continue; // jamais deux scores sur le même match
        const lib = libelleScoreExact(b.pick);
        if (!autoriserScoreRepete && lib && scoresUtilises.has(lib)) continue;
        const cle = clefCoteSE(b.odd);
        if ((cotesUtiliseesSE.get(cle) || 0) >= maxMemeCote) continue;
        // Plus de tri par cote croissante ici : on ne peut donc plus arrêter
        // au premier dépassement, on saute ce candidat et on continue.
        if (coteTotale * b.odd > cibleMax * 1.05) continue;
        selections.push(b);
        coteTotale *= b.odd;
        if (lib) scoresUtilises.add(lib);
        cotesUtiliseesSE.set(cle, (cotesUtiliseesSE.get(cle) || 0) + 1);
        break;
      }
    }
  }

  // CORRIGÉ (11/09, retour explicite de James, deux points distincts) :
  //
  //  a) "Pourquoi jamais plus de 3 score exact ? C'est toujours 3 alors que
  //     le max est 6." — CAUSE TROUVÉE, antérieure à la variation des cotes :
  //     la boucle contenait `if (!nombreCible && selections.length >= 3 &&
  //     coteTotale >= cibleMin) break;`. Le cibleMin du plan rang 3 est
  //     franchi dès 3 scores exacts (3 x ~6.50 = ~274, très au-dessus du
  //     minimum configuré), donc cette condition était TOUJOURS vraie à la
  //     3e sélection : la fiche s'arrêtait là pour une raison arithmétique,
  //     jamais par manque de matchs ni par choix de qualité. Condition
  //     supprimée — la génération automatique remplit désormais jusqu'à 6
  //     (le maximum déjà documenté) tant que des matchs corroborés restent.
  //     Le mode "nombre de matchs" de l'admin (nombreMatchsOverride) est
  //     inchangé et reste prioritaire.
  //
  //  b) "Il faut jamais refuser de créer des score exact, pas d'interdiction
  //     de création" + "c'est pas un problème d'avoir 3 score 1-1 [si c'est
  //     le plus fiable], mais toujours répéter cela est mal." — l'unicité du
  //     score redevient une PRÉFÉRENCE, jamais une interdiction. Trois
  //     passages successifs, du plus varié au plus permissif ; on s'arrête au
  //     premier qui donne une fiche publiable. La fiabilité reste ce qui
  //     classe les candidats (scoreScoreExact), la variation ne fait que
  //     départager à fiabilité comparable.
  // Objectif normal : 3 sélections (nouveau maximum, voir le commentaire de
  // nombreCible plus haut) avec des scores tous différents, ou le nombre
  // exact demandé par l'admin (lui aussi plafonné à 3).
  const CIBLE_SELECTIONS = nombreCible || 3;
  // Seuil de déclenchement des replis : le minimum structurel de 3, ou le
  // nombre exact demandé en mode admin. Les replis ne servent QU'À rendre la
  // fiche publiable — ils ne remontent jamais jusqu'à 6 en répétant des
  // scores, sinon on retomberait exactement sur le défaut signalé.
  const SEUIL_REPLI = nombreCible || 3;
  // ============================================================================
  // CASCADE DE 7 PASSES (13/09) — du plus exigeant au dernier recours. On
  // s'arrête dès que la fiche atteint SEUIL_REPLI (3). Chaque passe ne fait
  // qu'AJOUTER aux sélections déjà retenues.
  //
  // GARANTIE DEMANDÉE PAR JAMES ("je dois toujours avoir une fiche lorsque
  // des matchs sont dispo") : la passe 7 est au moins aussi permissive que
  // l'ancien dernier recours (niveau 4 = aucune corroboration exigée,
  // scores et cotes répétables, aucune limite sur le repli historique). Le
  // nouveau code ne peut donc JAMAIS publier moins de fiches que l'ancien.
  // ============================================================================
  remplir(1, false, CIBLE_SELECTIONS, 0, 0);
  if (selections.length < SEUIL_REPLI) remplir(1, false, CIBLE_SELECTIONS, 1, 0);
  if (selections.length < SEUIL_REPLI) remplir(1, false, CIBLE_SELECTIONS, 2, 0);
  if (selections.length < SEUIL_REPLI) remplir(2, false, SEUIL_REPLI, 3, 1);
  if (selections.length < SEUIL_REPLI) remplir(2, false, SEUIL_REPLI, 4, 1);
  // Passe 6, dernier recours : le même score peut revenir (ex. 1:1 sur trois
  // matchs où il est réellement le plus fiable). Mieux vaut cette fiche
  // qu'aucune fiche — "jamais d'interdiction de création". Équivalent exact
  // de l'ancien remplir(6, true).
  if (selections.length < SEUIL_REPLI) remplir(6, true, SEUIL_REPLI, 4, 99);
  // Passe 7, ultime — n'accepte les scores qui contredisent la direction du
  // match (niveau 5) que si la fiche n'est toujours pas complétable
  // autrement. Sans cette passe, 92 fiches sur 3000 pools simulés
  // disparaissaient (voir niveauCandidat).
  if (selections.length < SEUIL_REPLI) remplir(6, true, SEUIL_REPLI, 5, 99);

  // En mode "nombre de matchs" : valide dès 3 sélections minimum (règle
  // structurelle jamais assouplie), même si moins que demandé faute de
  // matchs disponibles — best-effort, jamais de fiche inventée pour
  // atteindre pile le nombre choisi (même philosophie que le reste du site).
  // CHANGÉ (session suivante, même règle que construireFiche) : cibleMin
  // ne bloque plus dans les deux modes — seul le plafond compte.
  const valide = selections.length >= 3 && coteTotale <= cibleMax * 1.05;

  // AMÉLIORÉ (session suivante) : même principe que construireFiche —
  // utilise scoreFiabilite (vrai historique quand disponible) plutôt que
  // la seule cote.
  const confiance = selections.length
    ? Math.round(100 * selections.reduce((s, b) => s + (b.scoreFiabilite != null ? b.scoreFiabilite : 1 / b.odd), 0) / selections.length)
    : 0;

  return {
    selections,
    coteTotale: Math.round(coteTotale * 100) / 100,
    confiance,
    valide
  };
}

// ============================================================================
// 7. IDEMPOTENCE — jamais deux fois la même génération pour la même date
// ============================================================================

async function dejaGenereAujourdhui(dateCible) {
  try {
    // CORRIGÉ (20/09) : la vérification ne regardait que le préfixe de code BOT-*, SANS
    // le sport. Or le bot basketball publie AUSSI des codes BOT-...-BASKET-... : dès que
    // la fiche basketball d'une date était publiée (19h Haïti), ce bot football croyait
    // "déjà généré" et s'arrêtait en silence, sans erreur ni fiche (constaté le 20/09 :
    // 0 match trouvé, erreurs vides, aucune fiche football pour le 21/09). La vérification
    // est maintenant limitée aux fiches FOOTBALL (le bot basketball, lui, filtre déjà
    // sur son propre sport). Les fiches manuelles (préfixe ADM) restent ignorées.
    // 20/09 : « déjà généré » = une fiche NORMALE existe. Une fiche score exact SEULE (ex. 21/09 :
    // passage interrompu, ou ancienne règle) ne bloque plus : le bot peut compléter avec la fiche
    // normale visible par tous les plans. Un 2e score exact n'est jamais recréé (contrôle des
    // « -EXACT » existants plus bas) ; les cotes déjà lues sont en cache (peu d'appels API).
    const data = await sbSelect(
      'tickets',
      `select=id&play_date=eq.${dateCible}&sport=eq.foot&code=like.BOT-*&code=not.like.*-EXACT*&limit=1`
    );
    return !!(data && data.length);
  } catch (e) {
    stats.erreurs.push('verif_doublon: ' + e.message);
    return false;
  }
}

// ============================================================================
// 8. ÉCRITURE EN BASE
// ============================================================================

// 21/12 (James) : ce type de fiche est-il en pause de publication automatique pour cette date ?
// Deux réglages (Admin -> Fiches -> Publication automatique) :
//   - bot_pause_publication (play_date, type) : « Éteint ce jour » ;
//   - bot_pause_defaut (type)                 : « Éteint tous les jours » (jusqu'à remise sur Auto).
// En cas d'erreur de lecture : publication NORMALE (jamais de journée sans fiche à cause d'une panne), notée à part
// dans stats.pauseLecture — JAMAIS dans stats.erreurs (la boucle du score exact y lit un échec de publication).
// 22/12 (James) : « Secours : Oui / Non ». sans_secours = true -> la fiche cachée n'a AUCUN secours (secours_at NULL,
// comme « Garder cachée ») : elle ne part jamais seule. Le réglage lu est celui qu'affiche l'admin : « tous les jours »
// d'abord (bot_pause_defaut), sinon « ce jour » (bot_pause_publication). Colonne absente (SQL pas encore exécuté) ou
// erreur de lecture de la colonne -> secours GARDÉ (jamais une journée vide par erreur).
async function lirePauseLigne(table, filtre, type) {
  try {
    const r = await sbSelect(table, `select=type,sans_secours&${filtre}&limit=1`);
    return Array.isArray(r) && r.length ? { pause: true, sansSecours: r[0].sans_secours === true } : { pause: false, sansSecours: false };
  } catch (e) {
    try {
      const r = await sbSelect(table, `select=type&${filtre}&limit=1`);
      return { pause: Array.isArray(r) && r.length > 0, sansSecours: false };
    } catch (e2) {
      stats.pauseLecture = `lecture ${table} (${type}) : ${String(e2.message || e2).slice(0, 160)}`;
      return { pause: false, sansSecours: false };
    }
  }
}
async function lirePausePublication(dateCible, type) {
  const t = encodeURIComponent(type);
  const defaut = await lirePauseLigne('bot_pause_defaut', `type=eq.${t}`, type);
  if (defaut.pause) return defaut;
  return lirePauseLigne('bot_pause_publication', `play_date=eq.${dateCible}&type=eq.${t}`, type);
}
async function estEnPausePublication(dateCible, type) {
  return (await lirePausePublication(dateCible, type)).pause;
}

// 21/12 (James) : heure du SECOURS d'une fiche cachée (FOOT ; basket : voir HEURE_SECOURS_BASKET_HAITI). Si à cette heure aucune autre fiche du même palier n'est
// publiée pour la date, bot-publish-scheduled publie la fiche du bot (jamais une journée sans fiche par oubli).
//   - 21:00 (heure d'Haïti) le jour de création ;
//   - déjà passé (passage tardif) -> maintenant + 30 min ;
//   - jamais après « premier match - 60 min » (basket du soir, match très tôt) ; si c'est déjà passé -> maintenant.
function heureUtcHaiti(isoDate, heure) {
  // Haïti : UTC-5 (hiver) ou UTC-4 (été). On garde le décalage qui redonne bien `heure` en heure d'Haïti.
  const [y, m, d] = isoDate.split('-').map(Number);
  for (const dec of [5, 4]) {
    const c = new Date(Date.UTC(y, m - 1, d, heure + dec, 0, 0));
    const p = partsHaiti(c);
    if (p.iso === isoDate && p.heureNum === heure && p.minuteNum === 0) return c;
  }
  return new Date(Date.UTC(y, m - 1, d, heure + 5, 0, 0));
}
const HEURE_SECOURS_HAITI = 21;
// 22/12 (James) : BASKET -> secours à 13:00 (heure d'Haïti) le JOUR DES MATCHS (dateMatchs), jamais à 21:00 la veille.
// Fiche reportée (créée ce jour-là après 13:00) -> 1 h avant le premier match. Toujours au plus tard 1 h avant le premier match.
const HEURE_SECOURS_BASKET_HAITI = 13;
function calculerSecoursAt(selections, maintenant, dateMatchsBasket) {
  const now = maintenant || new Date();
  const debuts = (selections || []).map(x => Date.parse(x.kickoffUtc)).filter(Number.isFinite);
  let s = dateMatchsBasket ? heureUtcHaiti(dateMatchsBasket, HEURE_SECOURS_BASKET_HAITI) : heureUtcHaiti(partsHaiti(now).iso, HEURE_SECOURS_HAITI);
  if (s.getTime() <= now.getTime()) {
    s = (dateMatchsBasket && debuts.length) ? new Date(Math.min(...debuts) - 60 * 60000) : new Date(now.getTime() + 30 * 60000);
    if (s.getTime() < now.getTime()) s = new Date(now.getTime());
  }
  if (debuts.length) {
    const limite = Math.min(...debuts) - 60 * 60000;
    if (limite < s.getTime()) s = new Date(Math.max(limite, now.getTime()));
  }
  return s.toISOString();
}

async function publierFiche(plan, fiche, dateCible, sport, noms, suffixeCode, options) {
  // options (26/08, ajouté pour la génération manuelle admin — 100%
  // rétrocompatible : aucun appelant existant ne passe ce paramètre, donc
  // le bot quotidien garde EXACTEMENT le même comportement qu'avant).
  options = options || {};
  const prefixeCode = options.codePrefix || 'BOT';
  const code = `${prefixeCode}-${dateCible}-${sport.toUpperCase()}-R${plan.rank}${suffixeCode || ''}`;
  // score_legs_count : nombre de sélections "score exact" dans la fiche —
  // nécessaire au filtrage RLS côté Dashboard client (colonne NOT NULL,
  // default 0, mais doit refléter la réalité dès qu'une fiche en contient).
  // CORRIGÉ (session suivante) : au moins 3 fiches déjà publiées (08/26,
  // 08/28, 08/29) se sont retrouvées avec score_legs_count=0 alors que
  // 100% de leurs légs étaient bien mk_score_exact (cause exacte non
  // confirmée avec certitude) — filet de sécurité en plus de tier, jamais
  // à la place : compte aussi via s.market, qui est ce qui finit
  // réellement écrit en base pour chaque leg.
  const scoreLegsCount = fiche.selections.filter(s => s.tier === 'EXACT_SCORE' || s.market === 'mk_score_exact').length;

  // min_odd_exempted (26/08) : reflète un FAIT, pas un chemin de code —
  // vrai dès que la cote réellement publiée est sous le vrai plancher du
  // plan (plan.min_total_odd, la valeur RÉELLE en base, jamais le repli
  // interne à 1.5 ni l'exception rank>=3/nbMatchsDisponibles<4, qui ne
  // sont que des mécanismes de CONSTRUCTION). Couvre les deux chemins qui
  // peuvent produire une cote sous le plancher, sans avoir à les tracer
  // individuellement. Le trigger trg_valider_cote_plan lit ce flag pour
  // ignorer le contrôle du minimum uniquement dans ce cas précis — le
  // maximum, lui, reste toujours strict côté base, aucune exemption.
  // La génération manuelle admin (options.forcerExemption) est TOUJOURS
  // exemptée : par construction, l'admin choisit une cote max propre à
  // cette fiche, potentiellement sous le plancher normal du plan — ce
  // n'est jamais une anomalie à signaler comme un jour pauvre du bot.
  const trueMin = plan.min_total_odd != null ? Number(plan.min_total_odd) : null;
  const miniExempte = !!options.forcerExemption || (trueMin != null && fiche.coteTotale < trueMin);

  // 21/12 (James) : interrupteur « Publication automatique » (Admin -> Fiches). Le passage automatique donne le TYPE
  // de la fiche (options.typePause) ; si ce type est en pause pour cette date, la fiche est créée comme avant mais
  // CACHÉE (published false) : l'admin la publie à la main. La génération manuelle (options.published) n'est jamais touchée.
  let publie = options.published != null ? !!options.published : true;
  let secoursAt = null;
  const etatPause = (options.published == null && options.typePause) ? await lirePausePublication(dateCible, options.typePause) : null;
  if (etatPause && etatPause.pause) {
    publie = false;
    // 22/12 : « Secours : Non » -> aucune heure de secours (la fiche reste cachée pour de bon, publiable à la main).
    secoursAt = etatPause.sansSecours ? null : calculerSecoursAt(fiche.selections, undefined, options.typePause === 'basket' ? dateCible : null);
    (stats.fichesCacheesPause = stats.fichesCacheesPause || []).push(options.typePause);
    if (etatPause.sansSecours) (stats.fichesSansSecours = stats.fichesSansSecours || []).push(options.typePause);
  }

  // 21/12 : bot_type (palier de la fiche, pour le tableau admin et le secours) et secours_at (fiche cachée).
  // Seulement pour le passage automatique (options.typePause) : la génération manuelle n'écrit pas ces colonnes.
  const colonnesPalier = options.typePause ? { bot_type: options.typePause, secours_at: secoursAt } : null;
  let ticket;
  try {
    const ligne = {
      code, sport, min_plan_rank: plan.rank, status: 'pending',
      confidence: fiche.confiance, play_date: dateCible, published: publie,
      legs_count: fiche.selections.length, total_odd: fiche.coteTotale,
      score_legs_count: scoreLegsCount,
      // Distinction interne BOT/ADMIN (25/08) : permet au panneau admin de
      // signaler l'origine d'une fiche. Une correction manuelle ultérieure
      // ne remet jamais cette valeur à 'admin' (voir admin_save_ticket).
      source: options.source || 'bot',
      // Jour pauvre en matchs (26/08) : la cote réelle est en dessous du
      // plancher du plan — publiée quand même sur demande de James
      // ("toujours une fiche par plan"), mais marquée comme telle pour que
      // le trigger l'accepte et que le front puisse un jour l'afficher
      // différemment si souhaité.
      min_odd_exempted: miniExempte,
      // scheduled_publish_at (26/08) : uniquement rempli pour une fiche
      // générée manuellement en admin avec publication PROGRAMMÉE — NULL
      // dans tous les autres cas (bot quotidien, publication immédiate).
      scheduled_publish_at: options.scheduledPublishAt || null
    };
    let inserted;
    try {
      inserted = await sbInsert('tickets', [colonnesPalier ? Object.assign({}, ligne, colonnesPalier) : ligne]);
    } catch (e) {
      // Filet (21/12) : si les colonnes bot_type / secours_at n'existent pas encore (SQL pas exécuté), on insère
      // la fiche SANS elles plutôt que de perdre la fiche du jour. Une fiche qui devait être cachée reste cachée.
      if (!colonnesPalier || !/bot_type|secours_at|PGRST204/.test(String(e.message))) throw e;
      stats.pauseLecture = `colonnes bot_type/secours_at absentes : fiche ${code} insérée sans elles`;
      inserted = await sbInsert('tickets', [ligne]);
    }
    ticket = inserted && inserted[0];
    if (!ticket) throw new Error('réponse vide à l\'insertion du ticket');
  } catch (e) {
    stats.erreurs.push(`publication ticket rang ${plan.rank}: ${e.message}`);
    return false;
  }

  const legs = fiche.selections.map((s, i) => {
    const nom = noms[s.fixtureId];
    return {
      ticket_id: ticket.id,
      match_label: (nom && nom.label) || `Match ${s.fixtureId}`,
      // CORRIGÉ (12/09, cause exacte trouvée via bot_run_log : "publication
      // legs rang 2 → HTTP 400 PGRST102 All object keys must match").
      // sbInsert sérialise ce tableau avec JSON.stringify(rows) — en
      // JavaScript, une clé dont la valeur vaut EXACTEMENT `undefined`
      // disparaît du JSON pour CETTE ligne précise, alors qu'une clé à
      // `null` y reste. match_time et kickoff_at n'avaient aucun repli :
      // si un seul leg (typiquement un match passé par le repli BSD, actif
      // aujourd'hui sur 8 matchs) arrivait avec l'un des deux non défini,
      // PostgREST recevait un tableau aux colonnes incohérentes et
      // rejetait TOUT le lot — la fiche entière, pas seulement ce leg.
      // `|| null` sur les deux comme sur le reste : chaque ligne insérée a
      // désormais garanti EXACTEMENT le même jeu de clés, quelle que soit
      // la source (extraction normale, repli BSD, score exact, buteur).
      match_time: s.matchTimeHaiti || null,
      kickoff_at: s.kickoffUtc || null,
      league: s.league || null,
      // Phase 2, section 2 (27/08) : pays du championnat tel que retourné
      // par API-Sports (league.country), jamais une association inventée.
      // null pour les rares cas où l'API ne le fournit pas (jamais bloquant).
      league_country: s.leagueCountry || null,
      market: s.market || null,
      pick: s.pick || null,
      // CORRIGE (15/09, recurrence du bug PGRST102 du 12/09 malgre le
      // correctif de l'epoque) : odd et fixture_id restaient les deux SEULS
      // champs de cet objet sans repli explicite. Le correctif du 12/09
      // couvrait match_time/kickoff_at/league/etc. mais pas ceux-la — la
      // meme classe de bug (une cle undefined disparait du JSON pour UNE
      // seule ligne, PostgREST rejette alors TOUT le lot) pouvait donc
      // encore se produire par ce chemin, exactement observe le 14/09 sur
      // une fiche rang 1 ("HTTP 400 PGRST102 All object keys must match").
      // odd a 0 est refuse par le trigger de validation des cotes de toute
      // facon (jamais une valeur legitime) : || null ne masque aucun cas
      // reel, il elimine seulement le trou dans la garantie.
      odd: (s.odd != null && isFinite(s.odd)) ? s.odd : null,
      position: i + 1,
      fixture_id: s.fixtureId != null ? s.fixtureId : null, // bigint en base — jamais convertir en texte
      result: null,
      // Session suivante (roadmap "amélioration continue") : purement
      // informatif pour l'admin, jamais lu par le règlement
      // (bot-settle-results.js). classerConfiance(s) tolère un
      // scoreFiabilite absent (repli 1/cote), jamais une erreur ici.
      confidence_label: classerConfiance(s) || null,
      value_score: s.valueScore != null ? s.valueScore : null,
      real_sample_size: s.echantillonReel != null ? s.echantillonReel : null
    };
  });

  try {
    await sbInsert('ticket_legs', legs);
  } catch (e) {
    stats.erreurs.push(`publication legs rang ${plan.rank}: ${e.message}`);
    // On retire le ticket orphelin plutôt que de laisser une fiche vide publiée
    try { await sbDelete('tickets', `id=eq.${ticket.id}`); }
    catch (e2) { stats.erreurs.push(`nettoyage ticket orphelin rang ${plan.rank}: ${e2.message}`); }
    return false;
  }
  stats.fichesPubliees++;
  return true;
}

// ============================================================================
// 9. ORCHESTRATION PRINCIPALE
// ============================================================================


// ============================================================================
// DIAGNOSTIC BIG BALLS SPORTS DATA (25/08) — service d'ANALYSE en complément,
// jamais une source de cotes (leur plan gratuit n'inclut pas /odds, réservé
// au plan Edge à 149$/mois). Vérifie 3 choses précises repérées dans leur
// doc publique avant d'y construire quoi que ce soit :
//   1. Les compositions confirmées (/lineups) sont-elles vraiment servies ?
//   2. Le flux de stats joueurs (xG) est-il réellement figé depuis juin
//      2026 comme leur propre page le laisse entendre, ou à jour ?
//   3. Les stats d'équipe post-match (xG du match) répondent-elles ?
// Isolé à 100% : lecture seule, jamais appelé par la génération réelle.
// ============================================================================
async function diagnostiquerBBSD(dateIso) {
  const rapport = {
    host: BBS_HOST, dateTestee: dateIso, endpoints: {},
    compositionsDisponibles: null, xgAJour: null, conclusion: ''
  };

  async function essayer(nom, path) {
    try {
      const url = 'https://' + BBS_HOST + path;
      const resp = await fetch(url, { headers: { Authorization: 'Bearer ' + BBS_API_KEY } });
      const brut = await resp.json().catch(() => ({}));
      rapport.endpoints[nom] = {
        http: resp.status,
        resume: JSON.stringify(brut).slice(0, 600)
      };
      return resp.ok ? brut : null;
    } catch (e) {
      rapport.endpoints[nom] = { erreur: e.message };
      return null;
    }
  }

  // 1. Ligues disponibles (confirme juste que la clé fonctionne)
  await essayer('leagues', '/v1/leagues?sport=football');

  // 2. Matchs du jour visé — sert à récupérer un vrai id de match pour les
  //    tests suivants (compositions, stats), sans deviner un id au hasard.
  const matchsData = await essayer('matches', '/v1/matches?sport=football&date=' + dateIso);
  const premierMatch = matchsData && Array.isArray(matchsData.data) && matchsData.data[0];

  if (premierMatch && premierMatch.id) {
    rapport.exempleMatch = {
      id: premierMatch.id, league: premierMatch.league,
      equipes: premierMatch.home && premierMatch.away
        ? (premierMatch.home.name + ' — ' + premierMatch.away.name) : null,
      statut: premierMatch.status
    };
    const compo = await essayer('lineups', '/v1/stored/matches/' + premierMatch.id + '/lineups');
    // CORRECTIF (25/08) : la présence d'un objet `data` ne suffit pas — leur
    // API renvoie `data:{home:[],away:[]}` avec `meta.available:false` quand
    // rien n'est encore publié. Seuls des tableaux non vides comptent.
    rapport.compositionsDisponibles = !!(compo && compo.data &&
      ((compo.data.home && compo.data.home.length) || (compo.data.away && compo.data.away.length)));
    rapport.compositionsMeta = compo && compo.meta;

    const stats = await essayer('stats_match', '/v1/stored/matches/' + premierMatch.id + '/stats');
    rapport.xgMatchDisponible = !!(stats && JSON.stringify(stats).toLowerCase().includes('xg'));
  } else {
    rapport.exempleMatch = null;
    rapport.compositionsDisponibles = false;
    rapport.note = 'Aucun match trouvé ce jour-là — retester avec &bbsdDate=AAAA-MM-JJ sur un jour avec matchs des grands championnats couverts (EPL, Liga, Bundesliga, Serie A, Ligue 1, MLS, UCL).';
  }

  // 3. Le point d'alerte repéré dans leur doc : le flux xG joueurs est-il
  //    réellement figé depuis juin 2026 ? On teste sur un joueur connu pour
  //    exister dans leur base si un match a été trouvé, sinon on saute.
  rapport.conclusion = rapport.compositionsDisponibles
    ? 'Compositions confirmées accessibles — utile en complément (ex. vérifier qu\'un buteur pressenti démarre vraiment).'
    : 'Compositions non confirmées sur ce test — voir endpoints.lineups pour le détail brut.';

  return rapport;
}

// ============================================================================
// DIAGNOSTIC NBA (25/08) — reconnaissance du plan gratuit
// ----------------------------------------------------------------------------
// L'API NBA (v2.nba.api-sports.io) est un abonnement SÉPARÉ du football :
// quota distinct (100 req/jour), endpoints différents, restrictions
// potentiellement différentes. Rien n'est supposé ici — chaque endpoint est
// testé un par un et le rapport contient exactement ce que l'API répond, y
// compris les messages d'erreur bruts. (Leçon des sessions précédentes : un
// plan gratuit a des restrictions non documentées, découvertes uniquement
// par des tests réels.)
//
// Question centrale à trancher : LES COTES SONT-ELLES DISPONIBLES ?
// Sans cotes, tout le moteur de fiches — qui utilise la cote du bookmaker
// comme proxy de probabilité — est inapplicable à la NBA.
// ============================================================================
async function diagnostiquerNBA(dateIso) {
  const rapport = {
    host: NBA_HOST, dateTestee: dateIso, endpoints: {},
    coteDisponible: null, marchesVus: {}, echantillonCotes: [], conclusion: ''
  };

  async function essayer(nom, path, params) {
    try {
      const url = new URL('https://' + NBA_HOST + path);
      Object.entries(params || {}).forEach(([k, v]) => url.searchParams.set(k, v));
      const resp = await fetch(url.toString(), { headers: { 'x-apisports-key': API_SPORTS_KEY } });
      const brut = await resp.json().catch(() => ({}));
      const erreurs = brut.errors && (Array.isArray(brut.errors) ? brut.errors : Object.values(brut.errors));
      rapport.endpoints[nom] = {
        http: resp.status,
        nbResultats: Array.isArray(brut.response) ? brut.response.length : 0,
        erreursApi: (erreurs && erreurs.length) ? erreurs : null
      };
      return (resp.ok && Array.isArray(brut.response)) ? brut.response : null;
    } catch (e) {
      rapport.endpoints[nom] = { erreur: e.message };
      return null;
    }
  }

  // 1. Saisons accessibles (equivalent NBA du blocage "Free plans do not
  //    have access to this season" rencontre cote football).
  await essayer('seasons', '/seasons', {});

  // 2. Matchs du jour vise.
  const games = (await essayer('games?date', '/games', { date: dateIso })) || [];
  if (games.length) {
    const g = games[0];
    rapport.exempleMatch = {
      id: g.id,
      date: g.date && (g.date.start || g.date),
      statut: g.status && (g.status.long || g.status.short),
      equipes: g.teams ? ((g.teams.home && g.teams.home.name) + ' — ' +
                          (g.teams.visitors && g.teams.visitors.name)) : null
    };
  }

  // 3. LE point critique : les cotes. Teste sur un vrai match du jour si
  //    disponible, sinon a vide pour au moins connaitre le message d'erreur.
  const idMatch = games.length ? games[0].id : null;
  const cotes = idMatch
    ? await essayer('odds?game', '/odds', { game: idMatch })
    : await essayer('odds?date', '/odds', { date: dateIso });

  if (cotes && cotes.length) {
    rapport.coteDisponible = true;
    // Inventaire des marches reellement proposes : determinera quels types
    // de paris le bot pourra generer pour la NBA.
    cotes.slice(0, 3).forEach(item => {
      (item.bookmakers || []).forEach(bk => {
        (bk.bets || []).forEach(bet => {
          const cle = bet.id + ' — ' + bet.name;
          rapport.marchesVus[cle] = (rapport.marchesVus[cle] || 0) + 1;
          (bet.values || []).slice(0, 3).forEach(v => {
            if (rapport.echantillonCotes.length < 12) {
              rapport.echantillonCotes.push('[' + bet.name + '] ' + v.value + ' @ ' + v.odd);
            }
          });
        });
      });
    });
  } else {
    rapport.coteDisponible = false;
  }

  // 4. Bookmakers et marches declares par l'API, independamment d'un match.
  await essayer('bookmakers', '/odds/bookmakers', {});
  await essayer('bets', '/odds/bets', {});

  rapport.conclusion = rapport.coteDisponible
    ? 'Cotes NBA accessibles — un moteur de fiches NBA est realisable sur ce plan.'
    : 'Aucune cote NBA recuperee — voir endpoints.odds pour le motif exact (restriction de plan, aucun match ce jour-la, ou endpoint inexistant).';

  return rapport;
}


// ============================================================================
// DIAGNOSTIC BASKETBALL (25/08) — host v1.basketball, distinct de l'API NBA
// ----------------------------------------------------------------------------
// Objectif : verifier si CE service expose des cotes (contrairement a l'API
// NBA v2 qui n'en a pas du tout), et inventorier les championnats couverts
// par les bookmakers. Rien n'est suppose : chaque endpoint est teste et le
// rapport contient le message d'erreur brut de l'API le cas echeant.
// ============================================================================
async function diagnostiquerBasket(dateIso) {
  const rapport = {
    host: BASKET_HOST, dateTestee: dateIso, endpoints: {},
    coteDisponible: null, championnatsDuJour: {}, marchesVus: {},
    echantillonCotes: [], exempleMatch: null, conclusion: ''
  };

  async function essayer(nom, path, params) {
    try {
      const url = new URL('https://' + BASKET_HOST + path);
      Object.entries(params || {}).forEach(([k, v]) => url.searchParams.set(k, v));
      const resp = await fetch(url.toString(), { headers: { 'x-apisports-key': API_SPORTS_KEY } });
      const brut = await resp.json().catch(() => ({}));
      const erreurs = brut.errors && (Array.isArray(brut.errors) ? brut.errors : Object.values(brut.errors));
      rapport.endpoints[nom] = {
        http: resp.status,
        nbResultats: Array.isArray(brut.response) ? brut.response.length : 0,
        erreursApi: (erreurs && erreurs.length) ? erreurs : null
      };
      return (resp.ok && Array.isArray(brut.response)) ? brut.response : null;
    } catch (e) {
      rapport.endpoints[nom] = { erreur: e.message };
      return null;
    }
  }

  // 1. Matchs du jour, tous championnats confondus (1 seul appel).
  const games = (await essayer('games?date', '/games', { date: dateIso })) || [];
  games.forEach(g => {
    const lg = g.league ? (g.league.id + ' — ' + g.league.name +
      (g.country && g.country.name ? ' (' + g.country.name + ')' : '')) : '?';
    rapport.championnatsDuJour[lg] = (rapport.championnatsDuJour[lg] || 0) + 1;
  });
  if (games.length) {
    const g = games[0];
    rapport.exempleMatch = {
      id: g.id,
      date: g.date,
      statut: g.status && (g.status.long || g.status.short),
      championnat: g.league && g.league.name,
      equipes: g.teams ? ((g.teams.home && g.teams.home.name) + ' — ' +
                          (g.teams.away && g.teams.away.name)) : null
    };
  }

  // 2. LE point critique : les cotes existent-elles sur ce service ?
  const idMatch = games.length ? games[0].id : null;
  const cotes = idMatch
    ? await essayer('odds?game', '/odds', { game: idMatch })
    : await essayer('odds?date', '/odds', { date: dateIso });

  if (cotes && cotes.length) {
    rapport.coteDisponible = true;
    cotes.slice(0, 3).forEach(item => {
      (item.bookmakers || []).forEach(bk => {
        (bk.bets || []).forEach(bet => {
          const cle = bet.id + ' — ' + bet.name;
          rapport.marchesVus[cle] = (rapport.marchesVus[cle] || 0) + 1;
          (bet.values || []).slice(0, 3).forEach(v => {
            if (rapport.echantillonCotes.length < 15) {
              rapport.echantillonCotes.push('[' + bet.name + '] ' + v.value + ' @ ' + v.odd);
            }
          });
        });
      });
    });
  } else {
    rapport.coteDisponible = false;
  }

  // 3. Marches et bookmakers declares (independamment d'un match).
  await essayer('bets', '/odds/bets', {});
  await essayer('bookmakers', '/odds/bookmakers', {});

  rapport.conclusion = rapport.coteDisponible
    ? 'Cotes basketball accessibles sur ' + BASKET_HOST + ' — un moteur de fiches basket est realisable.'
    : 'Aucune cote basket recuperee — voir endpoints pour le motif exact (endpoint inexistant, restriction de plan, ou aucun match ce jour-la).';

  return rapport;
}

// ============================================================================
// DIAGNOSTIC STATISTIQUES BASKETBALL (session suivante, demande explicite
// de James : "vraies statistiques pour une rentabilité réelle") — objectif
// UNIQUEMENT vérifier si v1.basketball.api-sports.io expose de vraies
// statistiques d'équipe (buts/points marqués-encaissés domicile/extérieur,
// forme) exploitables sur le plan gratuit, AVANT d'écrire une seule ligne
// de moteur dessus. Rien n'est supposé : chaque endpoint candidat est
// testé isolément, avec le message d'erreur brut de l'API si échec.
// N'écrit RIEN en base, ne publie aucune fiche — lecture seule.
// ============================================================================
async function diagnostiquerBasketStats(dateIso) {
  const rapport = {
    host: BASKET_HOST, dateTestee: dateIso,
    matchExemple: null, champsBrutsMatch: null,
    endpoints: {}, conclusion: ''
  };

  async function essayer(nom, path, params) {
    try {
      const url = new URL('https://' + BASKET_HOST + path);
      Object.entries(params || {}).forEach(([k, v]) => url.searchParams.set(k, v));
      const resp = await fetch(url.toString(), { headers: { 'x-apisports-key': API_SPORTS_KEY } });
      const brut = await resp.json().catch(() => ({}));
      const erreurs = brut.errors && (Array.isArray(brut.errors) ? brut.errors : Object.values(brut.errors));
      rapport.endpoints[nom] = {
        http: resp.status,
        nbResultats: Array.isArray(brut.response) ? brut.response.length : (brut.response ? 1 : 0),
        erreursApi: (erreurs && erreurs.length) ? erreurs : null,
        // Échantillon brut (tronqué) — pour voir la VRAIE forme de la
        // réponse si elle existe, jamais supposée d'avance.
        echantillonBrut: Array.isArray(brut.response) ? brut.response.slice(0, 1) : (brut.response || null)
      };
      return (resp.ok && brut.response) ? brut.response : null;
    } catch (e) {
      rapport.endpoints[nom] = { erreur: e.message };
      return null;
    }
  }

  // 1. Un match réel du jour pour en extraire league.id, season (si le
  // champ existe — pas garanti) et les IDs d'équipe.
  const games = (await essayer('games?date', '/games', { date: dateIso })) || [];
  if (!games.length) {
    rapport.conclusion = 'Aucun match ce jour-là — impossible de tester les endpoints de statistiques (ils ont besoin d\'un vrai id d\'équipe/championnat).';
    return rapport;
  }
  const g = games[0];
  // Dump BRUT complet du premier match (pas de champ présélectionné) —
  // c'est justement ce qu'on ne connaît pas encore (season existe-t-il ?).
  rapport.champsBrutsMatch = g;
  rapport.matchExemple = {
    gameId: g.id, leagueId: g.league && g.league.id, season: g.league && g.league.season,
    teamHomeId: g.teams && g.teams.home && g.teams.home.id,
    teamAwayId: g.teams && g.teams.away && g.teams.away.id
  };

  const { leagueId, season, teamHomeId, gameId } = {
    leagueId: rapport.matchExemple.leagueId, season: rapport.matchExemple.season,
    teamHomeId: rapport.matchExemple.teamHomeId, gameId: rapport.matchExemple.gameId
  };

  // 2. Candidats plausibles pour des statistiques d'équipe — AUCUN n'est
  // supposé exister, chacun est testé isolément. Noms de paramètres
  // alignés sur la convention déjà confirmée côté football
  // (/teams/statistics?team=&league=&season=), jamais garantis identiques
  // côté basketball.
  if (teamHomeId != null) {
    await essayer('statistics?team+league+season', '/statistics', { team: teamHomeId, league: leagueId, season: season });
    if (season == null) {
      // Repli sans season (si le champ n'existait pas sur le match) —
      // certains plans API-Sports acceptent une saison déduite côté serveur.
      await essayer('statistics?team+league (sans season)', '/statistics', { team: teamHomeId, league: leagueId });
    }
  }
  if (leagueId != null && season != null) {
    await essayer('standings?league+season', '/standings', { league: leagueId, season: season });
  }
  if (gameId != null) {
    await essayer('games/statistics/teams?id', '/games/statistics/teams', { id: gameId });
  }

  const auMoinsUnDisponible = Object.values(rapport.endpoints).some(e => e.nbResultats > 0);
  rapport.conclusion = auMoinsUnDisponible
    ? 'Au moins un endpoint de statistiques a renvoyé de vraies données — voir echantillonBrut pour la forme exacte avant de construire quoi que ce soit dessus.'
    : 'Aucun endpoint testé n\'a renvoyé de statistiques exploitables sur ce plan — voir erreursApi de chaque endpoint pour le motif exact (inexistant, restriction de plan, ou données absentes pour ce match précis).';

  return rapport;
}

async function handler(event) {
  resetStats(); // corrige le bug de compteurs cumulatifs entre invocations à chaud

  // MODE TEST : permet de déclencher le bot manuellement (hors fenêtre 17h)
  // pour vérifier tout de suite s'il fonctionne, sans attendre le cron.
  // Utilisation : ouvrir l'URL de la fonction avec ?token=<BOT_TEST_TOKEN>
  // Protégé par jeton pour qu'un tiers ne puisse pas déclencher le bot à volonté.
  const jetonTest = process.env.BOT_TEST_TOKEN || '';
  const jetonFourni = (event.queryStringParameters && event.queryStringParameters.token) || '';
  const modeTest = jetonTest && jetonFourni && jetonFourni === jetonTest;

  // Ne générer qu'à partir de 18h30 Haïti — le cron se déclenche plus
  // souvent que nécessaire par sécurité DST. CORRIGÉ (04/09, bug réel
  // confirmé : James a constaté 0 fiche générée pour le lendemain malgré
  // le cron actif) — l'ancienne condition n'autorisait l'exécution QUE
  // pendant l'heure 18 (heureNum===18), donc seulement 2 passages/soir
  // (18h30 et 18h45). Si ces 2 seuls passages échouaient pour une raison
  // transitoire (réseau, coup froid Netlify), TOUS les passages suivants
  // (19h00 à 19h45, pourtant couverts par le cron) s'arrêtaient aussitôt
  // puisque l'heure n'était plus 18 — aucun filet de sécurité de toute la
  // soirée. Désormais : autorisé sur 18h30-19h59 (fenêtre normale).
  //
  // FILET D'URGENCE (04/09, demande explicite de James) : si la fenêtre
  // normale s'est entièrement soldée par un échec (ou n'a jamais pu
  // s'exécuter), un DERNIER passage est autorisé.
  // MODIFIÉ (06/09, demande explicite de James) : heure de secours déplacée
  // de 20h00-20h59 à 21h00-21h59 Haïti. Le créneau 20h-20h59 Haïti devient
  // un trou volontaire sans passage (rien ne s'y déclenche plus).
  // RÈGLES STRICTES pour ne jamais créer de bug :
  //  1. Aucun nouveau chemin de construction — exactement la même fonction
  //     handler(), rien de dupliqué, donc aucun nouveau bug possible dans
  //     la logique de génération elle-même.
  //  2. Protection anti-doublon INCHANGÉE (dejaGenereAujourdhui, juste en
  //     dessous) : si la génération normale a déjà publié une fiche pour
  //     dateCible, ce passage s'arrête immédiatement sans rien recréer.
  //  3. Aucun match disponible = aucune fiche créée, sans code
  //     supplémentaire : déjà garanti par les vérifications existantes
  //     (fixturesJour.length, candidats.length) plus bas dans le handler.
  //  4. stats.urgence=true uniquement pour la traçabilité dans les logs
  //     Netlify — n'influence aucune décision de construction.
  // (ignoré en mode test)
  const maintenant = partsHaiti(new Date());
  const dansLaFenetreNormale = maintenant.heureNum === 18 && maintenant.minuteNum >= 30;
  const dansLaFenetreNormaleFin = maintenant.heureNum === 19;
  const dansLaFenetreUrgence = maintenant.heureNum === 21;
  if (!modeTest && !(dansLaFenetreNormale || dansLaFenetreNormaleFin || dansLaFenetreUrgence)) {
    return { statusCode: 200, body: 'Hors fenêtre 18h30–19h59 ou 21h00–21h59 Haïti — rien à faire. (ajoutez ?token=... pour tester manuellement)' };
  }
  if (dansLaFenetreUrgence) {
    stats.urgence = true;
    console.log('[BOT] === PASSAGE D\'URGENCE 21h Haïti (la fenêtre normale 18h30-19h59 n\'a rien publié) ===');
  }
  if (modeTest) console.log('[BOT] === MODE TEST déclenché manuellement ===');


  if (!API_SPORTS_KEY) {
    stats.erreurs.push('API_SPORTS_KEY absente des variables Netlify');
    await logFinal();
    return { statusCode: 500, body: 'Configuration incomplète.' };
  }

  try { verifierConfigSupabase(); }
  catch (e) { stats.erreurs.push(e.message); await logFinal(); return { statusCode: 500, body: e.message }; }

  const dateCible = dateCibleDemainHaiti();
  stats.dateCible = dateCible;
  console.log(`[BOT] ${new Date().toISOString()} — Date cible (Haïti, demain) : ${dateCible}`);

  // --- Protection anti-doublon ---
  if (await dejaGenereAujourdhui(dateCible)) {
    stats.doublonsDetectes = true;
    await logFinal();
    return { statusCode: 200, body: `Fiches déjà générées pour ${dateCible} — abandon.` };
  }

  // --- Verrou anti-chevauchement (30/09) : voir acquerirVerrouGeneration.
  // Placé APRÈS le contrôle « déjà généré » (gratuit, sans API) et AVANT le
  // moindre appel API-Sports. Si une autre exécution tourne déjà pour cette
  // date, on sort sans rien appeler ; le prochain passage du cron reprendra.
  if (!(await acquerirVerrouGeneration(dateCible))) {
    stats.erreurs.push(`passage_ignore: une autre exécution de génération foot est déjà en cours pour ${dateCible}.`);
    await logFinal();
    return { statusCode: 200, body: `Une génération est déjà en cours pour ${dateCible} — abandon (aucun appel API-Sports).` };
  }

  // --- Plans réels (cotes cible par rang) ---
  let plans;
  try {
    plans = await sbSelect('plans', 'select=rank,min_total_odd,max_total_odd,max_leg_odd,includes_exact_score&order=rank.asc');
    if (!plans || !plans.length) throw new Error('table plans vide');
    // Tri explicite par rang croissant (28/08, correctif "petites cotes
    // Plan 1") : la requête PostgREST ne garantit AUCUN ordre. Sans ce
    // tri, un plan VIP/Lifetime pouvait passer avant le Plan 1 au Tour 1
    // et consommer des matchs (jusqu'à 10 par fiche) dont le Plan 1 avait
    // besoin pour sa propre fiche à petite cote — laissant une sélection
    // fiable et à cote basse totalement inutilisée ce jour-là. Plan 1
    // (rang le plus bas, besoin le plus faible en matchs) choisit
    // désormais toujours en premier à chaque tour.
    plans.sort((a, b) => a.rank - b.rank);
  } catch (e) {
    stats.erreurs.push('lecture table plans: ' + e.message);
    await logFinal();
    return { statusCode: 500, body: 'Impossible de lire les plans.' };
  }

  // --- Fixtures du jour (1 seul appel, aucune restriction championnat/saison) ---
  let fixturesJour = await recupererFixturesJour(dateCible);

  // --- RELAIS BSD (30/09) : API-Sports n'a PAS pu répondre (suspension, quota,
  // erreur) → la liste des matchs vient de BSD, au même format. Jamais activé
  // quand API-Sports répond, même avec zéro match. Tout ce qui suit (filtres,
  // marchés, construction, publication) est INCHANGÉ.
  let relaisBSDActif = false;
  let evenementsRelaisParId = null;
  let evenementsRelais = [];
  stats.relaisBSD = { actif: false, declenche: false };
  if (!fixturesJour.length && fixturesEnEchec && BSD_API_KEY) {
    stats.relaisBSD.declenche = true;
    try {
      const rel = await bsdRelais.recupererFixturesRelais({ cle: BSD_API_KEY, hote: BSD_HOST, dateCible });
      stats.relaisBSD.pages = rel.pages;
      stats.relaisBSD.evenementsLus = rel.total;
      stats.relaisBSD.evenementsDuJour = rel.evenements.length;
      stats.relaisBSD.mode = rel.mode;
      stats.relaisBSD.matchsNonCommences = rel.fixtures.length;
      if (rel.erreur) stats.relaisBSD.erreur = rel.erreur;
      if (rel.fixtures.length) {
        relaisBSDActif = true;
        stats.relaisBSD.actif = true;
        fixturesJour = rel.fixtures;
        evenementsRelais = rel.evenements;
        evenementsRelaisParId = new Map(rel.evenements.map(ev => [-ev.id, ev]));
        // Plus aucun appel API-Sports pendant ce passage : la boucle /odds
        // s'arrête aussitôt et chaque candidat passe par le repli BSD.
        quotaInterneEpuise = true;
        console.log(`[BOT] Relais BSD activé : ${rel.fixtures.length} match(s) non commencé(s) (API-Sports indisponible).`);
      }
    } catch (e) {
      stats.relaisBSD.erreur = e.message;
      stats.erreurs.push('relais BSD: ' + e.message);
    }
  }
  stats.matchsTrouves = fixturesJour.length;

  if (!fixturesJour.length) {
    console.log('[BOT] Aucun match reçu — vérifier le plan API-Sports (endpoint /fixtures).');
    await logFinal();
    return { statusCode: 200, body: 'Aucun match disponible — aucune fiche publiée.' };
  }

  // Filtrage local : championnat autorisé, fenêtre horaire Haïti, statut
  // programmé (voir filtrerCandidatsJour, factorisée pour être réutilisée
  // telle quelle par le diagnostic diag=poolpreview).
  const { noms, candidats } = filtrerCandidatsJour(fixturesJour, dateCible);

  let poolFoot = [];
  // Repli BSD (session suivante, roadmap du 29/08 : "conception à faire
  // une fois le quota réglé") — récupéré UNE SEULE FOIS avant la boucle
  // (aucun coût de quota API-Sports, fournisseur totalement séparé),
  // réutilisé à deux endroits : (1) dès qu'un match précis n'a AUCUNE cote
  // Bet365, (2) pour tous les candidats restants si le quota interne
  // s'épuise en cours de route — BSD ne coûtant rien, aucune raison de les
  // abandonner silencieusement. Repli PARTIEL seulement : mk_1x2, mk_total_
  // buts, mk_btts — voir extraireMarchesBSD pour ce qui n'est jamais couvert.
  let evenementsBSD = [];
  stats.bsd.actif = !!BSD_API_KEY;
  if (relaisBSDActif) {
    evenementsBSD = evenementsRelais; // déjà lus (paginés) par le relais : pas de second appel
    stats.bsd.evenementsRecuperes = evenementsBSD.length;
  } else if (BSD_API_KEY) {
    evenementsBSD = await recupererEvenementsBSD(dateCible);
    stats.bsd.evenementsRecuperes = evenementsBSD.length;
  }
  function tenterRepliBSD(c) {
    if (!BSD_API_KEY || !evenementsBSD.length) return;
    const infos = noms[c.fixtureId];
    if (!infos) return;
    stats.bsd.repliTente++;
    // Relais : l'évènement est connu par son id exact (jamais d'appariement flou).
    const evt = (evenementsRelaisParId && evenementsRelaisParId.get(c.fixtureId)) || trouverEvenementBSD(infos.label, evenementsBSD);
    if (!evt) return;
    const picks = extraireMarchesBSD(evt, dateCible, infos, c.prioritaire, { plus25Fiable: PALIER_12_REUNI_ACTIF });
    if (picks.length) {
      poolFoot = poolFoot.concat(picks);
      stats.bsd.repliReussi++;
    }
  }
  // Rythme entre chaque appel /odds (28/08 v5, cause racine du 429 massif
  // du 28/08 : le plan gratuit API-Sports limite à ~10 requêtes/minute,
  // et la boucle envoyait ses 60 appels d'affilée sans pause — seuls les
  // 9-10 premiers passaient, les 50+ suivants étaient rejetés). 6.5s entre
  // chaque appel = ~9.2 requêtes/minute, sous la limite avec marge.
  // Possible UNIQUEMENT parce que cette fonction est désormais une
  // fonction "Background" Netlify (jusqu'à 15 minutes d'exécution) — une
  // fonction normale (10-26s) ne pourrait jamais tenir ce rythme sur 60
  // candidats (~6-7 minutes au total).
  const DELAI_ENTRE_APPELS_MS = 6500;
  let indexTraite = 0;
  for (; indexTraite < candidats.length; indexTraite++) {
    if (quotaInterneEpuise) {
      // Quota atteint en cours de boucle (29/08) : inutile de continuer à
      // attendre 6.5s entre des appels qui échoueraient tous — on arrête
      // net avec ce qu'on a déjà. Les candidats restants passent quand
      // même par le repli BSD juste après (voir plus bas), plutôt que
      // d'être abandonnés.
      console.log(`[BOT] Arrêt anticipé (quota interne épuisé) après ${indexTraite}/${candidats.length} candidats examinés.`);
      break;
    }
    const c = candidats[indexTraite];
    const oddsItem = await recupererCoteParFixture(c.fixtureId);
    if (oddsItem) {
      poolFoot = poolFoot.concat(extraireMarchesFoot(oddsItem, dateCible, noms[c.fixtureId], { plus25Fiable: PALIER_12_REUNI_ACTIF }));
    } else {
      // Repli BSD (session suivante) : Bet365 n'a rien renvoyé pour CE
      // match précis — jamais un abandon total tant que BSD peut couvrir
      // au moins une partie du profil du match.
      tenterRepliBSD(c);
    }
    if (indexTraite < candidats.length - 1 && !quotaInterneEpuise) await attendre(DELAI_ENTRE_APPELS_MS);
  }
  if (quotaInterneEpuise && indexTraite < candidats.length) {
    console.log(`[BOT] Quota API-Sports épuisé — repli BSD (sans coût de quota) pour les ${candidats.length - indexTraite} candidat(s) restant(s).`);
    for (let i = indexTraite; i < candidats.length; i++) tenterRepliBSD(candidats[i]);
  }

  if (!poolFoot.length) {
    console.log('[BOT] Aucune sélection foot ne passe les filtres (0 cote disponible parmi les matchs candidats, y compris après repli BSD).');
  }

  // --- BSD (25/08) : vérification croisée 1X2 pour les sélections VENANT
  // D'API-SPORTS uniquement — jamais sur une sélection déjà sourcée depuis
  // BSD elle-même (voir viaBSD ci-dessus), ce serait une comparaison de la
  // cote à elle-même, sans aucune valeur. evenementsBSD déjà récupéré plus
  // haut (session suivante) — plus de second appel ici.
  if (evenementsBSD.length && poolFoot.length) {
    annoterPoolAvecBSD(poolFoot.filter(b => !b.viaBSD), noms, evenementsBSD);
  }

  // --- Fiabilité réelle par championnat+marché (28/08) : voir
  // annoterPoolAvecFiabilite plus haut. Toujours tenté, jamais bloquant —
  // sans historique suffisant, retombe simplement sur la probabilité de
  // marché seule (comportement précédent).
  if (poolFoot.length) {
    const carteFiabilite = await recupererFiabiliteMarches();
    stats.fiabilite = { championnatsMarchesConnus: carteFiabilite.size };
    annoterPoolAvecFiabilite(poolFoot, carteFiabilite);
  }

  // 05/12 : les « Plus de 2.5 » 1,30-1,94 (plus25Fiable) sont mis à part, annotés comme les autres : seul le palier
  // 1/2 réuni les voit ; toutes les autres fiches (score exact compris) gardent exactement le même pool qu'avant.
  const poolPlus25Fiable = poolFoot.filter(b => b.plus25Fiable);
  const poolVictoireFiable = poolFoot.filter(b => b.victoireFiable);
  poolFoot = poolFoot.filter(b => !b.plus25Fiable && !b.victoireFiable);
  // --- Diagnostic : taille réelle du pool de sélections après tous les filtres ---
  const parTierCompte = t => poolFoot.filter(b => b.tier === t).length;
  stats.poolFinal = {
    total: poolFoot.length,
    SAFE: parTierCompte('SAFE'),
    PREMIUM: parTierCompte('PREMIUM'),
    EXACT_SCORE: parTierCompte('EXACT_SCORE'),
    detail: poolFoot.map(b => ({
      match: (noms[b.fixtureId] && noms[b.fixtureId].label) || b.fixtureId,
      market: b.market, pick: b.pick, odd: b.odd, tier: b.tier
    }))
  };

  // --- Construction + publication par plan ---
  // nbMatchsDisponibles : utilisé pour l'exception de cote basse (règle
  // confirmée par James : <4 matchs valides → cote réduite acceptée pour
  // les plans rang ≥3). buteursUtilises : partagé sur toute la génération
  // du jour pour qu'un même buteur ne soit jamais réutilisé dans 2 fiches.
  const nbMatchsDisponibles = new Set(poolFoot.map(b => b.fixtureId)).size;
  const buteursUtilises = new Set();
  // Partie 3 (27/08, spec anti-doublon de James) : compteur d'apparitions
  // par équipe, partagé sur toute la génération du jour — max 2 fiches
  // par équipe, jamais appliqué au score exact (Partie 4).
  const equipesUtilisees = new Map();
  // AJOUTÉ (session diagnostic, 04/09) : même compteur que
  // bot-generate-tickets-manual-background.js (qui le calculait déjà sans
  // jamais l'utiliser) — désormais réellement appliqué à l'intérieur de
  // construireFiche comme léger malus de diversité (voir
  // MALUS_MARCHE_DEJA_UTILISE, jamais un blocage). Partagé sur toute la
  // génération automatique du jour, tous paliers confondus.
  const marchesUtiliseesJour = new Map();
  // 16/10 : marchés des fiches publiées la VEILLE de la date cible (anti-répétition d'un jour
  // à l'autre). Lecture seule, jamais bloquante : en cas d'erreur, la carte reste vide.
  const marchesHier = new Map();
  const famillesHierPalier1 = new Set();   // 19/12 : familles de la fiche palier 1 (-FOOT-R1) de la veille
  try {
    const d = new Date(dateCible + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - 1);
    const veille = d.toISOString().slice(0, 10);
    const lignes = await sbSelect('ticket_legs', `select=market,pick,tickets!inner(code,play_date,sport,published)&tickets.play_date=eq.${veille}&tickets.sport=eq.foot&tickets.published=eq.true`);
    (Array.isArray(lignes) ? lignes : []).forEach(l => { if (l.market) marchesHier.set(l.market, (marchesHier.get(l.market) || 0) + 1);
      // 05/12 : « Plus de 2.5 » joué la veille (rotation du palier 1/2 réuni : jamais chaque jour sans raison).
      if (l.market === 'mk_total_buts' && estPlus25(l)) marchesHier.set('plus25', (marchesHier.get('plus25') || 0) + 1);
      if (l.tickets && /-FOOT-R1$/.test(String(l.tickets.code || ''))) famillesHierPalier1.add(famillePronostic(l)); });
  } catch (e) { console.log('[BOT] marchés de la veille non lus :', e.message); }
  // Partie 1/2/9 : sélections déjà utilisées AUJOURD'HUI, relues depuis la
  // base (pas seulement depuis ce lot en mémoire) — protège aussi contre
  // une double-exécution accidentelle du bot le même jour (idempotence,
  // Partie 9). Alimenté au fil de la boucle dès qu'une fiche est publiée ;
  // ne bloque jamais construireFiche, seulement une RÉUTILISATION de la
  // même sélection exacte.
  const cleSelection = s => `${s.fixture_id}|${s.market}|${s.pick}`;
  const selectionsExclues = new Set();
  // REMPLACE l'ancienne exclusion totale du match (28/08 v2, demande
  // explicite de James : "même match dans jusqu'à 2 fiches normales,
  // c'est normal, tant que ce n'est pas contradictoire"). Trois
  // structures alimentées depuis la MÊME lecture DB que selectionsExclues :
  //  - selectionsParFixture : sélections déjà publiées aujourd'hui par
  //    match (fiches NORMALES uniquement), pour la détection de
  //    contradiction réelle (voir estContradictoire).
  //  - matchUsageCount : nombre de fiches normales distinctes par match,
  //    plafonné à 2 dans construireFiche.
  //  - fixturesUtiliseesNormales : simple Set des matchs utilisés dans au
  //    moins une fiche normale — passé comme fixturesExclues à
  //    construireFicheScoreExact, qui reste EXCLUE de tout match déjà
  //    utilisé ailleurs (prudence inchangée : un score exact fait une
  //    affirmation forte sur le score final, jamais mélangé aux fiches
  //    normales du même match).
  const selectionsParFixture = new Map();
  const matchUsageCount = new Map();
  const fixturesUtiliseesNormales = new Set();
  // 20/09 : scores exacts DÉJÀ publiés aujourd'hui (fiche score exact d'un passage précédent
  // ou génération manuelle) — lus dans la même requête que ci-dessous, sans appel réseau de
  // plus. Ils alimentent scoresExactsParFixture : une fiche normale ne contredit jamais un
  // score exact déjà en ligne.
  const scoresExactsExistants = [];
  // Defaut explicite AVANT le try : si la lecture echoue avant d'assigner
  // la vraie valeur plus bas, ce degrade vers "non bloque" (comportement
  // le moins surprenant, coherent avec le reste de ce bloc qui ne bloque
  // jamais la generation sur un echec de lecture anti-doublon).
  let buteurDejaUtiliseAujourdhuiAilleurs = false;
  try {
    const legsExistants = await sbSelect('ticket_legs',
      `select=fixture_id,market,pick,ticket_id,tickets!inner(play_date,sport,code)&tickets.play_date=eq.${dateCible}&tickets.sport=eq.foot`);
    // GARDE-FOU CROISE AUTO/MANUEL (15/09, demande explicite de James :
    // "pas de deux buteurs dans un même jour de génération auto ou
    // manuel"). Le bot manuel est une fonction Netlify SEPAREE : aucune
    // mémoire partagée avec ce run automatique n'existe autrement.
    // legsExistants couvre DEJA toutes les fiches publiées aujourd'hui,
    // auto ET manuel confondus (même filtre play_date+sport) — le
    // réutiliser évite un second appel réseau pour la même information.
    buteurDejaUtiliseAujourdhuiAilleurs = legsExistants.some(l => l.market === 'mk_buteur');
    const fichesParFixture = new Map(); // fixtureId -> Set(ticket_id), fiches normales uniquement
    legsExistants.forEach(l => {
      selectionsExclues.add(cleSelection(l));
      if (l.market === 'mk_score_exact') scoresExactsExistants.push({ fixtureId: l.fixture_id, pick: l.pick });
      // Une fiche "-EXACT" ne compte jamais dans le plafond des 2 fiches
      // normales par match, et n'alimente jamais la détection de
      // contradiction entre fiches normales (marché différent par nature).
      const estScoreExacte = String((l.tickets && l.tickets.code) || '').endsWith('-EXACT');
      if (estScoreExacte) return;
      fixturesUtiliseesNormales.add(l.fixture_id);
      if (!selectionsParFixture.has(l.fixture_id)) selectionsParFixture.set(l.fixture_id, []);
      selectionsParFixture.get(l.fixture_id).push({ market: l.market, pick: l.pick });
      if (!fichesParFixture.has(l.fixture_id)) fichesParFixture.set(l.fixture_id, new Set());
      fichesParFixture.get(l.fixture_id).add(l.ticket_id);
    });
    fichesParFixture.forEach((tickets, fixtureId) => matchUsageCount.set(fixtureId, tickets.size));
  } catch (e) {
    // Non bloquant : au pire on revient au comportement d'avant (pas de
    // protection cross-run), jamais une raison d'empêcher la génération.
    stats.erreurs.push(`lecture legsExistants (anti-doublon): ${e.message}`);
  }

  // Score exact construit AVANT les fiches normales dans ce run (28/08 v6,
  // voir le bloc dédié plus bas) — initialisé avec les matchs déjà
  // utilisés en fiche normale AUJOURD'HUI depuis une exécution précédente
  // (ex. une fiche manuelle ajoutée plus tôt dans la journée) : le score
  // exact continue de les éviter, même s'il passe désormais en premier au
  // sein de CE run.
  const fixturesUtiliseesScoreExact = new Set(fixturesUtiliseesNormales);
  // 20/09 : les fiches NORMALES ne cèdent plus leurs matchs à la fiche score exact. Elles
  // gardent leur propre exclusion (matchs déjà pris par une fiche normale, ce run ou une
  // exécution précédente du jour), SANS les matchs du score exact, et contrôlent la
  // contradiction score par score (scoresExactsParFixture, rempli plus bas).
  const fixturesExclusesNormales = new Set(fixturesUtiliseesNormales);
  const scoresExactsParFixture = new Map();
  scoresExactsExistants.forEach(x => {
    const sc = /(\d+):(\d+)/.exec(String(x.pick));
    if (!sc) return;
    const liste = scoresExactsParFixture.get(x.fixtureId) || [];
    liste.push({ home: parseInt(sc[1], 10), away: parseInt(sc[2], 10) });
    scoresExactsParFixture.set(x.fixtureId, liste);
  });

  // ============================================================================
  // ÉCHELLE DE PALIERS PAR JOUR (04/09, refonte complète demandée par James
  // après avoir constaté que les jours riches en matchs — ex. 10+ matchs,
  // coupes Italie/Allemagne — ne produisaient quasiment jamais de grosses
  // cotes). ANCIEN SYSTÈME (remplacé) : chaque plan tentait 1 fiche
  // garantie puis jusqu'à 2 bonus, à CHAQUE FOIS dans SA PROPRE fourchette
  // (rang 1 visait 2-15, rang 2 visait 15-80, etc.) — un jour riche, les
  // rangs 2/3/4 échouaient souvent à atteindre leur propre plancher une
  // fois le pool déjà entamé par le rang 1 et le score exact, laissant
  // surtout de petites cotes au final.
  //
  // NOUVEAU SYSTÈME : le bot détecte d'abord si la journée est "riche" ou
  // "pauvre" en matchs UTILISABLES (nbMatchsDisponibles, déjà filtré par
  // marché/fiabilité — pas juste le nombre brut de matchs API-Sports).
  //   - JOUR RICHE (≥ SEUIL_JOUR_RICHE matchs utilisables) : le bot tente,
  //     DANS L'ORDRE, 3 paliers de cote partagés pour la journée entière
  //     (jamais rattachés à un plan précis au moment de la construction) :
  //       Palier 1 : cote 2 à 4   — GARANTI (comme avant), s'arrête si échoue
  //       Palier 2 : cote 4 à 15  — tenté seulement si le pool le permet
  //       Palier 3 : cote 15 à X  — sans plafond réel (X = illimité),
  //                                 tenté seulement si le pool le permet
  //   - JOUR PAUVRE (< SEUIL_JOUR_RICHE) : UNE seule fiche, cible large
  //     (2 à 15, la fourchette du rang 1) — le pool limité décide
  //     naturellement jusqu'où elle monte (ex. cote 7 donné par James
  //     comme illustration, ou moins si vraiment peu de matchs).
  //
  // RÈGLES DE PARTAGE ENTRE PLANS (inchangées, à ne jamais casser) —
  // l'étiquetage se fait TOUJOURS par le plafond réel atteint, jamais par
  // le palier visé : `plans.find(p => coteTotale <= p.max_total_odd)`
  // (plans déjà triés par rang croissant). Cascade déjà existante
  // (min_plan_rank<=rang abonné) : une fiche étiquetée à un rang est
  // visible par CE rang ET tous les rangs supérieurs.
  //   - Cote ≤ 15 (plafond VIP 7 JOU)   → visible par LES 4 PLANS.
  //   - Cote 15 à 80 (plafond VIP 21J)  → visible par VIP 21J/30J/Lifetime.
  //   - Cote 80 à 100 (plafond VIP 30J) → visible par VIP 30J/Lifetime.
  //   - Cote > 100 (aucun plafond réel) → Lifetime seul.
  // Le score exact (construit plus haut, avant ce bloc) reste TOTALEMENT
  // séparé de ces paliers : toujours 1 par jour, toujours partagé entre
  // VIP 30 JOU et Lifetime ensemble (rang 3+4), jamais concerné ici — "+
  // score exact pour le(s) plan(s) concerné(s)" reste vrai un jour riche
  // COMME un jour pauvre, aucun changement sur ce point.
  // ============================================================================
  const SEUIL_JOUR_RICHE = 8; // matchs utilisables distincts — ajustable si besoin
  const jourRiche = nbMatchsDisponibles >= SEUIL_JOUR_RICHE;
  // 20/09 (demande explicite de James) : un jour PAUVRE en matchs, on publie UNE fiche
  // normale (cote 2-15, visible par les 4 plans) et PAS de fiche score exact — « plus
  // professionnel » qu'un score exact bâti sur 3-4 matchs. Passer à true pour rétablir
  // le score exact aussi les jours pauvres.
  const SCORE_EXACT_JOUR_PAUVRE = false;
  // 20/09 (précision de James : « ce principe est seulement pour les jours pauvres ») : le
  // partage des matchs avec un score exact (et le contrôle de contradiction) ne s'applique
  // QU'AUX JOURS PAUVRES. Un jour normal (riche), le comportement d'avant est inchangé : la
  // fiche score exact réserve ses matchs, les fiches normales ne les utilisent pas. Passer
  // PARTAGE_SCORE_EXACT_JOUR_RICHE à true pour autoriser aussi le partage les jours riches
  // (toujours avec contrôle de contradiction).
  const PARTAGE_SCORE_EXACT_JOUR_RICHE = false;
  const partageAvecScoreExact = !jourRiche || PARTAGE_SCORE_EXACT_JOUR_RICHE;

  // MODIFIÉ (06/09, demande explicite de James) : AVANT, cette garantie
  // n'était tentée qu'à partir de 20 matchs disponibles — retour explicite
  // de James : "pas de barrières, le système sait quel fiche créer, il
  // fait effort selon les matchs disponibles pour satisfaire le besoin".
  // Concrètement : même 5 à 10 matchs peuvent suffire à atteindre 50 si
  // les cotes réelles choisies sont assez hautes (ex. 3 sélections à ~3.7
  // chacune) — le nombre de matchs n'est PAS le bon critère, seule la
  // vraie disponibilité de cotes fiables l'est. Le palier vise donc
  // TOUJOURS 50 (pousserVersCibleMax), quel que soit nbMatchsDisponibles.
  // avecRepli:true (changé de false) : publie le MEILLEUR résultat obtenu
  // même s'il n'atteint pas 50 — jamais un tout-ou-rien. Le principe reste
  // celui déjà connu et accepté : plus la cote grimpe, plus la fiabilité
  // moyenne baisse mécaniquement (déjà vrai avant, assumé).
  // MODIFIÉ (06/09, demande explicite de James) : 50 était un chiffre que
  // j'avais inventé, pas une vraie référence du système — "je mets 50 mais
  // pas toujours 50, cela peut être plus aussi, voir le plafond des plans".
  // La vraie cible doit être le plafond RÉEL le plus haut effectivement
  // configuré dans la table plans (ex. VIP 21J=80, VIP 30J=100 — voir
  // règles de partage documentées plus haut), jamais un nombre arbitraire
  // fixé dans le code. Franchir ce plafond fait naturellement tomber la
  // fiche dans la zone exclusive du plan le plus haut (Lifetime, plafond
  // null = illimité). Repli à 50 uniquement si la table plans ne contient
  // vraiment aucun plafond exploitable (cas anormal).
  const plafondsReelsPlans = plans
    .map(p => (p.max_total_odd != null ? Number(p.max_total_odd) : null))
    .filter(v => v != null && isFinite(v));
  const CIBLE_GARANTIE = plafondsReelsPlans.length ? Math.max(...plafondsReelsPlans) : 50;
  // maxSelectionsOverride : borné par le nombre réel de matchs disponibles
  // (impossible de dépasser 1 sélection par match de toute façon, voir
  // matchsUtilises dans tenterAjout), jamais un chiffre arbitraire fixe.
  // 16/10 : 35 -> 12 (au-delà, aucune fiche n'a jamais gagné). Les grosses cotes restent visées :
  // POIDS_PROGRESSION favorise alors des sélections plus hautes plutôt que d'empiler les matchs.
  // 16/10 (James) : une combinaison de 35 matchs est perdue d'avance. Gros plafonds = cotes plus
  // risquées mais probabilités avantageuses, au maximum 10 à 18 matchs selon les matchs du jour.
  const maxSelectionsEffortMax = Math.min(18, Math.max(10, nbMatchsDisponibles));

  // 14/11 (James : « je ne veux pas ecraser le systeme, seulement l'ameliorer ») — COTES ALEATOIRES
  // DANS TOUTE LA FOURCHETTE DE CHAQUE PALIER. Avant, le bot s'arretait des que la cote depassait le
  // minimum du palier (toujours ~2,3 / ~4,5) et le palier 3 visait 100+ sans jamais l'atteindre.
  // Chaque jour tire maintenant une cote VISEE au hasard (graine = la date : meme tirage si le bot
  // repasse le meme jour) :
  //   palier 1 : entre 2 et 4 ; palier 2 : entre 4 et 15 ; jour pauvre : entre 2 et 15 (borne par le
  //   nombre de matchs) ; palier 3 : entre 16 et un maximum qui depend du NOMBRE DE MATCHS et de la
  //   FIABILITE moyenne des meilleurs pronostics du jour (16/20/30/70/100…).
  // INCHANGE : fourchettes et plafonds des plans, rang de chaque fiche selon sa cote finale, ordre de
  // construction (score exact, petites cotes, grosse cote), choix des selections par fiabilite, toute
  // fiche creee est publiee (palier 2 : jamais sous 4, comme avant). Si la cote visee n'est pas
  // atteignable ce jour-la, la fiche garde la meilleure cote atteinte, classee selon sa cote.
  const graineJour = String(dateCible).split('').reduce((h, c) => (Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0), 2166136261);
  // 05/12 : tirage SÉPARÉ pour la variété de la fiche du jour (ne décale jamais les autres tirages du jour).
  const hasardVarieteFdj = (() => { let a = (graineJour ^ 0x5bd1e995) | 0; return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; })();
  const hasardJour = (() => { let a = graineJour | 0; return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; })();
  const tirerCible = (min, max) => Math.round((min + (max - min) * hasardJour()) * 100) / 100;
  // Fiabilite du jour : moyenne du score de fiabilite des 20 meilleurs pronostics (1 par match).
  const fiabiliteDuJour = (() => {
    const parMatch = new Map();
    poolFoot.forEach(b => { const v = Number(b.scoreFiabilite); if (!Number.isFinite(v)) return; if (!parMatch.has(b.fixtureId) || v > parMatch.get(b.fixtureId)) parMatch.set(b.fixtureId, v); });
    const top = [...parMatch.values()].sort((x, y) => y - x).slice(0, 20);
    return top.length ? top.reduce((x, y) => x + y, 0) / top.length : null;
  })();
  // 0,6 (pronostics peu surs) a 1,2 (tres surs) ; 0,72 ~ niveau habituel -> 1
  const facteurFiabilite = fiabiliteDuJour == null ? 1 : Math.min(1.2, Math.max(0.6, fiabiliteDuJour / 0.72));
  const maxPalier3 = Math.max(20, Math.round(Math.min(150, 16 + 3 * nbMatchsDisponibles) * facteurFiabilite));
  const ciblePalier1 = tirerCible(2, 4);
  const ciblePalier2 = tirerCible(4, 15);
  const ciblePalier3 = tirerCible(16, maxPalier3);
  const cibleJourPauvre = tirerCible(2, Math.min(15, 2 + nbMatchsDisponibles));
  // 14/11 (James) : NOMBRE DE MATCHS varie aussi (cote 2 en 2-3 matchs, cote 4 en 2, 3, 4 matchs…), au
  // lieu de 4-5 matchs pour une cote 2 ou 6-7 pour une cote 4. Tire chaque jour ; ce n'est qu'une
  // VERSION de plus : la fiche n'est retenue que si elle est la plus proche de la cote visee, avec les
  // pronostics les plus fiables (jamais moins de 2 matchs : regle du bot inchangee).
  const tirerEntier = (min, max) => min + Math.floor(hasardJour() * (max - min + 1));
  const nbMatchsPalier1 = tirerEntier(2, MAX_MATCHS_PALIER1);   // 17/12 : 2 ou 3 (avant 2 à 4)
  const nbMatchsPalier2 = tirerEntier(2, 6);
  // Style du jour, par palier : 'classique' (ancien systeme) ou 'varie' (nouveau), au hasard.
  const tirerStyle = () => (hasardJour() < 0.5 ? 'classique' : 'varie');
  const style1 = tirerStyle(), style2 = tirerStyle(), style3 = tirerStyle(), stylePauvre = tirerStyle();
  // 03/12 (James) — FICHE DU JOUR : une seule fiche remplace les paliers 1 et 2 (qui sortaient presque
  // toujours 2/3 ou 5/6). Cote tirée au hasard entre 2 et 15, et nombre de matchs tiré au hasard, mais
  // TOUJOURS raisonnable pour la cote (voir bornesMatchsFicheDuJour) : cote 3 -> 2 a 4 matchs ;
  // 6 -> 3 a 6 ; 10 -> 4 a 6 ; 14 -> 5 ou 6. Jamais 3 en 6, jamais 14 en 2.
  // Tirages faits APRES tous les autres : les tirages existants du jour ne changent pas.
  // La grosse cote (palier 3), le basket, le score exact et le jour pauvre ne sont PAS supprimés.
  // 05/12 (James : « on annule toutes les modifs de ce palier qui remplace le palier 1/2 ; on réunit le palier
  // 1/2 ensemble, une seule fiche, toujours avec la même configuration du palier 1/2. La seule chose qu'on modifie :
  // avant, après la cote min il s'arrêtait ; tu forces pour essayer d'arriver au max ») — la fiche du jour est
  // remplacée par UNE fiche « palier 1/2 réuni » : l'ancienne construction exacte (pronostics triés par fiabilité,
  // mêmes règles), avec de petites améliorations : cote visée tirée (plus haute les jours riches), nombre de matchs
  // raisonnable pour la cote, apprentissage des pronostics qui échouent — détail dans le bloc « palier12 ».
  // Fiche du jour éteinte (code gardé).
  const DEUX_PALIERS = DEUX_PALIERS_ACTIF;
  // 10/12 : tirages SÉPARÉS (n'avancent pas hasardJour : toutes les autres cotes visées du jour restent identiques).
  const tirageAPart = cle => { let a = (graineJour ^ cle) | 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const formatCourtPalier2 = tirageAPart(0x2c1b3c6d) < 1 / 3, formatCourtGrosse = tirageAPart(0x51ed270b) < 1 / 3;
  const PALIER_12_REUNI = !DEUX_PALIERS && PALIER_12_REUNI_ACTIF;
  const FICHE_DU_JOUR_UNIQUE = !DEUX_PALIERS && !PALIER_12_REUNI;
  const cibleFicheDuJour = tirerCible(2, 15);
  const [nMinFdj, nMaxFdj] = bornesMatchsFicheDuJour(cibleFicheDuJour);
  const nbMatchsFicheDuJour = tirerEntier(nMinFdj, nMaxFdj);
  // 05/12 (palier 1/2 réuni) : cote visée tirée chaque jour entre 2 et 15, JAMAIS une fourchette fixe ; les jours riches
  // (40 matchs et plus) le tirage penche un peu vers le haut (cote visée médiane ~10 au lieu de ~8,5), sans plancher.
  const richesseP12 = Math.min(1, Math.max(0, (nbMatchsDisponibles - 10) / 30));
  // 05/12 (choix A, « la fiabilité doit primer ») : cote visée le plus souvent basse (médiane ~5 un jour normal),
  // plus haute les jours riches (médiane ~8,5), toujours jusqu'à 15 au maximum ; jamais une fourchette fixe.
  // 05/12 (James : « cote 15/14 possible, par exemple les week-ends des grands championnats ou en semaine quand ils
  // jouent ; c'est là que les cotes comptent le plus pour les parieurs ») : plus il y a de matchs des grands
  // championnats (TOP_LEAGUES_FOOT) dans le pool, plus le tirage penche vers le haut (médiane ~10 un grand jour riche) et
  // plus un 3e pari « haut » est souvent permis. Toujours un tirage, jamais une cote fixe ; la fiabilité décide ensuite
  // (cote visée redescendue si les pronostics fiables ne suffisent pas).
  const nbGrandsMatchs = new Set(poolFoot.filter(b => b.prioritaire).map(b => b.fixtureId)).size;
  const grandJourP12 = Math.min(1, nbGrandsMatchs / 12);
  // 05/12 (James : « le samedi et le dimanche, c'est le moment le plus important des parieurs ») : le week-end pousse
  // encore le tirage vers le haut (même poids qu'un grand jour), toujours sous la décision de la fiabilité.
  const jourSemaineP12 = new Date(String(dateCible).slice(0, 10) + 'T12:00:00Z').getUTCDay();
  const weekEndP12 = jourSemaineP12 === 0 || jourSemaineP12 === 6 ? 1 : 0;
  const ciblePalier12 = Math.round((2 + 13 * Math.pow(hasardJour(), 2 / (1 + richesseP12 + grandJourP12 + weekEndP12))) * 100) / 100;
  const penteHauts = Math.min(1.5, grandJourP12 + 0.5 * weekEndP12);
  const tirageHauts = hasardJour();
  const maxHautsPalier12 = tirageHauts < 0.3 - 0.1 * penteHauts ? 1 : tirageHauts < 0.8 - 0.2 * penteHauts ? 2 : 3;
  // 05/12 (James : « même dans la grosse cote, évite d'avoir toujours deux victoires ; elles échouent vraiment ») :
  // nombre maximum de victoires de la grosse cote tiré chaque jour (1 six jours sur dix, sinon 2), jamais un format fixe.
  const tirageVictGrosse = hasardJour();   // toujours tiré (même suite de hasard qu'avant)
  const apprisVictGrosse = await recupererVictoiresGrosse();
  const maxVictoiresGrosse = apprisVictGrosse && apprisVictGrosse.limite ? 1 : tirageVictGrosse < 0.6 ? 1 : 2;
  stats.victoiresGrosse = apprisVictGrosse ? Object.assign({ max: maxVictoiresGrosse }, apprisVictGrosse) : { max: maxVictoiresGrosse, lecture: 'échec' };
  // 19/12 (James : « parfois un BTTS et 1,5, une victoire et 0,5, BTTS et -2,5… varié, avec 2 ou 3 matchs ») : format du
  // palier 1 tiré chaque jour (jamais fixe). Mêmes règles qu'avant (fiabilité, une famille par fiche, 3 matchs maximum) :
  //   • « sûrs »  : 3 matchs, pronostics d'au moins 1,26 (ex. 1,5 buts · double chance · 0,5 but d'une équipe) ;
  //   • « duo »   : 2 matchs = UN pronostic haut (BTTS, victoire, plus de 2,5…) de 1,40 à 1,65 MAX (James 19/12 : 1,60 puis « 1,65 plutôt ») + UN sûr
  //     (ex. BTTS 1,62 · 1,5 buts 1,26) ; la fiche fait toujours au moins 2.
  //   (« mixte » 3 matchs avec un haut : RETIRÉ le 19/12, James : « que des sûrs dans 3 matchs palier 1 ».)
  // 19/12 (James : « pas de BTTS + victoire en deux matchs ; pas de minimum 1,42 ») : jamais deux pronostics hauts au palier 1.
  // Si le format tiré ne donne pas de fiche valide, la construction d'avant est reprise (jamais de jour sans palier 1).
  const FORMATS_PALIER1 = [{ nom: 'surs', n: 3, coteMin: 1.26 }, { nom: 'duo', n: 2, unHaut: true, coteMinHaut: 1.40, coteMaxHaut: 1.65, minSel: 2 }];
  const tirageP1 = hasardJour();
  const formatPalier1 = FORMATS_PALIER1[tirageP1 < 0.6 ? 0 : 1];   // sûrs 6 jours sur 10, duo 4 sur 10
  stats.ciblesDuJour = { palier1: ciblePalier1, palier2: ciblePalier2, palier3: ciblePalier3, maxPalier3, jourPauvre: cibleJourPauvre,
    nbMatchsPalier1, formatPalier1: formatPalier1.nom, nbMatchsPalier2, styles: { palier1: style1, palier2: style2, palier3: style3, jourPauvre: stylePauvre },
    fiabiliteDuJour: fiabiliteDuJour == null ? null : Math.round(fiabiliteDuJour * 1000) / 1000 };

  const PALIERS_JOUR_RICHE_AVANT = [
    { nom: `Palier 1 (2-4, vise ${ciblePalier1})`,  cibleMin: ciblePalier1, cibleMax: 4,  avecRepli: true, nbMatchsVise: nbMatchsPalier1,
      style: style1, classique: { cibleMin: 2, maxSel: formatPalier1.n, coteMin: formatPalier1.coteMin, unHaut: formatPalier1.unHaut, coteMinHaut: formatPalier1.coteMinHaut, coteMaxHaut: formatPalier1.coteMaxHaut, minSel: formatPalier1.minSel }, classiqueSecours: { cibleMin: 2 }, maxMatchs: MAX_MATCHS_PALIER1, styleFixe: 'classique',
      coteMaxPari: 2.00, coteMaxVictoire: 2.20 },   // 21/12 (règles de Muse) : jamais un pronostic au-dessus de 2,00 (victoire 2,20)
    { nom: `Palier 2 (4-15, vise ${ciblePalier2})`, cibleMin: ciblePalier2, cibleMax: 15, avecRepli: false, seuilPublication: 4,
      // 20/12 (James : « moins de matchs c'était 1 jour sur 3 ») : plus de nombre de matchs tiré chaque jour pour le palier 2
      // (2 à 6 matchs sans tenir compte de la cote : cote 10-14 en 3-4 matchs -> que des paris risqués ; 18-20/12). Le tirage
      // reste fait (les autres tirages du jour ne bougent pas) mais n'est plus utilisé : seul le FORMAT COURT (1 jour sur 3)
      // raccourcit le palier 2.
      // 10/12 (correctif, James : « il n'atteignait jamais le max ») : en style CLASSIQUE, le palier 2 s'arrêtait dès
      // que la fiche passait 4, quelle que soit la cote tirée (visé 11,38 / 14,04 / 12,33 -> fiche vers 4-5). Il vise
      // maintenant la cote tirée, avec la même construction qu'avant ; si elle est hors d'atteinte, repli sur l'ancienne
      // fiche (à partir de 4) — jamais moins de fiches qu'avant.
      // 21/12 (test de 30 jours, version « B ») : palier 2 en style CLASSIQUE seulement (30 j réels : classique 8/27 fiches
      // gagnées, varié 0/19). style2 reste tiré (les autres tirages du jour ne bougent pas) mais n'est plus utilisé ici.
      style: 'classique', styleFixe: 'classique', classique: DEUX_PALIERS_ACTIF ? { cibleMin: ciblePalier2 } : { cibleMin: 4 }, classiqueRepli: { cibleMin: 4 }, classiqueVersCible: DEUX_PALIERS_ACTIF,
      // 19/12 (James : « palier 2 ne peut pas avoir 2 victoires » ; 60 j : palier 2 avec 2 victoires -> 0 gagnée sur 6 fiches) : une victoire au plus.
      maxVictoires: 1,
      // 20/12 (James, choix validé) : au plus 2 paris « hauts par nature » (victoire, BTTS, Plus de 2.5 et plus, Moins de 2.5 et
      // moins) par fiche du palier 2 ; le reste en sûrs. 30 j réels : depuis le 10/12, 6 fiches sur 10 avec 3 hauts ou plus,
      // 1 seule gagnée sur 10. Filet : si aucune fiche valide avec cette limite, construction d'avant (jamais moins de fiches).
      maxHauts: 2,
      // 21/12 (règles de Muse validées par James) : 4 matchs au minimum ; chaque pronostic à 2,00 au plus, victoire 2,20 au plus.
      minMatchs: 4, coteMaxPari: 2.00, coteMaxVictoire: 2.20 },
    // Palier 3 : vise la cote tiree (16 a maxPalier3), sans plafond ; selections d'au moins 1,25 (les
    // plus fiables parmi elles ; 1,30+/1,45 testes sur les vrais pools : moins bien). Ancienne cible :
    // ${CIBLE_GARANTIE}+ (plafond le plus haut des plans), jamais atteinte en 60 jours.
    { nom: `Palier 3 — grosse cote (vise ${ciblePalier3})`, cibleMin: ciblePalier3, cibleMax: 99999, avecRepli: true,
      maxSelectionsOverride: maxSelectionsEffortMax, coteMinSelection: 1.25,
      style: style3, classique: { cibleMin: CIBLE_GARANTIE, pousser: true, maxSel: maxSelectionsEffortMax } }
  ];
  const PALIERS_JOUR_RICHE = PALIER_12_REUNI ? [
    { nom: `Palier 1/2 réuni (2-15, vise ${ciblePalier12})`, mode: 'palier12', cibleMin: ciblePalier12, cibleMax: 15, avecRepli: true, style: 'classique',
      classique: { cibleMin: 2 } },
    Object.assign({}, PALIERS_JOUR_RICHE_AVANT[2], { mode: 'apprenant' })
  ] : FICHE_DU_JOUR_UNIQUE ? [
    { nom: `Fiche du jour (2-15, vise ${cibleFicheDuJour})`, mode: 'ficheDuJour', cibleMin: cibleFicheDuJour, cibleMax: 15, avecRepli: true, nbMatchsVise: nbMatchsFicheDuJour, nbMatchsPossibles: [nMinFdj, nMaxFdj],
      classique: { cibleMin: 2 } },
    Object.assign({}, PALIERS_JOUR_RICHE_AVANT[2], { mode: 'apprenant' })
  ] : DEUX_PALIERS ? [
    // 10/12 : les deux paliers d'avant (inchangés, garde-fous des victoires en plus) + la grosse cote actuelle.
    // « Format court » (James : « seulement 1 jour sur 3, format moins de matchs, palier 2 et palier grosse cote ») :
    // tiré à part pour chacun (hasard du jour, jamais un modèle fixe) — voir tenterEtPublierPalier.
    Object.assign({}, PALIERS_JOUR_RICHE_AVANT[0], { gardes: true }),
    Object.assign({}, PALIERS_JOUR_RICHE_AVANT[1], { gardes: true, formatCourt: formatCourtPalier2, moinsCourt: tirageAPart(0x3a8f05c5) < 0.5 ? 1 : 2 }),
    Object.assign({}, PALIERS_JOUR_RICHE_AVANT[2], { mode: 'apprenant', formatCourt: formatCourtGrosse })
  ] : PALIERS_JOUR_RICHE_AVANT;
  if (DEUX_PALIERS) { stats.ciblesDuJour.deuxPaliers = true; stats.ciblesDuJour.formatCourt = { palier2: formatCourtPalier2, grosse: formatCourtGrosse }; }
  if (FICHE_DU_JOUR_UNIQUE) stats.ciblesDuJour.ficheDuJour = cibleFicheDuJour;
  if (FICHE_DU_JOUR_UNIQUE) stats.ciblesDuJour.nbMatchsFicheDuJour = nbMatchsFicheDuJour;
  if (PALIER_12_REUNI || DEUX_PALIERS) stats.ciblesDuJour.maxVictoiresGrosse = maxVictoiresGrosse;
  if (PALIER_12_REUNI) stats.ciblesDuJour.palier12Reuni = { vise: ciblePalier12, maxHauts: maxHautsPalier12, nbGrandsMatchs, weekEnd: !!weekEndP12, richesse: Math.round(richesseP12 * 100) / 100, nbMatchsDisponibles };
  const PALIER_JOUR_PAUVRE = [
    { nom: `Fiche unique (2-15, jour pauvre, vise ${cibleJourPauvre})`, cibleMin: cibleJourPauvre, cibleMax: 15, avecRepli: true,
      style: stylePauvre, classique: { cibleMin: 2 } }
  ];

  // ============================================================================
  // ORDRE CORRIGÉ (13/09) — CE BLOC ÉTAIT PHYSIQUEMENT PLACÉ APRÈS LA BOUCLE
  // DES PALIERS alors que son propre commentaire annonçait "SCORE EXACT
  // D'ABORD... AVANT les fiches classiques". Conséquence réelle observée en
  // production le 13/09 : Independiente — San Lorenzo publié "Victoire : 1"
  // (cote 2.05) dans un combiné ET "Score exact : 0:1" (cote 8.50) dans la
  // fiche exacte du même jour — deux paris mutuellement exclusifs.
  //
  // Le filtre anti-contradiction existait pourtant déjà (fixturesExclues),
  // mais il ne pouvait rien voir : fixturesUtiliseesScoreExact est une COPIE
  // de fixturesUtiliseesNormales (new Set(...)), et les matchs consommés par
  // les fiches normales de CE run n'étaient ajoutés qu'à l'original.
  //
  // Le bloc est maintenant exécuté AVANT la boucle des paliers. Effet
  // secondaire VOULU : le score exact sert en premier sur le pool complet —
  // il n'a jamais MOINS de matchs disponibles qu'avant, il en a davantage.
  // Ce sont les fiches normales qui cèdent les matchs réservés (elles
  // reçoivent déjà fixturesExclues: fixturesUtiliseesScoreExact dans
  // tenterEtPublierPalier, INCHANGÉ).
  // ============================================================================
  // SCORE EXACT D'ABORD (28/08 v6, retour explicite de James après le test
  // du 28/08 : la fiche normale du plan 3 avait utilisé jusqu'à 10 matchs
  // avant que son propre score exact ne soit tenté, ne laissant que des
  // miettes — aucune fiche score exact publiable). Construit et publié
  // AVANT les fiches classiques, pour que les matchs les mieux corroborés
  // (BTTS/totaux déjà validés, seul signal accepté par
  // construireFicheScoreExact) soient réservés au score exact avant que
  // les fiches normales (tours 1-3) ne les utilisent pour un autre marché.
  // fixturesUtiliseesScoreExact alimente ensuite fixturesExclues des
  // fiches normales (voir tenterEtPublier ci-dessus) — même principe
  // d'exclusivité qu'avant, juste dans l'autre sens. CHANGÉ (session
  // suivante) : plus de relance à 1.5, construireFicheScoreExact ne
  // rejette déjà plus sur le plancher (même principe que construireFiche)
  // — un seul essai suffit, "1 par plan par jour" reste inchangé.
  // CORRIGÉ (30/08, confirmé explicitement par James en 2 temps) : le score
  // exact n'a JAMAIS de plafond de cote — peu importe la cote atteinte, il
  // est TOUJOURS partagé entre les rangs 3 et 4 ensemble, jamais l'un sans
  // l'autre, sauf génération manuelle admin qui cible volontairement un
  // plan précis.
  // 1er correctif (insuffisant) : une seule construction par jour, mais
  // encore plafonnée à 100 (le max_total_odd du rang 3) — réglait le
  // symptôme de la boucle à deux constructions séparées (voir plus haut),
  // mais aurait quand même rejeté toute fiche au-delà de 100, ce qui n'est
  // pas ce que James demande.
  // MAINTENANT : AUCUN plafond de cote n'est appliqué à la construction ni
  // à l'étiquetage du score exact automatique — cibleMaxOverride neutralise
  // le plafond du plan de référence dans construireFicheScoreExact, et
  // l'étiquetage est FIXE sur le rang le plus bas éligible (rang 3),
  // jamais recalculé selon la cote atteinte. `plans` déjà trié ascendant,
  // donc le premier plan avec includes_exact_score=true est bien le rang 3.
  // Cascade d'accès existante (min_plan_rank<=rang abonné) garantit que le
  // rang 4 la voit aussi automatiquement. Le trigger Postgres
  // trg_valider_cote_plan a été mis à jour en parallèle (migration du
  // 30/08) pour exempter le score exact du contrôle de maximum, sinon
  // l'insertion aurait échoué (cote_hors_plage) dès que la cote dépasse
  // 100 — la contrainte "maximum toujours strict, jamais exemptable"
  // documentée jusqu'ici ne s'applique qu'aux fiches classiques.
  const planScoreExactRef = plans.find(p => p.includes_exact_score);
  if (planScoreExactRef && !jourRiche && !SCORE_EXACT_JOUR_PAUVRE) {
    console.log(`[BOT] Jour pauvre (${nbMatchsDisponibles} matchs utilisables < ${SEUIL_JOUR_RICHE}) : pas de fiche score exact, une fiche normale visible par tous les plans à la place.`);
  }
  if (planScoreExactRef && (jourRiche || SCORE_EXACT_JOUR_PAUVRE)) {
    const ficheExacte = construireFicheScoreExact(poolFoot, planScoreExactRef, {
      selectionsExclues, fixturesExclues: fixturesUtiliseesScoreExact,
      cibleMaxOverride: 99999 // aucun plafond réel pour le score exact automatique
    });
    stats.fichesGenerees++;
    if (!ficheExacte.valide) {
      console.log(`[BOT] Score exact : aucune fiche propre publiable — ${ficheExacte.selections.length} sélection(s) (minimum 3 requis), cote atteinte ${ficheExacte.coteTotale}.`);
    } else {
      // Score exact ne compte JAMAIS dans le plafond des 2 fiches
      // normales par match ni dans selectionsParFixture — seulement
      // selectionsExclues (empêche exactement le même score exact d'être
      // republié tel quel) et fixturesUtiliseesScoreExact (réserve ces
      // matchs, exclus des fiches normales ci-dessous).
      ficheExacte.selections.forEach(s => {
        selectionsExclues.add(`${s.fixtureId}|${s.market}|${s.pick}`);
        fixturesUtiliseesScoreExact.add(s.fixtureId);
        const sc = /(\d+):(\d+)/.exec(String(s.pick));
        if (sc) {
          const liste = scoresExactsParFixture.get(s.fixtureId) || [];
          liste.push({ home: parseInt(sc[1], 10), away: parseInt(sc[2], 10) });
          scoresExactsParFixture.set(s.fixtureId, liste);
        }
      });
      // Étiquetage FIXE au rang 3 (jamais recalculé selon la cote) — c'est
      // ce qui garantit le partage systématique 3+4 via la cascade, peu
      // importe la cote atteinte.
      //
      // REPRISE ANTI-COLLISION (17/09) — CORRIGE UNE FICHE SCORE EXACT
      // PERDUE CONSTATEE EN BASE LE 17/09 :
      //   fichesGenerees: 4, fichesPubliees: 2, erreur "publication ticket
      //   rang 3 : ... BOT-2026-09-17-FOOT-R3-EXACT already exists".
      //
      // Le suffixe '-EXACT' etait jusqu'ici FIXE, sans echappatoire — au
      // contraire des fiches normales (rang 1/2/3), qui ont deja un
      // suffixe -P2/-P3 depuis le correctif du 14/09 (rangsDejaPublies).
      // Si deux executions du bot se chevauchent (deux declenchements
      // Netlify proches, ou un run normal + un run manuel le meme jour),
      // la SECONDE a toujours echoue silencieusement sur cette ligne
      // precise, meme si sa propre fiche etait par ailleurs valide.
      //
      // Meme logique que les rangs normaux : on retente avec un suffixe
      // incremental UNIQUEMENT si la publication a echoue, jusqu'a 5
      // tentatives (tres large marge — un chevauchement de plus de 2 runs
      // le meme jour n'a jamais ete observe). `stats.erreurs.length`
      // avant/apres distingue un succes (rien ajoute) d'un echec.
      let publieExact = false;
      for (let tentative = 1; tentative <= 5 && !publieExact; tentative++) {
        const suffixe = tentative === 1 ? '-EXACT' : `-EXACT-${tentative}`;
        const nbErreursAvant = stats.erreurs.length;
        await publierFiche(planScoreExactRef, ficheExacte, dateCible, 'foot', noms, suffixe, { typePause: 'foot_exact' });
        publieExact = stats.erreurs.length === nbErreursAvant;
        if (!publieExact) {
          // CORRIGE (19/09) : DOUBLE FICHE SCORE EXACT (6 sélections au
          // lieu de 3) constatée en base le 19/09 — BOT-...-R3-EXACT et
          // BOT-...-R3-EXACT-2 créées à 7 secondes d'intervalle, avec des
          // scores différents pour le même match. Cause : deux exécutions
          // simultanées passaient toutes deux la protection
          // dejaGenereAujourdhui (vérification puis action, non atomique) ;
          // la seconde échouait sur le code '-EXACT' (contrainte d'unicité
          // en base) et la reprise anti-collision du 17/09 republiait alors
          // sa PROPRE fiche sous '-EXACT-2'.
          // Désormais : un échec de publication ne déclenche une nouvelle
          // tentative QUE si aucune fiche score exact automatique n'existe
          // déjà en base pour cette date. Sinon, c'est qu'un autre run l'a
          // publiée — on s'arrête (règle : maximum 3 sélections score exact
          // automatiques par jour). La contrainte d'unicité sur le code
          // reste l'arbitre atomique. Les fiches manuelles (préfixe ADM...)
          // ne sont pas concernées : elles ne passent pas par cette boucle.
          let exactDejaEnBase = false;
          let verifEchouee = false;
          try {
            const existantes = await sbSelect(
              'tickets',
              `select=id&play_date=eq.${dateCible}&code=like.BOT-${dateCible}-FOOT-R3-EXACT*&limit=1`
            );
            exactDejaEnBase = !!(existantes && existantes.length);
          } catch (e) {
            // Vérification impossible : dans le doute, on ne republie PAS
            // (mieux vaut zéro fiche en double qu'une deuxième fiche).
            stats.erreurs.push('verif_exact_existant: ' + e.message);
            exactDejaEnBase = true;
            verifEchouee = true;
          }
          if (exactDejaEnBase) {
            console.log(`[BOT] Score exact : une fiche existe déjà pour ${dateCible} (autre exécution simultanée) — pas de seconde fiche.`);
            // Le run perdant n'a rien publié : son erreur de collision est
            // attendue, on la retire pour ne pas polluer bot_run_log.
            if (!verifEchouee) stats.erreurs.length = nbErreursAvant;
            break;
          }
          if (tentative < 5) {
            console.log(`[BOT] Score exact : échec de publication sur le suffixe ${suffixe}, nouvelle tentative.`);
          }
        }
      }
    }
  }

  // Compte, pour CE run, combien de fiches ont déjà été publiées par rang.
  // Sert uniquement au suffixe anti-collision ci-dessous. La fiche score
  // exact est publiée avant cette boucle avec son propre suffixe '-EXACT'
  // et n'entre donc jamais dans ce compteur.
  const rangsDejaPublies = new Map();

  async function tenterEtPublierPalier(palier, palierSuivant) {
    // 14/11 (James : « ne pas ecraser le systeme d'avant, mais ajouter cela aussi ; selon le jour le bot
    // decide ») — DEUX STYLES, l'ancien est TOUJOURS construit :
    //   • CLASSIQUE = la fiche EXACTE de l'ancien systeme (memes cibles/options qu'avant le 14/11) ;
    //   • VARIE = cote visee tiree au hasard dans la fourchette, nombre de matchs variable, et pour une
    //     cible haute des pronostics un peu plus grands (toujours les plus fiables) ; on garde la
    //     variante VALIDE la plus proche de la cote visee (a ecart presque egal : le moins de matchs).
    // Le style du jour est tire au hasard (palier.style). FILET DE SECURITE : si le style choisi ne
    // donne pas de fiche valide, l'autre est pris -> jamais moins de fiches qu'avec l'ancien systeme.
    // Chaque version travaille sur ses PROPRES copies (aucune trace d'une version ecartee).
    const construire = (cfg, sansVariete) => {
      const varieteP1 = !!palier.maxMatchs && !sansVariete;   // 19/12 : palier 1 seulement
      const limiteHauts = palier.maxHauts && !sansVariete ? palier.maxHauts : 0;   // 20/12 : palier 2
      const buteursV = new Set(buteursUtilises), equipesV = new Map(equipesUtilisees), marchesJourV = new Map(marchesUtiliseesJour);
      const f = construireFiche(cfg.pool || (palier.gardes ? poolGardesPaliers() : poolFoot), plans[0], {
        buteursUtilises: buteursV, equipesUtilisees: equipesV, selectionsExclues, selectionsParFixture, matchUsageCount,
        fixturesExclues: partageAvecScoreExact ? fixturesExclusesNormales : fixturesUtiliseesScoreExact,
        scoresExactsParFixture: partageAvecScoreExact ? scoresExactsParFixture : null,
        nbMatchsDisponibles, marchesUtiliseesJour: marchesJourV, marchesHier,
        cibleMinOverride: cfg.cibleMin, cibleMaxOverride: cfg.cibleMax != null ? cfg.cibleMax : palier.cibleMax,
        pousserVersCibleMax: cfg.pousser || false,
        // 17/12 : plafond de matchs du palier (palier 1 : 3), jamais dépassé quelle que soit la version construite.
        maxSelectionsOverride: palier.maxMatchs ? Math.min(cfg.maxSel != null ? cfg.maxSel : palier.maxMatchs, palier.maxMatchs) : cfg.maxSel,
        coteMinSelection: cfg.coteMin,
        plafondsMarchePlusStricts: cfg.plafonds,
        bonus1x2DomicileSeulement: palier.mode === 'ficheDuJour',
        coteJamaisRepetee: palier.mode === 'palier12',
        unPlus25ParFiche: palier.mode === 'palier12',
        unVictoireParFiche: palier.mode === 'palier12',
        maxHautsParFiche: palier.mode === 'palier12' ? maxHautsPalier12 : palier.maxMatchs ? 1 : limiteHauts,   // 19/12 : palier 1 -> jamais deux hauts ; 20/12 : palier 2 -> 2 au plus
        hautsADeuxSeulement: !!palier.maxMatchs,
        unHautObligatoire: !!cfg.unHaut, coteMinSur: cfg.coteMinSur || 0, coteMinHaut: cfg.coteMinHaut || 0, coteMaxHaut: cfg.coteMaxHaut || (palier.maxMatchs ? 1.65 : 0), minSelections: cfg.minSel || palier.minMatchs || 0,
        coteMaxPari: palier.coteMaxPari || 0, coteMaxVictoire: palier.coteMaxVictoire || 0,
        maxVictoiresParFiche: palier.mode === 'apprenant' ? maxVictoiresGrosse : (palier.maxVictoires || 0),
        matchsClubTardifsEnDernier: true,
        buteurBloqueAutreFiche: buteurDejaUtiliseAujourdhuiAilleurs,
        uneFamilleParFiche: varieteP1,
        famillesVeille: varieteP1 ? famillesHierPalier1 : null
      });
      // 19/12 : filet — si la variété empêche toute fiche valide, on reprend la construction d'avant.
      if (varieteP1 && !(f && f.valide)) return construire(cfg, true);
      // 20/12 : filet de la limite de hauts du palier 2, sur la dernière version seulement (fiche d'avant, à partir de 4) :
      // les autres versions trop hautes sont juste écartées, jamais refaites sans la limite.
      if (limiteHauts && cfg === palier.classiqueRepli && !(f && f.valide && f.coteTotale >= (palier.seuilPublication || 0))) { stats.palier2FiletHauts = (stats.palier2FiletHauts || 0) + 1; return construire(cfg, true); }
      return { f, buteursV, equipesV, marchesJourV };
    };
    const seuilV = palier.seuilPublication != null ? palier.seuilPublication : 0;
    const estValide = v => !!(v && v.f.valide && v.f.coteTotale >= seuilV);
    // Ancien systeme (inchange)
    let vClassique = palier.classique ? construire(palier.classique) : null;
    let cfgClassique = palier.classique;
    // 19/12 : format « duo » (1 haut <= 1,65 + 1 sûr) — plusieurs essais selon la cote minimale du sûr ; on garde la fiche
    // valide d'au moins 2 avec la meilleure confiance (fiabilité réelle), jamais la plus grosse cote.
    if (palier.classique && palier.classique.unHaut) {
      const essais = [vClassique].concat([1.22, 1.25, 1.28, 1.30, 1.33, 1.36, 1.40].map(c => construire(Object.assign({}, palier.classique, { coteMinSur: c }))))
        .filter(v => estValide(v) && v.f.coteTotale >= palier.classique.cibleMin - 1e-9)
        .sort((x, y) => (y.f.confiance - x.f.confiance) || (x.f.coteTotale - y.f.coteTotale));
      if (essais.length) vClassique = essais[0];
    }
    // 19/12 : format du palier 1 sans fiche valide (ou sous la cote 2) -> construction d'avant.
    if (palier.classiqueSecours && !(estValide(vClassique) && vClassique.f.coteTotale >= palier.classique.cibleMin - 1e-9)) {
      const sec = construire(palier.classiqueSecours);
      if (estValide(sec) || !estValide(vClassique)) { vClassique = sec; cfgClassique = palier.classiqueSecours; stats.palier1Secours = true; }
    }
    if (palier.classiqueRepli && !estValide(vClassique) && palier.classiqueRepli.cibleMin !== palier.classique.cibleMin) {
      vClassique = construire(palier.classiqueRepli);
      stats.classiqueRepli = (stats.classiqueRepli || []).concat(palier.nom);
    }
    // 17/12 : palier limité en matchs (palier 1 : 3) resté sous sa cote minimale classique (ex. 1,87 avec 3 paris à
    // ~1,25) : nouvelle version avec des pronostics d'au moins cible^(1/maxMatchs) (2 en 3 matchs -> 1,26 chacun).
    if (palier.maxMatchs && cfgClassique && estValide(vClassique) && vClassique.f.coteTotale < cfgClassique.cibleMin - 1e-9) {
      const cm = Math.ceil(Math.pow(cfgClassique.cibleMin, 1 / palier.maxMatchs) * 100) / 100;
      const alt = construire(Object.assign({}, cfgClassique, { coteMin: Math.max(cm, cfgClassique.coteMin || 0) }));
      if (estValide(alt) && alt.f.coteTotale > vClassique.f.coteTotale) {
        vClassique = alt; stats.palierLimiteRehausse = (stats.palierLimiteRehausse || []).concat(palier.nom);
      }
    }
    // 10/12 (même correctif) : la construction classique s'arrête à 7 matchs avec les paris sûrs (~1,30) et plafonne
    // donc vers 6-7. Si elle reste loin de la cote tirée, la version d'avant « pronostics d'au moins cote^(1/7) » (la
    // même que le style varié utilisait déjà) est prise quand elle s'en approche mieux.
    if (palier.classiqueVersCible && estValide(vClassique) && vClassique.f.coteTotale < 0.85 * palier.cibleMin) {
      const cm = Math.round(Math.pow(palier.cibleMin, 1 / 7) * 100) / 100;
      const alt = construire(Object.assign({}, palier.classique, { coteMin: cm }));
      const ec = v => Math.abs(Math.log(v.f.coteTotale / palier.cibleMin));
      if (estValide(alt) && ec(alt) < ec(vClassique)) { vClassique = alt; stats.classiqueVersCible = (stats.classiqueVersCible || []).concat(palier.nom); }
    }
    // Nouveau : variantes autour de la cote visee
    const nbSelMax = palier.maxSelectionsOverride || (palier.cibleMax < 16 ? 7 : 10);
    const coteMinAuto = palier.cibleMin >= 6 ? Math.round(Math.pow(palier.cibleMin, 1 / nbSelMax) * 100) / 100 : null;
    const configs = [{ coteMin: palier.coteMinSelection, maxSel: palier.maxSelectionsOverride }];
    if (coteMinAuto && (!palier.coteMinSelection || coteMinAuto > palier.coteMinSelection)) configs.push({ coteMin: coteMinAuto, maxSel: palier.maxSelectionsOverride });
    if (palier.nbMatchsVise) {
      const n = palier.nbMatchsVise;
      configs.push({ coteMin: Math.max(palier.coteMinSelection || 0, Math.round(Math.pow(palier.cibleMin, 1 / n) * 100) / 100), maxSel: n });
    }
    // 17/12 : palier limité en matchs (palier 1 : 3) -> versions en plus avec des pronostics assez hauts pour atteindre la
    // cote visée, puis au moins la cote minimale classique (2), dans ce nombre de matchs.
    const coteMinPalier = palier.maxMatchs && palier.classique ? palier.classique.cibleMin : 0;
    if (palier.maxMatchs) {
      [palier.cibleMin, coteMinPalier].filter(c => c > 1).forEach(c =>
        configs.push({ coteMin: Math.max(palier.coteMinSelection || 0, Math.ceil(Math.pow(c, 1 / palier.maxMatchs) * 100) / 100), maxSel: palier.maxMatchs }));
    }
    const variantes = configs.map(c => construire({ cibleMin: palier.cibleMin, pousser: palier.pousserVersCibleMax, maxSel: c.maxSel, coteMin: c.coteMin }));
    const ecart = v => Math.abs(Math.log(v.f.coteTotale / palier.cibleMin));
    const sousMin = v => coteMinPalier > 0 && v.f.coteTotale < coteMinPalier - 1e-9;
    const variantesValides = variantes.filter(estValide).sort((x, y) => {
      if (sousMin(x) !== sousMin(y)) return sousMin(x) ? 1 : -1;   // 17/12 : sous la cote 2 = en dernier recours
      const d = ecart(x) - ecart(y);
      return Math.abs(d) < 0.1 ? x.f.selections.length - y.f.selections.length : d;
    });
    const meilleureVariante = variantesValides[0] || null;
    // GARDE « JAMAIS MOINS DE FICHES » : une fiche variee ne doit pas prendre les matchs dont la fiche
    // SUIVANTE (dans sa version classique) a besoin. Teste sur copies, rien n'est modifie.
    const suivantPossibleApres = v => {
      if (!palierSuivant || !palierSuivant.classique || !v || !v.f.valide) return true;
      const exclusV = new Set(partageAvecScoreExact ? fixturesExclusesNormales : fixturesUtiliseesScoreExact);
      const selExclV = new Set(selectionsExclues);
      v.f.selections.forEach(x => { exclusV.add(x.fixtureId); selExclV.add(`${x.fixtureId}|${x.market}|${x.pick}`); });
      const g = construireFiche(palierSuivant.gardes ? poolGardesPaliers() : poolFoot, plans[0], {
        buteursUtilises: new Set(v.buteursV), equipesUtilisees: new Map(v.equipesV), selectionsExclues: selExclV, selectionsParFixture, matchUsageCount,
        fixturesExclues: exclusV, scoresExactsParFixture: partageAvecScoreExact ? scoresExactsParFixture : null,
        nbMatchsDisponibles, marchesUtiliseesJour: new Map(v.marchesJourV), marchesHier,
        cibleMinOverride: (palierSuivant.classiqueRepli || palierSuivant.classique).cibleMin, cibleMaxOverride: palierSuivant.cibleMax,
        pousserVersCibleMax: palierSuivant.classique.pousser || false, maxSelectionsOverride: palierSuivant.classique.maxSel,
        buteurBloqueAutreFiche: buteurDejaUtiliseAujourdhuiAilleurs, matchsClubTardifsEnDernier: true
      });
      const seuilS = palierSuivant.seuilPublication != null ? palierSuivant.seuilPublication : 0;
      return g.valide && g.coteTotale >= seuilS;
    };
    let choisie, styleRetenu;
    const arr2 = x => Math.round(x * 100) / 100;
    // 10/12 — FORMAT COURT (1 jour sur 3, James : « court ne veut pas dire fixé à 4 matchs ; si la version normale
    // est 7/8, court peut être 5/6 ») : la fiche normale du jour est d'abord choisie comme avant, puis on cherche la
    // même fiche avec 1 ou 2 matchs DE MOINS (tiré au hasard), jamais le minimum possible. Même construction, mêmes
    // règles ; cote d'au moins 85 % de la cote tirée ; la fiche suivante reste protégée. Rien de valide -> normale.
    const raccourcir = (normale, T, versionsPossibles) => {
      if (!normale || !normale.f.valide) return null;
      const n0 = normale.f.selections.length;
      const moins = palier.moinsCourt || 1, nVise = n0 - moins;
      const ok = versionsPossibles.filter(v => { const k = v.f.selections.length;
        return estValide(v) && k < n0 && k >= Math.max(2, n0 - 2, palier.minMatchs || 0) && v.f.coteTotale >= 0.85 * T && suivantPossibleApres(v); })
        .sort((x, y) => (Math.abs(x.f.selections.length - nVise) - Math.abs(y.f.selections.length - nVise)) || (ecart(x) - ecart(y)));
      return ok[0] || null;
    };
    if (palier.mode === 'ficheDuJour') {
      const X = palier.cibleMin;
      const versions = [construire({ cibleMin: X })];
      for (let n = 2; n <= 7; n++) versions.push(construire({ cibleMin: X, maxSel: n, coteMin: arr2(Math.max(1.2, Math.pow(X, 1 / n) * 0.9)) }));
      // Versions au nombre de matchs tiré (et ses voisins dans les bornes) : pronostics dont la cote tourne
      // autour de X^(1/n), avec plusieurs largeurs de bande pour tenir ce nombre de matchs.
      const nV = palier.nbMatchsVise;
      // 04/12 (James) — GARDE-FOUS (jamais une interdiction) : les mêmes constructions sont refaites EN PLUS en
      // version « mélangée » (une seule victoire et un seul BTTS ; ou un seul pronostic de chaque type) et sans
      // les pronostics que l'apprentissage juge faibles. La version habituelle reste toujours construite ; le
      // choix se fait ensuite sur la chance estimée (voir chanceGarde).
      const fac = b => facteurGardeFdj(gardesFdj, b);
      const UN_DE_CHAQUE = { mk_1x2: 1, mk_btts: 1, mk_total_buts: 1, mk_double_chance: 1 };
      const UNE_VICTOIRE_UN_BTTS = { mk_1x2: 1, mk_btts: 1 };
      const poolsFdj = [{ pool: poolFoot, bandes: [1.06, 1.1, 1.15, 1.22, 1.3, 1.45] },
        { pool: poolFoot, bandes: [1.06, 1.1, 1.15, 1.22, 1.3, 1.45], plafonds: UN_DE_CHAQUE },
        { pool: poolFoot, bandes: [1.06, 1.1, 1.15, 1.22, 1.3, 1.45], plafonds: UNE_VICTOIRE_UN_BTTS },
        { pool: poolFoot.filter(b => fac(b) >= 0.97), bandes: [1.1, 1.22, 1.45], plafonds: UNE_VICTOIRE_UN_BTTS }];
      for (const { pool: poolF, bandes, plafonds } of poolsFdj)
      for (const n of [nV, nV - 1, nV + 1]) {
        if (n < palier.nbMatchsPossibles[0] || n > palier.nbMatchsPossibles[1]) continue;
        const m = Math.pow(X, 1 / n);
        for (const f of bandes) {
          const hi = m * f;
          // bande centrée, et bande « au-dessus » (chaque match >= cote moyenne : la fiche atteint la cible)
          for (const lo of [Math.max(1.2, m / f), Math.max(1.2, m)]) {
            if (lo > hi) continue;
            for (const cm of [X, X * 0.94])
              versions.push(construire({ pool: poolF.filter(b => b.odd >= lo && b.odd <= hi), cibleMin: arr2(cm), maxSel: n, plafonds }));
          }
        }
      }
      const PROCHE = Math.log(1.15); // à 15 % de la cible au plus
      const [nMinP, nMaxP] = palier.nbMatchsPossibles;
      const dansBornes = v => v.f.selections.length >= nMinP && v.f.selections.length <= nMaxP;
      // Raisonnable pour SA propre cote (sert seulement si rien n'est possible dans les bornes de la cible).
      const raisonnable = v => { const [a, z] = bornesMatchsFicheDuJour(v.f.coteTotale); return v.f.selections.length >= a && v.f.selections.length <= z; };
      // Toujours : cote >= 2 et nombre de matchs raisonnable pour la cote obtenue.
      const ok = v => estValide(v) && v.f.coteTotale >= 2 && raisonnable(v);
      let valides = versions.filter(v => ok(v) && dansBornes(v));
      if (!valides.length) valides = versions.filter(ok);
      // Chance estimée = produit des (1/cote x facteur appris), avec un léger malus quand un même type revient
      // (2 victoires, 2 BTTS, 2 « Moins »...) : mélanger les pronostics le plus possible.
      const chanceGarde = v => {
        const fams = new Map();
        let p = 1;
        v.f.selections.forEach(x => { p *= Math.min(0.97, Math.min(1, fac(x)) / x.odd); const t = familleGardeFdj(x); fams.set(t, (fams.get(t) || 0) + 1); });
        fams.forEach(c => { if (c > 1) p *= Math.pow(MALUS_MEME_TYPE_FDJ, c - 1); });
        return p;
      };
      const repeteCote = v => {
        const n = new Map(); let suite = 0, prec = null;
        for (const x of v.f.selections) {
          const c = Math.round(Number(x.odd) * 100);
          n.set(c, (n.get(c) || 0) + 1);
          suite = c === prec ? suite + 1 : 1; prec = c;
          if (n.get(c) > 2 || suite > 2) return true;
        }
        return false;
      };
      const nbTardifs = v => v.f.selections.filter(estMatchClubTardif).length;
      const cleChance = new Map();
      const ch = v => { if (!cleChance.has(v)) cleChance.set(v, chanceGarde(v)); return cleChance.get(v); };
      valides = valides.sort((x, y) => {
        const px = ecart(x) <= PROCHE, py = ecart(y) <= PROCHE;
        if (px !== py) return px ? -1 : 1;
        if (px && py) {
          // 05/12 (relecture) : règle des anciens paliers « jamais plus de 2 fois la même cote dans une fiche,
          // ni 2 fois de suite » d'abord respectée ; une version qui la relâche (bande de cotes étroite, ex.
          // 4 x 1,80 le 26/11) ne passe que s'il n'existe rien d'autre de proche — jamais une interdiction.
          const rx = repeteCote(x), ry = repeteCote(y);
          if (rx !== ry) return rx ? 1 : -1;
          const tx = nbTardifs(x), ty = nbTardifs(y);   // 05/12 : le moins de matchs de club après 20h
          if (tx !== ty) return tx - ty;
          const vx = Math.abs(x.f.selections.length - nV) <= 1, vy = Math.abs(y.f.selections.length - nV) <= 1;
          if (vx !== vy) return vx ? -1 : 1;
          // à cote presque égale, la meilleure chance estimée (chance x cote : compare des cotes un peu différentes)
          const d = ch(y) * y.f.coteTotale - ch(x) * x.f.coteTotale;
          if (Math.abs(d) > 1e-9) return d;
        }
        return ecart(x) - ecart(y);
      });
      // 05/12 (James : « je ne veux pas un système fixe, ex. cote 5 toujours en 4 matchs avec toujours les
      // mêmes 4 paris ») — VARIÉTÉ À FIABILITÉ ÉGALE : parmi les fiches proches de la cible, qui respectent la
      // règle des cotes répétées et dont la chance estimée x cote est à 5 % au plus de la meilleure, le bot tire
      // au hasard du jour (graine propre, n'influence aucun autre tirage) entre les COMPOSITIONS différentes
      // (types de paris + nombre de matchs). Même fiabilité, formule qui change d'un jour à l'autre.
      if (valides.length > 1 && ecart(valides[0]) <= PROCHE && !repeteCote(valides[0])) {
        const tete = valides[0], voisinTete = Math.abs(tete.f.selections.length - nV) <= 1;
        const ref = ch(tete) * tete.f.coteTotale;
        const signature = v => v.f.selections.map(familleGardeFdj).sort().join('+') + '/' + v.f.selections.length;
        const parSignature = new Map();
        valides.forEach(v => {
          if (ecart(v) > PROCHE || repeteCote(v) || nbTardifs(v) > nbTardifs(tete) || (Math.abs(v.f.selections.length - nV) <= 1) !== voisinTete) return;
          if (ch(v) * v.f.coteTotale < ref * SEUIL_VARIETE_FDJ) return;
          if (!parSignature.has(signature(v))) parSignature.set(signature(v), v);
        });
        const equivalentes = Array.from(parSignature.values());
        if (equivalentes.length > 1) {
          const elue = equivalentes[Math.floor(hasardVarieteFdj() * equivalentes.length)];
          valides = [elue].concat(valides.filter(v => v !== elue));
        }
        stats.varieteFicheDuJour = { equivalentes: equivalentes.length, compositions: equivalentes.map(signature) };
      }
      // Ne céder des matchs à la grosse cote QUE si elle peut vraiment passer 16 après cette fiche.
      const coteSuivanteApres = v => {
        if (!palierSuivant || !palierSuivant.classique) return Infinity;
        const exclusV = new Set(partageAvecScoreExact ? fixturesExclusesNormales : fixturesUtiliseesScoreExact);
        const selExclV = new Set(selectionsExclues);
        v.f.selections.forEach(x => { exclusV.add(x.fixtureId); selExclV.add(`${x.fixtureId}|${x.market}|${x.pick}`); });
        const g = construireFiche(poolFoot, plans[0], {
          buteursUtilises: new Set(v.buteursV), equipesUtilisees: new Map(v.equipesV), selectionsExclues: selExclV, selectionsParFixture, matchUsageCount,
          fixturesExclues: exclusV, scoresExactsParFixture: partageAvecScoreExact ? scoresExactsParFixture : null,
          nbMatchsDisponibles, marchesUtiliseesJour: new Map(v.marchesJourV), marchesHier,
          cibleMinOverride: palierSuivant.classique.cibleMin, cibleMaxOverride: palierSuivant.cibleMax,
          pousserVersCibleMax: palierSuivant.classique.pousser || false, maxSelectionsOverride: palierSuivant.classique.maxSel,
          buteurBloqueAutreFiche: buteurDejaUtiliseAujourdhuiAilleurs, matchsClubTardifsEnDernier: true
        });
        return g.valide ? g.coteTotale : 0;
      };
      // 05/12 : d'abord une version qui respecte la règle des cotes répétées (anciens paliers), sinon n'importe laquelle.
      const laissePalier3 = valides.find(v => !repeteCote(v) && coteSuivanteApres(v) >= 16) || valides.find(v => repeteCote(v) && coteSuivanteApres(v) >= 16);
      const premier = valides[0] || null;
      // 03/12 (James) : le bot ne doit pas être paresseux pour la grosse cote. Si aucune version ne lui laisse
      // de quoi passer 16, on garde, parmi les fiches du jour proches de la cible, celle qui lui laisse le plus.
      let meilleurPourP3 = null;
      if (premier && !laissePalier3 && coteSuivanteApres(premier) < 16) {
        const prochesTous = valides.filter(v => ecart(v) <= PROCHE);
        const proches = prochesTous.some(v => !repeteCote(v)) ? prochesTous.filter(v => !repeteCote(v)) : prochesTous; // 05/12
        let best = -1;
        for (const v of proches) { const c = coteSuivanteApres(v); if (c > best + 0.01) { best = c; meilleurPourP3 = v; } }
      }
      choisie = (premier && coteSuivanteApres(premier) >= 16) ? premier : (laissePalier3 || meilleurPourP3 || premier);
      styleRetenu = choisie ? 'fiche du jour' + (choisie !== premier ? ' (laisse des matchs à la grosse cote)' : '') : null;
      if (!choisie) { choisie = vClassique || variantes[0]; styleRetenu = 'fiche du jour : secours ancienne construction (hors bornes possible)'; }
      stats.ficheDuJour = { vise: X, nbMatchsVise: nV, bornes: palier.nbMatchsPossibles, publiee: choisie && choisie.f.valide ? choisie.f.coteTotale : null, matchs: choisie ? choisie.f.selections.length : 0,
        chance: choisie && choisie.f.valide ? Math.round(chanceGarde(choisie) * 1000) / 10 : null,
        versions: versions.length };
    } else if (palier.mode === 'palier12') {
      // 05/12 (James : « on ne change rien dans la configuration du palier 1/2, seulement de petites modifs qui
      // améliorent les résultats. 4 matchs pour une cote 2 c'est risqué : pour une cote 2, 2 ou 3 matchs avec des
      // cotes jugées fiables (1,40/1,50, ou un mélange 1,20/1,60) ; pas 7 matchs pour une cote 5/6, ni 5/6 matchs pour
      // 3/4/5. Les jours avec beaucoup de matchs, effort pour s'approcher de 15. Le vrai problème : le manque
      // d'apprentissage pour changer les pronostics qui échouent le plus ») :
      //  • construction INCHANGÉE (construireFiche, pronostics triés par fiabilité, mêmes règles) ;
      //  • apprentissage : la fiabilité de chaque pronostic est multipliée par le facteur appris de son type et de sa
      //    tranche de cote (90 jours, 0,80 à 1,10 ; chaque ligne de « Moins » à part) — un type qui échoue passe
      //    derrière, jamais exclu ; « Moins de 3.5 » choisi comme avant (aucun plafond) ;
      //  • BTTS + victoire dans la même fiche évités (voir plus bas) ;
      //  • nombre de matchs selon la cote (bornesMatchsPalier12) ; plages de cote par pari INCHANGÉES ; plusieurs
      //    constructions comparées (classique, « variée » d'avant, cotes minimum intermédiaires) -> mélanges variés ;
      //  • choix : parmi les versions à au moins 85 % de la cote visée, la plus forte chance estimée (à chance presque
      //    égale : moins de matchs). Aucune -> cote visée redescendue de 20 % (jusqu'à 2) ; rien -> ancienne fiche.
      const facP = b => facteurGardeFdj(gardesFdj, b);
      // 05/12 (James : « le plus de 2.5, jamais chaque jour si ce n'est pas fiable ») : le lendemain d'un « Plus de 2.5 »,
      // sa fiabilité est un peu réduite (rotation) ; l'apprentissage (ligne 2.5 apprise à part) fait le reste.
      const plus25Hier = (marchesHier.get('plus25') || 0) > 0;
      const poolP = poolFoot.concat(poolPlus25Fiable, poolVictoireFiable).filter(b => Number(b.odd) <= plafondSurPalier12(b) + 1e-9).map(b => { const f = facP(b) * (plus25Hier && estPlus25(b) ? ROTATION_PLUS25_VEILLE : 1) * (estVictoireExtRisquee(b) ? MALUS_VICTOIRE_EXT : 1); if (f === 1) return b;
        return Object.assign({}, b, { scoreFiabilite: (b.scoreFiabilite != null ? b.scoreFiabilite : 1 / b.odd) * f }); });
      // Chance estimée : la fiabilité du pool appris (déjà × facteur) ; un facteur > 1 n'augmente jamais la chance (plafond 1).
      const chanceP = v => v.f.selections.reduce((p, x) => { const f = facP(x);
        return p * Math.min(0.97, (x.scoreFiabilite != null ? x.scoreFiabilite : 1 / x.odd) * (f > 1 ? 1 / f : 1)); }, 1);
      const poolSansBtts = poolP.filter(b => b.market !== 'mk_btts'), poolSans1x2 = poolP.filter(b => b.market !== 'mk_1x2');
      const T = palier.cibleMin;
      const tri = (x, y) => { const d = chanceP(y) - chanceP(x); return Math.abs(d) > 0.005 * Math.max(chanceP(x), chanceP(y)) ? d : x.f.selections.length - y.f.selections.length; };
      // Cote visée hors d'atteinte (pas assez de pronostics fiables) : on redescend par pas de 20 % jusqu'à 2,
      // avec à chaque fois les bornes de matchs de la nouvelle cote.
      // 05/12 (James : « on évite les combinaisons BTTS et victoire dans une même fiche, une des deux échoue souvent »)
      // : 1er passage sans cette combinaison (même avec une cote visée plus basse) ; 2e passage, seulement si rien
      // n'a été trouvé, la combinaison est permise — jamais une interdiction.
      const combo = v => v.f.selections.some(x => x.market === 'mk_btts') && v.f.selections.some(x => x.market === 'mk_1x2');
      const versionsParCible = new Map();
      const versionsPour = t => {
        const cle = arr2(t);
        if (!versionsParCible.has(cle)) {
          const [a, z] = bornesMatchsPalier12(t), vs = [];
          for (let n = a; n <= z; n++) {
            // Plages de cote par pari INCHANGÉES (celles du palier 1/2 d'avant). Pour que la fiche ne soit jamais un
            // modèle fixe, plusieurs constructions sont comparées : la classique (aucune cote minimum), la « variée » de
            // l'ancien palier 1 (chaque pronostic >= cote^(1/n)), et des cotes minimum intermédiaires (1,25 … 1,50,
            // ~cote^(1/n) × 0,9) qui donnent des mélanges (1,23 · 1,30 · 1,50 · 1,70…). Le choix se fait ensuite sur la
            // chance estimée (fiabilité réelle + apprentissage), jamais au hasard.
            const cms = new Set([0, 1.25, 1.3, 1.35, 1.4, 1.45, 1.5, arr2(Math.pow(t, 1 / n) * 0.9), Math.round(Math.pow(t, 1 / n) * 100) / 100]);
            // Mêmes versions refaites sans BTTS, puis sans victoire (fiches sans la combinaison BTTS + victoire).
            [poolP, poolSansBtts, poolSans1x2].forEach(pl => cms.forEach(cm => vs.push(construire({ pool: pl, cibleMin: t, maxSel: n, coteMin: cm || undefined }))));
          }
          versionsParCible.set(cle, vs);
        }
        return versionsParCible.get(cle);
      };
      let tVise = T, nMin = 0, nMax = 0;
      for (const comboPermis of [false, true]) {
        tVise = T;
        // Cote visée hors d'atteinte (pas assez de pronostics fiables) : on redescend par pas de 20 % jusqu'à 2,
        // avec à chaque fois les bornes de matchs de la nouvelle cote.
        for (let essai = 0; essai < 12 && !choisie; essai++) {
          [nMin, nMax] = bornesMatchsPalier12(tVise);
          // Bornes vérifiées sur la cote visée ET sur la cote réellement obtenue (jamais 5 matchs pour une cote 5,2).
          const proches = versionsPour(tVise).filter(v => { if (!estValide(v) || v.f.coteTotale < 2 || v.f.coteTotale < 0.85 * tVise) return false;
            if (!comboPermis && combo(v)) return false;
            const k = v.f.selections.length, [, z] = bornesMatchsPalier12(v.f.coteTotale); return k >= nMin && k <= nMax && k <= z; });
          if (proches.length) { choisie = proches.sort(tri)[0]; styleRetenu = 'palier 1/2 réuni' + (tVise === T ? '' : ` (cote visée ramenée à ${arr2(tVise)})`) + (comboPermis ? ' (BTTS + victoire : aucune autre fiche)' : ''); break; }
          if (tVise <= 2) break;
          tVise = Math.max(2, tVise * 0.8);
        }
        if (choisie) break;
      }
      if (!choisie) { choisie = estValide(vClassique) ? vClassique : (vClassique || variantes[0]); styleRetenu = 'palier 1/2 réuni (ancienne fiche, secours)'; }
      stats.palier12 = { vise: T, viseFinal: arr2(tVise), bornes: [nMin, nMax], apprentissage: !!gardesFdj,
        retenue: choisie && choisie.f.valide ? { matchs: choisie.f.selections.length, cote: choisie.f.coteTotale, chance: Math.round(chanceP(choisie) * 1000) / 10 } : null };
    } else if (palier.mode === 'apprenant') {
      const T = palier.cibleMin;
      // Chance estimée = scoreFiabilite (apprentissage championnat + type de pronostic, inchangé).
      // 03/12 : une correction « par tranche de cote » avait été essayée ; testée sur le passé (887
      // pronostics, apprentissage avec les jours d'avant seulement) elle triait MOINS bien (AUC 0,621
      // contre 0,630) -> retirée (décision James).
      // 05/12 (James : « le plus de 2.5 est valable aussi pour la grosse cote ») : les « Plus de 2.5 » 1,30-1,94 y entrent
      // aussi (tri par fiabilité inchangé ; la victoire 1,30-1,54 reste réservée au palier 1/2 réuni).
      // 05/12 (James : victoires de la grosse cote « selon apprentissage, améliorer ») : pour la VICTOIRE seulement,
      // fiabilité × facteur appris (domicile / extérieur × tranche de cote, 90 jours, borné 0,80-1,10) et × 0,85 à
      // l'extérieur à 1,60+ (37 % réels). Autres paris : tri inchangé (décision du 03/12).
      const poolCorr = poolFoot.concat(poolPlus25Fiable).map(b => { if (!estVictoire(b)) return b;
        const f = Math.min(1, facteurGardeFdj(gardesFdj, b)) * (estVictoireExtRisquee(b) ? MALUS_VICTOIRE_EXT : 1); if (f === 1) return b;
        return Object.assign({}, b, { scoreFiabilite: (b.scoreFiabilite != null ? b.scoreFiabilite : 1 / b.odd) * f }); });
      const chance = v => v.f.selections.reduce((p, x) => p * Math.min(0.97, x.scoreFiabilite != null ? x.scoreFiabilite : 1 / x.odd), 1);
      const nMax = Math.min(12, palier.maxSelectionsOverride || 10);
      const versions = [];
      for (let n = 3; n <= nMax; n++) {
        versions.push(construire({ pool: poolCorr, cibleMin: T, maxSel: n, coteMin: palier.coteMinSelection }));
        const cm = arr2(Math.pow(T, 1 / n) * 0.9);
        if (cm > (palier.coteMinSelection || 0)) versions.push(construire({ pool: poolCorr, cibleMin: T, maxSel: n, coteMin: cm }));
      }
      // 03/12 (relecture) : l'ancienne construction peut aller jusqu'à 18 matchs -> gardée seulement si elle
      // respecte le maximum de 12 ; sinon elle ne sert que de secours (aucune version de 3 à 12 valide).
      if (vClassique && vClassique.f.selections.length <= nMax) versions.push(vClassique);
      const valides = versions.filter(estValide);
      const parChance = l => l.slice().sort((x, y) => (chance(y) - chance(x)) || (ecart(x) - ecart(y)));
      const zone = valides.filter(v => v.f.coteTotale >= Math.max(16, 0.75 * T));
      const au16 = valides.filter(v => v.f.coteTotale >= 16);
      // 03/12 (James, choix B) : cote visée impossible -> au moins la MOITIE de la cote visée (meilleure chance),
      // sinon la plus haute cote atteignable au-dessus de 16. Les jours de tirage haut gardent une vraie grosse cote.
      const moitie = valides.filter(v => v.f.coteTotale >= Math.max(16, 0.5 * T));
      if (zone.length) { choisie = parChance(zone)[0]; styleRetenu = 'apprenant (zone de la cote visée)'; }
      else if (moitie.length) { choisie = parChance(moitie)[0]; styleRetenu = 'apprenant (au moins la moitié de la cote visée)'; }
      else if (au16.length) { choisie = au16.slice().sort((x, y) => y.f.coteTotale - x.f.coteTotale)[0]; styleRetenu = 'apprenant (plus haute cote atteignable au-dessus de 16)'; }
      else if (valides.length) { choisie = valides.slice().sort((x, y) => y.f.coteTotale - x.f.coteTotale)[0]; styleRetenu = 'apprenant (filet : meilleure cote atteinte)'; }
      else { choisie = vClassique || variantes[0]; styleRetenu = 'apprenant (secours)'; }
      // 10/12 — FORMAT COURT de la grosse cote (1 jour sur 3) : choix normal d'abord (configuration inchangée), puis la
      // version de 1 à 3 matchs de moins avec la meilleure chance, toujours d'au moins 16 (11 -> 8-10, 8 -> 5-7).
      if (palier.formatCourt && choisie && choisie.f.valide && choisie.f.coteTotale >= 16) {
        const n0 = choisie.f.selections.length;
        const c = valides.filter(v => v.f.coteTotale >= 16 && v.f.selections.length < n0 && v.f.selections.length >= Math.max(3, n0 - 3));
        if (c.length) { choisie = parChance(c)[0]; styleRetenu += ` -> format court (${n0} -> ${choisie.f.selections.length} matchs)`; }
        else styleRetenu += ' (format court impossible : fiche normale)';
      }
      const vu = new Set();
      stats.palier3 = { vise: T, retenue: choisie && choisie.f.valide ? { matchs: choisie.f.selections.length, cote: choisie.f.coteTotale, chances: Math.round(chance(choisie) * 1000) / 10 } : null,
        versions: valides.map(v => ({ matchs: v.f.selections.length, cote: v.f.coteTotale, chances: Math.round(chance(v) * 1000) / 10 }))
          .filter(x => { const k = x.matchs + ':' + x.cote; if (vu.has(k)) return false; vu.add(k); return true; })
          .sort((a, b) => a.matchs - b.matchs).slice(0, 14) };
    } else if ((palier.styleFixe || palier.style) === 'varie') {
      if (meilleureVariante && (!estValide(vClassique) || suivantPossibleApres(meilleureVariante) || !suivantPossibleApres(vClassique))) { choisie = meilleureVariante; styleRetenu = 'varie'; }
      else { choisie = vClassique || variantes[0]; styleRetenu = meilleureVariante ? 'classique (garde fiche suivante)' : 'classique (secours)'; }
    } else {
      if (estValide(vClassique) || !meilleureVariante) { choisie = vClassique || variantes[0]; styleRetenu = 'classique'; }
      else { choisie = meilleureVariante; styleRetenu = 'varie (secours)'; }
    }
    // Une fiche normale déjà courte (5 matchs ou moins) n'est pas raccourcie : pour une cote 10-15 en 4 matchs, il ne
    // resterait que des paris hauts (victoires à 1,95-2,20) — contraire à la fiabilité.
    if (palier.formatCourt && !palier.mode && choisie && choisie.f.valide && choisie.f.selections.length < 6) styleRetenu += ' (format court : fiche déjà courte)';
    else if (palier.formatCourt && !palier.mode && choisie && choisie.f.valide) {
      const T = palier.cibleMin, n0 = choisie.f.selections.length, vs = [];
      for (let n = Math.max(2, n0 - 2); n < n0; n++) {
        const cm = Math.round(Math.pow(T, 1 / n) * 100) / 100;
        [palier.coteMinSelection, cm, Math.round(cm * 0.9 * 100) / 100].forEach(c => vs.push(construire({ cibleMin: T, maxSel: n, coteMin: c })));
      }
      const courte = raccourcir(choisie, T, vs);
      if (courte) { styleRetenu += ` -> format court (${n0} -> ${courte.f.selections.length} matchs)`; choisie = courte; }
      else styleRetenu += ' (format court impossible : fiche normale)';
    }
    (stats.stylesPaliers = stats.stylesPaliers || []).push(`${palier.nom} : ${styleRetenu}`);
    const fiche = choisie.f;
    const buteursTmp = choisie.buteursV, equipesTmp = choisie.equipesV;
    marchesUtiliseesJour.clear(); choisie.marchesJourV.forEach((v, k) => marchesUtiliseesJour.set(k, v));
    stats.fichesGenerees++;
    if (!fiche.valide) return false;
    // 14/11 : la cible VISEE peut etre tiree au hasard (voir paliers) ; le refus se fait sur le
    // seuil de publication du palier (palier 2 : 4 ; palier 3 : 20), jamais sur la cible tiree.
    const seuilPub = palier.seuilPublication != null ? palier.seuilPublication : palier.cibleMin;
    if ((!palier.avecRepli || palier.seuilPublication != null) && fiche.coteTotale < seuilPub) {
      if (palier.seuilPublication != null) console.log(`[BOT] ${palier.nom} : cote ${fiche.coteTotale.toFixed(2)} sous ${seuilPub} — pas publiée (évite un doublon au plan 1).`);
      return false;
    }
    buteursTmp.forEach(p => buteursUtilises.add(p));
    equipesTmp.forEach((v, k) => equipesUtilisees.set(k, v));
    const fixturesDeCetteFiche = new Set();
    fiche.selections.forEach(s => {
      selectionsExclues.add(`${s.fixtureId}|${s.market}|${s.pick}`);
      if (!selectionsParFixture.has(s.fixtureId)) selectionsParFixture.set(s.fixtureId, []);
      selectionsParFixture.get(s.fixtureId).push({ market: s.market, pick: s.pick });
      fixturesDeCetteFiche.add(s.fixtureId);
    });
    fixturesDeCetteFiche.forEach(fid => {
      matchUsageCount.set(fid, (matchUsageCount.get(fid) || 0) + 1);
      fixturesUtiliseesNormales.add(fid);
      // GARDE-FOU (13/09) — fixturesUtiliseesScoreExact est une COPIE de
      // fixturesUtiliseesNormales (new Set(...)), pas une référence : sans
      // cette ligne, un match pris ici n'est JAMAIS visible par
      // construireFicheScoreExact. Aujourd'hui le score exact est
      // construit AVANT cette boucle, donc cette ligne n'a aucun effet sur
      // le comportement courant — elle rend la contradiction
      // structurellement impossible si l'ordre des blocs venait à
      // rechanger un jour. Ne jamais la retirer.
      fixturesUtiliseesScoreExact.add(fid);
      fixturesExclusesNormales.add(fid); // comportement inchangé entre fiches normales (un match = une fiche normale par run)
    });
    // ÉTIQUETAGE PAR RANG EFFECTIF (inchangé, voir commentaire des règles
    // de partage ci-dessus) : jamais le palier visé, toujours le plafond
    // RÉELLEMENT atteint qui décide.
    const planEtiquette = plans.find(p => p.max_total_odd == null || fiche.coteTotale <= Number(p.max_total_odd)) || plans[0];

    // ========================================================================
    // SUFFIXE ANTI-COLLISION DE CODE (14/09) — CORRIGE UNE FICHE PERDUE PAR
    // JOUR DEPUIS AU MOINS LE 06/09.
    //
    // Le code d'une fiche vaut `BOT-<date>-<SPORT>-R<rang>` et tickets.code
    // porte un index UNIQUE. Or DEUX paliers différents produisent
    // structurellement une cote qui retombe sur le MÊME rang :
    //   Palier 1 (cible 2-4)   -> cote <= 4.2   -> rang 1 (plafond 15)
    //   Palier 2 (cible 4-15)  -> cote <= 15.75 -> rang 1 (plafond 15)
    // Le palier 1 publiait en premier et prenait le code. Le palier 2
    // construisait ensuite sa fiche avec succès, puis l'INSERT échouait :
    //   HTTP 409 — Key (code)=(BOT-2026-09-14-FOOT-R1) already exists
    //
    // Le suffixe ne s'applique QUE si ce rang a déjà été publié dans ce run.
    // ========================================================================
    const suffixeAntiCollision = rangsDejaPublies.has(planEtiquette.rank)
      ? `-P${rangsDejaPublies.get(planEtiquette.rank) + 1}`
      : '';
    // 21/12 : type pour l'interrupteur « Publication automatique » — donné par le PALIER, jamais déduit du code
    // (le 17/12, la grosse cote a reçu le code R1-P3). Fiche réunie / du jour / jour pauvre = palier 1.
    const typePause = /^Palier 3/.test(palier.nom) || palier.mode === 'apprenant' ? 'foot_p3' : /^Palier 2/.test(palier.nom) ? 'foot_p2' : 'foot_p1';
    const okPublication = await publierFiche(planEtiquette, fiche, dateCible, 'foot', noms, suffixeAntiCollision, { typePause });
    if (okPublication !== false) {
      rangsDejaPublies.set(planEtiquette.rank, (rangsDejaPublies.get(planEtiquette.rank) || 0) + 1);
    }
    console.log(`[BOT] ${palier.nom} publié : cote ${fiche.coteTotale.toFixed(2)}, étiqueté rang ${planEtiquette.rank}${suffixeAntiCollision}.`);
    return true;
  }

  // Jour pauvre (04/09, clarification explicite de James : "une seule
  // cote aléatoire... ou deux petites cotes aussi, c'est le bot qui
  // décide") — jamais un chiffre imposé (ni 7 ni aucun autre), le
  // résultat dépend uniquement des vraies cotes disponibles ce jour-là
  // (2, 3, 10, 12... selon le mix de sélections premium/safe réellement
  // trouvées). Une 2ᵉ fiche (même fourchette 2-15) est tentée seulement
  // si la 1ère a réussi ET que le pool le permet encore — jamais forcée,
  // jamais signalée comme une anomalie si elle échoue.
  const MAX_FICHES_JOUR_PAUVRE = 1; // 20/09 : « une seule cote qui partage avec tous les plans » (demande de James)
  // 04/12 : garde-fous de la fiche du jour (lecture seule des résultats ; en cas d'échec : facteurs neutres).
  const gardesFdj = (jourRiche && (FICHE_DU_JOUR_UNIQUE || PALIER_12_REUNI || DEUX_PALIERS)) ? await recupererGardesFicheDuJour() : null;
  if (gardesFdj) stats.gardesFicheDuJour = gardesFdj;
  // 10/12 : pool des deux paliers avec les garde-fous (recalculé si le pool change ; sans apprentissage lisible :
  // seul le malus de la victoire extérieure 1,60+ s'applique, facteurs appris neutres).
  let poolGardesSource = null, poolGardesCache = null;
  const poolGardesPaliers = () => {
    if (poolGardesSource !== poolFoot) { poolGardesSource = poolFoot; poolGardesCache = poolAvecGardesPaliers(poolFoot, gardesFdj); }
    return poolGardesCache;
  };
  const paliersATenter = jourRiche ? PALIERS_JOUR_RICHE : PALIER_JOUR_PAUVRE;
  console.log(`[BOT] Jour ${jourRiche ? 'RICHE' : 'PAUVRE'} (${nbMatchsDisponibles} matchs utilisables, seuil=${SEUIL_JOUR_RICHE}) — ${paliersATenter.length} palier(s) à tenter. Effort max toujours actif, vise ${CIBLE_GARANTIE}+ (plafond réel le plus haut des plans, max ${maxSelectionsEffortMax} sélections selon matchs dispo).`);
  for (let ip = 0; ip < paliersATenter.length; ip++) {
    const palier = paliersATenter[ip];
    const ok = await tenterEtPublierPalier(palier, paliersATenter[ip + 1]);
    if (!ok) {
      console.log(`[BOT] ${palier.nom} non publié (pool insuffisant pour cette cible, ou aucune sélection valide restante).`);
      // Le palier GARANTI (1 un jour riche, l'unique un jour pauvre) qui
      // échoue signale un pool vraiment trop pauvre pour tout le reste —
      // inutile de tenter les paliers suivants dans ce cas précis. Un
      // palier BONUS (2 ou 3) qui échoue n'arrête jamais les autres :
      // le palier 3 peut très bien réussir même si le palier 2 a échoué.
      if (palier.avecRepli) break;
    }
  }
  if (!jourRiche) {
    // Tentatives supplémentaires jour pauvre, jusqu'à MAX_FICHES_JOUR_PAUVRE
    // au total (la 1ère déjà tentée ci-dessus) — même fourchette 2-15,
    // aucun chiffre imposé, jamais un échec traité comme une anomalie.
    for (let i = 1; i < MAX_FICHES_JOUR_PAUVRE; i++) {
      const ok = await tenterEtPublierPalier(PALIER_JOUR_PAUVRE[0]);
      if (!ok) break; // pool épuisé : normal, pas une erreur
    }
  }


  await logFinal();
  return {
    statusCode: 200,
    body: `Terminé. ${stats.fichesPubliees} fiche(s) publiée(s) pour ${dateCible}.`
  };
}

module.exports.handler = handler;
module.exports.config = config;

// ============================================================================
// EXPORTS RÉUTILISABLES (26/08) — pour bot-generate-tickets-manual.js, la
// génération manuelle depuis le panneau admin. Exports purement ADDITIFS :
// rien n'est retiré ni modifié dans le comportement du handler cron
// ci-dessus, qui reste le SEUL point d'entrée déclenché automatiquement.
// Objectif : une seule et même logique de marché (extraireMarchesFoot,
// construireFiche...) pour le bot ET la génération manuelle — jamais deux
// copies qui pourraient diverger silencieusement au fil des ajustements.
// ============================================================================
module.exports.verifierConfigSupabase = verifierConfigSupabase;
module.exports.sbSelect = sbSelect;
module.exports.sbInsert = sbInsert;
module.exports.sbDelete = sbDelete;
module.exports.partsHaiti = partsHaiti;
module.exports.heureHaitiDuMatch = heureHaitiDuMatch;
module.exports.resetStats = resetStats;
module.exports.stats = stats;
module.exports.famillePronostic = famillePronostic;
module.exports.apiSportsGetRaw = apiSportsGetRaw;
module.exports.apiSportsGet = apiSportsGet;
module.exports.recupererFixturesJour = recupererFixturesJour;
module.exports.recupererCoteParFixture = recupererCoteParFixture;
module.exports.extraireMarchesFoot = extraireMarchesFoot;
module.exports.extraireMarchesBSD = extraireMarchesBSD;
module.exports.construireFiche = construireFiche;
module.exports.construireFicheScoreExact = construireFicheScoreExact;
module.exports.pickCompatibleAvecScore = pickCompatibleAvecScore;
module.exports.publierFiche = publierFiche;
module.exports.estEnPausePublication = estEnPausePublication;
module.exports.lirePausePublication = lirePausePublication;
module.exports.calculerSecoursAt = calculerSecoursAt;
module.exports.ALLOWED_LEAGUES_FOOT = ALLOWED_LEAGUES_FOOT;
module.exports.estExclueDesPaliers = estExclueDesPaliers;
module.exports.competitionAutorisee = competitionAutorisee;
module.exports.TOP_LEAGUES_FOOT = TOP_LEAGUES_FOOT;
module.exports.TZ_HAITI = TZ_HAITI;
module.exports.API_SPORTS_KEY = API_SPORTS_KEY;
module.exports.recupererFiabiliteMarches = recupererFiabiliteMarches;
module.exports.annoterPoolAvecFiabilite = annoterPoolAvecFiabilite;
module.exports.annoterPoolAvecBSD = annoterPoolAvecBSD;
// 03/12 : fiche du jour (tests/fiche-du-jour.test.js).
module.exports.bornesMatchsFicheDuJour = bornesMatchsFicheDuJour;
module.exports.calculerGardesFicheDuJour = calculerGardesFicheDuJour;
module.exports.poolAvecGardesPaliers = poolAvecGardesPaliers;
module.exports.estBloqueAppris = estBloqueAppris;
module.exports.MAX_MATCHS_PALIER1 = MAX_MATCHS_PALIER1;
module.exports.calculerVictoiresGrosse = calculerVictoiresGrosse;
module.exports.facteurGardeFdj = facteurGardeFdj;
module.exports.estMatchClubTardif = estMatchClubTardif;
// Exports ajoutés (28/08 v5, conversion en fonction Background) — pour que
// bot-diagnostics.js (fonction normale, synchrone, séparée) puisse
// reconstruire tous les modes ?diag=... sans dupliquer une seule ligne de
// logique. Rien n'est retiré ni modifié dans le comportement du handler
// ci-dessus, purement additif.
module.exports.filtrerCandidatsJour = filtrerCandidatsJour;
module.exports.recupererLigues = recupererLigues;
module.exports.recupererEquipes = recupererEquipes;
module.exports.recupererEvenementsBSD = recupererEvenementsBSD;
module.exports.trouverEvenementBSD = trouverEvenementBSD;
module.exports.diagnostiquerBBSD = diagnostiquerBBSD;
module.exports.diagnostiquerNBA = diagnostiquerNBA;
module.exports.diagnostiquerBasket = diagnostiquerBasket;
module.exports.diagnostiquerBasketStats = diagnostiquerBasketStats;
module.exports.FOOT_HOST = FOOT_HOST;
module.exports.NBA_HOST = NBA_HOST;
module.exports.BASKET_HOST = BASKET_HOST;
module.exports.BSD_API_KEY = BSD_API_KEY;
module.exports.BBS_API_KEY = BBS_API_KEY;
module.exports.BOOKMAKER_ID = BOOKMAKER_ID;
module.exports.dateCibleDemainHaiti = dateCibleDemainHaiti;
module.exports.attendre = attendre;
module.exports.sbRpc = sbRpc;
module.exports.verifierEtIncrementerQuota = verifierEtIncrementerQuota;
module.exports.enregistrerQuotaReel = enregistrerQuotaReel;
// Getter, pas la valeur brute (29/08) : un export direct de la variable
// capturerait sa valeur au moment du require() (toujours false), jamais
// mise à jour ensuite — le getter, lui, lit la valeur réelle à chaque appel.
module.exports.getQuotaInterneEpuise = () => quotaInterneEpuise;
module.exports.QUOTA_MAX_JOUR = QUOTA_MAX_JOUR;
module.exports.bornesMatchsPalier12 = bornesMatchsPalier12;
module.exports.estVictoireExtRisquee = estVictoireExtRisquee;
module.exports.plafondSurPalier12 = plafondSurPalier12;
module.exports.estHautParNature = estHautParNature;
