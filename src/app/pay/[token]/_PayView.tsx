import Image from "next/image";
import { CreditCard, FileText, Lock } from "lucide-react";
import SubmitButton from "@/components/SubmitButton";
import { PAYMENT_METHOD_TERMS } from "@/lib/custom-invoice";
import { usd, usdCents, type CardCharge } from "@/lib/card-charge";

// The look of the pay page. page.tsx does the token lookup, the Stripe
// check and the rules, and hands this plain values, so the same page can
// be rendered with made-up data. Keep it synchronous and props-only.

export type PayViewProps = {
  /** The pay token from the link: posted back by "Pay by card". */
  token: string;
  heading: string;
  eyebrow: string | null;
  detail: string | null;
  /** What to ask for in a check memo or Zelle note. */
  reference: string;
  pdfUrl: string | null;
  total: number;
  /** Payments already received, oldest first. */
  payments: { label: string; amount: number }[];
  balance: number;
  state: "due" | "paid" | "none";
  /** What a card would be charged, or null when card isn't on offer. */
  card: CardCharge | null;
  /**
   * A card checkout for this invoice may have been paid, but Stripe
   * couldn't be asked: don't offer another one.
   */
  checkoutUnknown: boolean;
  /** Just came back from the card checkout. */
  returned: boolean;
  /** The last try to open the card checkout failed. */
  failed: boolean;
  /** Server action behind "Pay by card". */
  payByCard: (formData: FormData) => Promise<void>;
};

const cardBox =
  "bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700/70 shadow-sm";

function Note({
  tone,
  title,
  children,
}: {
  tone: "ok" | "wait" | "plain" | "bad";
  title: string;
  children?: React.ReactNode;
}) {
  const tones = {
    ok: "bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-900/60 text-emerald-900 dark:text-emerald-100",
    wait: "bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-900/60 text-amber-900 dark:text-amber-100",
    plain: "bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200",
    bad: "bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-900/60 text-rose-900 dark:text-rose-100",
  } as const;
  return (
    <div role={tone === "bad" ? "alert" : "status"} className={`rounded-xl border p-4 text-sm ${tones[tone]}`}>
      <p className="font-medium">{title}</p>
      {children && <div className="mt-1 opacity-90">{children}</div>}
    </div>
  );
}

function Row({ label, value, muted }: { label: string; value: string; muted?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-4">
      <dt className={muted ? "text-slate-600 dark:text-slate-400" : "text-slate-700 dark:text-slate-300"}>
        {label}
      </dt>
      <dd
        className={`tabular-nums whitespace-nowrap ${
          muted ? "text-slate-600 dark:text-slate-400" : "text-slate-900 dark:text-slate-100"
        }`}
      >
        {value}
      </dd>
    </div>
  );
}

/** Check and Zelle details (the same lines every invoice prints), plus cash. */
function OtherWays({ reference, first }: { reference: string; first: boolean }) {
  return (
    <section aria-labelledby="ways-heading" className={`${cardBox} p-5 sm:p-6`}>
      <h2 id="ways-heading" className="text-xl font-semibold text-slate-900 dark:text-slate-100">
        {first ? "How to pay" : "Other ways to pay"}
      </h2>
      <ul className="mt-3 space-y-2 text-sm text-slate-700 dark:text-slate-300">
        {PAYMENT_METHOD_TERMS.map((t) => (
          <li key={t} className="break-words">
            {t}
          </li>
        ))}
        <li>Cash is welcome too.</li>
      </ul>
      <p className="mt-3 text-sm text-slate-600 dark:text-slate-400">
        Please put{" "}
        <span className="font-medium text-slate-900 dark:text-slate-100 break-words">{reference}</span>{" "}
        in the check memo or Zelle note so we can match your payment. We mark the invoice paid when it
        arrives.
      </p>
    </section>
  );
}

export function PayFrame({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen px-4 py-8 sm:py-12">
      <div className="max-w-lg mx-auto space-y-4">
        <div className="flex items-center gap-3 mb-2">
          <Image
            src="/icon.png"
            alt=""
            width={44}
            height={44}
            className="w-11 h-11 object-contain"
            priority
          />
          <div className="text-lg font-semibold tracking-tight text-slate-900 dark:text-slate-100 font-display">
            Revive Design Collective
          </div>
        </div>
        {children}
        <p className="pt-2 text-center text-xs text-slate-500 dark:text-slate-400">
          Questions? Reply to your invoice email.
        </p>
      </div>
    </div>
  );
}

