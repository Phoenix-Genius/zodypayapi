import type { Metadata } from 'next';
import { ServiceLinks } from '@/components/service-links';

export const metadata: Metadata = {
  title: 'Exchange crypto',
  description: 'Swap crypto without an account. ZodyPay compares fixed rates from several exchange services and picks the best payout and speed.',
};

export default function ExchangeLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      {children}
      <ServiceLinks />
    </>
  );
}
