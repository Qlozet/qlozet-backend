import { AiUsageSchema } from './ai-usage.schema';
import { AiUsageService, lagosPeriod } from './ai-usage.service';
import { RouterController } from '../recommendations/router/router.controller';
import { AssistantService } from '../assistant/assistant.service';
import { MemoryMongo, stubLogger } from '../../test-utils/memory-mongo';

jest.mock('@gradio/client', () => ({ Client: {}, handle_file: jest.fn() }));

const NOW = new Date('2026-12-14T12:00:00Z');
const STORE = '65a000000000000000000001';

describe('AI usage limits', () => {
  const mongo = new MemoryMongo();
  let model: any;
  let usage: AiUsageService;

  beforeAll(async () => {
    await mongo.start();
    model = mongo.model('AiUsage', AiUsageSchema);
  }, 120_000);
  afterAll(() => mongo.stop());
  beforeEach(async () => {
    await model.deleteMany({});
    usage = new AiUsageService(model);
    Object.assign(usage, { logger: stubLogger });
  });

  it('days and months turn over at midnight in Lagos', () => {
    expect(lagosPeriod('day', new Date('2026-12-31T22:59:00Z'))).toBe('2026-12-31');
    expect(lagosPeriod('day', new Date('2026-12-31T23:00:00Z'))).toBe('2027-01-01');
    expect(lagosPeriod('month', new Date('2026-12-31T23:00:00Z'))).toBe('2027-01');
  });

  it('refuses past the daily limit, per person, and starts again tomorrow', async () => {
    const s = { ai_ask_daily_limit: 2 };
    await usage.useAsk({ user: 'a' }, s, NOW);
    await usage.useAsk({ user: 'a' }, s, NOW);
    await expect(usage.useAsk({ user: 'a' }, s, NOW)).rejects.toMatchObject({
      status: 400,
      message: "You've asked all 2 questions for today. You can ask again tomorrow.",
    });
    await usage.useAsk({ user: 'b' }, s, NOW);
    await usage.useAsk({ user: 'a' }, s, new Date(NOW.getTime() + 86_400_000));
  });

  it('lets exactly the limit through when questions arrive together', async () => {
    const s = { ai_ask_daily_limit: 5 };
    const all = await Promise.allSettled(
      Array.from({ length: 12 }, () => usage.useAsk({ user: 'a' }, s, NOW)),
    );
    expect(all.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
  });

  it('defaults to 20 a day when the setting was never saved; 0 is no limit', async () => {
    for (let i = 0; i < 20; i++) await usage.useAsk({ user: 'a' }, {}, NOW);
    await expect(usage.useAsk({ user: 'a' }, {}, NOW)).rejects.toThrow('20 questions');
    await usage.useAsk({ user: 'a' }, { ai_ask_daily_limit: 0 }, NOW);
  });

  it('signed-out visitors behind one address share a larger limit', async () => {
    const s = { ai_ask_daily_limit: 1 };
    for (let i = 0; i < 5; i++) await usage.useAsk({ ip: '1.2.3.4' }, s, NOW);
    await expect(usage.useAsk({ ip: '1.2.3.4' }, s, NOW)).rejects.toThrow('Sign in');
  });

  it('gives a question back once', async () => {
    const s = { assistant_monthly_limit: 2 };
    const use = await usage.useAssistant(STORE, s, NOW);
    await usage.useAssistant(STORE, s, NOW);
    await use.giveBack();
    await use.giveBack();
    await usage.useAssistant(STORE, s, NOW);
    await expect(usage.useAssistant(STORE, s, NOW)).rejects.toThrow(
      'Your store has asked all 2 questions for this month.',
    );
  });

  it('still answers when the counter is unavailable', async () => {
    const broken = new AiUsageService({
      updateOne: async () => {
        throw new Error('db down');
      },
    } as any);
    Object.assign(broken, { logger: stubLogger });
    await expect(broken.useAsk({ user: 'a' }, {}, NOW)).resolves.toBeDefined();
  });

  describe('shop stylist', () => {
    const controller = (ask: jest.Mock) =>
      new RouterController(
        {} as any,
        { ask } as any,
        { checkRateLimit: jest.fn() } as any,
        { getSettings: async () => ({ ai_ask_daily_limit: 1 }) } as any,
        {} as any,
        { record: async () => 'c1' } as any,
        usage,
      );
    const req = { user: { id: 'a' } };

    it('a failed answer does not use up a question, and the limit stops the AI call', async () => {
      const ask = jest
        .fn()
        .mockRejectedValueOnce(new Error('model down'))
        .mockResolvedValue({ reply: 'hi', products: [] });
      const c = controller(ask);
      await expect(c.ask({ query: 'q' } as any, req)).rejects.toThrow('model down');
      await c.ask({ query: 'q' } as any, req);
      await expect(c.ask({ query: 'q' } as any, req)).rejects.toThrow('1 question for today');
      expect(ask).toHaveBeenCalledTimes(2);
    });
  });

  describe('vendor assistant', () => {
    const make = (runToolLoop: jest.Mock) => {
      const service: any = Object.create(AssistantService.prototype);
      Object.assign(service, {
        logger: stubLogger,
        aiUsage: usage,
        platformService: { getSettings: async () => ({ assistant_monthly_limit: 1 }) },
        config: { get: (k: string) => (k === 'ASSISTANT_METERING_ENABLED' ? 'false' : undefined) },
        llm: { runToolLoop, runToolLoopStream: runToolLoop },
        tools: { getToolDefs: () => [] },
        actions: { toolDef: () => ({}) },
        getOrCreateConversation: async () => ({
          _id: 'c1',
          title: 'x',
          messages: [],
          save: async () => undefined,
        }),
      });
      return service as AssistantService;
    };
    const response = () => {
      const res: any = { setHeader: jest.fn(), write: jest.fn(), end: jest.fn() };
      res.status = jest.fn(() => res);
      res.json = jest.fn(() => res);
      return res;
    };

    it('refuses before the stream opens once the month is used up', async () => {
      const llm = jest.fn().mockResolvedValue({ text: 'ok', toolsUsed: [] });
      const s = make(llm);
      await s.chat(STORE, 'hello');
      const res = response();
      await s.chatStream(res, STORE, 'hello again');
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json.mock.calls[0][0].message).toContain('for this month');
      expect(res.setHeader).not.toHaveBeenCalled();
      expect(llm).toHaveBeenCalledTimes(1);
    });

    it('a failed stream gives the question back', async () => {
      const llm = jest.fn().mockRejectedValue(new Error('model down'));
      const s = make(llm);
      await s.chatStream(response(), STORE, 'hello');
      llm.mockResolvedValue({ text: 'ok', toolsUsed: [] });
      await expect(s.chat(STORE, 'hello')).resolves.toMatchObject({ answer: 'ok' });
    });
  });
});
