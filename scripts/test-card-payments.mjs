// Card payments on the pay page, with the database and Stripe replaced by
// in-memory fakes (scripts/_fake-db.mjs and a fake Stripe below):
//   - the card charge: cents, the 3% fee, the wording with commas
//   - each invoice kind (stage, extension, fee, custom) is recorded once,
//     credited with the balance and never the fee, the admins told once
//   - the webhook and the pay page recording the same checkout at once
//   - a redelivery after staff deleted the payment puts nothing back
//   - a run that died before logging is finished by the next one
//   - already paid, void / gone / withdrawn, amount changed, overpaid
//   - a partial balance is what the checkout charges
//   - two tabs end up with one open checkout
//   - retiring a checkout: none, expired, paid, unknown, card off
//   - another app's checkout or refund is ignored; a refund of ours tells
//   - the pay page's reads fail closed; card payments off
//
//   node scripts/test-card-payments.mjs
//
// Made-up people and made-up keys only; nothing leaves the machine.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import { loadTs } from "./ts-load.mjs";
import { cardPaymentsDb } from "./_fake-db.mjs";

process.env.NEXT_PUBLIC_APP_URL = "https://pay.example.test";
delete process.env.NEXT_PUBLIC_SITE_URL;
const cardOn = () => {
  process.env.STRIPE_SECRET_KEY = "sk_test_not_real";
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_not_real";
};
const cardOff = () => {
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_WEBHOOK_SECRET;
};
cardOn();

const stubs = {
  "@/lib/supabase/admin":
    "export function createAdminClient() { throw new Error('tests pass their own client'); }\nexport const createFreshAdminClient = createAdminClient;",
  "@/lib/card-payment-notify":
    "export async function notifyCardPayment() { throw new Error('tests pass their own notify'); }\nexport async function notifyCardRefund() {}",
};
const checkout = await loadTs("src/lib/card-checkout.ts", { stubs });
const payments = await loadTs("src/lib/card-payments.ts", { stubs });
const payCtx = await loadTs("src/lib/pay-context.ts", { stubs });
const charge = await loadTs("src/lib/card-charge.ts", { stubs });
const refunds = await loadTs("src/lib/card-refunds.ts", { stubs });
const stripeLib = await loadTs("src/lib/stripe.ts", { stubs });
const payUrl = await loadTs("src/lib/pay-url.ts", { stubs });

const APP = "revive-design-collective";
let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (e) {
    console.error(`FAIL - ${name}`);
    throw e;
  }
}

// ---------------------------------------------------------------- fakes

/** Stripe's checkout sessions, in memory. */
function fakeStripe() {
  const sessions = new Map();
  let n = 0;
  let down = false;
  const missing = () =>
    new Stripe.errors.StripeInvalidRequestError({
      message: "No such checkout.session",
      code: "resource_missing",
      type: "invalid_request_error",
    });
  const offline = () =>
    new Stripe.errors.StripeConnectionError({ message: "Stripe is unreachable (test)" });
  const api = {
    sessions,
    setDown(v) {
      down = v;
    },
    /** The client finishes paying. */
    pay(id) {
      const s = sessions.get(id);
      s.status = "complete";
      s.payment_status = "paid";
      s.payment_intent = `pi_test_${id.slice(-6)}`;
      return s;
    },
    checkout: {
      sessions: {
        async create(p) {
          if (down) throw offline();
          n++;
          const id = `cs_test_${String(n).padStart(6, "0")}`;
          const amount = p.line_items.reduce(
            (s, li) => s + li.price_data.unit_amount * li.quantity,
            0,
          );
          const s = {
            id,
            object: "checkout.session",
            url: `https://checkout.stripe.test/c/pay/${id}`,
            status: "open",
            payment_status: "unpaid",
            amount_total: amount,
            currency: "usd",
            metadata: { ...p.metadata },
            expires_at: p.expires_at,
            created: Math.floor(Date.now() / 1000),
            customer_email: p.customer_email ?? null,
            payment_intent: null,
            _params: p,
          };
          sessions.set(id, s);
          return s;
        },
        async retrieve(id) {
          if (down) throw offline();
          const s = sessions.get(id);
          if (!s) throw missing();
          return { ...s };
        },
        async expire(id) {
          if (down) throw offline();
          const s = sessions.get(id);
          if (!s) throw missing();
          if (s.status !== "open") {
            throw new Stripe.errors.StripeInvalidRequestError({
              message: "Only Checkout Sessions with a status of open can be expired.",
              type: "invalid_request_error",
            });
          }
          s.status = "expired";
          return { ...s };
        },
      },
    },
  };
  return api;
}

