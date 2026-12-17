// src/token/token.service.ts
import { legacyTokenPrice, normalizeTokenPacks, publicTokenPacks } from './token-packs';
import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  Token,
  TokenDocument,
  TokenTransaction,
  TokenTransactionDocument,
  TokenTransactionType,
} from './schema/token.schema';
import { CurrencyService } from '../currency/currency.service';
import { WalletsService } from './wallets.service';
import { PlatformService } from '../platform/platform.service';
import { TransactionService } from '../transactions/transactions.service';
import { NairaGatewayService } from '../payment/naira-gateway.service';
import { TransactionType, TransactionStatus } from '../transactions/schema/transaction.schema';

/** The AI features paid for in tokens; each has a price in the admin settings. */
export type TokenFeature =
  | 'video'
  | 'image'
  | 'edit'
  | 'prediction'
  | 'ai_ask'
  | 'outfit'
  | 'analyze'
  | 'back_view'
  | 'generate_style';

@Injectable()
export class TokenService {
  constructor(
    private readonly currencyService: CurrencyService,
    private readonly walletService: WalletsService,
    private readonly platformService: PlatformService,
    private readonly transactionService: TransactionService,
    @InjectModel(Token.name) private tokenModel: Model<TokenDocument>,
    @InjectModel(TokenTransaction.name)
    private tokenTransactionModel: Model<TokenTransactionDocument>,
    private readonly nairaGateway: NairaGatewayService,
  ) { }

  // Token wallets are keyed by `customer` or `business` — there is no `user`
  // field on the schema. (Earlier code queried `user`, silently matching
  // nothing and orphaning wallets.)
  async findOrCreate(customer?: string, business?: string) {
    const query: any = {};
    if (customer) query.customer = new Types.ObjectId(customer);
    if (business) query.business = new Types.ObjectId(business);

    let wallet = await this.tokenModel.findOne(query);
    if (!wallet) wallet = await this.tokenModel.create(query);
    return wallet;
  }

  async get(userId: string) {
    const wallet = await this.tokenModel.findOne({
      customer: new Types.ObjectId(userId),
    });
    if (!wallet) throw new NotFoundException('Token wallet not found');
    return wallet;
  }

  async balance(business?: string, customer?: string): Promise<number> {
    // Vendor token wallets are stored as { business: id }.
    // Customer token wallets are stored as { customer: id }.
    // If both are provided (vendor request), prefer business since that's
    // where vendor tokens are stored.
    const filter: any = {};
    if (business) {
      filter.business = new Types.ObjectId(business);
    } else if (customer) {
      filter.customer = new Types.ObjectId(customer);
    }
    const wallet = await this.tokenModel.findOne(filter).lean();
    return wallet?.tokens ?? 0;
  }

  async earn(userId: string, amount: number, feature?: string, metadata?: any) {
    if (amount <= 0) throw new BadRequestException('Invalid amount');
    return this.grant({ customer: userId }, amount, feature, metadata);
  }

  /**
   * Credit free tokens to a customer or business wallet (rewards, promos).
   * Upserts the wallet, so it works even before the first purchase.
   */
  async grant(
    target: { customer?: string; business?: string },
    amount: number,
    feature?: string,
    metadata?: any,
  ) {
    if (amount <= 0) throw new BadRequestException('Invalid amount');

    const filter: any = {};
    if (target.customer) filter.customer = new Types.ObjectId(target.customer);
    if (target.business) filter.business = new Types.ObjectId(target.business);
    if (!Object.keys(filter).length)
      throw new BadRequestException('Grant target required');

    const wallet = await this.tokenModel.findOneAndUpdate(
      filter,
      { $inc: { tokens: amount, lifetimeEarned: amount } },
      { new: true, upsert: true },
    );

    // Record transaction (non-critical)
    await this.tokenTransactionModel.create({
      token: wallet._id,
      type: TokenTransactionType.EARN,
      amount,
      feature,
      metadata,
    });

    return wallet;
  }

  /**
   * One-time signup reward: pays only while the wallet's
   * `signup_reward_granted` flag is unset, then sets it — so webhook retries
   * or approve/reject/approve cycles can't pay twice. Returns null when the
   * reward was already granted.
   */
  async grantSignupReward(
    target: { customer?: string; business?: string },
    amount: number,
    feature: string,
  ) {
    if (amount <= 0) return null;

    // Ensure the wallet exists first — the guarded update below must never
    // upsert, or a second call would insert a duplicate wallet.
    const wallet = await this.findOrCreate(target.customer, target.business);

    const granted = await this.tokenModel.findOneAndUpdate(
      { _id: wallet._id, signup_reward_granted: { $ne: true } },
      {
        $inc: { tokens: amount, lifetimeEarned: amount },
        $set: { signup_reward_granted: true },
      },
      { new: true },
    );
    if (!granted) return null;

    await this.tokenTransactionModel.create({
      token: granted._id,
      type: TokenTransactionType.EARN,
      amount,
      feature,
    });

    return granted;
  }

