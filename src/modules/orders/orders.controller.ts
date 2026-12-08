import { hideMoneyUnlessAllowed } from '../../common/access/vendor-access';
import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Query,
  HttpCode,
  HttpStatus,
  UsePipes,
  ValidationPipe,
  Req,
  NotFoundException,
  BadRequestException,
  UseGuards,
  Patch,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { OrderService } from './orders.service';
import { MeasurementQuestionsService } from './measurement-questions.service';
import { OrderAgainService } from './order-again.service';
import { CreateOrderDto } from './dto/create-order.dto';
import {
  CheckoutPreviewDto,
  CheckoutPreviewResponseDto,
} from './dto/checkout-preview.dto';
import { FulfillOrderDto } from './dto/fulfill-order.dto';
import { PriceItemDto } from './dto/price-item.dto';
import { Roles } from '../../common/decorators/roles.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { VendorRoles } from '../../common/decorators/vendor-roles.decorator';
import { UserType } from '../ums/schemas';
import { VendorRole } from '../ums/schemas/role.schema';
import { JwtAuthGuard, RolesGuard } from 'src/common/guards';
import { OrderStatus, Order } from './schemas/orders.schema';

const VALID_STATUSES = Object.values(OrderStatus);

@ApiTags('Orders')
@ApiBearerAuth('access-token')
@Controller('orders')
@UseGuards(JwtAuthGuard, RolesGuard)
@UsePipes(new ValidationPipe({ transform: true }))
export class OrderController {
  constructor(
    private readonly orderService: OrderService,
    private readonly measurementQuestions: MeasurementQuestionsService,
    private readonly orderAgain: OrderAgainService,
  ) {}

  /**
   * 🧾 Create a new order
   * - Direct checkout or from cart
   */
  @Roles(UserType.CUSTOMER)
  @Post()
  @HttpCode(HttpStatus.CREATED)
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  @ApiOperation({ summary: 'Create a new order (direct or from cart)' })
  @ApiResponse({ status: 201, description: 'Order created successfully', type: Order })
  async create(@Body() dto: CreateOrderDto, @Req() req) {
    const customer = req.user;
    return this.orderService.createOrder(dto, customer);
  }