const notices = () => {
  const list = [];
  const fn = async (n) => {
    list.push(n);
  };
  return { list, fn };
};

/** A made-up stage with an issued invoice. */
function seed(db, over = {}) {
  const clientId = randomUUID();
  db.rows("clients").push({ id: clientId, name: "Pat Example", email: "pat@example.test" });
  const stage = {
    id: randomUUID(),
    pay_token: randomUUID(),
    client_id: clientId,
    address: "12 Sample Lane",
    city: "Testville",
    status: "staged",
    amount: 2000,
    paid_at: null,
    invoice_pdf_url: "https://files.example.test/invoice.pdf",
    invoice_generated_at: "2026-12-01T18:00:00Z",
    homeowner_name: null,
    homeowner_email: null,
    co_signers: [],
    secondary_recipient_name: null,
    secondary_recipient_email: null,
    ...over,
  };
  db.rows("stages").push(stage);
  return stage;
}

function paidSession(over = {}) {
  const meta = over.metadata ?? {};
  return {
    id: over.id ?? `cs_test_${randomUUID().slice(0, 8)}`,
    object: "checkout.session",
    payment_status: "paid",
    status: "complete",
    currency: "usd",
    amount_total: over.amount_total,
    created: Math.floor(Date.parse("2026-12-20T20:00:00Z") / 1000),
    payment_intent: over.payment_intent ?? "pi_test_000001",
    metadata: { app: APP, ...meta },
  };
}

const sessionFor = (kind, itemId, balanceCents, extra = {}) => {
  const c = charge.cardCharge(balanceCents / 100);
  return paidSession({
    amount_total: c.chargeCents,
    metadata: { kind, item_id: itemId, credit_cents: String(c.balanceCents), ...extra },
  });
};

// ---------------------------------------------------------------- tests

await test("the card charge is whole cents, 3% on top, with commas in the wording", () => {
  const c = charge.cardCharge(2000);
  assert.deepEqual(c, { balanceCents: 200000, feeCents: 6000, chargeCents: 206000, feePercent: 3 });
  // 33.33 * 3% = 0.9999, rounds to a cent
  assert.equal(charge.cardCharge(33.33).feeCents, 100);
  assert.equal(charge.cardCharge(33.33).chargeCents, 3433);
  // floating point dollars never leak into cents
  assert.equal(charge.cardCharge(0.1 + 0.2).balanceCents, 30);
  assert.equal(charge.cardCharge(1234.565).balanceCents, 123457);
  assert.equal(charge.cardCharge(-5).chargeCents, 0);
  assert.equal(charge.cardTooSmall(charge.cardCharge(0.4)), true);
  assert.equal(charge.cardTooSmall(charge.cardCharge(1)), false);
  assert.equal(
    charge.cardPayLine(2000),
    "Pay by card online (a 3% convenience fee is added: $2,060.00 total), or by check, cash or Zelle.",
  );
  assert.equal(charge.cardPayLine(0), null);
  const email = charge.payOnlineEmail("https://pay.example.test/pay/x", 1500);
  assert.match(email.text, /^Pay online: https:\/\/pay\.example\.test\/pay\/x\n/);
  assert.match(email.html, />Pay online</);
  assert.match(email.line, /\$1,545\.00 total/);
  assert.equal(charge.payOnlineEmail(null, 1500), null);
  assert.equal(charge.payOnlineEmail("https://x.test/pay/x", 0), null);
});

await test("pay links come from configuration, never the request", () => {
  const t = randomUUID();
  assert.equal(payUrl.payUrlFor(t), `https://pay.example.test/pay/${t}`);
  assert.equal(payUrl.payUrlFor("not-a-token"), null);
  assert.equal(payUrl.payUrlFor(null), null);
  const saved = process.env.NEXT_PUBLIC_APP_URL;
  process.env.NEXT_PUBLIC_APP_URL = "javascript:alert(1)";
  process.env.VERCEL_PROJECT_PRODUCTION_URL = "revive.example.test";
  assert.equal(payUrl.publicOrigin(), "https://revive.example.test");
  delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
  assert.equal(payUrl.publicOrigin(), "https://revive-design-collective.vercel.app");
  process.env.NEXT_PUBLIC_APP_URL = saved;
});

