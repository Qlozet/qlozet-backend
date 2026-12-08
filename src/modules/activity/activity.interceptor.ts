import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { from, Observable } from 'rxjs';
import { switchMap, tap } from 'rxjs/operators';
import { ActivityService, type ActivityActor } from './activity.service';
import { buildActivity, type ActivityDraft } from './build-activity';

/**
 * Logs every successful change a staff member makes (POST/PUT/PATCH/DELETE
 * by a `platform` user) to the admin activity log. Global, so a new staff
 * route is covered the day it ships; activity-catalogue.ts only names it.
 *
 * The target's name is read before the handler runs (a deleted record has
 * none after). The entry is written only when the handler succeeds, and
 * writing it never delays or fails the response.
 */
@Injectable()
export class ActivityInterceptor implements NestInterceptor {
  constructor(private readonly activity: ActivityService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const req = context.switchToHttp().getRequest();
    const userId: string | undefined =
      req.user?.id ?? req.user?._id?.toString();
    if (!userId) return next.handle();
    // RolesGuard has usually loaded the user already: a customer or vendor
    // is let through here without touching the database.
    const knownType = req.user?.type;
    if (knownType && knownType !== 'platform') return next.handle();

    const draft = buildActivity({
      controller: context.getClass()?.name ?? '',
      handler: context.getHandler()?.name ?? '',
      method: req.method,
      url: req.originalUrl || req.url || '',
      params: req.params ?? {},
      body: req.body,
    });
    if (!draft) return next.handle();

    return from(this.prepare(userId, draft)).pipe(
      switchMap((ready) =>
        next.handle().pipe(
          tap(() => {
            if (ready) void this.activity.record(ready.draft, ready.actor);
          }),
        ),
      ),
    );
  }

  /** Staff check and target name, before the change runs. Null = don't log. */
  private async prepare(
    userId: string,
    draft: ActivityDraft,
  ): Promise<{ draft: ActivityDraft; actor: ActivityActor } | null> {
    try {
      const actor = await this.activity.staffActor(userId);
      if (!actor) return null;
      if (draft.target && !draft.target.name) {
        draft.target.name = await this.activity.targetName(
          draft.target.type,
          draft.target.id,
        );
      }
      return { draft, actor };
    } catch {
      return null;
    }
  }
}
