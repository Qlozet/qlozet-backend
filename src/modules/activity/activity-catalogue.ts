/**
 * The admin activity log's catalogue: what each staff action is called and
 * what it acted on. Keyed by `<Controller>.<handler>`, the same pair the
 * interceptor sees, so a route rename can't silently mislabel entries
 * (activity-catalogue.spec.ts checks every key is a real handler).
 *
 * A staff change on a route that is NOT listed here is still logged, under
 * a plain "Made a change" label with its address, so nothing escapes the
 * log; listing it only gives it a proper name.
 *
 * `keep` copies those request fields into the entry (a reason, a new
 * status). `fieldsEdited` records which fields an edit sent, never their
 * values, so bank details or passwords can't end up in the log.
 */

export type TargetType =
  | 'store'
  | 'listing'
  | 'customer'
  | 'staff'
  | 'role'
  | 'ticket'
  | 'dispute'
  | 'note'
  | 'collection'
  | 'template'
  | 'article'
  | 'category'
  | 'tag'
  | 'style'
  | 'broadcast'
  | 'waitlist_link'
  | 'assistant_action';

export interface ActivitySpec {
  label: string;
  /** Pick the label from the request, e.g. by the decision taken. */
  labelFrom?: (body: Record<string, any>) => string | undefined;
  target?: TargetType;
  /** Route param holding the target's id. Default 'id'. */
  param?: string;
  /** Body field naming the target when there is no id (a new record). */
  nameField?: string;
  keep?: string[];
  fieldsEdited?: boolean;
  /** Not a change worth logging (reading a notification, chatting to the assistant). */
  skip?: boolean;
}

const decision: Record<string, string> = {
  approved: 'Approved store verification',
  action_required: 'Asked a store for more verification details',
  rejected: 'Rejected store verification',
};

const customerStatus: Record<string, string> = {
  suspended: 'Suspended customer',
  banned: 'Banned customer',
  active: 'Reactivated customer',
};