await test("each kind is recorded once, for the balance, never the fee", async () => {
  const db = cardPaymentsDb();
  const admin = db.client();
  const stage = seed(db);
  const ext = { id: randomUUID(), pay_token: randomUUID(), stage_id: stage.id, amount: 1000, paid_at: null, pdf_url: "https://files.example.test/extensions/INV-1.pdf", extension_date: "2027-01-15", created_at: "2026-12-10T00:00:00Z" };
  const fee = { id: randomUUID(), pay_token: randomUUID(), stage_id: stage.id, amount: 150, status: "sent", paid_at: null, invoice_number: "INV-F1", reasons: ["no_lockbox_key"] };
  const inv = { id: randomUUID(), pay_token: randomUUID(), stage_id: null, status: "sent", sent_at: "2026-12-01T00:00:00Z", invoice_number: "INV-C1", title: "Furniture sale", reference: null, total: 1234.56, pdf_url: "https://files.example.test/c.pdf", bill_to_email: "casey@example.test" };
  db.rows("stage_extensions").push(ext);
  db.rows("stage_fees").push(fee);
  db.rows("invoices").push(inv);

  const cases = [
    ["stage", stage.id, 200000],
    ["extension", ext.id, 100000],
    ["fee", fee.id, 15000],
    ["custom", inv.id, 123456],
  ];
  for (const [kind, id, cents] of cases) {
    const n = notices();
    const s = sessionFor(kind, id, cents, kind === "stage" ? {} : kind === "custom" ? {} : { parent_stage_id: stage.id });
    const r1 = await payments.recordPaidSession(admin, s, { notify: n.fn });
    assert.equal(r1.outcome, "recorded", kind);
    const r2 = await payments.recordPaidSession(admin, s, { notify: n.fn });
    assert.equal(r2.outcome, "duplicate", kind);
    assert.equal(n.list.length, 1, `${kind}: told once`);
    assert.equal(n.list[0].credited, cents / 100);
    assert.equal(n.list[0].fee, Math.round(cents * 0.03) / 100);
    const log = db.rows("card_payments").filter((p) => p.stripe_session_id === s.id);
    assert.equal(log.length, 1);
    assert.equal(log[0].outcome, "applied");
    assert.equal(Number(log[0].base_amount), cents / 100);
  }
  const sp = db.rows("stage_payments");
  assert.equal(sp.length, 1, "only the stage invoice writes to stage_payments");
  assert.equal(sp[0].amount, "2000.00");
  assert.equal(sp[0].method, "card");
  assert.equal(sp[0].created_by, null);
  assert.equal(sp[0].note, "Paid online · card charged $2,060.00 incl. $60.00 convenience fee · pi_test_000001");
  assert.ok(stage.paid_at, "the trigger marked the stage paid");
  assert.ok(ext.paid_at);
  assert.equal(fee.status, "paid");
  const ip = db.rows("invoice_payments");
  assert.equal(ip.length, 1);
  assert.equal(ip[0].amount, "1234.56");
  assert.equal(inv.status, "paid");
});

await test("the webhook and the pay page recording the same checkout at once", async () => {
  for (const kind of ["stage", "custom", "extension", "fee"]) {
    const db = cardPaymentsDb();
    const admin = db.client();
    const stage = seed(db);
    let id = stage.id;
    let cents = 200000;
    if (kind === "custom") {
      id = randomUUID();
      db.rows("invoices").push({ id, pay_token: randomUUID(), status: "sent", total: 500, pdf_url: "x" });
      cents = 50000;
    } else if (kind === "extension") {
      id = randomUUID();
      db.rows("stage_extensions").push({ id, stage_id: stage.id, amount: 1000, paid_at: null });
      cents = 100000;
    } else if (kind === "fee") {
      id = randomUUID();
      db.rows("stage_fees").push({ id, stage_id: stage.id, amount: 150, status: "sent" });
      cents = 15000;
    }
    const s = sessionFor(kind, id, cents);
    const n = notices();
    const results = await Promise.all([
      payments.recordPaidSession(admin, s, { notify: n.fn }),
      payments.recordPaidSession(admin, s, { notify: n.fn }),
    ]);
    const outcomes = results.map((r) => r.outcome).sort();
    assert.deepEqual(outcomes, ["duplicate", "recorded"], kind);
    assert.equal(n.list.length, 1, `${kind}: told once`);
    assert.equal(db.rows("card_payments").length, 1);
    if (kind === "stage") assert.equal(db.rows("stage_payments").length, 1);
    if (kind === "custom") assert.equal(db.rows("invoice_payments").length, 1);
  }
});

