import {
  Injectable,
  BadRequestException,
  NotFoundException,
  Logger,
  InternalServerErrorException,
  BadGatewayException,
  HttpException,
} from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import { ConfigService } from '@nestjs/config';
import { Model, Types } from 'mongoose';
import { InjectModel } from '@nestjs/mongoose';
import {
  CreateTransferRecipientDto,
  VerifyBankAccountDto,
} from './dto/payment.dto';
import {
  BusinessDocument,
  Business,
} from '../business/schemas/business.schema';
import { TransactionService } from '../transactions/transactions.service';
import {
  TransactionStatus,
  TransactionType,
} from '../transactions/schema/transaction.schema';
import { PlatformService } from '../platform/platform.service';
import { SubaccountService } from './subaccounts.service';
import { SplitService } from './split.service';

@Injectable()
export class PaymentService {
  private readonly logger = new Logger(PaymentService.name);

  constructor(
    private readonly httpService: HttpService,
    private readonly configService: ConfigService,
    private readonly transactionService: TransactionService,
    private readonly platformService: PlatformService,
    @InjectModel(Business.name)
    private readonly businessModel: Model<BusinessDocument>,
    private readonly subaccounts: SubaccountService,
  ) {}

  private getPaystackHeaders() {
    const PAYSTACK_SECRET = this.configService.get<string>(
      'PAYSTACK_SECRET_KEY',
    );
    return { Authorization: `Bearer ${PAYSTACK_SECRET}` };
  }

  /**
   * Refund (part of) one Paystack charge back to the card. `reference` is the
   * charge's own reference; `amountKobo` is what to send back.
   */
  async refundPaystackCharge(reference: string, amountKobo: number) {
    const kobo = Math.round(amountKobo);
    if (!(kobo > 0)) throw new BadRequestException('Refund amount must be positive.');
    try {
      const res: any = await firstValueFrom(
        this.httpService.post(
          'https://api.paystack.co/refund',
          { transaction: reference, amount: kobo },
          { headers: this.getPaystackHeaders(), timeout: 15000 },
        ),
      );
      if (!res?.data?.status) {
        throw new BadRequestException(res?.data?.message || 'Paystack refund failed');
      }
      return res.data.data;
    } catch (err: any) {
      const msg = err?.response?.data?.message || err?.message || 'Paystack refund failed';
      throw new BadRequestException(msg);
    }
  }

  /** Qlozet's naira balance on Paystack (what refunds are paid from). */
  async paystackNairaBalance(): Promise<number> {
    const res: any = await firstValueFrom(
      this.httpService.get('https://api.paystack.co/balance', {
        headers: this.getPaystackHeaders(),
        timeout: 15000,
      }),
    );
    const rows: any[] = res?.data?.data ?? [];
    const ngn = rows.find((r) => String(r?.currency).toUpperCase() === 'NGN');
    return (Number(ngn?.balance) || 0) / 100;
  }

  async initializePaystackPayment(
    txReference: string,
    email: string,
    callbackUrl?: string,
    /** Split payments: each store's share (split.ts paystackSplit). */
    split?: Record<string, any>,
  ) {
    try {
      const transaction =
        await this.transactionService.findByReference(txReference);

      if (!transaction) {
        throw new NotFoundException('Transaction not found');
      }

      const PAYSTACK_SECRET = this.configService.get<string>(
        'PAYSTACK_SECRET_KEY',
      );
      const FRONTEND_URL = this.configService.get<string>('FRONTEND_URL');

      if (!PAYSTACK_SECRET) {
        throw new InternalServerErrorException(
          'Paystack secret key not configured',
        );
      }

      const payload: Record<string, any> = {
        email,
        // Kobo, integer — Math.round guards against float artefacts on
        // fractional naira amounts (Paystack rejects non-integer amounts).
        amount: Math.round(transaction.amount * 100),
        reference: transaction.reference,
        currency: transaction.currency || 'NGN',
      };
      if (split?.subaccounts?.length) payload.split = split;
      // Only send a callback_url when FRONTEND_URL is configured — otherwise it
      // becomes "undefined/payment/verify", which Paystack rejects as an invalid
      // URL (a 400 that surfaced here as a generic 502). With it omitted,
      // Paystack falls back to the dashboard-configured callback.
      if (callbackUrl) {
        payload.callback_url = callbackUrl;
      } else if (FRONTEND_URL) {
        payload.callback_url = `${FRONTEND_URL}/payment/verify`;
      } else {
        this.logger?.warn(
          'FRONTEND_URL not set — initializing Paystack without a callback_url',
        );
      }

      const response: any = await firstValueFrom(
        this.httpService.post(
          'https://api.paystack.co/transaction/initialize',
          payload,
          {
            headers: {
              Authorization: `Bearer ${PAYSTACK_SECRET}`,
            },
          },
        ),
      );

      const { authorization_url, reference, access_code } =
        response?.data?.data || {};

      if (!authorization_url || !reference || !access_code) {
        throw new BadGatewayException(
          'Invalid response received from Paystack',
        );
      }

      transaction.metadata = {
        ...transaction.metadata,
        paystack: {
          authorization_url,
          access_code,
          reference,
          initialized_at: new Date().toISOString(),
        },
      };

      await transaction.save();

      return {
        success: true,
        message: 'Payment initialized successfully',
        data: {
          paymentUrl: authorization_url,
          reference,
          access_code,
          amount: transaction.amount,
        },
      };
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      // Surface Paystack's actual reason instead of a blanket message — an
      // opaque 502 makes "invalid key" / "invalid callback" impossible to
      // diagnose from the client. Paystack error bodies are safe to relay.
      const paystackMessage: string | undefined = error?.response?.data?.message;
      this.logger?.error(
        `Paystack payment initialization failed: ${paystackMessage || error?.message}`,
        error?.response?.data || error.stack || error,
      );

      throw new BadGatewayException(
        paystackMessage
          ? `Unable to initialize payment: ${paystackMessage}`
          : 'Unable to initialize payment at this time. Please try again.',
      );
    }
  }

