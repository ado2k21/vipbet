-- VIP BETCOTE — 01/12 (James : « lance la migration ») : « vitrine » Telegram (ADDITIVE) — APPLIQUÉE le 01/12 via execute_sql, vérifiée (RLS active, anon/authenticated sans accès, telegram_envois inchangée).
-- Une fiche GAGNÉE d'un plan supérieur (ex. score exact du plan VIP 30 JOU) est aussi postée, avec une
-- carte différente, dans les groupes VIP des plans plus bas, pour donner envie de monter de plan.
-- Table de suivi séparée : telegram_envois (fiches + résultats) n'est jamais touchée.
-- Une vitrine par (fiche, groupe). Sans cette table, le relais ne fait simplement rien de nouveau.
create table if not exists public.telegram_vitrine (
  ticket_id   uuid        not null references public.tickets(id) on delete cascade,
  groupe      smallint    not null check (groupe between 1 and 4),
  statut      text        not null default 'envoi' check (statut in ('envoi','envoye')),
  message_id  bigint,
  created_at  timestamptz not null default now(),
  sent_at     timestamptz,
  primary key (ticket_id, groupe)
);
alter table public.telegram_vitrine enable row level security;
-- Aucune policy : seul le service_role (fonction Netlify) y accède.
revoke all on public.telegram_vitrine from anon, authenticated;
