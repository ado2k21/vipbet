-- 14/12 (#9, point 9x, James : « plus réel ») : plan 4 « LIFETIME VIP A VIE » -> « VIP 12 MWA » (365 jours, même prix).
-- À APPLIQUER SEULEMENT APRÈS le déploiement du site (app.js?v=20261214a) : sinon l'ancien site traiterait un nouvel
-- acheteur du plan 4 comme un Lifetime.
-- Les abonnements existants ne sont JAMAIS touchés : un ancien Lifetime garde expires_at vide = accès à vie
-- (le site le reconnaît : p4 confirmé SANS date de fin). Seuls les NOUVEAUX paiements p4 reçoivent 365 jours
-- (paiement-create, stripe-webhook, confirmer_paiement_prestataire et la confirmation admin lisent duration_days).
-- Idempotent : peut être relancé sans effet.

update public.plans
   set duration_days = 365,
       name = 'VIP 12 MWA'
 where id = 'p4'
   and duration_days is null;

-- FAQ du menu (/faq) : la réponse « annuler mon abonnement » parlait du Lifetime sans renouvellement.
update public.faq
   set answer_ht = 'Wi. Abònman chak mwa yo senpleman fini nan dat ekspirasyon yo si ou pa renouvle. Plan VIP 12 MWA a se yon sèl peman pou 12 mwa, ou ka renouvle l 14 jou anvan li fini.',
       answer_fr = 'Oui. Les abonnements mensuels s''arrêtent simplement à leur date d''expiration si vous ne renouvelez pas. Le plan VIP 12 MOIS est un paiement unique pour 12 mois, renouvelable 14 jours avant la fin.',
       answer_en = 'Yes. Monthly subscriptions simply stop at their expiry date if you don''t renew. The VIP 12 MONTHS plan is a one-time payment for 12 months, renewable 14 days before it ends.'
 where answer_ht like '%Plan Lifetime a se yon sèl peman%';
