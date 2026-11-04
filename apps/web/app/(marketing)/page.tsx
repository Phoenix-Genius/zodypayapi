import Link from 'next/link';

const HERO_POINTS = ['No funds held by us', 'Cheapest route on every payment', 'Free test mode'];

const API_KEYS = [
  {
    label: 'Test key',
    value: 'sk_test_7Hq2••••••••••••••••',
    note: 'Simulated payments. No real money.',
    badge: 'bg-warning-soft text-warning',
    badgeText: 'TEST',
  },
  {
    label: 'Live key',
    value: 'sk_live_c91X••••••••••••••••',
    note: 'Real payments, paid out to your wallet.',
    badge: 'bg-success-soft text-success',
    badgeText: 'LIVE',
  },
];

const CONNECT_STEPS = ['Create your free account', 'Connect your wallet and pick your coin', 'Copy your key into your service'];

const PILLARS = [
  {
    eyebrow: 'Non-custodial',
    title: 'Just connect your wallet',
    body: 'Add your wallet address and every payout goes straight to it. We never hold your funds or your keys, and there is nothing to withdraw.',
  },
  {
    eyebrow: 'Any crypto to any crypto',
    title: 'They pay in anything. You get your coin.',
    body: 'Customers pay with whatever they hold. We compare live quotes and use the cheapest provider at that moment, so you always receive the coin you chose.',
  },
];

const PAYS_WITH = ['BTC', 'ETH', 'SOL', 'USDT', '100+ more'];

const LINK_POINTS = [
  'Any amount, in 10 local currencies, USDT or USDC',
  'No website or integration needed',
  'Track every link in your dashboard',
  'A fresh link for each payment, valid for up to 24 hours',
];

const FIAT_FLOW = [
  { label: 'Customer pays', value: 'Card or bank transfer' },
  { label: 'Converted to', value: 'The coin you chose' },
  { label: 'Delivered to', value: 'Your own wallet' },
];

const FIAT_CURRENCIES = ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'CHF', 'JPY', 'SGD', 'BRL', 'INR'];

const STEPS = [
  { n: '1', title: 'Create a payment', body: 'POST the amount and your order id. We return a hosted checkout link.' },
  { n: '2', title: 'Customer picks a coin', body: 'BTC, ETH, SOL, USDT on Tron… whatever they hold, on the network they prefer.' },
  { n: '3', title: 'We find the cheapest route', body: 'Live quotes from several exchange providers are compared on every payment.' },
  { n: '4', title: 'You get paid', body: 'Funds land in your own wallet in the coin you chose, and a signed webhook fires.' },
];

const FEATURES = [
  { title: 'Exact settlement', body: 'Invoices are priced so you receive the exact amount — fees are included up front.' },
  { title: 'Signed webhooks', body: 'HMAC-SHA256 signatures, automatic retries with backoff, and one-click resend.' },
  { title: 'Idempotent API', body: 'Safe retries with Idempotency-Key. Amounts are decimal strings — never floats.' },
  { title: 'Test mode', body: 'Simulated providers walk through the full lifecycle so you can integrate for free.' },
];