  /** What one use of a feature costs, in tokens, from the admin settings. */
  async priceFor(type: TokenFeature): Promise<number> {
    const settings: any = await this.platformService.getSettings();
    const priceMap: Record<TokenFeature, number | undefined> = {
      image: settings.image_measurement_token_price,
      video: settings.video_measurement_token_price,
      prediction: settings.run_prediction_token_price,
      edit: settings.edit_garment_token_price,
      ai_ask: settings.ai_ask_token_price,
      outfit: settings.outfit_generation_token_price,
      analyze: settings.analyze_reference_token_price ?? 10,
      generate_style: settings.style_sketch_token_price ?? 10,
      back_view: settings.back_view_token_price ?? settings.edit_garment_token_price,
    };
    return priceMap[type] ?? settings.edit_garment_token_price;
  }

  async spend(
    type: TokenFeature,
    business?: string,
    customer?: string,
    amountOverride?: number,
  ) {
    const amount = amountOverride ?? (await this.priceFor(type));

    // Customer wallets are stored as { customer: id, business: null }.
    // If both are provided, prefer customer to avoid a query mismatch.
    const tokenWalletFilter: any = {};
    if (customer) {
      tokenWalletFilter.customer = new Types.ObjectId(customer);
    } else if (business) {
      tokenWalletFilter.business = new Types.ObjectId(business);
    }

    // Atomic deduct: only succeeds if tokens >= amount (no session needed)
    const tokenWallet = await this.tokenModel.findOneAndUpdate(
      { ...tokenWalletFilter, tokens: { $gte: amount } },
      { $inc: { tokens: -amount, lifetimeSpent: amount } },
      { new: true },
    );

    if (!tokenWallet) {
      // Check if wallet exists but has insufficient tokens
      const exists = await this.tokenModel.findOne(tokenWalletFilter).lean();
      if (!exists) throw new NotFoundException('Token wallet not found');
      throw new BadRequestException('Insufficient tokens');
    }

    // Record transaction (non-critical, fire-and-forget safe)
    await this.tokenTransactionModel.create({
      token: tokenWallet._id,
      type: TokenTransactionType.SPEND,
      amount,
    });

    return tokenWallet;
  }

  /**
   * Credit tokens back after a pre-charged operation fails (tokens are spent
   * before the async generation job runs, so a failed job would otherwise lose
   * the customer's tokens). Mirrors spend()'s price map and wallet resolution.
   */
  async refund(
    type: TokenFeature,
    business?: string,
    customer?: string,
    amountOverride?: number,
  ) {
    const amount = amountOverride ?? (await this.priceFor(type));
    if (!amount || amount <= 0) return null;

    const tokenWalletFilter: any = {};
    if (customer) {
      tokenWalletFilter.customer = new Types.ObjectId(customer);
    } else if (business) {
      tokenWalletFilter.business = new Types.ObjectId(business);
    } else {
      return null;
    }

    const tokenWallet = await this.tokenModel.findOneAndUpdate(
      tokenWalletFilter,
      { $inc: { tokens: amount, lifetimeSpent: -amount } },
      { new: true },
    );

    if (tokenWallet) {
      await this.tokenTransactionModel.create({
        token: tokenWallet._id,
        type: TokenTransactionType.EARN,
        amount,
        feature: `refund:${type}`,
      });
    }

    return tokenWallet;
  }

  /** The packs on sale, with totals and how many AI designs each covers. */
  async packs() {
    const settings: any = await this.platformService.getSettings();
    const designPrice = Number(settings?.outfit_generation_token_price ?? 45);
    return {
      packs: publicTokenPacks(settings?.token_packs, designPrice),
      design_token_price: designPrice,
    };
  }