await test("a redelivery after staff deleted the card payment puts nothing back", async () => {
  const db = cardPaymentsDb();
  const admin = db.client();
  const stage = seed(db);
  const s = sessionFor("stage", stage.id, 200000);
  await payments.recordPaidSession(admin, s, { notify: async () => {} });
  // Staff delete it (say, after refunding in Stripe).
  db.rows("stage_payments").length = 0;
  stage.paid_at = null;
  const n = notices();
  const r = await payments.recordPaidSession(admin, s, { notify: n.fn });
  assert.equal(r.outcome, "duplicate");
  assert.equal(db.rows("stage_payments").length, 0);
  assert.equal(stage.paid_at, null);
  assert.equal(n.list.length, 0);
});

await test("a run that died before logging is finished by the next, and told once", async () => {
  for (const kind of ["stage", "extension", "custom"]) {
    const db = cardPaymentsDb();
    const admin = db.client();
    const stage = seed(db);
    let id = stage.id;
    let cents = 200000;
    if (kind === "extension") {
      id = randomUUID();
      db.rows("stage_extensions").push({ id, stage_id: stage.id, amount: 1000, paid_at: null });
      cents = 100000;
    } else if (kind === "custom") {
      id = randomUUID();
      db.rows("invoices").push({ id, pay_token: randomUUID(), status: "sent", total: 800, pdf_url: "x" });
      cents = 80000;
    }
    const s = sessionFor(kind, id, cents);
    const n = notices();
    db.failNext("card_payments", "upsert", "connection lost");
    await assert.rejects(payments.recordPaidSession(admin, s, { notify: n.fn }), /Logging card payment failed/);
    assert.equal(n.list.length, 0);
    assert.equal(db.rows("card_payments").length, 0);
    const r = await payments.recordPaidSession(admin, s, { notify: n.fn });
    assert.equal(r.outcome, "duplicate", kind);
    assert.equal(db.rows("card_payments").length, 1);
    assert.equal(db.rows("card_payments")[0].outcome, "applied");
    assert.equal(n.list.length, 1);
    assert.equal(n.list[0].outcome, "recorded");
    if (kind === "stage") assert.equal(db.rows("stage_payments").length, 1);
    if (kind === "custom") assert.equal(db.rows("invoice_payments").length, 1);
  }
});

await test("already paid another way: logged unapplied, nothing credited, admins told", async () => {
  const db = cardPaymentsDb();
  const admin = db.client();
  const stage = seed(db, { paid_at: "2026-12-19T00:00:00Z" });
  const inv = { id: randomUUID(), status: "paid", total: 300, pdf_url: "x" };
  const ext = { id: randomUUID(), stage_id: stage.id, amount: 1000, paid_at: "2026-12-19T00:00:00Z" };
  const fee = { id: randomUUID(), stage_id: stage.id, amount: 150, status: "paid" };
  db.rows("invoices").push(inv);
  db.rows("stage_extensions").push(ext);
  db.rows("stage_fees").push(fee);
  for (const [kind, id, cents] of [
    ["stage", stage.id, 200000],
    ["custom", inv.id, 30000],
    ["extension", ext.id, 100000],
    ["fee", fee.id, 15000],
  ]) {
    const n = notices();
    const s = sessionFor(kind, id, cents);
    const r = await payments.recordPaidSession(admin, s, { notify: n.fn });
    assert.equal(r.outcome, "already_paid", kind);
    assert.equal(n.list[0].outcome, "already_paid");
    assert.equal(db.rows("card_payments").find((p) => p.stripe_session_id === s.id).outcome, "already_paid");
  }
  assert.equal(db.rows("stage_payments").length, 0);
  assert.equal(db.rows("invoice_payments").length, 0);
});

