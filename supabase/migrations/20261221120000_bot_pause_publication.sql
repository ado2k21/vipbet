-- 21/12 (James) : interrupteurs « Publication automatique » (Admin -> Fiches).
-- Une ligne = ce type de fiche du bot NE SE PUBLIE PAS tout seul pour cette date de matchs :
-- le bot crée la fiche comme avant, mais cachée (published = false) ; l'admin la publie à la main.
-- Aucune ligne = comportement normal. Ne touche à aucune autre table, ne supprime rien.
create table if not exists public.bot_pause_publication (
  play_date  date not null,
  type       text not null check (type in ('foot_p1','foot_p2','foot_p3','foot_exact','basket')),
  created_at timestamptz not null default now(),
  created_by uuid default auth.uid(),
  primary key (play_date, type)
);

alter table public.bot_pause_publication enable row level security;

-- Seuls les admins voient, ajoutent et retirent (le bot lit avec sa clé serveur, qui ignore la RLS).
drop policy if exists "admin lit" on public.bot_pause_publication;
create policy "admin lit" on public.bot_pause_publication for select using (public.is_admin());
drop policy if exists "admin ajoute" on public.bot_pause_publication;
create policy "admin ajoute" on public.bot_pause_publication for insert with check (public.is_admin());
drop policy if exists "admin retire" on public.bot_pause_publication;
create policy "admin retire" on public.bot_pause_publication for delete using (public.is_admin());