  /**
   * Buy tokens from the wallet balance. `packId` is the normal way: the server
   * prices the pack and adds its bonus. A bare `tokenAmount` is for apps that
   * predate packs; it pays the dearest per-token rate and gets no bonus.
   */
  /**
   * Buy a token pack by card: a charge of its own (no wallet, no split; tokens
   * are Qlozet's product). Tokens land when the payment is confirmed, through
   * creditCardPurchase. Returns where to send the person to pay.
   */
  async startCardPurchase(
    packId: string,
    who: { customer?: string; business?: string },
    email: string,
  ) {
    if (!packId) throw new BadRequestException('Choose a token pack.');
    const p = await this.packPrice(undefined, packId);
    const initiator = new Types.ObjectId(who.customer || who.business);
    const tx: any = await this.transactionService.create({
      initiator,
      amount: p.price,
      type: TransactionType.DEBIT,
      channel: 'token_purchase',
      description: `Bought the ${p.label}: ${p.totalTokens} tokens${p.bonusTokens ? ` (${p.bonusTokens} free)` : ''}`,
      metadata: {
        token_purchase: {
          pack_id: packId,
          paid_tokens: p.paidTokens,
          bonus_tokens: p.bonusTokens,
          total_tokens: p.totalTokens,
          customer: who.customer ?? null,
          business: who.business ?? null,
        },
      },
    } as any);
    const result: any = await this.nairaGateway.initialize(tx.reference, email, {
      returnTo: who.business ? 'vendor' : 'shop',
    });
    return {
      reference: tx.reference,
      amount: p.price,
      tokens: p.totalTokens,
      ...result.data,
      authorization_url: result.data?.paymentUrl,
    };
  }

  /**
   * Give the tokens for a paid card purchase, once (webhook and return page
   * both call this). True when this call credited them.
   */
  async creditCardPurchase(tx: any): Promise<boolean> {
    const tp = tx?.metadata?.token_purchase;
    if (!tp || tx.status !== TransactionStatus.SUCCESS) return false;
    const first = await this.transactionService.claimMetadataFlag(tx.reference, 'tokens_credited');
    if (!first) return false;
    try {
      const filter: any = tp.customer
        ? { customer: new Types.ObjectId(String(tp.customer)) }
        : { business: new Types.ObjectId(String(tp.business)) };
      const total = Number(tp.total_tokens) || 0;
      const tokenWallet = await this.tokenModel.findOneAndUpdate(
        filter,
        { $inc: { tokens: total, lifetimeEarned: total } },
        { new: true, upsert: true },
      );
      await this.tokenTransactionModel.create({
        token: tokenWallet._id,
        type: TokenTransactionType.PURCHASE,
        amount: total,
        feature: `pack:${tp.pack_id}`,
        metadata: {
          paid_tokens: tp.paid_tokens,
          bonus_tokens: tp.bonus_tokens,
          payment_reference: tx.reference,
        },
      });
      return true;
    } catch (err) {
      // Let a retry (webhook or return page) credit them.
      await this.transactionService
        .attachMetadata(tx.reference, { tokens_credited: false })
        .catch(() => undefined);
      throw err;
    }
  }

  /**
   * The return page: confirm the payment with the provider and give the
   * tokens. Only the person who started it can check it.
   */
  async confirmCardPurchase(reference: string, who: { customer?: string; business?: string }) {
    const tx: any = await this.transactionService.findByReference(reference);
    const tp = tx?.metadata?.token_purchase;
    const mine =
      !!tp &&
      ((who.business && String(tp.business) === String(who.business)) ||
        (!who.business && who.customer && String(tp.customer) === String(who.customer)));
    if (!mine) throw new NotFoundException('Token purchase not found');
    if (tx.status !== TransactionStatus.SUCCESS) {
      await this.nairaGateway.verify(reference).catch(() => undefined);
    }
    const fresh: any = await this.transactionService.findByReference(reference);
    if (fresh.status === TransactionStatus.SUCCESS) {
      await this.creditCardPurchase(fresh);
    }
    const tokens = await this.balance(who.business, who.customer).catch(() => null);
    return {
      reference,
      status: fresh.status,
      tokens_added: fresh.status === TransactionStatus.SUCCESS ? Number(tp.total_tokens) || 0 : 0,
      balance: tokens,
    };
  }

  /** The price of a pack (or, for old apps, a token count). */
  private async packPrice(tokenAmount: number | undefined, packId?: string) {
    const settings: any = await this.platformService.getSettings();
    let price: number;
    let paidTokens: number;
    let bonusTokens = 0;
    let label: string;

    if (packId) {
      const pack = normalizeTokenPacks(settings?.token_packs).find(
        (p) => p.id === packId && p.active,
      );
      if (!pack) {
        throw new BadRequestException(
          'That token pack is no longer on sale. Refresh and choose again.',
        );
      }
      price = pack.price_ngn;
      paidTokens = pack.tokens;
      bonusTokens = pack.bonus_tokens;
      label = `${pack.name} pack`;
    } else {
      if (!tokenAmount || tokenAmount <= 0) {
        throw new BadRequestException('Choose a token pack.');
      }
      price = legacyTokenPrice(settings?.token_packs, tokenAmount);
      paidTokens = tokenAmount;
      label = 'tokens';
    }
    return { price, paidTokens, bonusTokens, label, totalTokens: paidTokens + bonusTokens };
  }