export const ACTIVITY_CATALOGUE: Record<string, ActivitySpec> = {
  // ── Stores ──
  'PlatformController.approve': { label: 'Approved store', target: 'store' },
  'PlatformController.verify': { label: 'Verified store', target: 'store' },
  'PlatformController.reject': { label: 'Rejected store', target: 'store' },
  'PlatformController.setInReview': {
    label: 'Put store verification in review',
    target: 'store',
  },
  'PlatformController.decideVerification': {
    label: 'Decided store verification',
    labelFrom: (b) => decision[b?.decision],
    target: 'store',
    keep: ['decision', 'message', 'manual_note'],
  },
  'SubaccountsController.syncPending': {
    label: 'Set up payment accounts for stores',
  },
  'ManualRefundsController.markPaid': {
    label: 'Paid a refund by bank transfer',
    keep: ['note'],
  },
  'SubaccountsController.syncOne': {
    label: "Set up a store's payment accounts",
    target: 'store',
    param: 'businessId',
  },
  'PlatformController.updateBusiness': {
    label: 'Edited store details',
    target: 'store',
    fieldsEdited: true,
  },
  'PlatformController.addVendorNote': {
    label: 'Added a note on a store',
    target: 'store',
    keep: ['kind', 'body'],
  },
  'PlatformController.resolveVendorNote': {
    label: 'Resolved a store note',
    target: 'note',
    param: 'noteId',
  },
  'PlatformController.deleteVendorNote': {
    label: 'Deleted a store note',
    target: 'note',
    param: 'noteId',
  },
  'PlatformController.escalateVendor': {
    label: 'Escalated a store to a ticket',
    target: 'store',
  },

  // ── Listings ──
  'AdminProductsController.approve': {
    label: 'Approved listing',
    target: 'listing',
    param: 'product_id',
    keep: ['reason'],
  },
  'AdminProductsController.reject': {
    label: 'Rejected listing',
    target: 'listing',
    param: 'product_id',
    keep: ['reason'],
  },
  'AdminProductsController.update': {
    label: 'Edited listing',
    target: 'listing',
    param: 'product_id',
    keep: ['reason'],
    fieldsEdited: true,
  },
  'AdminProductsController.updateStatus': {
    label: 'Changed listing status',
    target: 'listing',
    param: 'product_id',
    keep: ['status', 'reason'],
  },
  'AdminProductsController.scheduleActivation': {
    label: 'Scheduled a listing to go live',
    target: 'listing',
    param: 'product_id',
    keep: ['activation_date'],
  },
  'ProductsController.delete': { label: 'Deleted listing', target: 'listing' },
  'PlatformController.addProductNote': {
    label: 'Added a note on a listing',
    target: 'listing',
    keep: ['body'],
  },
  'PlatformController.escalateProduct': {
    label: 'Escalated a listing to a ticket',
    target: 'listing',
  },

  // ── Customers ──
  'PlatformController.setCustomerStatus': {
    label: 'Changed customer status',
    labelFrom: (b) => customerStatus[b?.status],
    target: 'customer',
    keep: ['status'],
  },
  'PlatformController.deleteCustomer': {
    label: 'Deleted customer account',
    target: 'customer',
  },
  'WaitlistAdminController.createLink': {
    label: 'Created a referral link',
    target: 'waitlist_link',
    nameField: 'name',
  },
  'WaitlistAdminController.updateLink': {
    label: 'Edited a referral link',
    target: 'waitlist_link',
    param: 'code',
    fieldsEdited: true,
  },
  'WaitlistAdminController.deleteBots': {
    label: 'Deleted waitlist bot sign-ups',
  },

  // ── Tickets and disputes ──
  'PlatformController.updateTicket': {
    label: 'Updated ticket',
    target: 'ticket',
    keep: ['status', 'priority'],
  },
  'PlatformController.addTicketNote': {
    label: 'Added a ticket note',
    target: 'ticket',
  },
  'PlatformController.assign': { label: 'Assigned ticket', target: 'ticket' },
  'PlatformController.replyToTicket': {
    label: 'Replied to ticket',
    target: 'ticket',
    param: 'ticket_id',
  },
  'DisputesController.resolveDispute': {
    label: 'Resolved dispute',
    target: 'dispute',
    keep: ['resolution', 'refund_amount', 'admin_notes'],
  },

  // ── Catalogue: styles, templates, collections, categories ──
  'StyleLibraryController.create': {
    label: 'Added platform style',
    target: 'style',
    nameField: 'name',
  },
  'StyleLibraryController.update': {
    label: 'Edited platform style',
    target: 'style',
    fieldsEdited: true,
  },
  'StyleLibraryController.deactivate': {
    label: 'Removed platform style',
    target: 'style',
  },
  'StyleLibraryController.bulkCreate': {
    label: 'Added platform styles in bulk',
  },
  'StyleLibraryController.seed': { label: 'Seeded platform styles' },
  'StyleLibraryController.regenerateImages': {
    label: 'Regenerated style images',
  },
  'AdminBespokeController.createTemplate': {
    label: 'Added design template',
    target: 'template',
    nameField: 'name',
  },
  'AdminBespokeController.updateTemplate': {
    label: 'Edited design template',
    target: 'template',
    fieldsEdited: true,
  },
  'AdminBespokeController.deleteTemplate': {
    label: 'Deleted design template',
    target: 'template',
  },
  'CollectionController.createPlatformCollection': {
    label: 'Created collection',
    target: 'collection',
    nameField: 'name',
  },
  'CollectionController.updatePlatformCollection': {
    label: 'Edited collection',
    target: 'collection',
    fieldsEdited: true,
  },
  'CollectionController.deletePlatformCollection': {
    label: 'Deleted collection',
    target: 'collection',
  },
  'CollectionController.includePlatformProduct': {
    label: 'Added a listing to a collection',
    target: 'collection',
    keep: ['productId'],
  },
  'CollectionController.excludePlatformProduct': {
    label: 'Removed a listing from a collection',
    target: 'collection',
    keep: ['productId'],
  },
  'TaxonomyController.createCategory': {
    label: 'Added category',
    target: 'category',
    nameField: 'name',
  },
  'TaxonomyController.bulkImportCategories': {
    label: 'Imported categories in bulk',
  },
  'TaxonomyController.updateCategory': {
    label: 'Edited category',
    target: 'category',
    fieldsEdited: true,
  },
  'TaxonomyController.deleteCategory': {
    label: 'Deleted category',
    target: 'category',
  },
  'TaxonomyController.createTag': {
    label: 'Added tag',
    target: 'tag',
    nameField: 'name',
  },
  'TaxonomyController.updateTag': {
    label: 'Edited tag',
    target: 'tag',
    fieldsEdited: true,
  },
  'TaxonomyController.deleteTag': { label: 'Deleted tag', target: 'tag' },
  'TaxonomyController.seed': { label: 'Seeded categories' },

  // ── Help, broadcasts ──
  'HelpCenterController.adminCreate': {
    label: 'Published help article',
    target: 'article',
    nameField: 'title',
  },
  'HelpCenterController.adminUpdate': {
    label: 'Edited help article',
    target: 'article',
    fieldsEdited: true,
  },
  'HelpCenterController.adminDelete': {
    label: 'Deleted help article',
    target: 'article',
  },
  'NotificationsController.createBroadcast': {
    label: 'Sent a broadcast',
    target: 'broadcast',
    nameField: 'subject',
    keep: ['audience', 'send_email'],
  },
  'NotificationsController.cancelBroadcast': {
    label: 'Cancelled a broadcast',
    target: 'broadcast',
  },

  // ── Staff and roles ──
  'UserController.createAdmin': {
    label: 'Added staff member',
    target: 'staff',
    nameField: 'full_name',
    keep: ['email'],
  },
  'UserController.updateAdmin': {
    label: 'Edited staff member',
    target: 'staff',
    fieldsEdited: true,
  },
  'UserController.setAdminStatus': {
    label: 'Changed staff access',
    target: 'staff',
    keep: ['status', 'is_active'],
  },
  'UserController.deleteAdmin': {
    label: 'Removed staff member',
    target: 'staff',
  },
  'UserController.createRole': {
    label: 'Created role',
    target: 'role',
    nameField: 'name',
  },
  'UserController.createDefaultRoles': { label: 'Created the default roles' },
  'UserController.updateRole': {
    label: 'Edited role',
    target: 'role',
    fieldsEdited: true,
  },
  'UserController.deleteRole': { label: 'Deleted role', target: 'role' },
  'UserController.setRolePermissions': {
    label: 'Changed role permissions',
    target: 'role',
  },
  'UserController.assignPermissionsToRole': {
    label: 'Gave a role more permissions',
    target: 'role',
  },
  'UserController.removePermissionsFromRole': {
    label: 'Took permissions from a role',
    target: 'role',
  },
  'UserController.updateMyProfile': { label: 'Updated their own profile' },

  // ── Settings and money ──
  'PlatformController.updateSettings': {
    label: 'Changed platform settings',
    fieldsEdited: true,
  },
  'UserController.update': {
    label: 'Changed platform settings',
    fieldsEdited: true,
  },
  'PlatformController.refreshTokenPrice': {
    label: 'Refreshed the token price',
  },
  'BusinessController.backfillEarnings': { label: 'Backfilled store earnings' },
  'BusinessController.backfillEarningTransactions': {
    label: 'Backfilled earning transactions',
  },

  // ── Tools ──
  'AssistantController.confirmAction': {
    label: 'Confirmed an assistant action',
    target: 'assistant_action',
  },
  'CatalogController.backfill': {
    label: 'Rebuilt the recommendation catalogue',
  },
  'CatalogController.backfillEmbeddings': {
    label: 'Rebuilt recommendation embeddings',
  },
  'CatalogController.create': {
    label: 'Added a recommendation catalogue item',
  },
  'WebhookController.simulateShipbubbleWebhook': {
    label: 'Simulated a courier update',
  },

  // ── Not changes ──
  'AssistantController.chat': { label: '', skip: true },
  'AssistantController.chatStream': { label: '', skip: true },
  'AssistantController.cancelAction': { label: '', skip: true },
  'AssistantController.markBriefRead': { label: '', skip: true },
  'AssistantController.markDigestRead': { label: '', skip: true },
  'AssistantController.runBrief': { label: '', skip: true },
  'AssistantController.runDigests': { label: '', skip: true },
  'NotificationsController.markAsRead': { label: '', skip: true },
  'NotificationsController.markAllAsRead': { label: '', skip: true },
  'HelpCenterController.feedback': { label: '', skip: true },
  'ProductsController.createPreviewLink': { label: '', skip: true },
};

/** Controllers whose routes are never changes to the marketplace. */
export const SKIPPED_CONTROLLERS = new Set([
  'AuthController',
  'MeasurementController',
  'CloudinaryController',
]);
