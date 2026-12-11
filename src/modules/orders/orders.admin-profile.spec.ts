import { BadRequestException } from '@nestjs/common';
import { Types } from 'mongoose';
import { OrderService } from './orders.service';
import { TicketSchema, TicketStatus } from '../ticket/schema/ticket.schema';
import { MemoryMongo } from '../../test-utils/memory-mongo';

/**
 * getAdminProfileOverview() backs the admin console's profile drawer. It reuses
 * getAdminDashboardMetrics() for the marketplace counters and reads the ticket
 * collection for this admin's own workload. Real Mongo: the per-admin figures
 * are aggregations (so a ticket whose assigned_to was stored as a string still
 * counts), and only a real database shows which ticket lands in which figure.
 */

jest.setTimeout(60_000);

const ADMIN = new Types.ObjectId();
const OTHER_ADMIN = new Types.ObjectId();
const DAY = 86_400_000;

describe('OrderService.getAdminProfileOverview', () => {
  const mongo = new MemoryMongo();
  let Ticket: any;
  let service: OrderService;
  let getAdminDashboardMetrics: jest.Mock;

  beforeAll(async () => {
    await mongo.start();
    Ticket = mongo.model('Ticket', TicketSchema);
  });
  afterAll(() => mongo.stop());

  beforeEach(async () => {
    await Ticket.collection.deleteMany({});
    await mongo.connection.collection('businesses').deleteMany({});
    getAdminDashboardMetrics = jest.fn().mockResolvedValue({
      total_customers: 402,
      total_vendors: 24,
      gross_sales: 1250000,
    });
    service = Object.create(OrderService.prototype) as OrderService;
    Object.assign(service, { ticketModel: Ticket, getAdminDashboardMetrics });
  });

  /** Written raw, so dates and a string assigned_to stay exactly as given. */
  const ticket = (t: {
    status: TicketStatus;
    assigned_to?: Types.ObjectId | string | null;
    business?: Types.ObjectId | null;
    issue_type?: string;
    daysAgo?: number;
  }) => {
    const at = new Date(Date.now() - (t.daysAgo ?? 1) * DAY);
    return Ticket.collection.insertOne({
      business: t.business ?? null,
      customer: null,
      issue_type: t.issue_type ?? 'Payout not received',
      description: 'A long description the drawer never shows.',
      status: t.status,
      assigned_to: t.assigned_to ?? null,
      createdAt: at,
      updatedAt: at,
    });
  };

  it('rejects an id that is not an ObjectId', async () => {
    await expect(service.getAdminProfileOverview('nope')).rejects.toThrow(
      BadRequestException,
    );
  });

  it('reuses the dashboard roll-up for the marketplace counters', async () => {
    const overview = await service.getAdminProfileOverview(ADMIN.toHexString());

    // Re-counting here would let the drawer and the dashboard cards disagree.
    expect(getAdminDashboardMetrics).toHaveBeenCalled();
    expect(overview.stats.customers).toBe(402);
    expect(overview.stats.vendors).toBe(24);
    expect(overview.metrics.totalSalesOversight).toBe(1250000);
    expect(overview.currency).toBe('NGN');
  });

  it('counts closed tickets platform-wide but resolved tickets per-admin', async () => {
    await ticket({ status: TicketStatus.RESOLVED, assigned_to: ADMIN });
    await ticket({ status: TicketStatus.CLOSED, assigned_to: ADMIN });
    await ticket({ status: TicketStatus.CLOSED, assigned_to: OTHER_ADMIN });
    await ticket({ status: TicketStatus.RESOLVED, assigned_to: null });
    await ticket({ status: TicketStatus.OPEN, assigned_to: ADMIN });

    const overview = await service.getAdminProfileOverview(ADMIN.toHexString());

    expect(overview.stats.ticketsClosed).toBe(4);
    expect(overview.metrics.ticketsResolved).toBe(2);
  });

  it('counts a ticket whose assigned_to was stored as a string', async () => {
    await ticket({ status: TicketStatus.RESOLVED, assigned_to: ADMIN.toHexString() });
    await ticket({ status: TicketStatus.OPEN, assigned_to: ADMIN.toHexString() });

    const overview = await service.getAdminProfileOverview(ADMIN.toHexString());

    expect(overview.metrics.ticketsResolved).toBe(1);
    expect(overview.stats.activeTickets).toBe(1);
    expect(overview.tasks).toHaveLength(2);
  });

  it('scopes tasksCompleted to the window so it is not a duplicate of ticketsResolved', async () => {
    await ticket({ status: TicketStatus.RESOLVED, assigned_to: ADMIN, daysAgo: 3 });
    await ticket({ status: TicketStatus.RESOLVED, assigned_to: ADMIN, daysAgo: 29 });
    await ticket({ status: TicketStatus.RESOLVED, assigned_to: ADMIN, daysAgo: 31 });
    await ticket({ status: TicketStatus.CLOSED, assigned_to: ADMIN, daysAgo: 90 });

    const overview = await service.getAdminProfileOverview(ADMIN.toHexString());

    expect(overview.taskWindowDays).toBe(30);
    expect(overview.metrics.ticketsResolved).toBe(4);
    // Two identical numbers under different labels would read as a bug.
    expect(overview.stats.tasksCompleted).toBe(2);
  });

  it('lists every open task however old, but only completed ones inside the window', async () => {
    await ticket({ status: TicketStatus.OPEN, assigned_to: ADMIN, daysAgo: 45, issue_type: 'Old open' });
    await ticket({ status: TicketStatus.RESOLVED, assigned_to: ADMIN, daysAgo: 45, issue_type: 'Old done' });
    await ticket({ status: TicketStatus.RESOLVED, assigned_to: ADMIN, daysAgo: 2, issue_type: 'Recent done' });

    const overview = await service.getAdminProfileOverview(ADMIN.toHexString());

    expect(overview.tasks.map((t) => t.title)).toEqual(['Recent done', 'Old open']);
  });

  it('counts distinct vendors this admin handled a ticket for', async () => {
    const a = new Types.ObjectId();
    const b = new Types.ObjectId();
    await ticket({ status: TicketStatus.OPEN, assigned_to: ADMIN, business: a });
    await ticket({ status: TicketStatus.CLOSED, assigned_to: ADMIN, business: a });
    await ticket({ status: TicketStatus.OPEN, assigned_to: ADMIN, business: b });
    // A ticket with no business (a customer's) would inflate the figure.
    await ticket({ status: TicketStatus.OPEN, assigned_to: ADMIN, business: null });
    await ticket({ status: TicketStatus.OPEN, assigned_to: OTHER_ADMIN, business: new Types.ObjectId() });

    const overview = await service.getAdminProfileOverview(ADMIN.toHexString());

    expect(overview.metrics.vendorsManaged).toBe(2);
  });

  it('maps ticket status onto the drawer’s completed / pending tabs', async () => {
    const zuri = new Types.ObjectId();
    const bliss = new Types.ObjectId();
    await mongo.connection.collection('businesses').insertMany([
      { _id: bliss, business_name: 'Ankara Bliss' },
      { _id: zuri, business_name: 'Zuri' },
    ]);
    await ticket({ status: TicketStatus.RESOLVED, assigned_to: ADMIN, business: bliss, issue_type: 'Payout not received', daysAgo: 1 });
    await ticket({ status: TicketStatus.IN_PROGRESS, assigned_to: ADMIN, business: null, issue_type: 'Product rejected', daysAgo: 3 });
    await ticket({ status: TicketStatus.CLOSED, assigned_to: ADMIN, business: zuri, issue_type: 'Refund query', daysAgo: 5 });

    const overview = await service.getAdminProfileOverview(ADMIN.toHexString());

    expect(overview.tasks.map((task) => task.status)).toEqual([
      'completed',
      'pending',
      'completed',
    ]);
    // issue_type is the headline; the description is far too long for a row.
    expect(overview.tasks[0].title).toBe('Payout not received');
    expect(overview.tasks[0].vendor).toBe('Ankara Bliss');
    expect(overview.tasks[1].vendor).toBeNull();
    expect(overview.tasks[2].vendor).toBe('Zuri');
    expect(overview.tasks[0].at).toBeInstanceOf(Date);
  });

  it('returns an empty task list for an admin with nothing assigned', async () => {
    await ticket({ status: TicketStatus.OPEN, assigned_to: OTHER_ADMIN });

    const overview = await service.getAdminProfileOverview(ADMIN.toHexString());

    expect(overview.tasks).toEqual([]);
    expect(overview.stats.activeTickets).toBe(0);
    expect(overview.metrics.vendorsManaged).toBe(0);
  });
});
