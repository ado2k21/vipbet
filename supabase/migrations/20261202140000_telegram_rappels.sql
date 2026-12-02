-- VIP BETCOTE — 02/12/2026 — À APPLIQUER SEULEMENT AVEC L'ACCORD DE JAMES (pas encore appliquée).
-- Rappels de fin de plan dans le groupe VIP de la personne (netlify/functions/telegram-rappels-plan.js).
-- Table de suivi ADDITIVE : un rappel par (abonnement, type) — jamais deux fois. Aucune autre table touchée.
-- Sans cette table, la fonction ne fait rien.
create table if not exists public.telegram_rappels (
  subscription_id uuid        not null references public.subscriptions(id) on delete cascade,
  type            text        not null check (type in ('j3','j0')),
  user_id         uuid        not null,
  chat_id         bigint      not null,
  statut          text        not null default 'envoi' check (statut in ('envoi','envoye')),
  message_id      bigint,
  created_at      timestamptz not null default now(),
  sent_at         timestamptz,
  primary key (subscription_id, type)
);
alter table public.telegram_rappels enable row level security;
-- Aucune policy : seul le service_role (fonction Netlify) y accède.
revoke all on public.telegram_rappels from anon, authenticated;