  async purchase(
    tokenAmount: number | undefined,
    business?: string,
    customer?: string,
    packId?: string,
  ) {
    const { price, paidTokens, bonusTokens, label, totalTokens } = await this.packPrice(tokenAmount, packId);
    const tokenPrice = { amount: price };

    const wallet = await this.walletService.getWallet(customer, business);
    if (!wallet || wallet.balance < tokenPrice.amount) {
      throw new BadRequestException('Insufficient balance');
    }

    // Atomic wallet debit — balance >= amount guard prevents overdraft
    const updatedWallet = await this.walletService.debitWallet(
      wallet._id.toString(),
      tokenPrice.amount,
    );

    // Credit token wallet
    const tokenWalletFilter: any = {};
    if (customer) tokenWalletFilter.customer = new Types.ObjectId(customer);
    if (business) tokenWalletFilter.business = new Types.ObjectId(business);

    const tokenWallet = await this.tokenModel.findOneAndUpdate(
      tokenWalletFilter,
      { $inc: { tokens: totalTokens, lifetimeEarned: totalTokens } },
      { new: true, upsert: true },
    );

    // Record token transaction
    await this.tokenTransactionModel.create({
      token: tokenWallet._id,
      type: TokenTransactionType.PURCHASE,
      amount: totalTokens,
      ...(packId
        ? { feature: `pack:${packId}`, metadata: { paid_tokens: paidTokens, bonus_tokens: bonusTokens } }
        : {}),
    });

    // Record wallet transaction (visible in transaction history)
    await this.transactionService.create({
      initiator: new Types.ObjectId(customer || business),
      wallet: wallet._id,
      amount: tokenPrice.amount,
      type: TransactionType.DEBIT,
      status: TransactionStatus.SUCCESS,
      channel: 'wallet_topup',
      description: packId
        ? `Bought the ${label}: ${totalTokens} tokens${bonusTokens ? ` (${bonusTokens} free)` : ''}`
        : `Purchased ${paidTokens} token${paidTokens > 1 ? 's' : ''}`,
    });

    return {
      wallet: updatedWallet,
      tokenWallet,
      purchased: { tokens: totalTokens, paid_tokens: paidTokens, bonus_tokens: bonusTokens, price_ngn: price },
    };
  }

  async history(userId: string, page = 1, size = 20) {
    const wallet = await this.tokenModel.findOne({
      customer: new Types.ObjectId(userId),
    });
    if (!wallet) throw new NotFoundException('Token wallet not found');

    const skip = (page - 1) * size;

    const items = await this.tokenTransactionModel
      .find({ token: wallet._id })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(size)
      .lean();

    const total = await this.tokenTransactionModel.countDocuments({
      token: wallet._id,
    });

    return { total, page, size, items };
  }

  async expireExpiredWallets() {
    const now = new Date();
    const expired = await this.tokenModel.updateMany(
      { expiresAt: { $lte: now }, tokens: { $gt: 0 } },
      { $set: { tokens: 0 } },
    );
    return expired;
  }

  async adminAdjust(
    userId: string,
    amount: number,
    type: TokenTransactionType,
    feature?: string,
    metadata?: any,
  ) {
    const wallet = await this.findOrCreate(userId);

    const update: any = { $inc: { tokens: amount } };
    if (amount > 0) update.$inc.lifetimeEarned = amount;
    if (amount < 0) update.$inc.lifetimeSpent = Math.abs(amount);

    const updatedWallet = await this.tokenModel.findOneAndUpdate(
      { _id: wallet._id },
      update,
      { new: true },
    );

    // Record transaction (non-critical)
    await this.tokenTransactionModel.create({
      token: wallet._id,
      type,
      amount,
      feature,
      metadata,
    });

    return updatedWallet;
  }

  async getTokenPurchasePrice(tokens: number, currency: string = 'USD') {
    const pricePerTokenUsd = 0.01;
    const usdAmount = tokens * pricePerTokenUsd;

    if (currency === 'USD') {
      return { tokens, currency, amount: usdAmount };
    }

    const convertedAmount = await this.currencyService.convertUsdTo(
      usdAmount,
      currency,
    );

    return {
      tokens,
      currency,
      amount: Number(convertedAmount.toFixed(1)),
    };
  }
}
