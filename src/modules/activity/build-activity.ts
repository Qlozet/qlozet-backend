/**
 * Turns one successful staff request into an activity entry, or null when
 * it isn't a change worth logging. Pure, so the rules are tested on their
 * own (build-activity.spec.ts); ActivityInterceptor does the I/O.
 */
import {
  normalisePath,
  resolveConsoleCell,
} from '../../common/access/console-access';
import {
  ACTIVITY_CATALOGUE,
  SKIPPED_CONTROLLERS,
  type TargetType,
} from './activity-catalogue';

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Longest kept text, so a pasted essay can't bloat the log. */
const MAX_TEXT = 500;

export interface ActivityRequest {
  controller: string;
  handler: string;
  method: string;
  url: string;
  params: Record<string, string | undefined>;
  body: unknown;
}

export interface ActivityDraft {
  action: string;
  label: string;
  area: string;
  target: { type: TargetType; id: string | null; name: string | null } | null;
  details: Record<string, unknown> | null;
  method: string;
  path: string;
}

const clip = (v: unknown) =>
  typeof v === 'string' && v.length > MAX_TEXT ? `${v.slice(0, MAX_TEXT)}…` : v;

export function buildActivity(req: ActivityRequest): ActivityDraft | null {
  const method = (req.method || '').toUpperCase();
  if (!WRITE_METHODS.has(method)) return null;
  if (SKIPPED_CONTROLLERS.has(req.controller)) return null;

  const action = `${req.controller}.${req.handler}`;
  const spec = ACTIVITY_CATALOGUE[action];
  if (spec?.skip) return null;

  const path = normalisePath(req.url);
  const body =
    req.body && typeof req.body === 'object' && !Array.isArray(req.body)
      ? (req.body as Record<string, any>)
      : {};
  const params = req.params ?? {};

  const details: Record<string, unknown> = {};
  for (const key of spec?.keep ?? []) {
    const value = body[key] ?? params[key];
    if (value !== undefined && value !== null && value !== '')
      details[key] = clip(value);
  }
  if (spec?.fieldsEdited) {
    const fields = Object.keys(body).filter(
      (k) => !(spec.keep ?? []).includes(k),
    );
    if (fields.length) details.fields = fields;
  }

  const target = spec?.target
    ? {
        type: spec.target,
        id: params[spec.param ?? 'id'] ?? null,
        name:
          spec.nameField && typeof body[spec.nameField] === 'string'
            ? String(body[spec.nameField]).slice(0, 200)
            : null,
      }
    : null;

  return {
    action,
    label: spec?.labelFrom?.(body) ?? spec?.label ?? 'Made a change',
    area: resolveConsoleCell(method, path)?.resource ?? 'other',
    target,
    details: Object.keys(details).length ? details : null,
    method,
    path,
  };
}