await test("void, gone or withdrawn: not_found, nothing written to a ledger", async () => {
  const db = cardPaymentsDb();
  const admin = db.client();
  const cancelled = seed(db, { status: "cancelled" });
  const voidInv = { id: randomUUID(), status: "void", total: 300, pdf_url: "x" };
  const dismissed = { id: randomUUID(), stage_id: cancelled.id, amount: 150, status: "dismissed" };
  db.rows("invoices").push(voidInv);
  db.rows("stage_fees").push(dismissed);
  for (const [kind, id, cents] of [
    ["stage", cancelled.id, 200000],
    ["stage", randomUUID(), 200000], // deleted stage
    ["custom", voidInv.id, 30000],
    ["custom", randomUUID(), 30000], // deleted invoice
    ["fee", dismissed.id, 15000],
    ["extension", randomUUID(), 100000], // deleted extension
  ]) {
    const n = notices();
    const r = await payments.recordPaidSession(admin, sessionFor(kind, id, cents), { notify: n.fn });
    assert.equal(r.outcome, "not_found", `${kind} ${id}`);
    assert.equal(n.list[0].outcome, "not_found");
  }
  assert.equal(db.rows("stage_payments").length, 0);
  assert.equal(db.rows("invoice_payments").length, 0);
  assert.equal(dismissed.status, "dismissed");
  assert.equal(db.rows("card_payments").length, 6);
});

await test("an extension or fee whose amount changed after checkout opened is not marked paid", async () => {
  const db = cardPaymentsDb();
  const admin = db.client();
  const stage = seed(db);
  const ext = { id: randomUUID(), stage_id: stage.id, amount: 1200, paid_at: null };
  const fee = { id: randomUUID(), stage_id: stage.id, amount: 200, status: "sent" };
  db.rows("stage_extensions").push(ext);
  db.rows("stage_fees").push(fee);
  const n = notices();
  assert.equal((await payments.recordPaidSession(admin, sessionFor("extension", ext.id, 100000), { notify: n.fn })).outcome, "amount_changed");
  assert.equal((await payments.recordPaidSession(admin, sessionFor("fee", fee.id, 15000), { notify: n.fn })).outcome, "amount_changed");
  assert.equal(ext.paid_at, null);
  assert.equal(fee.status, "sent");
  assert.deepEqual(n.list.map((x) => x.outcome), ["amount_changed", "amount_changed"]);
});

await test("a payment that overpays a stage tells the admins by how much", async () => {
  const db = cardPaymentsDb();
  const admin = db.client();
  const stage = seed(db, { amount: 1000 });
  // The checkout opened for 1,000; staff then recorded 400 by check.
  db.rows("stage_payments").push({ id: randomUUID(), stage_id: stage.id, amount: 400, method: "check", paid_at: "2026-12-19" });
  const n = notices();
  const r = await payments.recordPaidSession(admin, sessionFor("stage", stage.id, 100000), { notify: n.fn });
  assert.equal(r.outcome, "recorded");
  assert.equal(n.list[0].overpaidBy, 400);
});

await test("the pay page shows the balance of a partly paid stage, and the checkout charges it", async () => {
  const db = cardPaymentsDb();
  const admin = db.client();
  const stage = seed(db);
  db.rows("stage_payments").push({ id: randomUUID(), stage_id: stage.id, amount: 500, method: "zelle", paid_at: "2026-12-05" });
  const ctx = await payCtx.loadPayContext(stage.pay_token, admin);
  assert.equal(ctx.state, "due");
  assert.equal(ctx.total, 2000);
  assert.equal(ctx.balance, 1500);
  assert.deepEqual(ctx.payments, [{ label: "Payment 12/05/26", amount: 500 }]);
  assert.equal(ctx.payerEmail, "pat@example.test");
  // Never a name or an address book entry on the page.
  assert.equal(JSON.stringify(ctx).includes("Pat Example"), false);

  const stripe = fakeStripe();
  const url = await checkout.openCardCheckout(admin, ctx, null, { stripe });
  const s = [...stripe.sessions.values()][0];
  assert.equal(url, s.url);
  assert.equal(s.amount_total, 154500);
  assert.equal(s.metadata.credit_cents, "150000");
  assert.equal(s.metadata.app, APP);
  assert.deepEqual(s._params.line_items.map((l) => l.price_data.unit_amount), [150000, 4500]);
  assert.equal(s._params.customer_email, "pat@example.test");
  assert.equal(s._params.success_url, `https://pay.example.test/pay/${stage.pay_token}?paid=1`);

  // Paid; the client lands back on the page before the webhook.
  stripe.pay(s.id);
  const rec = await checkout.reconcileCardCheckout(admin, "stage", stage.id, { stripe, notify: async () => {} });
  assert.equal(rec.recorded.outcome, "recorded");
  const after = await payCtx.loadPayContext(stage.pay_token, admin);
  assert.equal(after.state, "paid");
  assert.equal(after.balance, 0);
  assert.equal(db.rows("card_checkouts").length, 0);
});