  /**
   * 📦 Get shipping rates per vendor before checkout
   */
  @Roles(UserType.CUSTOMER)
  @Post('checkout-preview')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Get shipping rates per vendor for cart items',
    description:
      'Splits cart by vendor, fetches Shipbubble rates for each. Returns courier options for customer to select.',
  })
  @ApiBody({ type: CheckoutPreviewDto })
  @ApiResponse({
    status: 200,
    description: 'Shipping rates per vendor',
    type: CheckoutPreviewResponseDto,
  })
  @ApiResponse({ status: 400, description: 'No validated address or empty cart' })
  async checkoutPreview(@Req() req, @Body() dto: CheckoutPreviewDto) {
    return this.orderService.checkoutPreview(req.user, dto);
  }

  // Public: the product page (viewable by guests / before the token attaches)
  // must be able to fetch the authoritative discounted price. Pricing a public
  // product exposes nothing sensitive.
  @Public()
  @Post('price-item')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Authoritatively price a single configured item',
    description:
      'Returns the per-unit price for a product + selections using the same ' +
      'math as the cart and order, so the product page shows the real price.',
  })
  async priceItem(@Body() dto: PriceItemDto) {
    return this.orderService.priceItem(dto);
  }

  @Get('customer/makers')
  @Roles(UserType.CUSTOMER)
  @ApiOperation({
    summary: 'Stores the customer has bought from (the Your tailors shelf)',
    description:
      'Most recent first, only stores still selling. Each row carries the latest order reference for Order again.',
  })
  @ApiQuery({ name: 'limit', required: false, description: '1 to 30, default 12' })
  async customerMakers(@Req() req: any, @Query('limit') limit?: string) {
    return this.orderAgain.makers(req.user?.id || req.user?._id, Number(limit) || 12);
  }

  @Roles(UserType.CUSTOMER)
  @Post(':reference/reorder')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Order again: put a past order (or one item) back in the cart',
    description:
      'Rebuilds each line with the same size, colour, styles, fabric, measurement set and note, at current prices. Pieces no longer for sale or out of stock are skipped and listed with the reason.',
  })
  @ApiParam({ name: 'reference', description: 'Order reference' })
  async reorder(
    @Param('reference') reference: string,
    @Body() body: { item_id?: string },
    @Req() req: any,
  ) {
    return this.orderAgain.reorder(reference, req.user?.id || req.user?._id, body?.item_id);
  }

  // In your controller
  @Get('customer')
  @Roles(UserType.CUSTOMER)
  @ApiOperation({ summary: 'Get paginated orders for the logged-in customer' })
  @ApiResponse({ status: 200, description: 'Paginated list of customer orders' })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: OrderStatus,
    description: 'Optional order status filter',
  })
  @ApiQuery({
    name: 'reference',
    required: false,
    description: 'One order by its reference (a notification opening that order)',
  })
  async findCustomerOrders(
    @Req() req,
    @Query('page') page = 1,
    @Query('size') size = 10,
    @Query('status') status?: string,
    @Query('reference') reference?: string,
  ) {
    const userId = req.user?.id;
    if (!userId) throw new NotFoundException('User not found');

    if (status && !VALID_STATUSES.includes(status as OrderStatus)) {
      throw new BadRequestException(
        `Invalid status "${status}". Valid statuses: ${VALID_STATUSES.join(', ')}`,
      );
    }

    return this.orderService.findCustomerOrdersWithFilters(
      userId,
      Number(page),
      Number(size),
      status,
      reference,
    );
  }

  @Roles(UserType.VENDOR)
  @Get('vendor')
  @ApiOperation({ summary: 'Get paginated orders for the logged-in vendor' })
  @ApiResponse({
    status: 200,
    description: 'Paginated list of orders containing items from this vendor',
    schema: {
      example: {
        data: [
          {
            _id: '60d5ecb8b392...',
            reference: 'ORD-123456',
            customer: {
              _id: '60d5ecb8b392...',
              email: 'customer@example.com',
              username: 'kemi_a',
              firstName: 'Kemi',
              lastName: 'Ayomi'
            },
            status: 'pending',
            total: 15000,
            subtotal: 13000,
            shipping_fee: 2000,
            items: [
              {
                // `product` is populated (name, base_price, kind + kind sub-doc)
                product: {
                  _id: '60d5ecb8b392...',
                  name: 'Ankara Dress',
                  base_price: 13000,
                  kind: 'clothing',
                },
                business: '60d5ecb8b392...',
                // selection arrays are PLURAL and top-level (not nested under `selections`)
                color_variant_selections: [],
                fabric_selections: [],
                style_selections: [],
                accessory_selections: [],
                addon_selections: [],
                total_price: 13000
              }
            ],
            // one shipment per vendor (VendorShipment)
            shipments: [
              {
                business: { _id: '60d5ecb8b392...', business_name: 'Ankara Co' },
                shipment_type: 'vendor_to_customer',
                status: 'pending',
                shipping_fee: 2000,
                courier_id: '123',
                courier_name: 'GIG Logistics',
                confirmed: false,
                rejected: false
              }
            ],
            vendor_earnings: 11700,
            payout_status: 'pending',
            createdAt: '2026-01-01T10:00:00.000Z',
            updatedAt: '2026-01-01T10:00:00.000Z'
          }
        ],
        total_items: 50,
        total_pages: 5,
        current_page: 1,
        has_next_page: true,
        has_previous_page: false,
        page_size: 10
      }
    }
  })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: OrderStatus,
    description: 'Optional order status filter',
  })
  async findVendorOrders(
    @Req() req,
    @Query('page') page = 1,
    @Query('size') size = 10,
    @Query('status') status?: string,
  ) {
    if (status && status !== 'all' && !VALID_STATUSES.includes(status as OrderStatus)) {
      throw new BadRequestException(
        `Invalid status "${status}". Valid statuses: all, ${VALID_STATUSES.join(', ')}`,
      );
    }

    return this.orderService.findVendorOrders(
      Number(page),
      Number(size),
      status,
      req.business?._id,
    );
  }

  @Roles(UserType.VENDOR)
  @Get('vendor/:reference')
  @ApiOperation({
    summary:
      'Get one vendor order by reference (same shape/scoping as the list) — for opening the order drawer from outside the orders list',
  })
  @ApiParam({ name: 'reference', description: 'Order reference' })
  async findVendorOrder(
    @Req() req,
    @Param('reference') reference: string,
  ) {
    const res: any = await this.orderService.findVendorOrders(
      1,
      1,
      undefined,
      req.business?._id,
      undefined,
      reference,
    );
    const row = res?.data?.[0] ?? null;
    if (!row) throw new NotFoundException('Order not found');
    return { data: row };
  }

  /**
   * 🚚 Vendor fulfills their portion of the order — creates Shipbubble label
   */
  @Roles(UserType.VENDOR)
  @VendorRoles(VendorRole.OWNER, VendorRole.OPERATIONS, VendorRole.CUSTOMER_SUPPORT)
  @Post(':reference/fulfill')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Vendor fulfills their portion — creates Shipbubble shipping label',
    description:
      'Creates a Shipbubble label for this vendor\'s items. Re-fetches rates if token is stale (>25min).',
  })
  @ApiParam({ name: 'reference', description: 'Order reference (e.g. ORD-XXXX)' })
  @ApiBody({ type: FulfillOrderDto })
  @ApiResponse({
    status: 200,
    description: 'Shipment label created successfully',
  })
  @ApiResponse({ status: 400, description: 'Payment not completed or shipment already fulfilled' })
  async fulfillOrder(
    @Param('reference') reference: string,
    @Body() dto: FulfillOrderDto,
    @Req() req,
  ) {
    return this.orderService.fulfillVendorShipment(
      reference,
      req.business,
      dto,
    );
  }

  /**
   * ✅ Vendor confirms their portion of the order
   */
  @Roles(UserType.VENDOR)
  @VendorRoles(VendorRole.OWNER, VendorRole.OPERATIONS, VendorRole.CUSTOMER_SUPPORT)
  @Post(':reference/confirm')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Vendor confirms their portion of the order',
    description:
      'Vendor accepts the order. Once ALL vendors confirm, order moves to "processing".',
  })
  @ApiParam({ name: 'reference', description: 'Order reference (e.g. ORD-XXXX)' })
  @ApiResponse({ status: 200, description: 'Shipment confirmed' })
  async confirmOrder(
    @Param('reference') reference: string,
    @Req() req,
  ) {
    return this.orderService.confirmVendorShipment(reference, req.business);
  }

  /**
   * 🤝 Vendor marks an event fabric CLAIM as handed over.
   * Reservation-claim orders have no shipment (the guest collects their yards
   * at/for the event), so the normal confirm→fulfill flow doesn't apply —
   * this completes the order and schedules the vendor's earnings release.
   */
  @Roles(UserType.VENDOR)
  @VendorRoles(VendorRole.OWNER, VendorRole.OPERATIONS, VendorRole.CUSTOMER_SUPPORT)
  @Post(':reference/handover')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Vendor marks a reservation fabric claim as handed over',
    description:
      'Claim orders (event fabric reservations) ship nothing — the guest collects. Completes the order and schedules earnings release.',
  })
  @ApiParam({ name: 'reference', description: 'Order reference (e.g. ORD-XXXX)' })
  @ApiResponse({ status: 200, description: 'Claim marked handed over' })
  async handoverClaim(@Param('reference') reference: string, @Req() req) {
    return this.orderService.completeClaimHandover(reference, req.business);
  }

  /**
   * ❌ Vendor rejects their portion of the order (partial refund)
   */
  @Roles(UserType.VENDOR)
  @VendorRoles(VendorRole.OWNER, VendorRole.OPERATIONS)
  @Patch(':reference/reject')
  @ApiOperation({
    summary: 'Vendor rejects their portion — partial refund to customer',
    description:
      'Rejects only this vendor\'s items. Customer gets refunded for those items + shipping.',
  })
  @ApiParam({ name: 'reference', description: 'Order reference (e.g. ORD-XXXX)' })
  @ApiResponse({ status: 200, description: 'Shipment rejected and refund initiated' })
  async rejectOrder(
    @Param('reference') reference: string,
    @Body() body: { reason?: string },
    @Req() req,
  ) {
    return this.orderService.rejectVendorShipment(reference, req.business, body?.reason);
  }

  /**
   * ❌ Vendor rejects a SINGLE item in the order (e.g. out of stock on one
   * line). Refunds + restocks only that item; the rest of the order proceeds.
   */
  @Roles(UserType.VENDOR)
  @VendorRoles(VendorRole.OWNER, VendorRole.OPERATIONS)
  @Patch(':reference/items/:itemId/reject')
  @ApiOperation({
    summary: 'Vendor rejects a single order item — refunds just that item',
    description:
      'Declines one item (by its order-item _id). The customer is refunded for that item (and its external fabric, if any); the rest of the order proceeds. If it was the vendor’s last active item, their shipment is cancelled too.',
  })
  @ApiParam({ name: 'reference', description: 'Order reference (e.g. ORD-XXXX)' })
  @ApiParam({ name: 'itemId', description: 'The order item _id to reject' })
  @ApiResponse({ status: 200, description: 'Item rejected and refund initiated' })
  async rejectOrderItem(
    @Param('reference') reference: string,
    @Param('itemId') itemId: string,
    @Body() body: { reason?: string },
    @Req() req,
  ) {
    return this.orderService.rejectOrderItem(
      reference,
      req.business,
      itemId,
      body?.reason,
    );
  }

  @Roles(UserType.VENDOR)
  @VendorRoles(VendorRole.OWNER, VendorRole.OPERATIONS)
  @Patch('cancel/:reference')
  @ApiOperation({ summary: 'Cancel an order and refund customer' })
  async cancelOrder(@Param('reference') reference: string, @Req() req) {
    return this.orderService.cancelOrder(reference, {
      businessId: req.business?.id,
    });
  }

  @Roles(UserType.CUSTOMER)
  @Get('customer/cancel-preview/:reference')
  @ApiOperation({
    summary: 'What cancelling this order would refund and keep',
    description:
      "Custom and bespoke items whose tailor has confirmed them carry the cancellation fee (platform setting custom_cancellation_fee_percent), paid to that tailor; everything else is free to cancel until it ships. Returns paid_total, fee_total, refund_total and the lines that carry a fee.",
  })
  async cancelPreview(@Param('reference') reference: string, @Req() req: any) {
    const customerId = req.user?.id || req.user?._id;
    return this.orderService.getCustomerCancellationQuote(reference, customerId);
  }

  @Patch('customer/cancel/:reference')
  @ApiOperation({
    summary: 'Customer cancels their own (not-yet-shipped) order + refund',
    description:
      'Refunds to the wallet. A custom or bespoke item whose tailor has confirmed it keeps the cancellation fee for that tailor; see GET customer/cancel-preview/:reference.',
  })
  async cancelOrderByCustomer(
    @Param('reference') reference: string,
    @Req() req: any,
  ) {
    const customerId = req.user?.id || req.user?._id;
    return this.orderService.cancelOrder(reference, { customerId });
  }

  @Roles(UserType.VENDOR)
  @Get('chart')
  @ApiOperation({ summary: 'Vendor dashboard: summary, breakdowns and order series over one window' })
  @ApiQuery({ name: 'range', required: false, enum: ['7d', '30d', '12w', '12m'], description: 'Default 7d.' })
  async getOrderChartData(@Req() req: any, @Query('range') range?: string) {
    const body = await this.orderService.getBusinessChart(req.business?.id, range);
    return hideMoneyUnlessAllowed(body, req.vendorRole, req.currentMember?.is_owner);
  }

  @Roles(UserType.VENDOR)
  @Get('dashboard')
  @ApiOperation({ summary: 'Get comprehensive vendor dashboard metrics' })
  async getVendorDashboard(@Req() req: any) {
    const body = await this.orderService.getVendorDashboardMetrics(req.business?.id);
    return hideMoneyUnlessAllowed(body, req.vendorRole, req.currentMember?.is_owner);
  }

  @Roles(UserType.VENDOR, UserType.ADMIN)
  @Get(':reference/measurements')
  @ApiOperation({
    summary:
      "Read the measurement set of this order's customer (vendor: own orders; admin: any)",
  })
  @ApiParam({ name: 'reference', description: 'Order reference' })
  async getOrderMeasurements(
    @Param('reference') reference: string,
    @Req() req: any,
  ) {
    return this.orderService.getOrderCustomerMeasurements(
      reference,
      req.business?.id,
    );
  }

  // ─── Bespoke production checklist ───────────────────────────────
  @Roles(UserType.VENDOR)
  @Get(':reference/production')
  @ApiOperation({ summary: 'Get the production checklist for this order (vendor)' })
  @ApiParam({ name: 'reference', description: 'Order reference' })
  async getProduction(@Param('reference') reference: string, @Req() req: any) {
    return this.orderService.getOrderProduction(reference, req.business?.id);
  }

  @Roles(UserType.VENDOR)
  @Patch(':reference/production/:step')
  @ApiOperation({
    summary:
      'Set a production step complete/incomplete (fabric_cut|sewing|finishing|quality_check)',
  })
  @ApiParam({ name: 'reference', description: 'Order reference' })
  @ApiParam({ name: 'step', description: 'Production step key' })
  async updateProductionStep(
    @Param('reference') reference: string,
    @Param('step') step: string,
    @Body() body: { completed?: boolean },
    @Req() req: any,
  ) {
    return this.orderService.updateProductionStep(
      reference,
      req.business?.id,
      step,
      body?.completed !== false,
    );
  }

  @Roles(UserType.VENDOR)
  @Post(':reference/measurements/questions')
  @ApiOperation({
    summary: 'Ask the customer about the measurements this order is made to',
    description:
      'Body: { item_id? (a made-to-order line; omit for the order’s own copy), body_parts?: string[], message }. Notifies the customer in-app and by email.',
  })
  @ApiParam({ name: 'reference', description: 'Order reference' })
  async askMeasurementQuestion(
    @Param('reference') reference: string,
    @Body() body: { item_id?: string | null; body_parts?: string[]; message?: string },
    @Req() req: any,
  ) {
    return this.measurementQuestions.ask(reference, req.business?.id, req.user?.id, body);
  }

  @Roles(UserType.CUSTOMER)
  @Get(':reference/measurements/questions')
  @ApiOperation({ summary: "The tailor's questions about this order's measurements (customer)" })
  @ApiParam({ name: 'reference', description: 'Order reference' })
  async listMeasurementQuestions(@Param('reference') reference: string, @Req() req: any) {
    return this.measurementQuestions.listForCustomer(reference, req.user?.id);
  }

  @Roles(UserType.CUSTOMER)
  @Post(':reference/measurements/questions/:questionId/answer')
  @ApiOperation({
    summary: "Answer the tailor: corrected numbers (the copy's own unit) and/or a note",
  })
  @ApiParam({ name: 'reference', description: 'Order reference' })
  @ApiParam({ name: 'questionId', description: 'Question id' })
  async answerMeasurementQuestion(
    @Param('reference') reference: string,
    @Param('questionId') questionId: string,
    @Body() body: { measurements?: Record<string, number>; message?: string; save_to_profile?: boolean },
    @Req() req: any,
  ) {
    return this.measurementQuestions.answer(reference, req.user?.id, questionId, body);
  }

  @Roles(UserType.VENDOR)
  @Post(':reference/measurements/flag')
  @ApiOperation({
    summary: "Flag a measurement issue on this order (files a dispute)",
  })
  @ApiParam({ name: 'reference', description: 'Order reference' })
  async flagMeasurement(
    @Param('reference') reference: string,
    @Body() body: { reason?: string; body_part?: string },
    @Req() req: any,
  ) {
    return this.orderService.flagMeasurement(reference, req.business?.id, body);
  }

  @Roles(UserType.VENDOR)
  @Post(':reference/preship')
  @ApiOperation({
    summary: 'Submit finished-piece photos for customer approval (bespoke)',
  })
  @ApiParam({ name: 'reference', description: 'Order reference' })
  async submitPreship(
    @Param('reference') reference: string,
    @Body() body: { photos?: string[]; note?: string },
    @Req() req: any,
  ) {
    return this.orderService.submitPreship(reference, req.business?.id, body);
  }

  @Roles(UserType.CUSTOMER)
  @Post(':reference/preship/review')
  @ApiOperation({ summary: 'Approve or request changes on pre-ship photos' })
  @ApiParam({ name: 'reference', description: 'Order reference' })
  async reviewPreship(
    @Param('reference') reference: string,
    @Body() body: { approve: boolean; note?: string },
    @Req() req: any,
  ) {
    return this.orderService.reviewPreship(
      reference,
      req.user?.id || req.user?._id,
      body,
    );
  }

  @Roles(UserType.CUSTOMER)
  @Post(':reference/pay-balance')
  @ApiOperation({
    summary:
      'Pay the balance on a bespoke deposit order (wallet or card). Paying approves the pre-ship photos.',
  })
  @ApiParam({ name: 'reference', description: 'Order reference' })
  async payBalance(
    @Param('reference') reference: string,
    @Body() body: { payment_method?: 'wallet' | 'card' | 'paystack' },
    @Req() req: any,
  ) {
    return this.orderService.payBespokeBalance(
      reference,
      req.user?.id || req.user?._id,
      body?.payment_method === 'wallet' ? 'wallet' : 'card',
    );
  }

  @Roles(UserType.CUSTOMER)
  @Post(':reference/fit-feedback')
  @ApiOperation({ summary: 'Rate how a delivered made-to-fit piece fit, and where it was off' })
  @ApiParam({ name: 'reference', description: 'Order reference' })
  async fitFeedback(
    @Param('reference') reference: string,
    @Body()
    body: {
      fit: 'perfect' | 'minor_issues' | 'poor';
      comment?: string;
      /** e.g. [{ area: 'chest', problem: 'tight' }]; ignored when perfect. */
      issues?: { area: string; problem: string }[];
      /** Keep the issues as fit notes for the next tailor (customer's choice). */
      save_fit_notes?: boolean;
    },
    @Req() req: any,
  ) {
    return this.orderService.submitFitFeedback(
      reference,
      req.user?.id || req.user?._id,
      body,
    );
  }

  @Roles(UserType.VENDOR)
  @Post(':reference/production/ready-to-ship')
  @ApiOperation({
    summary: 'Mark the order ready to ship (requires all production steps complete)',
  })
  @ApiParam({ name: 'reference', description: 'Order reference' })
  async markReadyToShip(@Param('reference') reference: string, @Req() req: any) {
    return this.orderService.markProductionReadyToShip(reference, req.business?.id);
  }

  /**
   * Customer confirms satisfaction after delivery.
   * Triggers early release of vendor earnings (skips the hold period).
   */
  @Roles(UserType.CUSTOMER)
  @Post(':reference/confirm-satisfaction')
  @ApiOperation({ summary: 'Customer confirms satisfaction with delivered order' })
  @ApiResponse({ status: 200, description: 'Vendor earnings released early' })
  async confirmSatisfaction(
    @Param('reference') reference: string,
    @Req() req: any,
  ) {
    return this.orderService.confirmCustomerSatisfaction(
      reference,
      req.user?.id || req.user?._id,
    );
  }
}

