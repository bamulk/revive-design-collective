# Syncing updates from the original app (Stone Home Staging)

Revive was **copied** from Stone Home Staging (`bamulk/staging`), not git-forked,
so the two repos share no history — there's no automatic `git merge`. Bringing
over new upstream work is a **selective cherry-pick + reconcile** process.

## Remote

```bash
git remote add upstream git@github.com:bamulk/staging.git   # one-time
git fetch upstream
```

## Last sync point

- **Original clone point:** upstream `74c6b97` (2026-07-01)
- **Last synced up to:** upstream `6bb5994` (2026-08-21)

Update the "last synced" line whenever you sync again — it's how you know the
starting point for next time. To see what's new since the last sync:

```bash
git fetch upstream
git log --reverse --oneline 6bb5994..upstream/main
```

## Procedure

1. Branch: `git switch -c sync-upstream`
2. Cherry-pick the new commits in order:
   `git cherry-pick -x <oldest>^..<newest>` (or a curated list).
3. Resolve conflicts **preserving Revive's divergences**:
   - Brand: keep "Revive Design Collective", never "Stone Home Staging".
   - Palette: sage `#7c8b76` (dark `#9dae95`), never gold `#a9761e`/`#d9b679`.
   - No Zoho. No Stone-style online payment (`accept_online_payment`,
     `stripe_payment_link_url`, payment links, the `payment_methods` table,
     the refunds ledger) — strip these if a ported commit reintroduces them.
     Revive has its OWN card payments (ported by hand, see below): the
     `/pay/<token>` page, `src/lib/{stripe,pay-url,pay-context,card-*}.ts`,
     `/api/stripe/webhook`, migration 081. Keep those; reconcile an upstream
     change to them by hand, with `STRIPE_APP_TAG` kept as
     `revive-design-collective`.
   - Keep `EMAIL_REPLY_TO` (Revive's reply-to mechanism).
4. Skip commits that don't apply: the "Reply-To shop inbox" commit
   (superseded by `EMAIL_REPLY_TO`) and no-op "redeploy" chores.
5. After picking, sweep:
   ```bash
   grep -rniE "stone home|stonehomestaging|montserrat" src public
   grep -rniE "zoho|accept_online_payment|stripe_payment_link|payment_methods" src
   grep -rni "stripe" src   # only Revive's card payment files should match
   grep -rniE "#a9761e|#d9b679|#d4a24a" src
   ```
   Fix anything that turns up.
6. If `package.json` changed, run `npm install`.
7. **Migrations:** new `supabase/migrations/*.sql` files must be run on Revive's
   Supabase (SQL editor), and added to `supabase/setup-full.sql`. Watch for
   number collisions with Revive-only migrations and renumber the Revive ones
   to the end.
8. Verify: `npx tsc --noEmit` and `npm run build`.
9. Merge to `main`, push, run the new migrations on Supabase, redeploy.

## Ported manually (not a full sync)

These were brought over by hand. They do **not** move the "Last synced up to"
line above: a later sync will meet them again and should skip or reconcile them.

### 2026-12-04: Zillow address lookup fix

The old RapidAPI service ("Zillow.com Live Data Scraper") has answered 502
since about 10/19/2026, so "Look up from address" failed. Ported from upstream
`c66c01b`, `6743026`, `0b5103c`, `192ff3a` and the `src/lib` part of `8b59b11`,
taking upstream `main`'s current version of each file:

- Taken: `src/lib/listing-service.ts` (OpenWeb Ninja "Real-Time Real-Estate
  Data" on RapidAPI, same `RAPIDAPI_KEY`), `src/lib/property-lookup.ts`,
  `src/lib/property-fill.ts`, `src/lib/property-records.ts` (RentCast public
  records, inert without `RENTCAST_API_KEY`), `src/lib/zillow-link.ts`;
  `/api/property-lookup` (team only, `records=1` / `facts=1`, 503 when
  Zillow's search is down); `PropertyDetailsFields` logic (kept Revive's
  markup and classes, not upstream's `@/components/ui` tokens) with
  `defaultZillowUrl`; estimate and stage actions only send/clear
  `zillow_url` when the form changed the link (`zillowUrlPatch`) and link a
  missing one after save (`linkZillowIfMissing`).
- Migration: upstream `081_property_record_lookups.sql` became Revive's
  `077_property_record_lookups.sql` (only needed once `RENTCAST_API_KEY` is
  set).
- Daily listing check (`/api/cron/check-listing-status`): kept Revive's own
  route and columns, adapted to the new `ListingStatusResult` (ok / no_data /
  error), stops early when the service looks down or 30 or fewer monthly
  calls are left.
- Not taken: upstream's `src/lib/listing-check*.ts`, the listing-check run
  tables and migrations, the dashboard "Pending listings" changes, the
  stage-page status display changes, `scripts/test-listing-check.mjs` and
  `scripts/backfill-zillow-urls.mjs` changes, and the daily check's
  link backstop for staged homes with no link.

### 2027-01-01: Card payments on a pay page

Ported by hand from upstream's pay links and card checkout (`src/lib/stripe.ts`,
`pay-url.ts`, `pay-context.ts`, `card-checkout.ts`, `card-payments.ts`,
`card-payment-notify.ts`, `/api/stripe/webhook`, `/pay/[token]`), adapted to
Revive: its own Stripe account (`STRIPE_APP_TAG` = `revive-design-collective`),
four invoice kinds (stage, extension, extra fee, custom `invoices`), a 3%
convenience fee on top that is never credited, Revive's look, and migration
`081_card_payments.sql` (Revive's own number; upstream's `080_pay_links.sql`
is different).

- Not taken: the `payment_methods` table and settings page (the pay page
  lists `PAYMENT_METHOD_TERMS` and cash), the refunds ledger (a Stripe refund
  only tells the admins), no-charge invoices, payment links, upstream's UI kit.
- Differences on purpose: a stage or custom invoice already marked paid is
  not credited again (recorded as `already_paid` and the admins are emailed);
  an extra fee whose amount changed after checkout opened is `amount_changed`
  like an extension.