  async verifyPaystackPayment(reference: string) {
    const PAYSTACK_SECRET = this.configService.get<string>(
      'PAYSTACK_SECRET_KEY',
    );
    const verifyUrl = `https://api.paystack.co/transaction/verify/${reference}`;

    const response: any = await firstValueFrom(
      this.httpService.get(verifyUrl, {
        headers: { Authorization: `Bearer ${PAYSTACK_SECRET}` },
      }),
    );

    const data = response.data.data;
    const transaction =
      await this.transactionService.findByReference(reference);

    if (!transaction) throw new NotFoundException('Transaction not found');

    // Guard: don't re-process already completed transactions
    if (transaction.status === TransactionStatus.SUCCESS) {
      return {
        success: true,
        status: transaction.status,
        reference,
        amount: transaction.amount,
        walletId: transaction.wallet?.toString() || null,
        transactionType: transaction.type,
        alreadyProcessed: true,
        message: 'Payment verified successfully',
      };
    }

    // Never settle on Paystack's word alone: what was paid must cover what we
    // asked for, in the same currency.
    if (data.status === 'success' && !PaymentService.paidEnough(transaction, data)) {
      this.logger.error(
        `Paystack ${reference} paid ${data.amount} ${data.currency} (kobo), expected ${transaction.amount} ${transaction.currency || 'NGN'} — not settling.`,
      );
      await this.transactionService.attachMetadata(reference, {
        amount_mismatch: { paid_kobo: data.amount, currency: data.currency },
      });
      return {
        success: true,
        status: transaction.status,
        reference,
        amount: transaction.amount,
        walletId: transaction.wallet?.toString() || null,
        transactionType: transaction.type,
        alreadyProcessed: false,
        message: 'Payment amount does not match',
      };
    }

    if (data.status === 'success') {
      // Atomic update to prevent race conditions during rapid requests
      const set: Record<string, any> = {
        status: TransactionStatus.SUCCESS,
        'metadata.paystack': data,
      };
      // Split payments: record whether Paystack really sent the stores their
      // shares. If not, the stores are paid the old way.
      if ((transaction.metadata as any)?.split) {
        set['metadata.split.applied'] = SplitService.paystackApplied(data);
      }
      const updated = await (this.transactionService as any).transactionModel.findOneAndUpdate(
        { _id: transaction._id, status: { $ne: TransactionStatus.SUCCESS } },
        { $set: set },
        { new: true }
      );

      if (!updated) {
        return {
          success: true,
          status: TransactionStatus.SUCCESS,
          reference,
          amount: transaction.amount,
          walletId: transaction.wallet?.toString() || null,
          transactionType: transaction.type,
          alreadyProcessed: true,
          message: 'Payment verified successfully',
        };
      }
      
      transaction.status = TransactionStatus.SUCCESS;
    } else {
      transaction.status = TransactionStatus.FAILED;
      await transaction.save();
    }

    return {
      success: true,
      status: transaction.status,
      reference,
      amount: transaction.amount,
      walletId: transaction.wallet?.toString() || null,
      transactionType: transaction.type,
      alreadyProcessed: false,
      message:
        transaction.status === TransactionStatus.SUCCESS
          ? 'Payment verified successfully'
          : 'Payment failed or incomplete',
    };
  }
  /**
   * Did a Paystack charge (verify response or webhook data) pay at least the
   * transaction's amount in its currency? Paystack amounts are kobo.
   */
  static paidEnough(transaction: any, data: any): boolean {
    const want = Math.round((Number(transaction?.amount) || 0) * 100);
    const ccy = String(transaction?.currency || 'NGN').toUpperCase();
    const paid = Number(data?.amount);
    if (!Number.isFinite(paid)) return false;
    if (data?.currency && String(data.currency).toUpperCase() !== ccy) return false;
    return paid >= want;
  }