await test("a stage with co-signers sends no email to Stripe", async () => {
  const db = cardPaymentsDb();
  const stage = seed(db, { co_signers: [{ name: "Sam Sample", email: "sam@example.test" }] });
  const ctx = await payCtx.loadPayContext(stage.pay_token, db.client());
  assert.equal(ctx.payerEmail, null);
});

await test("what the pay page will not offer", async () => {
  const db = cardPaymentsDb();
  const admin = db.client();
  assert.equal(await payCtx.loadPayContext(randomUUID(), admin), null);
  assert.equal(await payCtx.loadPayContext("nope", admin), null);
  const est = seed(db, { status: "estimate" });
  const noPdf = seed(db, { invoice_pdf_url: null });
  const zero = seed(db, { amount: 0 });
  assert.equal(await payCtx.loadPayContext(est.pay_token, admin), "unavailable");
  assert.equal(await payCtx.loadPayContext(noPdf.pay_token, admin), "unavailable");
  assert.equal((await payCtx.loadPayContext(zero.pay_token, admin)).state, "none");
  const pending = { id: randomUUID(), pay_token: randomUUID(), stage_id: est.id, amount: 100, status: "pending" };
  db.rows("stage_fees").push(pending);
  assert.equal(await payCtx.loadPayContext(pending.pay_token, admin), "unavailable");
  const draft = { id: randomUUID(), pay_token: randomUUID(), status: "draft", total: 90, pdf_url: "https://files.example.test/d.pdf" };
  const voided = { id: randomUUID(), pay_token: randomUUID(), status: "void", total: 90, pdf_url: "x" };
  db.rows("invoices").push(draft, voided);
  assert.equal((await payCtx.loadPayContext(draft.pay_token, admin)).state, "due");
  assert.equal(await payCtx.loadPayContext(voided.pay_token, admin), "unavailable");
});

await test("the pay page fails closed when a read fails", async () => {
  const db = cardPaymentsDb();
  const admin = db.client();
  const stage = seed(db);
  db.failNext("stage_payments", "select", "timeout");
  await assert.rejects(payCtx.loadPayContext(stage.pay_token, admin), /Loading invoice for payment failed/);
  db.failNext("invoices", "select", "timeout");
  await assert.rejects(payCtx.loadPayContext(stage.pay_token, admin), /failed/);
  // recordPaidSession throws too (the webhook answers 500, Stripe retries).
  db.failNext("card_payments", "select", "timeout");
  await assert.rejects(payments.recordPaidSession(admin, sessionFor("stage", stage.id, 200000)), /failed/);
  db.failNext("stages", "select", "timeout");
  await assert.rejects(payments.recordPaidSession(admin, sessionFor("stage", stage.id, 200000)), /failed/);
  assert.equal(db.rows("stage_payments").length, 0);
});

await test("two tabs pressing Pay at once end up with one open checkout", async () => {
  const db = cardPaymentsDb();
  const admin = db.client();
  const stage = seed(db);
  const stripe = fakeStripe();
  const deps = { stripe, notify: async () => {} };
  const tab = async () => {
    const ctx = await payCtx.loadPayContext(stage.pay_token, admin);
    const rec = await checkout.reconcileCardCheckout(admin, "stage", stage.id, deps);
    return checkout.openCardCheckout(admin, ctx, rec.open, deps);
  };
  const urls = await Promise.all([tab(), tab()]);
  const open = [...stripe.sessions.values()].filter((s) => s.status === "open");
  assert.equal(open.length, 1, "the loser's checkout is expired");
  assert.equal(db.rows("card_checkouts").length, 1);
  assert.equal(urls.filter(Boolean).length, 1);
  assert.equal(urls.find(Boolean), open[0].url);
  // Pressing again reuses it.
  assert.equal(await tab(), open[0].url);
  assert.equal(stripe.sessions.size, 2);
});

