import {
  Inject,
  Injectable,
  Logger,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { ConfigService } from '@nestjs/config';
import {
  AssistantConversation,
  AssistantMessage,
} from './schema/conversation.schema';
import {
  LLM_PROVIDER,
  LlmMessage,
  LlmProvider,
  RunToolLoopResult,
} from './llm/llm-provider.interface';
import { AnalyticsToolsService } from './tools/analytics-tools.service';
import {
  AdminAnalyticsToolsService,
  allowedToolNames,
} from './tools/admin-analytics-tools.service';
import { buildSystemPrompt, buildAdminSystemPrompt } from './assistant.prompt';
import { TokenService } from '../wallets/token.service';
import { AiUsageService, type AiUse } from '../wallets/ai-usage.service';
import { PlatformService } from '../platform/platform.service';
import type { Response } from 'express';
import { VendorActionsService } from './actions/vendor-actions.service';
import { AdminActionsService } from './actions/admin-actions.service';

// How many prior turns to replay as context. Fresh numbers always come from
// tool re-fetch, so we don't need deep history.
const HISTORY_TURNS = 12;

@Injectable()
export class AssistantService {
  private readonly logger = new Logger(AssistantService.name);

  constructor(
    @InjectModel(AssistantConversation.name)
    private readonly conversationModel: Model<AssistantConversation>,
    @Inject(LLM_PROVIDER) private readonly llm: LlmProvider,
    private readonly tools: AnalyticsToolsService,
    private readonly adminTools: AdminAnalyticsToolsService,
    @InjectModel('User') private readonly userModel: Model<any>,
    private readonly tokenService: TokenService,
    private readonly config: ConfigService,
    private readonly actions: VendorActionsService,
    private readonly adminActions: AdminActionsService,
    private readonly aiUsage: AiUsageService,
    private readonly platformService: PlatformService,
  ) {}

  private get smartModel(): string {
    return (
      this.config.get<string>('ASSISTANT_MODEL') ?? 'claude-sonnet-5'
    );
  }

  private meteringEnabled(): boolean {
    return this.config.get<string>('ASSISTANT_METERING_ENABLED') !== 'false';
  }

  private freeDailyQueries(): number {
    return Number(this.config.get<string>('ASSISTANT_FREE_DAILY_QUERIES') ?? 5);
  }

  /** Count this business's user messages since local midnight (free-tier gate). */
  private async usedToday(businessId: Types.ObjectId): Promise<number> {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const agg = await this.conversationModel.aggregate([
      { $match: { business: businessId } },
      { $unwind: '$messages' },
      {
        $match: {
          'messages.role': 'user',
          'messages.createdAt': { $gte: start },
        },
      },
      { $count: 'n' },
    ]);
    return agg[0]?.n ?? 0;
  }

  /**
   * Counts one question against the store's month (admin setting
   * assistant_monthly_limit). Throws once the month's questions are used up.
   */
  private async countQuestion(businessId: string): Promise<AiUse> {
    return this.aiUsage.useAssistant(
      businessId,
      await this.platformService.getSettings(),
    );
  }

  /**
   * Handle one vendor question end-to-end: meter, run the tool loop, persist.
   * Returns the assistant's answer + conversation id + tools used.
   */
  async chat(
    businessId: string,
    message: string,
    conversationId?: string,
    businessName?: string,
  ) {
    if (!businessId) throw new BadRequestException('Missing business context.');
    const text = (message ?? '').trim();
    if (!text) throw new BadRequestException('Message is required.');
    const bid = new Types.ObjectId(businessId);

    const use = await this.countQuestion(businessId);

    // ── Metering: free daily allowance, then spend ai_ask tokens ─────────────
    let charged = false;
    if (this.meteringEnabled()) {
      const used = await this.usedToday(bid);
      if (used >= this.freeDailyQueries()) {
        try {
          await this.tokenService.spend('ai_ask', businessId);
          charged = true;
        } catch (e: any) {
          await use.giveBack();
          throw new BadRequestException(
            e?.message?.includes('Insufficient')
              ? "You've used your free questions for today and are out of tokens. Top up tokens to keep asking."
              : e?.message ?? 'Unable to start the assistant.',
          );
        }
      }
    }

    try {
      const conversation = await this.getOrCreateConversation(bid, conversationId);

      // Build history (plain text) + the new question.
      const history: LlmMessage[] = conversation.messages
        .slice(-HISTORY_TURNS)
        .filter((m) => m.content && m.content.trim().length > 0)
        .map((m) => ({ role: m.role, content: m.content }));
      history.push({ role: 'user', content: text });

      // Collect any charts the model asks to render (render_chart is a UI
      // directive, intercepted here — it never touches the DB).
      const charts: Record<string, any>[] = [];
      const actions: Record<string, any>[] = [];

      const result = await this.llm.runToolLoop({
        system: buildSystemPrompt(businessName),
        messages: history,
        tools: [...this.tools.getToolDefs(), this.actions.toolDef()],
        onToolCall: async (name, input) => {
          if (name === 'propose_action') {
            return this.proposeAction(businessId, conversation, input, actions);
          }
          if (name === 'render_chart') {
            charts.push({
              type: ['bar', 'line', 'pie'].includes(input?.type)
                ? input.type
                : 'bar',
              title: String(input?.title ?? '').slice(0, 120),
              data: Array.isArray(input?.data)
                ? input.data
                    .filter(
                      (d: any) => d && typeof d.value === 'number',
                    )
                    .slice(0, 12)
                    .map((d: any) => ({
                      label: String(d.label ?? ''),
                      value: d.value,
                    }))
                : [],
            });
            return Promise.resolve({ ok: true, note: 'Chart shown to the vendor.' });
          }
          return this.tools.execute(name, businessId, input);
        },
        model: this.smartModel,
        maxTokens: 1024,
        maxTurns: 6,
      });

      const answer =
        result.text ||
        "I couldn't find anything to answer that. Try rephrasing.";

      // Persist both turns.
      conversation.messages.push({
        role: 'user',
        content: text,
        tools_used: [],
        charts: [],
        createdAt: new Date(),
      } as AssistantMessage);
      conversation.messages.push({
        role: 'assistant',
        content: answer,
        tools_used: result.toolsUsed,
        charts,
        actions,
        createdAt: new Date(),
      } as AssistantMessage);
      conversation.last_message_at = new Date();
      if (conversation.title === 'New conversation') {
        conversation.title = text.slice(0, 60);
      }
      await conversation.save();

      return {
        conversation_id: (conversation._id as any).toString(),
        answer,
        charts,
        actions,
        tools_used: result.toolsUsed,
      };
    } catch (err) {
      // No answer, so the question doesn't count.
      await use.giveBack();
      // Refund the token if the run failed after we charged.
      if (charged) {
        try {
          await this.tokenService.refund('ai_ask', businessId);
        } catch (e: any) {
          this.logger.error(`ai_ask refund failed: ${e?.message}`);
        }
      }
      throw err;
    }
  }

  /**
   * Streaming variant of chat(): pushes SSE events to the client as tokens
   * arrive. Fully owns the Express response — sets headers, streams, persists,
   * and ends it. Uses @Res in the controller so the global response interceptor
   * doesn't touch the stream.
   *
   * SSE event shapes (each a `data:` JSON line):
   *   { type: 'delta', text }      — a text token
   *   { type: 'chart', chart }     — an inline chart spec
   *   { type: 'done', conversation_id, tools_used }
   *   { type: 'error', message }
   */
  async chatStream(
    res: Response,
    businessId: string,
    message: string,
    conversationId?: string,
    businessName?: string,
  ) {
    const text = (message ?? '').trim();
    if (!businessId || !text) {
      res
        .status(400)
        .json({ success: false, message: 'Message is required.' });
      return;
    }
    const bid = new Types.ObjectId(businessId);

    // Limits and metering happen BEFORE any SSE headers so we can still return
    // a clean 400.
    let use: AiUse;
    try {
      use = await this.countQuestion(businessId);
    } catch (e: any) {
      res.status(400).json({
        success: false,
        message: e?.message ?? 'Unable to start the assistant.',
      });
      return;
    }
    let charged = false;
    if (this.meteringEnabled()) {
      const used = await this.usedToday(bid);
      if (used >= this.freeDailyQueries()) {
        try {
          await this.tokenService.spend('ai_ask', businessId);
          charged = true;
        } catch (e: any) {
          await use.giveBack();
          res.status(400).json({
            success: false,
            message: e?.message?.includes('Insufficient')
              ? "You've used your free questions for today and are out of tokens. Top up tokens to keep asking."
              : e?.message ?? 'Unable to start the assistant.',
          });
          return;
        }
      }
    }

    // Begin the event stream.
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    (res as any).flushHeaders?.();
    const send = (obj: any) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

    const charts: Record<string, any>[] = [];
    const actions: Record<string, any>[] = [];

    try {
      const conversation = await this.getOrCreateConversation(
        bid,
        conversationId,
      );
      const history: LlmMessage[] = conversation.messages
        .slice(-HISTORY_TURNS)
        .filter((m) => m.content && m.content.trim().length > 0)
        .map((m) => ({ role: m.role, content: m.content }));
      history.push({ role: 'user', content: text });

      // Shared tool handler for both streaming and the non-streaming fallback.
      // render_chart is a UI directive — captured + emitted, never sent to a DB.
      const onToolCall = async (name: string, input: any) => {
        if (name === 'propose_action') {
          return this.proposeAction(businessId, conversation, input, actions, send);
        }
        if (name === 'render_chart') {
          const spec = {
            type: ['bar', 'line', 'pie'].includes(input?.type)
              ? input.type
              : 'bar',
            title: String(input?.title ?? '').slice(0, 120),
            data: Array.isArray(input?.data)
              ? input.data
                  .filter((d: any) => d && typeof d.value === 'number')
                  .slice(0, 12)
                  .map((d: any) => ({
                    label: String(d.label ?? ''),
                    value: d.value,
                  }))
              : [],
          };
          charts.push(spec);
          send({ type: 'chart', chart: spec });
          return Promise.resolve({ ok: true, note: 'Chart shown.' });
        }
        return this.tools.execute(name, businessId, input);
      };

      const common = {
        system: buildSystemPrompt(businessName),
        messages: history,
        tools: [...this.tools.getToolDefs(), this.actions.toolDef()],
        onToolCall,
        model: this.smartModel,
        maxTokens: 1024,
        maxTurns: 6,
      };

      let result: RunToolLoopResult;
      try {
        result = await this.llm.runToolLoopStream({
          ...common,
          onDelta: (delta) => send({ type: 'delta', text: delta }),
        });
      } catch (streamErr: any) {
        // The streaming request was rejected (provider/model quirk). Fall back
        // to the non-streaming path — proven to work — so the vendor still gets
        // an answer. The real cause is already logged by the provider.
        this.logger.warn(
          `Stream failed; falling back to non-streaming: ${streamErr?.message}`,
        );
        result = await this.llm.runToolLoop(common);
        if (result.text) send({ type: 'delta', text: result.text });
      }

      const answer =
        result.text ||
        "I couldn't find anything to answer that. Try rephrasing.";

      conversation.messages.push({
        role: 'user',
        content: text,
        tools_used: [],
        charts: [],
        createdAt: new Date(),
      } as AssistantMessage);
      conversation.messages.push({
        role: 'assistant',
        content: answer,
        tools_used: result.toolsUsed,
        charts,
        actions,
        createdAt: new Date(),
      } as AssistantMessage);
      conversation.last_message_at = new Date();
      if (conversation.title === 'New conversation') {
        conversation.title = text.slice(0, 60);
      }
      await conversation.save();

      send({
        type: 'done',
        conversation_id: (conversation._id as any).toString(),
        tools_used: result.toolsUsed,
      });
      res.end();
    } catch (err: any) {
      await use.giveBack();
      if (charged) {
        try {
          await this.tokenService.refund('ai_ask', businessId);
        } catch (e: any) {
          this.logger.error(`ai_ask refund failed: ${e?.message}`);
        }
      }
      try {
        send({
          type: 'error',
          message: err?.message ?? 'Something went wrong.',
        });
      } catch {
        /* stream may already be closed */
      }
      res.end();
    }
  }

  /**
   * propose_action is intercepted like render_chart: the model never writes.
   * The actions service validates the request against the vendor's data and
   * stores a proposal; the card goes to the vendor (streamed when possible),
   * and the model is told plainly that nothing has happened yet.
   */
  private async proposeAction(
    businessId: string,
    conversation: any,
    input: any,
    actions: Record<string, any>[],
    send?: (obj: any) => void,
  ) {
    const outcome = await this.actions.propose(
      businessId,
      conversation?._id ? String(conversation._id) : null,
      input,
    );
    if ('error' in outcome) return { ok: false, error: outcome.error };
    actions.push(outcome.card);
    send?.({ type: 'action', action: outcome.card });
    return {
      ok: true,
      action_id: outcome.card.action_id,
      status: 'proposed',
      note:
        'Prepared and shown to the vendor as a card with a Confirm button. NOT done yet. ' +
        'Tell them in one or two lines what is ready and that they can confirm it on the card below. ' +
        'Do not say it has been done, and do not repeat every detail - the card shows them.',
    };
  }

  private async getOrCreateConversation(
    bid: Types.ObjectId,
    conversationId?: string,
  ): Promise<AssistantConversation> {
    if (conversationId) {
      const existing = await this.conversationModel.findOne({
        _id: conversationId,
        business: bid, // tenant scope: can't load another vendor's thread
      });
      if (!existing) throw new NotFoundException('Conversation not found.');
      return existing;
    }
    return this.conversationModel.create({ business: bid, messages: [] });
  }

  async listConversations(businessId: string, page = 1, size = 20) {
    const bid = new Types.ObjectId(businessId);
    const skip = (page - 1) * size;
    const [items, total] = await Promise.all([
      this.conversationModel
        .find({ business: bid })
        .select('title last_message_at createdAt')
        .sort({ last_message_at: -1 })
        .skip(skip)
        .limit(size)
        .lean(),
      this.conversationModel.countDocuments({ business: bid }),
    ]);
    return { total, page, size, items };
  }

  async getConversation(businessId: string, conversationId: string) {
    const convo = await this.conversationModel
      .findOne({ _id: conversationId, business: new Types.ObjectId(businessId) })
      .lean();
    if (!convo) throw new NotFoundException('Conversation not found.');
    return convo;
  }

  // ════════════════════════════════════════════════════════════════
  //  PLATFORM ADMIN — marketplace-wide analyst
  // ════════════════════════════════════════════════════════════════

  /** Friendly labels per permission module, for the system prompt. */
  private static readonly MODULE_AREAS: Record<string, string> = {
    analytics: 'platform topline & growth',
    order_management: 'orders pipeline',
    financial_management: 'revenue, payouts & the token economy',
    vendor_management: 'vendor performance & moderation',
    product_management: 'product moderation',
    support_management: 'support tickets & disputes',
  };

  /**
   * Resolve the admin's identity + role gates. No role assigned → super
   * admin (all tools). With a role, tool access follows the role's
   * permission MODULES (ums Permission.module).
   */
  private async loadAdminContext(adminId: string): Promise<{
    name?: string;
    roleName: string | null;
    allowed: Set<string> | null;
    /** Permission modules of the role; null = super admin. Gates the actions. */
    modules: Set<string> | null;
    allowedAreas: string[];
    restrictedAreas: string[];
  }> {
    const user: any = await this.userModel
      .findById(adminId)
      .select('full_name role')
      .populate({
        path: 'role',
        select: 'name permissions',
        populate: { path: 'permissions', select: 'module is_active' },
      })
      .lean();

    const name = user?.full_name;
    const role: any = user?.role;
    if (!role || !Array.isArray(role.permissions)) {
      return {
        name,
        roleName: role?.name ?? null,
        allowed: null,
        modules: null,
        allowedAreas: Object.values(AssistantService.MODULE_AREAS),
        restrictedAreas: [],
      };
    }

    const modules = new Set<string>(
      role.permissions
        .filter((p: any) => p && p.is_active !== false && p.module)
        .map((p: any) => String(p.module)),
    );
    const allowed = allowedToolNames(modules);
    const allowedAreas = ['platform topline & growth'];
    const restrictedAreas: string[] = [];
    for (const [mod, label] of Object.entries(AssistantService.MODULE_AREAS)) {
      if (mod === 'analytics') continue;
      if (modules.has(mod) || modules.has('analytics')) {
        if (!allowedAreas.includes(label)) allowedAreas.push(label);
      } else if (!restrictedAreas.includes(label)) {
        restrictedAreas.push(label);
      }
    }
    return {
      name,
      roleName: role?.name ?? null,
      allowed,
      modules,
      allowedAreas,
      restrictedAreas,
    };
  }

  private async getOrCreateAdminConversation(
    adminId: Types.ObjectId,
    conversationId?: string,
  ): Promise<AssistantConversation> {
    if (conversationId) {
      const existing = await this.conversationModel.findOne({
        _id: conversationId,
        admin_user: adminId, // personal to the admin who asked
      });
      if (!existing) throw new NotFoundException('Conversation not found.');
      return existing;
    }
    return this.conversationModel.create({
      business: null,
      admin_user: adminId,
      messages: [],
    });
  }

  /** Platform-admin chat: marketplace-wide tools, role-gated, unmetered. */
  async adminChat(adminId: string, message: string, conversationId?: string) {
    const text = (message ?? '').trim();
    if (!adminId) throw new BadRequestException('Missing admin context.');
    if (!text) throw new BadRequestException('Message is required.');
    const aid = new Types.ObjectId(adminId);

    const ctx = await this.loadAdminContext(adminId);
    const conversation = await this.getOrCreateAdminConversation(
      aid,
      conversationId,
    );

    const history: LlmMessage[] = conversation.messages
      .slice(-HISTORY_TURNS)
      .filter((m) => m.content && m.content.trim().length > 0)
      .map((m) => ({ role: m.role, content: m.content }));
    history.push({ role: 'user', content: text });

    const charts: Record<string, any>[] = [];
    const actions: Record<string, any>[] = [];

    const result = await this.llm.runToolLoop({
      system: buildAdminSystemPrompt({
        adminName: ctx.name,
        roleName: ctx.roleName,
        allowedAreas: ctx.allowedAreas,
        restrictedAreas: ctx.restrictedAreas,
      }),
      messages: history,
      tools: [...this.adminTools.getToolDefs(ctx.allowed), ...this.adminActions.toolDefs(ctx.modules)],
      onToolCall: async (name, input) => {
        if (name === 'propose_action') {
          return this.proposeAdminAction(adminId, ctx.modules, conversation, input, actions);
        }
        if (name === 'render_chart') {
          charts.push(this.sanitizeChart(input));
          return Promise.resolve({ ok: true, note: 'Chart shown.' });
        }
        return this.adminTools.execute(name, input, ctx.allowed);
      },
      model: this.smartModel,
      maxTokens: 1024,
      maxTurns: 6,
    });

    const answer =
      result.text || "I couldn't find anything to answer that. Try rephrasing.";

    conversation.messages.push({
      role: 'user',
      content: text,
      tools_used: [],
      charts: [],
      createdAt: new Date(),
    } as AssistantMessage);
    conversation.messages.push({
      role: 'assistant',
      content: answer,
      tools_used: result.toolsUsed,
      charts,
      actions,
      createdAt: new Date(),
    } as AssistantMessage);
    conversation.last_message_at = new Date();
    if (conversation.title === 'New conversation') {
      conversation.title = text.slice(0, 60);
    }
    await conversation.save();

    return {
      conversation_id: (conversation._id as any).toString(),
      answer,
      charts,
      actions,
      tools_used: result.toolsUsed,
    };
  }

  /** Streaming variant for the admin console. Same SSE contract as vendors. */
  async adminChatStream(
    res: Response,
    adminId: string,
    message: string,
    conversationId?: string,
  ) {
    const text = (message ?? '').trim();
    if (!adminId || !text) {
      res.status(400).json({ success: false, message: 'Message is required.' });
      return;
    }
    const aid = new Types.ObjectId(adminId);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    (res as any).flushHeaders?.();
    const send = (obj: any) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

    const charts: Record<string, any>[] = [];
    const actions: Record<string, any>[] = [];

    try {
      const ctx = await this.loadAdminContext(adminId);
      const conversation = await this.getOrCreateAdminConversation(
        aid,
        conversationId,
      );
      const history: LlmMessage[] = conversation.messages
        .slice(-HISTORY_TURNS)
        .filter((m) => m.content && m.content.trim().length > 0)
        .map((m) => ({ role: m.role, content: m.content }));
      history.push({ role: 'user', content: text });

      const onToolCall = async (name: string, input: any) => {
        if (name === 'propose_action') {
          return this.proposeAdminAction(adminId, ctx.modules, conversation, input, actions, send);
        }
        if (name === 'render_chart') {
          const spec = this.sanitizeChart(input);
          charts.push(spec);
          send({ type: 'chart', chart: spec });
          return Promise.resolve({ ok: true, note: 'Chart shown.' });
        }
        return this.adminTools.execute(name, input, ctx.allowed);
      };

      const common = {
        system: buildAdminSystemPrompt({
          adminName: ctx.name,
          roleName: ctx.roleName,
          allowedAreas: ctx.allowedAreas,
          restrictedAreas: ctx.restrictedAreas,
        }),
        messages: history,
        tools: [...this.adminTools.getToolDefs(ctx.allowed), ...this.adminActions.toolDefs(ctx.modules)],
        onToolCall,
        model: this.smartModel,
        maxTokens: 1024,
        maxTurns: 6,
      };

      let result: RunToolLoopResult;
      try {
        result = await this.llm.runToolLoopStream({
          ...common,
          onDelta: (delta) => send({ type: 'delta', text: delta }),
        });
      } catch (streamErr: any) {
        this.logger.warn(
          `Admin stream failed; falling back: ${streamErr?.message}`,
        );
        result = await this.llm.runToolLoop(common);
        if (result.text) send({ type: 'delta', text: result.text });
      }

      const answer =
        result.text ||
        "I couldn't find anything to answer that. Try rephrasing.";

      conversation.messages.push({
        role: 'user',
        content: text,
        tools_used: [],
        charts: [],
        createdAt: new Date(),
      } as AssistantMessage);
      conversation.messages.push({
        role: 'assistant',
        content: answer,
        tools_used: result.toolsUsed,
        charts,
        actions,
        createdAt: new Date(),
      } as AssistantMessage);
      conversation.last_message_at = new Date();
      if (conversation.title === 'New conversation') {
        conversation.title = text.slice(0, 60);
      }
      await conversation.save();

      send({
        type: 'done',
        conversation_id: (conversation._id as any).toString(),
        tools_used: result.toolsUsed,
      });
      res.end();
    } catch (err: any) {
      try {
        send({
          type: 'error',
          message: err?.message ?? 'Something went wrong.',
        });
      } catch {
        /* stream may already be closed */
      }
      res.end();
    }
  }

  /** The admin twin of proposeAction: validates, stores the card, tells the model it is NOT done. */
  private async proposeAdminAction(
    adminId: string,
    modules: Set<string> | null,
    conversation: any,
    input: any,
    actions: Record<string, any>[],
    send?: (obj: any) => void,
  ) {
    const outcome = await this.adminActions.propose(
      adminId,
      modules,
      conversation?._id ? String(conversation._id) : null,
      input,
    );
    if ('error' in outcome) return { ok: false, error: outcome.error };
    actions.push(outcome.card);
    send?.({ type: 'action', action: outcome.card });
    return {
      ok: true,
      action_id: outcome.card.action_id,
      status: 'proposed',
      note:
        'Prepared and shown to the admin as a card with a Confirm button. NOT done yet. ' +
        'Say in one or two lines what is ready and that they can confirm it on the card below. ' +
        'Do not say it has been done, and do not repeat every detail - the card shows them.',
    };
  }

  async adminListConversations(adminId: string, page = 1, size = 20) {
    const aid = new Types.ObjectId(adminId);
    const skip = (page - 1) * size;
    const [items, total] = await Promise.all([
      this.conversationModel
        .find({ admin_user: aid })
        .select('title last_message_at createdAt')
        .sort({ last_message_at: -1 })
        .skip(skip)
        .limit(size)
        .lean(),
      this.conversationModel.countDocuments({ admin_user: aid }),
    ]);
    return { total, page, size, items };
  }

  async adminGetConversation(adminId: string, conversationId: string) {
    const convo = await this.conversationModel
      .findOne({
        _id: conversationId,
        admin_user: new Types.ObjectId(adminId),
      })
      .lean();
    if (!convo) throw new NotFoundException('Conversation not found.');
    return convo;
  }

  /** Clamp a model-supplied chart spec to the UI contract. */
  private sanitizeChart(input: any) {
    return {
      type: ['bar', 'line', 'pie'].includes(input?.type) ? input.type : 'bar',
      title: String(input?.title ?? '').slice(0, 120),
      data: Array.isArray(input?.data)
        ? input.data
            .filter((d: any) => d && typeof d.value === 'number')
            .slice(0, 12)
            .map((d: any) => ({
              label: String(d.label ?? ''),
              value: d.value,
            }))
        : [],
    };
  }
}