  /** ---------------- Verify Bank Account ---------------- */
  async verifyBankAccount(dto: VerifyBankAccountDto): Promise<boolean> {
    const url = `https://api.paystack.co/bank/resolve?account_number=${dto.account_number}&bank_code=${dto.bank_code}`;
    const response: any = await firstValueFrom(
      this.httpService.get(url, { headers: this.getPaystackHeaders() }),
    );

    if (!response.data || !response.data.status || !response.data.data) {
      throw new BadRequestException('Bank account verification failed');
    }

    return response.data.status === true;
  }

  async createTransferRecipient(
    businessId: string,
    dto: CreateTransferRecipientDto,
  ) {
    // Check vendor exists
    const vendor = await this.businessModel.findById(businessId);
    if (!vendor) throw new NotFoundException('Vendor not found');

    // Verify the account first
    const isValid = await this.verifyBankAccount({
      account_number: dto.account_number,
      bank_code: dto.bank_code,
    });
    if (!isValid)
      throw new BadRequestException('Bank account verification failed');

    // Create recipient
    const url = `https://api.paystack.co/transferrecipient`;
    const payload = {
      type: dto.type || 'nuban',
      name: dto.name,
      account_number: dto.account_number,
      bank_code: dto.bank_code,
      currency: dto.currency || 'NGN',
    };

    const response: any = await firstValueFrom(
      this.httpService.post(url, payload, {
        headers: this.getPaystackHeaders(),
      }),
    );

    if (!response.data.status || !response.data.data) {
      throw new BadRequestException('Failed to create transfer recipient');
    }

    const recipient = response.data.data;
    const details = recipient.details || {};

    // Save the recipient code (used for payouts) + the display details so the
    // vendor's Settings → Payout screen can show what's linked.
    vendor.transfer_recipient_code = recipient.recipient_code;
    vendor.payout_bank_name = details.bank_name ?? dto.bank_name ?? null;
    vendor.payout_bank_code = details.bank_code ?? dto.bank_code;
    vendor.payout_account_number =
      details.account_number ?? dto.account_number;
    vendor.payout_account_name = details.account_name ?? dto.name;
    await vendor.save();

    // Split payments send each sale's share straight to this account, so the
    // store's Flutterwave and Paystack subaccounts move with it. Linking the
    // bank still succeeds if a provider is down; the hourly retry finishes it.
    await this.subaccounts
      .syncForBusiness(businessId)
      .catch((err) =>
        this.logger.warn(`Subaccount setup for store ${businessId} failed: ${err?.message}`),
      );

    return {
      message: 'Payout account linked successfully',
      recipient_code: recipient.recipient_code,
      account: this.formatPayoutAccount(vendor),
    };
  }

  /** ---------------- List supported banks ---------------- */
  async listBanks(currency = 'NGN') {
    const url = `https://api.paystack.co/bank?currency=${currency}`;
    const response: any = await firstValueFrom(
      this.httpService.get(url, { headers: this.getPaystackHeaders() }),
    );

    if (!response.data?.status || !Array.isArray(response.data.data)) {
      throw new BadGatewayException('Unable to fetch bank list');
    }

    // Trim to what the client needs to render a picker.
    return response.data.data.map((b: any) => ({
      name: b.name,
      code: b.code,
      slug: b.slug,
    }));
  }