export default function PayView(props: PayViewProps) {
  const { state, balance } = props;
  const hasPayments = props.payments.length > 0;
  // Back from the card checkout and not confirmed yet: show nothing that
  // invites paying a second time another way.
  const confirming = state === "due" && props.returned && props.checkoutUnknown;
  const card = state === "due" && !props.checkoutUnknown ? props.card : null;

  return (
    <PayFrame>
      <div className={`${cardBox} p-5 sm:p-7`}>
        {props.eyebrow && (
          <p className="text-xs font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400 break-words">
            {props.eyebrow}
          </p>
        )}
        <h1 className="mt-1 text-3xl font-semibold leading-tight text-slate-900 dark:text-slate-100 break-words">
          {props.heading}
        </h1>
        {props.detail && (
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">{props.detail}</p>
        )}

        <dl className="mt-5 space-y-1.5 text-sm">
          {hasPayments && (
            <>
              <Row label="Invoice total" value={usd(props.total)} />
              {props.payments.map((p, i) => (
                <Row key={i} label={p.label} value={`-${usd(p.amount)}`} muted />
              ))}
            </>
          )}
          <div
            className={`flex items-baseline justify-between gap-4 ${
              hasPayments ? "border-t border-slate-200 dark:border-slate-700 pt-3 mt-3" : ""
            }`}
          >
            <dt className="font-medium text-slate-900 dark:text-slate-100">
              {state === "none"
                ? "Amount due"
                : state === "paid"
                  ? "Paid"
                  : hasPayments
                    ? "Balance due"
                    : "Amount due"}
            </dt>
            <dd className="text-3xl font-semibold tabular-nums text-slate-900 dark:text-slate-100">
              {usd(state === "paid" ? props.total : balance)}
            </dd>
          </div>
        </dl>

        {props.pdfUrl && (
          <a
            href={props.pdfUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-5 inline-flex w-full sm:w-auto items-center justify-center gap-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-4 py-2.5 text-sm font-medium text-slate-900 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-800"
          >
            <FileText size={15} aria-hidden="true" />
            View invoice PDF
          </a>
        )}
      </div>

      {state === "none" ? (
        <Note tone="plain" title="Nothing is owed on this invoice.">
          There is nothing to pay here.
        </Note>
      ) : state === "paid" ? (
        <Note
          tone="ok"
          title={props.returned ? "Payment received. Thank you!" : "This invoice is paid in full."}
        >
          Nothing more is due. Thank you for your business.
        </Note>
      ) : (
        <>
          {confirming && (
            <Note tone="wait" title="We're confirming your card payment.">
              This can take a minute. Refresh this page shortly. You don&apos;t need to pay again.
            </Note>
          )}

          {card && (
            <section aria-labelledby="card-heading" className={`${cardBox} p-5 sm:p-6`}>
              <h2
                id="card-heading"
                className="scroll-mt-4 text-xl font-semibold text-slate-900 dark:text-slate-100"
              >
                Pay by card
              </h2>
              <dl className="mt-3 space-y-1.5 text-sm">
                <Row label={hasPayments ? "Balance due" : "Amount due"} value={usdCents(card.balanceCents)} />
                <Row
                  label={`Convenience fee (${card.feePercent}%)`}
                  value={usdCents(card.feeCents)}
                  muted
                />
                <div className="flex items-baseline justify-between gap-4 border-t border-slate-200 dark:border-slate-700 pt-3 mt-3">
                  <dt className="font-medium text-slate-900 dark:text-slate-100">Charged to your card</dt>
                  <dd className="text-xl font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                    {usdCents(card.chargeCents)}
                  </dd>
                </div>
              </dl>
              {props.failed && (
                <div className="mt-4">
                  <Note tone="bad" title="We couldn't open the card checkout.">
                    You haven&apos;t been charged. Please try again.
                  </Note>
                </div>
              )}
              <form action={props.payByCard} className="mt-5">
                <input type="hidden" name="token" value={props.token} />
                <SubmitButton
                  pendingLabel="Opening secure checkout…"
                  className="w-full inline-flex items-center justify-center gap-2 rounded-lg bg-brand hover:bg-brand-hover text-on-brand px-4 py-3 text-base font-medium shadow-sm disabled:opacity-70 disabled:cursor-not-allowed"
                >
                  <CreditCard size={17} aria-hidden="true" />
                  Pay {usdCents(card.chargeCents)} by card
                </SubmitButton>
              </form>
              <p className="mt-3 flex items-start gap-1.5 text-xs text-slate-600 dark:text-slate-400">
                <Lock size={12} aria-hidden="true" className="mt-0.5 shrink-0" />
                Secure checkout by Stripe. Your card details never touch this site.
              </p>
            </section>
          )}

          {state === "due" && props.card && props.checkoutUnknown && !props.returned && (
            <Note tone="plain" title="Card payment is briefly unavailable.">
              Please try again in a few minutes.
            </Note>
          )}

          {!confirming && <OtherWays reference={props.reference} first={!card} />}
        </>
      )}
    </PayFrame>
  );
}

/**
 * A pay link with nothing to pay behind it: an invoice that isn't issued
 * (or was withdrawn), or one that no longer exists. Shows nothing about
 * it either way.
 */
export function PayUnavailable() {
  return (
    <PayFrame>
      <div className={`${cardBox} p-5 sm:p-7`}>
        <h1 className="text-3xl font-semibold leading-tight text-slate-900 dark:text-slate-100">
          This payment link isn&apos;t active
        </h1>
        <p className="mt-2 text-sm text-slate-700 dark:text-slate-300">
          There is nothing to pay here right now. If you were expecting an invoice, reply to our
          email and we&apos;ll sort it out.
        </p>
      </div>
    </PayFrame>
  );
}
