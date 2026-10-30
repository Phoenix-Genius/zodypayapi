import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Ctx } from '../context.js';
import { coinCode, cryptoAddress, decimalString, memo, networkId } from '../lib/validation.js';
import { dexBuild, dexChains, dexQuotes, dexStatus, dexTokenList } from '../services/dex.js';
import { solBuild, solQuotes, solStatus, solTokenList } from '../services/solana-swap.js';
import { createExchange, exchangeAssets, exchangeQuotes, getExchange } from '../services/exchange.js';

/** Public no-login exchange. The unguessable exchange id is the only capability needed to view an order. */
export async function exchangeRoutes(app: FastifyInstance, ctx: Ctx) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const asset = z.object({ coin: coinCode, network: networkId });

  r.get('/assets', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async () => exchangeAssets(ctx));

  r.post(
    '/quotes',
    {
      schema: { body: z.object({ from: asset, to: asset, amount: decimalString, float: z.boolean().default(false) }) },
      // Each call fans out to every provider, so keep this tight.
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    },
    async (req) => exchangeQuotes(ctx, { ...req.body, userIp: req.ip }),
  );

  r.post(
    '/orders',
    {
      schema: {
        body: z.object({
          quote_ref: z.string().regex(/^xq_[A-Za-z0-9]{24}$/),
          address: cryptoAddress,
          memo: memo.nullish(),
          refund_address: cryptoAddress.nullish(),
        }),
      },
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    },
    async (req, reply) => {
      const order = await createExchange(ctx, {
        quoteRef: req.body.quote_ref,
        settleAddress: req.body.address,
        settleMemo: req.body.memo || null,
        refundAddress: req.body.refund_address || null,
        userIp: req.ip,
      });
      return reply.status(201).send(order);
    },
  );

  // Wallet swaps (DEX): the customer's wallet signs, so there's no order to track here.
  r.get('/dex/chains', async () => dexChains(ctx));
  r.get(
    '/dex/tokens',
    { schema: { querystring: z.object({ network: z.string(), q: z.string().max(64).optional() }) }, config: { rateLimit: { max: 120, timeWindow: '1 minute' } } },
    async (req) => ({
      tokens: req.query.network === 'solana' ? await solTokenList(ctx, req.query.q) : await dexTokenList(ctx, req.query.network, req.query.q),
    }),
  );
  r.post(
    '/dex/quotes',
    {
      schema: {
        body: z.object({
          network: z.string(),
          to_network: z.string().nullish(),
          // EVM token address, or a Solana mint.
          sell: z.string().min(32).max(64),
          // EVM token address, or a pool asset id like "BTC.BTC" for native payout chains.
          buy: z.string().min(3).max(120),
          amount: decimalString,
          taker: z.string().min(32).max(64).nullish(),
          recipient: z.string().trim().min(10).max(120).regex(/^[A-Za-z0-9:._-]+$/, 'Invalid address').nullish(),
          slippage_bps: z.number().int().min(1).max(500).default(50),
        }),
      },
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    },
    async (req) =>
      req.body.network === 'solana'
        ? solQuotes(ctx, { ...req.body, slippageBps: req.body.slippage_bps })
        : dexQuotes(ctx, { ...req.body, toNetwork: req.body.to_network, slippageBps: req.body.slippage_bps }),
  );
  r.post(
    '/dex/build',
    {
      schema: {
        body: z.object({
          ref: z.string().regex(/^dq_[A-Za-z0-9]{24}$/),
          // EVM address, or a Solana public key for Jupiter quotes.
          taker: z.string().min(32).max(64),
          recipient: z.string().trim().min(10).max(120).regex(/^[A-Za-z0-9:._-]+$/, 'Invalid address').nullish(),
        }),
      },
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    },
    async (req) => {
      const stored = await ctx.kv.get(`dquote:${req.body.ref}`);
      return stored && (JSON.parse(stored) as { network: string }).network === 'solana' ? solBuild(ctx, req.body) : dexBuild(ctx, req.body);
    },
  );
  r.get(
    '/dex/sol-status',
    { schema: { querystring: z.object({ sig: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{64,90}$/) }) }, config: { rateLimit: { max: 120, timeWindow: '1 minute' } } },
    async (req) => solStatus(ctx, req.query.sig),
  );
  r.get(
    '/dex/status',
    {
      schema: {
        querystring: z.object({
          provider: z.enum(['lifi', 'relay', 'debridge', 'thorchain', 'maya']),
          id: z.string().max(200).optional(),
          tx: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
          network: z.string(),
          to_network: z.string(),
        }),
      },
      config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
    },
    async (req) => dexStatus(ctx, { provider: req.query.provider, id: req.query.id, txHash: req.query.tx, network: req.query.network, toNetwork: req.query.to_network }),
  );

  r.get(
    '/orders/:id',
    { schema: { params: z.object({ id: z.string().regex(/^exc_[A-Za-z0-9]{24}$/) }) }, config: { rateLimit: { max: 120, timeWindow: '1 minute' } } },
    async (req) => getExchange(ctx, req.params.id),
  );
}
