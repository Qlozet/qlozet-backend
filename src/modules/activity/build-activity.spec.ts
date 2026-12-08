import { readFileSync } from 'fs';
import { join } from 'path';
import { globSync } from 'glob';
import { buildActivity } from './build-activity';
import { ACTIVITY_CATALOGUE } from './activity-catalogue';

const req = (over: Partial<Parameters<typeof buildActivity>[0]>) =>
  buildActivity({
    controller: 'PlatformController',
    handler: 'approve',
    method: 'POST',
    url: '/api/admin/66f000000000000000000001/approve',
    params: { id: '66f000000000000000000001' },
    body: {},
    ...over,
  });

describe('buildActivity (admin activity log)', () => {
  it('names a catalogued action, its record and its console area', () => {
    expect(req({})).toEqual({
      action: 'PlatformController.approve',
      label: 'Approved store',
      area: 'vendors',
      target: { type: 'store', id: '66f000000000000000000001', name: null },
      details: null,
      method: 'POST',
      path: '/admin/66f000000000000000000001/approve',
    });
  });

  it('ignores reads and the routes that are not changes', () => {
    expect(req({ method: 'GET' })).toBeNull();
    expect(
      req({ controller: 'AssistantController', handler: 'chat' }),
    ).toBeNull();
    expect(
      req({ controller: 'AuthController', handler: 'changePassword' }),
    ).toBeNull();
  });

  it('labels by the decision taken and keeps the reviewer message', () => {
    const entry = req({
      handler: 'decideVerification',
      body: {
        decision: 'rejected',
        message: 'CAC does not match',
        manual_checks: { a: true },
      },
    });
    expect(entry?.label).toBe('Rejected store verification');
    expect(entry?.details).toEqual({
      decision: 'rejected',
      message: 'CAC does not match',
    });
  });

  it('records which fields an edit sent, never their values', () => {
    const entry = req({
      handler: 'updateBusiness',
      method: 'PATCH',
      url: '/api/admin/businesses/66f000000000000000000001',
      body: { payout_account_number: '0123456789', business_name: 'X' },
    });
    expect(entry?.details).toEqual({
      fields: ['payout_account_number', 'business_name'],
    });
    expect(JSON.stringify(entry)).not.toContain('0123456789');
  });

  it('never keeps a password from a new staff member', () => {
    const entry = req({
      controller: 'UserController',
      handler: 'createAdmin',
      url: '/api/users/admins',
      params: {},
      body: {
        full_name: 'Ada Obi',
        email: 'ada@qlozet.app',
        password: 'secret123',
      },
    });
    expect(entry?.target).toEqual({ type: 'staff', id: null, name: 'Ada Obi' });
    expect(JSON.stringify(entry)).not.toContain('secret123');
  });

  it('still logs an uncatalogued staff change, under a plain label', () => {
    const entry = req({
      controller: 'NewThingController',
      handler: 'doIt',
      url: '/api/admin/new-thing',
    });
    expect(entry?.label).toBe('Made a change');
    expect(entry?.path).toBe('/admin/new-thing');
  });

  it('clips long text', () => {
    const entry = req({
      controller: 'AdminProductsController',
      handler: 'reject',
      params: { product_id: 'p1' },
      url: '/api/admin/products/p1/reject',
      body: { reason: 'x'.repeat(900) },
    });
    expect(String(entry?.details?.reason).length).toBe(501);
  });
});

describe('ACTIVITY_CATALOGUE', () => {
  // Every key must be a real `<Controller>.<handler>`, or a rename would
  // quietly drop an action back to "Made a change".
  const srcDir = join(process.cwd(), 'src');
  const sources = globSync('**/*.controller.ts', {
    cwd: srcDir,
    absolute: true,
  }).map((f) => readFileSync(f, 'utf8'));
  it.each(Object.keys(ACTIVITY_CATALOGUE))(
    '%s is a real controller action',
    (key) => {
      const [cls, handler] = key.split('.');
      const src = sources.find((s) =>
        new RegExp(`export class ${cls}\\b`).test(s),
      );
      expect(src).toBeDefined();
      expect(src).toMatch(new RegExp(`\\n\\s+(async\\s+)?${handler}\\s*\\(`));
    },
  );
});
