/* 02/12 (James : « Secrets exposés, pas déployé — avant tout Met sur git une vérification est lancée
   pour voir si un secret est exposé, et les petits bugs »).
   Le déploiement Netlify du 02/12 a été BLOQUÉ (« secrets scanning ») : un test contenait les vrais
   identifiants des groupes VIP Telegram (valeurs des variables TELEGRAM_VIP_CHAT_P1..P4).
   Ce test parcourt TOUS les fichiers suivis par git et échoue s'il trouve une valeur secrète ;
   il vérifie aussi que chaque fichier JavaScript se lit sans erreur de syntaxe.
   Lancer : node tests/verif-secrets.test.js (lancé avec les autres tests avant chaque « Met sur git »). */
'use strict';
const { execSync, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const RACINE = path.join(__dirname, '..');
const fichiers = execSync('git ls-files --cached --others --exclude-standard', { cwd: RACINE, encoding: 'utf8' }).split('\n').filter(Boolean)
  .filter(f => !/\.(png|jpe?g|webp|gif|ico|woff2?|ttf|otf|wasm|pdf|mp4|zip)$/i.test(f));

// Valeurs PUBLIQUES par conception (jamais un secret) : clé Supabase « publishable », script Sentry.
const PERMIS = [/sb_publishable_[A-Za-z0-9_-]+/g, /js\.sentry-cdn\.com\/[a-f0-9]{32}/g];

const MOTIFS = [
  ['identifiant de groupe Telegram (TELEGRAM_VIP_CHAT_* / ADMIN)', /-100(?!0000000)\d{10}\b/],
  ['token de bot Telegram', /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/],
  ['clé Supabase secrète', /sb_secret_[A-Za-z0-9_-]{10,}/],
  ['JWT (service_role ou autre)', /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['clé Stripe', /\b(sk|rk)_(live|test)_[A-Za-z0-9]{10,}/],
  ['secret de webhook Stripe', /\bwhsec_[A-Za-z0-9]{10,}/],
  ['clé Resend', /\bre_[A-Za-z0-9]{8,}_[A-Za-z0-9]{8,}/],
  ['clé privée', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['clé AWS', /\bAKIA[0-9A-Z]{16}\b/],
  ['clé Google', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['mot de passe dans une URL', /:\/\/[^\s/:@'"]+:[^\s/@'"]{6,}@/],
];

const trouves = [];
for (const f of fichiers) {
  let texte;
  try { texte = fs.readFileSync(path.join(RACINE, f), 'utf8'); } catch (_) { continue; }
  PERMIS.forEach(p => { texte = texte.replace(p, ''); });
  const lignes = texte.split('\n');
  lignes.forEach((l, i) => {
    for (const [nom, re] of MOTIFS) if (re.test(l)) trouves.push(`${f}:${i + 1} — ${nom}`);
  });
}

// Petits bugs : chaque fichier JavaScript doit se lire sans erreur de syntaxe.
const erreursSyntaxe = [];
for (const f of fichiers.filter(x => /\.(c?js)$/.test(x))) {
  try { execFileSync(process.execPath, ['--check', path.join(RACINE, f)], { stdio: 'pipe' }); }
  catch (e) { erreursSyntaxe.push(`${f} — ${String(e.stderr || e.message).split('\n').slice(0, 5).join(' ')}`); }
}

if (trouves.length || erreursSyntaxe.length) {
  if (trouves.length) console.error('SECRET POSSIBLE (à retirer avant « Met sur git ») :\n  ' + trouves.join('\n  '));
  if (erreursSyntaxe.length) console.error('ERREUR DE SYNTAXE :\n  ' + erreursSyntaxe.join('\n  '));
  process.exit(1);
}
console.log(`OK   aucun secret trouvé dans ${fichiers.length} fichiers suivis ; syntaxe JavaScript OK`);