await test("a changed balance replaces the open checkout", async () => {
  const db = cardPaymentsDb();
  const admin = db.client();
  const stage = seed(db);
  const stripe = fakeStripe();
  const deps = { stripe, notify: async () => {} };
  let ctx = await payCtx.loadPayContext(stage.pay_token, admin);
  const first = await checkout.openCardCheckout(admin, ctx, null, deps);
  stage.amount = 1800;
  ctx = await payCtx.loadPayContext(stage.pay_token, admin);
  const rec = await checkout.reconcileCardCheckout(admin, "stage", stage.id, deps);
  const second = await checkout.openCardCheckout(admin, ctx, rec.open, deps);
  assert.notEqual(first, second);
  const sessions = [...stripe.sessions.values()];
  assert.equal(sessions[0].status, "expired");
  assert.equal(sessions[1].amount_total, 185400);
});

await test("retiring a checkout: none, expired, paid, unknown", async () => {
  const db = cardPaymentsDb();
  const admin = db.client();
  const stripe = fakeStripe();
  const n = notices();
  const deps = { stripe, admin, notify: n.fn };
  const stage = seed(db);
  assert.equal(await checkout.retireCardCheckout("stage", stage.id, deps), "none");

  const open = async () => {
    const ctx = await payCtx.loadPayContext(stage.pay_token, admin);
    const rec = await checkout.reconcileCardCheckout(admin, "stage", stage.id, deps);
    await checkout.openCardCheckout(admin, ctx, rec.open, deps);
    return [...stripe.sessions.values()].at(-1);
  };
  let s = await open();
  assert.equal(await checkout.retireCardCheckout("stage", stage.id, deps), "expired");
  assert.equal(stripe.sessions.get(s.id).status, "expired");
  assert.equal(db.rows("card_checkouts").length, 0);

  s = await open();
  stripe.setDown(true);
  assert.equal(await checkout.retireCardCheckout("stage", stage.id, deps), "unknown");
  assert.equal(db.rows("card_checkouts").length, 1, "kept while it may still be payable");
  stripe.setDown(false);

  stripe.pay(s.id);
  assert.equal(await checkout.retireCardCheckout("stage", stage.id, deps), "paid");
  assert.equal(db.rows("stage_payments").length, 1, "the payment that beat staff is recorded");
  assert.equal(n.list.length, 1);
  assert.equal(db.rows("card_checkouts").length, 0);

  // A whole stage: its own, an extension's and a fee's checkouts.
  const stage2 = seed(db);
  const ext = { id: randomUUID(), pay_token: randomUUID(), stage_id: stage2.id, amount: 1000, paid_at: null, pdf_url: "x" };
  const fee = { id: randomUUID(), pay_token: randomUUID(), stage_id: stage2.id, amount: 150, status: "sent" };
  db.rows("stage_extensions").push(ext);
  db.rows("stage_fees").push(fee);
  for (const token of [stage2.pay_token, ext.pay_token, fee.pay_token]) {
    const ctx = await payCtx.loadPayContext(token, admin);
    await checkout.openCardCheckout(admin, ctx, null, deps);
  }
  assert.equal(db.rows("card_checkouts").length, 3);
  assert.equal(await checkout.retireStageCardCheckouts(stage2.id, deps), "expired");
  assert.equal(db.rows("card_checkouts").length, 0);
  assert.equal([...stripe.sessions.values()].filter((x) => x.status === "open").length, 0);

  // Our own record can't be read: assume it may be open.
  db.failNext("card_checkouts", "select", "timeout");
  assert.equal(await checkout.retireCardCheckout("fee", fee.id, deps), "unknown");
});

await test("a checkout Stripe doesn't know is kept until it must have lapsed", async () => {
  const db = cardPaymentsDb();
  const admin = db.client();
  const stripe = fakeStripe();
  const stage = seed(db);
  const soon = new Date(Date.now() + 20 * 60 * 1000).toISOString();
  db.rows("card_checkouts").push({ kind: "stage", item_id: stage.id, stripe_session_id: "cs_test_elsewhere", amount_cents: 206000, expires_at: soon });
  assert.equal(await checkout.retireCardCheckout("stage", stage.id, { stripe, admin }), "unknown");
  const late = { stripe, admin, now: () => Date.now() + 60 * 60 * 1000 };
  assert.equal(await checkout.retireCardCheckout("stage", stage.id, late), "none");
  assert.equal(db.rows("card_checkouts").length, 0);
});

