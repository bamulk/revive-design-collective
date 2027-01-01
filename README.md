# Revive Design Collective

Home staging company management app — clients, stages, estimates, employees, photos, invoicing, finance, and a client portal.

Stack: Next.js 16 (App Router) · TypeScript · Tailwind · Supabase (Postgres + Auth + Storage) · Resend · SignatureAPI · Plaid · web push.

> Cloned from the Stone Home Staging app (`bamulk/staging`) and rebranded. The Zoho Invoice integration was removed — invoicing is built in (PDF generation + email), and payments are recorded manually (check / cash / zelle / venmo / card / other). Clients can also pay an invoice by card on its own pay page (`/pay/<token>`) through Revive's own Stripe account, with a 3% convenience fee added on top; that payment records itself. Card payments stay off until both Stripe keys are set (see "Card payments" below).

## Card payments (optional)

Every invoice (stage, extension, extra fee, custom) has a private pay page at `/pay/<token>`. With card payments on, invoice emails, reminders and PDFs link to it, admins get a "Copy payment link", and the client portal shows "Pay online". With them off, none of that appears and the page only shows the check / Zelle details.

1. Run `supabase/migrations/081_card_payments.sql` on Supabase.
2. In Stripe (Revive's own account), add a webhook endpoint at `https://<your app domain>/api/stripe/webhook` with these events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `refund.created`.
3. Set `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` (the endpoint's signing secret) in Vercel, then redeploy. Card payments turn on only when both are set.

The invoice is credited with what was owed; the 3% fee is not. A refund made in Stripe is not recorded in the app: admins get a push and an email, and take the payment off by hand if the invoice should count as unpaid.

## 1. Supabase setup

This app needs its **own** Supabase project (do not reuse the original's).

1. Create a Supabase project at https://supabase.com.
2. In **SQL editor**, run `supabase/schema.sql` first — it creates the base tables, RLS, the `stage-photos` storage bucket, and a trigger that auto-creates a `profiles` row on signup.
3. Then run every file in `supabase/migrations/` **in numeric order** (001 → 035). They build the rest of the schema: tasks, signatures, pricing, estimates, expenses, push subscriptions, Plaid, payments, and more.
4. From **Project Settings → API**, copy:
   - Project URL → `NEXT_PUBLIC_SUPABASE_URL`
   - `anon` public key → `NEXT_PUBLIC_SUPABASE_ANON_KEY`
   - `service_role` secret key → `SUPABASE_SERVICE_ROLE_KEY` (server-only; needed for inviting/removing employees)

### Bootstrap the first admin

The app is invite-only, so create the first user in the Supabase dashboard:
**Authentication → Users → Add user → Create new user** (set a password and
check "Auto Confirm User" — the signup trigger creates the `profiles` row).
Then promote them:

```sql
update public.profiles set role = 'admin' where email = 'you@example.com';
```

Further users are invited from the in-app **Employees** page (requires
`RESEND_API_KEY` + `EMAIL_FROM`).

## 2. Environment

```bash
cp .env.local.example .env.local   # then fill it in
```

See the comments in `.env.local.example` for where each key comes from. Everything except Supabase is optional-ish — features degrade gracefully (no Resend key → no emails, no Plaid keys → no bank feed, etc.).

## 3. Run locally

```bash
npm install
npm run dev
```

Open http://localhost:3000.

## 4. Deploy (Vercel)

This project deploys to its **own Vercel account/team** (separate from the original app's).

1. Push this repo to GitHub and import it in the Vercel dashboard on the target account.
2. Add all `.env.local` values as Environment Variables in the Vercel project.
3. `vercel.json` defines the daily cron jobs (`reminders`, `extension-reminders`, `check-listing-status`, `plaid-sync`). Set `CRON_SECRET` so the endpoints reject outside calls.
4. Point the production domain (e.g. `app.revivedesigncollective.com`) at the project and update `NEXT_PUBLIC_APP_URL` / `NEXT_PUBLIC_SITE_URL` to match.

## App structure

- `/login` — sign in (invite-only; no self-signup); `/portal` — client-facing portal
- `/` — dashboard with stats and upcoming stages
- `/clients` — list/create; `/clients/[id]` — edit + their stages
- `/stages` — list (+ board / calendar / map / groups views); `/stages/new` — create; `/stages/[id]` — edit, photos, contract, invoice
- `/estimates` — create and share estimates clients can accept online
- `/finance` — expenses, Plaid bank feed, P&L export
- `/employees` — admin only: invite, role change, remove

## Notes

- The `stage-photos` storage bucket is private. Photos are served via signed URLs (1h).
- Auth gate lives in `src/proxy.ts` (Next 16 renamed `middleware` → `proxy`).
- All mutations go through Server Actions in `actions.ts` files next to each route.
- The app icons in `public/` (`icon.png`, `icon-maskable.png`, `apple-icon.png`) are generated placeholders — swap in real brand assets when available.