  /**
   * Resolve an account number against a bank to confirm the name before the
   * vendor links it. Returns the resolved account name for confirmation.
   */
  async resolveBankAccount(dto: VerifyBankAccountDto) {
    const url = `https://api.paystack.co/bank/resolve?account_number=${dto.account_number}&bank_code=${dto.bank_code}`;
    let response: any;
    try {
      response = await firstValueFrom(
        this.httpService.get(url, { headers: this.getPaystackHeaders() }),
      );
    } catch {
      // Paystack returns 4xx for an unresolvable account — surface a clean 400.
      throw new BadRequestException(
        'Could not verify that account number for the selected bank.',
      );
    }

    if (!response.data?.status || !response.data.data?.account_name) {
      throw new BadRequestException(
        'Could not verify that account number for the selected bank.',
      );
    }

    return {
      account_number: response.data.data.account_number,
      account_name: response.data.data.account_name,
      bank_code: dto.bank_code,
    };
  }

  /** Current linked payout account (masked) for the Settings screen. */
  async getPayoutAccount(businessId: string) {
    const vendor = await this.businessModel.findById(businessId);
    if (!vendor) throw new NotFoundException('Vendor not found');
    return this.formatPayoutAccount(vendor);
  }

  /** Shapes the stored payout details for the client, masking the account no. */
  private formatPayoutAccount(vendor: BusinessDocument) {
    const linked = !!vendor.transfer_recipient_code;
    const accountNumber = vendor.payout_account_number || '';
    return {
      linked,
      bank_name: vendor.payout_bank_name || null,
      bank_code: vendor.payout_bank_code || null,
      account_name: vendor.payout_account_name || null,
      account_number: accountNumber
        ? `******${accountNumber.slice(-4)}`
        : null,
    };
  }

  /** ---------------- Send Payout ---------------- */
  /**
   * Sends a Paystack transfer to the vendor's linked bank account.
   *
   * @param existingReference When the caller has already created the payout
   *   ledger entry (e.g. a manual withdrawal), pass its reference so we reuse
   *   it instead of creating a duplicate transaction. Omit it for automatic
   *   payouts, where this method owns the ledger entry.
   */
  async sendPayout(
    businessId: string,
    amount: number,
    reason?: string,
    existingReference?: string,
  ) {
    const business = await this.businessModel.findById(businessId);
    if (!business) throw new NotFoundException('Vendor not found');

    if (!business.transfer_recipient_code) {
      throw new BadRequestException(
        'Vendor does not have a transfer recipient',
      );
    }

    // Reuse the caller's ledger entry when given one; otherwise create our own.
    // A payout is money LEAVING the vendor, so the entry is a DEBIT (it was
    // mistyped as CREDIT, which — together with the caller's own debit — showed
    // up as a duplicate credit+debit pair on a manual withdrawal).
    let reference = existingReference;
    if (!reference) {
      // Amount is already post-commission (net_amount from BusinessEarning).
      // Do NOT call platformService.compute() here — commission was already
      // deducted when recording earnings. Transferring the exact amount.
      const transaction = await this.transactionService.create({
        initiator: businessId as unknown as Types.ObjectId,
        amount,
        type: TransactionType.DEBIT,
        status: TransactionStatus.PENDING,
        description: reason || `Payout for ${business.business_name}`,
        channel: 'payout',
        metadata: {
          payout_amount: amount,
          business_name: business.business_name,
        },
      });
      reference = transaction.reference;
    }

    const payload = {
      source: 'balance',
      amount: Math.round(amount * 100), // Paystack uses kobo (integer)
      recipient: business.transfer_recipient_code,
      reason: reason || `Payout for ${business.business_name}`,
      reference,
    };

    const url = `https://api.paystack.co/transfer`;
    const response: any = await firstValueFrom(
      this.httpService.post(url, payload, {
        headers: this.getPaystackHeaders(),
      }),
    );

    if (!response.data.status || !response.data.data) {
      throw new BadRequestException('Failed to send payout');
    }

    // A Paystack transfer comes back with a status. Only `success`/`pending`
    // means it is actually on its way (the transfer.success/failed webhook then
    // finalises it). `otp` means the account has Transfers OTP enabled and the
    // transfer is NOT sent until finalised with the OTP — treating that as
    // success is what left the withdrawal debit stuck pending. Surface it so the
    // caller reverses the debit instead of silently stranding the money.
    const transferStatus: string = response.data.data.status;
    if (transferStatus === 'otp') {
      throw new BadRequestException(
        'Payouts require an OTP on this Paystack account. Disable “Transfers OTP” ' +
          'in your Paystack dashboard (Settings → Preferences) to enable automatic payouts.',
      );
    }
    if (!['success', 'pending'].includes(transferStatus)) {
      throw new BadRequestException(
        `Payout could not be sent (status: ${transferStatus}).`,
      );
    }

    return response.data.data.reference;
  }

}