await test("another app's checkout is ignored; nothing is written", async () => {
  const db = cardPaymentsDb();
  const admin = db.client();
  const stage = seed(db);
  const s = sessionFor("stage", stage.id, 200000);
  s.metadata.app = "some-other-app";
  const r = await payments.recordPaidSession(admin, s, { notify: async () => assert.fail("told") });
  assert.equal(r.outcome, "ignored");
  assert.equal(db.log.length, 0);
  // Unpaid, foreign currency, a credit larger than the charge: ignored too.
  const unpaid = sessionFor("stage", stage.id, 200000);
  unpaid.payment_status = "unpaid";
  assert.equal((await payments.recordPaidSession(admin, unpaid)).outcome, "ignored");
  const eur = sessionFor("stage", stage.id, 200000);
  eur.currency = "eur";
  assert.equal((await payments.recordPaidSession(admin, eur)).outcome, "ignored");
  const greedy = sessionFor("stage", stage.id, 200000);
  greedy.metadata.credit_cents = "999999";
  assert.equal((await payments.recordPaidSession(admin, greedy)).outcome, "ignored");
  assert.equal(db.rows("stage_payments").length, 0);
  // A checkout on record that belongs to another app is dropped, not paid.
  const stripe = fakeStripe();
  const other = await stripe.checkout.sessions.create({ line_items: [], metadata: { app: "other", item_id: stage.id }, expires_at: 0 });
  db.rows("card_checkouts").push({ kind: "stage", item_id: stage.id, stripe_session_id: other.id, expires_at: null });
  const rec = await checkout.reconcileCardCheckout(admin, "stage", stage.id, { stripe });
  assert.deepEqual(rec, { open: null, unknown: false, recorded: null });
  assert.equal(db.rows("card_checkouts").length, 0);
});

await test("refunds: ours tells the admins, anything else is ignored", async () => {
  const db = cardPaymentsDb();
  const admin = db.client();
  const stage = seed(db);
  await payments.recordPaidSession(admin, sessionFor("stage", stage.id, 200000), { notify: async () => {} });
  const told = [];
  const notify = async (r) => told.push(r);
  const r1 = await refunds.handleCardRefund(admin, { id: "re_test_1", amount: 50000, currency: "usd", payment_intent: "pi_test_000001" }, notify);
  assert.equal(r1.outcome, "told");
  assert.equal(told[0].amount, 500);
  assert.equal(told[0].payment.kind, "stage");
  assert.equal(told[0].payment.outcome, "applied");
  assert.equal(db.rows("stage_payments").length, 1, "nothing is taken off by itself");
  const r2 = await refunds.handleCardRefund(admin, { id: "re_test_2", amount: 100, currency: "usd", payment_intent: "pi_test_unknown" }, notify);
  assert.equal(r2.outcome, "ignored");
  assert.equal(told.length, 1);
  db.failNext("card_payments", "select", "timeout");
  await assert.rejects(refunds.handleCardRefund(admin, { id: "re_test_3", amount: 100, currency: "usd", payment_intent: "pi_test_000001" }, notify));
});

await test("card payments off: nothing offered, nothing read", async () => {
  cardOff();
  try {
    assert.equal(stripeLib.isCardPaymentsOn(), false);
    process.env.STRIPE_SECRET_KEY = "sk_test_not_real";
    assert.equal(stripeLib.isCardPaymentsOn(), false, "both keys are needed");
    process.env.STRIPE_WEBHOOK_SECRET = "   ";
    assert.equal(stripeLib.isCardPaymentsOn(), false);
    cardOff();
    const db = cardPaymentsDb();
    const admin = db.client();
    const stage = seed(db);
    db.rows("card_checkouts").push({ kind: "stage", item_id: stage.id, stripe_session_id: "cs_x", expires_at: null });
    const stripe = fakeStripe();
    assert.equal(await checkout.retireCardCheckout("stage", stage.id, { stripe, admin }), "none");
    assert.equal(await checkout.retireStageCardCheckouts(stage.id, { stripe, admin }), "none");
    assert.deepEqual(await checkout.reconcileCardCheckout(admin, "stage", stage.id, { stripe }), { open: null, unknown: false, recorded: null });
    assert.equal(db.log.length, 0, "no database reads with card payments off");
    const ctx = await payCtx.loadPayContext(stage.pay_token, admin);
    assert.equal(await checkout.openCardCheckout(admin, ctx, null, { stripe }), null);
    assert.equal(stripe.sessions.size, 0);
  } finally {
    cardOn();
  }
});

console.log(`\n${passed} card payment tests passed`);