export default function Home() {
  return (
    <>
      <section className="relative overflow-hidden">
        <div className="pointer-events-none absolute inset-x-0 -top-40 mx-auto h-96 max-w-4xl rounded-full bg-brand/20 blur-3xl" />
        <div className="relative mx-auto grid max-w-6xl items-center gap-12 px-4 py-20 lg:grid-cols-2 lg:py-28">
          <div>
            <span className="inline-flex rounded-full border border-border bg-surface px-3 py-1 text-xs font-medium text-muted">
              Non-custodial · 100+ coins · Live in 2 minutes
            </span>
            <h1 className="mt-5 text-4xl font-semibold tracking-tight sm:text-5xl">
              Get paid in any crypto.
              <br />
              <span className="text-brand">Straight to your wallet.</span>
            </h1>
            <p className="mt-5 max-w-xl text-lg text-muted">
              Just connect your wallet. Customers pay with any coin, we route the swap through the cheapest provider at
              that moment, and you receive exactly the coin you want.
            </p>
            <div className="mt-8 flex flex-wrap gap-3">
              <Link href="/register" className="rounded-lg bg-brand px-5 py-3 text-sm font-medium text-white hover:bg-brand-strong">
                Get your API keys
              </Link>
              <Link href="/docs" className="rounded-lg border border-border bg-surface px-5 py-3 text-sm font-medium hover:bg-surface-2">
                Read the docs
              </Link>
            </div>
            <ul className="mt-6 flex flex-wrap gap-x-5 gap-y-2 text-sm text-muted">
              {HERO_POINTS.map((point) => (
                <li key={point} className="flex items-center gap-1.5">
                  <span aria-hidden className="text-success">✓</span>
                  {point}
                </li>
              ))}
            </ul>
            <a
              href="#fiat"
              className="mt-6 inline-flex flex-wrap items-center gap-2 rounded-xl border border-brand/40 bg-brand-soft px-3.5 py-2.5 text-sm font-medium hover:border-brand"
            >
              <span className="rounded-full bg-warning-soft px-2 py-0.5 text-[11px] font-semibold text-warning">Coming soon</span>
              Fiat from customers, crypto in your wallet →
            </a>
          </div>

          <div className="rounded-2xl border border-border bg-surface p-6 shadow-xl shadow-brand/5">
            <div className="flex items-center justify-between gap-3">
              <p className="font-semibold">Your API keys</p>
              <span className="rounded-full bg-brand-soft px-2.5 py-1 text-xs font-medium text-brand">2 min setup</span>
            </div>
            <div className="mt-4 space-y-3">
              {API_KEYS.map((k) => (
                <div key={k.label} className="rounded-xl border border-border bg-surface-2 p-3.5">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-sm font-medium">{k.label}</span>
                    <span className={`rounded px-1.5 py-0.5 text-[11px] font-semibold ${k.badge}`}>{k.badgeText}</span>
                  </div>
                  <code className="mt-2 block truncate font-mono text-sm">{k.value}</code>
                  <p className="mt-1.5 text-xs text-muted">{k.note}</p>
                </div>
              ))}
            </div>
            <ol className="mt-5 space-y-2.5 text-sm">
              {CONNECT_STEPS.map((step, i) => (
                <li key={step} className="flex items-center gap-2.5">
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-brand-soft text-xs font-semibold text-brand">
                    {i + 1}
                  </span>
                  {step}
                </li>
              ))}
            </ol>
            <Link
              href="/register"
              className="mt-5 block rounded-lg bg-brand px-5 py-3 text-center text-sm font-medium text-white hover:bg-brand-strong"
            >
              Get keys and connect your service
            </Link>
          </div>
        </div>
      </section>

      <section className="mx-auto max-w-6xl px-4 py-16">
        <h2 className="text-2xl font-semibold tracking-tight">Your wallet. Their coin. The best price.</h2>
        <div className="mt-8 grid gap-4 lg:grid-cols-2">
          {PILLARS.map((p) => (
            <div key={p.eyebrow} className="rounded-2xl border border-border bg-surface p-6">
              <span className="text-xs font-semibold uppercase tracking-wide text-brand">{p.eyebrow}</span>
              <p className="mt-3 text-lg font-semibold">{p.title}</p>
              <p className="mt-2 text-sm text-muted">{p.body}</p>
            </div>
          ))}
        </div>

        <div className="mt-4 grid items-center gap-4 rounded-2xl border border-border bg-surface p-6 text-center md:grid-cols-[1fr_auto_1fr_auto_1fr]">
          <div>
            <p className="text-xs font-medium text-muted">Customer pays with</p>
            <div className="mt-2 flex flex-wrap justify-center gap-1.5">
              {PAYS_WITH.map((coin) => (
                <span key={coin} className="rounded-md bg-surface-2 px-2 py-1 font-mono text-xs">{coin}</span>
              ))}
            </div>
          </div>
          <span aria-hidden className="hidden text-muted md:block">→</span>
          <div>
            <p className="text-xs font-medium text-muted">ZodyPay compares live quotes</p>
            <p className="mt-2 font-semibold text-brand">Cheapest provider wins</p>
          </div>
          <span aria-hidden className="hidden text-muted md:block">→</span>
          <div>
            <p className="text-xs font-medium text-muted">You receive</p>
            <p className="mt-2 font-semibold">Your coin, in your wallet</p>
          </div>
        </div>
      </section>

      <section id="payment-links" className="mx-auto grid max-w-6xl scroll-mt-24 items-center gap-10 px-4 py-16 lg:grid-cols-2">
        <div>
          <span className="text-xs font-semibold uppercase tracking-wide text-brand">Payment links</span>
          <h2 className="mt-3 text-3xl font-semibold tracking-tight sm:text-4xl">
            Get paid with a link. <span className="text-brand">No code needed.</span>
          </h2>
          <p className="mt-4 text-lg text-muted">
            Enter any amount, generate a URL and send it to your payer. They pay with the coin they hold, and you receive
            the coin you chose.
          </p>
          <ul className="mt-6 space-y-2.5 text-sm">
            {LINK_POINTS.map((point) => (
              <li key={point} className="flex items-center gap-2">
                <span aria-hidden className="text-success">✓</span>
                {point}
              </li>
            ))}
          </ul>
          <Link href="/register" className="mt-8 inline-block rounded-lg bg-brand px-5 py-3 text-sm font-medium text-white hover:bg-brand-strong">
            Create your first link
          </Link>
        </div>

        <div className="rounded-2xl border border-border bg-surface p-6 shadow-xl shadow-brand/5">
          <p className="font-semibold">New payment link</p>
          <div className="mt-4 grid grid-cols-[1fr_auto] gap-3">
            <div className="rounded-xl bg-surface-2 p-3.5">
              <p className="text-xs text-muted">Amount</p>
              <p className="mt-1 text-xl font-semibold tabular-nums">1,250.00</p>
            </div>
            <div className="rounded-xl bg-surface-2 p-3.5">
              <p className="text-xs text-muted">Currency</p>
              <p className="mt-1 text-xl font-semibold">USD</p>
            </div>
          </div>
          <div className="mt-3 rounded-xl bg-surface-2 p-3.5">
            <p className="text-xs text-muted">What it&apos;s for</p>
            <p className="mt-1 text-sm font-medium">Logo design, invoice 1042</p>
          </div>
          <div className="mt-3 rounded-xl border border-brand/40 bg-brand-soft/40 p-3.5">
            <p className="text-xs text-muted">Send this link to your payer</p>
            <code className="mt-1 block truncate font-mono text-sm text-brand">zodypay.com/p/pay_7Hq2••••••••••••</code>
          </div>
        </div>
      </section>

      <section id="fiat" className="mx-auto max-w-6xl scroll-mt-24 px-4 py-16">
        <div className="relative overflow-hidden rounded-3xl border border-brand/40 bg-surface p-8 sm:p-10">
          <div className="pointer-events-none absolute -right-24 -top-24 h-72 w-72 rounded-full bg-brand/20 blur-3xl" />
          <div className="relative">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold uppercase tracking-wide text-brand">Fiat to your wallet</span>
              <span className="rounded-full bg-warning-soft px-2 py-0.5 text-[11px] font-semibold text-warning">Coming soon</span>
            </div>
            <h2 className="mt-3 max-w-2xl text-3xl font-semibold tracking-tight sm:text-4xl">
              Your customers pay in fiat. <span className="text-brand">You get crypto.</span>
            </h2>
            <p className="mt-4 max-w-2xl text-lg text-muted">
              Not every customer holds crypto. Card and bank payments will open your checkout to all of them, with the
              payout arriving in your own wallet in the coin you chose.
            </p>

            <div className="mt-8 grid items-center gap-3 md:grid-cols-[1fr_auto_1fr_auto_1fr]">
              {FIAT_FLOW.flatMap((step, i) => [
                ...(i > 0
                  ? [<span key={`arrow-${step.label}`} aria-hidden className="hidden text-center text-muted md:block">→</span>]
                  : []),
                <div key={step.label} className="rounded-xl border border-border bg-surface-2 p-4 text-center">
                  <p className="text-xs font-medium text-muted">{step.label}</p>
                  <p className="mt-1 font-semibold">{step.value}</p>
                </div>,
              ])}
            </div>

            <div className="mt-8 border-t border-border pt-6">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded bg-success-soft px-1.5 py-0.5 text-[11px] font-semibold text-success">LIVE TODAY</span>
                <p className="font-medium">Price every invoice in your local currency</p>
              </div>
              <p className="mt-1.5 text-sm text-muted">Set the amount in fiat. Customers pay the equivalent in crypto.</p>
              <div className="mt-3 flex flex-wrap gap-1.5">
                {FIAT_CURRENCIES.map((code) => (
                  <span key={code} className="rounded-md bg-surface-2 px-2 py-1 font-mono text-xs">{code}</span>
                ))}
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="mx-auto max-w-6xl px-4 py-16">
        <h2 className="text-2xl font-semibold tracking-tight">How it works</h2>
        <div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {STEPS.map((s) => (
            <div key={s.n} className="rounded-2xl border border-border bg-surface p-5">
              <span className="flex h-8 w-8 items-center justify-center rounded-full bg-brand-soft text-sm font-semibold text-brand">{s.n}</span>
              <p className="mt-4 font-medium">{s.title}</p>
              <p className="mt-1 text-sm text-muted">{s.body}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="mx-auto max-w-6xl px-4 py-16">
        <h2 className="text-2xl font-semibold tracking-tight">Built for real payments</h2>
        <div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {FEATURES.map((f) => (
            <div key={f.title} className="rounded-2xl border border-border bg-surface p-5">
              <p className="font-medium">{f.title}</p>
              <p className="mt-1 text-sm text-muted">{f.body}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="mx-auto max-w-6xl px-4 pb-24 pt-8">
        <div className="flex flex-col items-start gap-6 rounded-3xl bg-brand px-8 py-10 text-white sm:flex-row sm:items-center sm:justify-between">
          <div>
            <p className="text-2xl font-semibold">Connect your service in 2 minutes.</p>
            <p className="mt-1 text-white/80">Test mode is free and needs no exchange accounts.</p>
          </div>
          <Link href="/register" className="rounded-lg bg-white px-5 py-3 text-sm font-medium text-brand hover:bg-white/90">
            Get your API keys
          </Link>
        </div>
      </section>
    </>
  );
}
