import {
  Injectable,
  NotFoundException,
  ConflictException,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import OpenAI from 'openai';
import {
  PlatformStyle,
  PlatformStyleDocument,
} from './schemas/platform-style.schema';
import {
  CreatePlatformStyleDto,
  UpdatePlatformStyleDto,
  QueryPlatformStyleDto,
} from './dto/platform-style.dto';
import seedData = require('./data/seed-styles.json');
import { Product, ProductDocument } from '../products/schemas/product.schema';
import { CloudinaryService } from '../cloudinary/cloudinary.service';
import { PlatformSettings } from '../platform/schema/platformSettings.schema';

const STYLE_IMAGE_QUALITIES = ['low', 'medium', 'high', 'auto'] as const;
type StyleImageQuality = (typeof STYLE_IMAGE_QUALITIES)[number];

/**
 * The gpt-image quality for style sketches (vendor custom styles and the
 * platform style library), from STYLE_IMAGE_QUALITY. Anything unset or
 * unknown is 'medium', so a typo in the secret can't jump to 'high'.
 */
export function styleImageQuality(raw?: string): StyleImageQuality {
  const v = String(raw ?? '').trim().toLowerCase();
  return (STYLE_IMAGE_QUALITIES as readonly string[]).includes(v)
    ? (v as StyleImageQuality)
    : 'medium';
}

/** What an admin can pick in the console. 'high' costs more than a sketch sells for. */
export const STYLE_SKETCH_QUALITIES = ['low', 'medium'] as const;
export type StyleSketchQuality = (typeof STYLE_SKETCH_QUALITIES)[number];

/**
 * The quality a sketch is drawn at: the admin setting style_sketch_quality
 * when it is set, else the server's STYLE_IMAGE_QUALITY.
 */
export function styleSketchQuality(setting: unknown, env?: string): StyleImageQuality {
  return (STYLE_SKETCH_QUALITIES as readonly unknown[]).includes(setting)
    ? (setting as StyleSketchQuality)
    : styleImageQuality(env);
}

@Injectable()
export class StyleLibraryService implements OnModuleInit {
  /**
   * Migrate indexes: style_code used to be GLOBALLY unique; it is now unique
   * per tier ({ style_code, business }). syncIndexes drops the old index and
   * builds the compound one. The collection is small, so this is cheap; a
   * failure only logs — the app must still boot.
   */
  async onModuleInit() {
    try {
      await this.styleModel.syncIndexes();
    } catch (e: any) {
      this.logger.warn(`PlatformStyle index sync failed: ${e?.message}`);
    }
  }

  private readonly logger = new Logger(StyleLibraryService.name);
  private openai: OpenAI;

  constructor(
    @InjectModel(PlatformStyle.name)
    private readonly styleModel: Model<PlatformStyleDocument>,
    @InjectModel(Product.name)
    private readonly productModel: Model<ProductDocument>,
    private readonly cloudinaryService: CloudinaryService,
    private readonly configService: ConfigService,
    // Read directly (one field) rather than through PlatformService, whose
    // module sits in an import loop with users and wallets.
    @InjectModel(PlatformSettings.name)
    private readonly settingsModel?: Model<PlatformSettings>,
  ) {
    const apiKey = this.configService.get<string>('OPENAI_API_KEY');
    this.openai = new OpenAI({ apiKey: apiKey || 'dummy' });
  }

  /** Never stops a sketch: a settings read that fails uses the server's quality. */
  async sketchQuality(): Promise<StyleImageQuality> {
    const settings = await this.settingsModel
      ?.findOne({}, { style_sketch_quality: 1 })
      .lean()
      .exec()
      .catch(() => null);
    return styleSketchQuality(
      (settings as { style_sketch_quality?: unknown } | null)?.style_sketch_quality,
      process.env.STYLE_IMAGE_QUALITY,
    );
  }

  async create(dto: CreatePlatformStyleDto): Promise<PlatformStyleDocument> {
    const existing = await this.styleModel.findOne({
      style_code: dto.style_code,
      business: null, // codes are unique per tier, not globally
    });
    if (existing) {
      throw new ConflictException(
        `Style with code "${dto.style_code}" already exists`,
      );
    }

    // Auto-generate image if not provided
    if (!dto.image_url) {
      dto.image_url = await this.generateStyleImage(dto.name, dto.category, dto.description);
    }

    return this.styleModel.create(dto);
  }

  /**
   * Bulk-create platform styles (admin). Mirrors the taxonomy bulk import:
   * insertMany with ordered:false so duplicate style_codes (E11000 - the code
   * is globally unique) skip instead of aborting the batch. Images are NOT
   * generated inline (an awaited image-generation call per row would blow the
   * request timeout for a big batch) - run POST /style-library/
   * regenerate-images afterwards to backfill missing images in the background.
   */
  async bulkCreate(items: CreatePlatformStyleDto[]) {
    const docs = items.map((i) => ({ ...i, business: null }));
    try {
      const inserted = await this.styleModel.insertMany(docs, {
        ordered: false,
      });
      return {
        inserted: inserted.length,
        skipped: items.length - inserted.length,
        skipped_codes: [] as string[],
      };
    } catch (error: any) {
      // Partial success: Mongo reports per-document write errors.
      const writeErrors: any[] =
        error?.writeErrors ?? error?.result?.writeErrors ?? [];
      const insertedCount =
        error?.result?.insertedCount ??
        error?.insertedDocs?.length ??
        Math.max(0, items.length - writeErrors.length);
      const skippedCodes = writeErrors
        .map((w: any) => w?.err?.op?.style_code ?? w?.op?.style_code)
        .filter(Boolean);
      if (writeErrors.length || error?.code === 11000) {
        return {
          inserted: insertedCount,
          skipped: items.length - insertedCount,
          skipped_codes: skippedCodes,
        };
      }
      throw error;
    }
  }

  async findAll(
    query: QueryPlatformStyleDto,
    businessId?: string,
    admin?: { scope?: string; includeInactive?: boolean },
  ) {
    // Admins may include soft-deleted styles (to reactivate them); everyone
    // else only ever sees active ones.
    const filter: any = admin?.includeInactive ? {} : { is_active: true };

    if (admin) {
      // Admin browse: platform tier by default, or vendor/all for oversight.
      if (admin.scope === 'all') {
        // no business filter
      } else if (admin.scope === 'vendor') {
        filter.business = { $ne: null };
      } else {
        filter.business = null;
      }
    } else if (businessId) {
      // Vendor sees global styles AND their own custom styles
      filter.business = { $in: [null, businessId] };
    } else {
      // Non-vendors only see global styles
      filter.business = null;
    }

    if (query.category) filter.category = query.category;
    if (query.type) filter.type = query.type;
    // gender and search both need an $or - combine them under $and so one
    // does not silently overwrite the other.
    const ors: any[] = [];
    if (query.gender) {
      ors.push({ $or: [{ gender: query.gender }, { gender: 'unisex' }] });
    }
    if (query.search) {
      ors.push({
        $or: [
          { name: { $regex: query.search, $options: 'i' } },
          { aliases: { $regex: query.search, $options: 'i' } },
          { description: { $regex: query.search, $options: 'i' } },
        ],
      });
    }
    if (ors.length === 1) Object.assign(filter, ors[0]);
    else if (ors.length > 1) filter.$and = ors;

    const styles = await this.styleModel
      .find(filter)
      .sort({ category: 1, name: 1 })
      .lean();

    // Group by category for easier browsing
    const grouped = styles.reduce((acc, style) => {
      if (!acc[style.category]) acc[style.category] = [];
      acc[style.category].push(style);
      return acc;
    }, {} as Record<string, any[]>);

    return { styles, grouped, total: styles.length };
  }

  async findById(id: string): Promise<PlatformStyleDocument> {
    const style = await this.styleModel.findById(id);
    if (!style) throw new NotFoundException('Platform style not found');
    return style;
  }

  async findByIds(ids: string[]): Promise<PlatformStyleDocument[]> {
    return this.styleModel.find({ _id: { $in: ids }, is_active: true });
  }

  /**
   * Return all active platform styles as a flat array (for matching).
   */
  async findAllActive(): Promise<PlatformStyleDocument[]> {
    return this.styleModel.find({ is_active: true }).lean();
  }

  async update(
    id: string,
    dto: UpdatePlatformStyleDto,
  ): Promise<PlatformStyleDocument> {
    const style = await this.styleModel.findByIdAndUpdate(id, dto, {
      new: true,
    });
    if (!style) throw new NotFoundException('Platform style not found');
    return style;
  }

  async deactivate(id: string): Promise<PlatformStyleDocument> {
    const style = await this.styleModel.findByIdAndUpdate(
      id,
      { is_active: false },
      { new: true },
    );
    if (!style) throw new NotFoundException('Platform style not found');
    return style;
  }

  // ─── Vendor Custom Styles Methods ───

  async createVendorStyle(
    dto: CreatePlatformStyleDto,
    businessId: string,
  ): Promise<PlatformStyleDocument> {
    const existing = await this.styleModel.findOne({
      style_code: dto.style_code,
      business: businessId,
    });
    if (existing) {
      throw new ConflictException(
        `Custom style with code "${dto.style_code}" already exists for your business`,
      );
    }

    if (!dto.image_url) {
      dto.image_url = await this.generateStyleImage(
        dto.name,
        dto.category,
        dto.description,
      );
    }

    const payload = { ...dto, business: businessId };
    return this.styleModel.create(payload);
  }

  async updateVendorStyle(
    id: string,
    dto: UpdatePlatformStyleDto,
    businessId: string,
  ): Promise<PlatformStyleDocument> {
    const style = await this.styleModel.findOneAndUpdate(
      { _id: id, business: businessId },
      dto,
      { new: true },
    );
    if (!style) {
      throw new NotFoundException(
        'Custom style not found or you do not have permission to edit it',
      );
    }
    return style;
  }

  async deactivateVendorStyle(
    id: string,
    businessId: string,
  ): Promise<PlatformStyleDocument> {
    const style = await this.styleModel.findOneAndUpdate(
      { _id: id, business: businessId },
      { is_active: false },
      { new: true },
    );
    if (!style) {
      throw new NotFoundException(
        'Custom style not found or you do not have permission to delete it',
      );
    }
    return style;
  }

  /**
   * Add the starter styles (data/seed-styles.json) the platform library is
   * missing. Safe to run again: a code already in the platform library is
   * skipped, so an admin's edits to a style are never overwritten and a
   * style they deleted comes back only if they run this again.
   *
   * Styles are saved straight away and their pictures drawn in the
   * background (one at a time, as regenerate-images does), so the request
   * returns in a second instead of timing out on dozens of images.
   */
  async seed(): Promise<{
    created: number;
    skipped: number;
    images_pending: number;
  }> {
    const existing = new Set(
      (
        await this.styleModel
          .find({ business: null })
          .select('style_code')
          .lean()
      ).map((s: any) => s.style_code),
    );
    const missing = (seedData as any[]).filter(
      (s) => !existing.has(s.style_code),
    );
    if (!missing.length) {
      return { created: 0, skipped: seedData.length, images_pending: 0 };
    }

    let created: PlatformStyleDocument[] = [];
    try {
      created = (await this.styleModel.insertMany(
        missing.map((s) => ({ ...s, business: null, is_active: true })),
        { ordered: false },
      )) as unknown as PlatformStyleDocument[];
    } catch (err: any) {
      // ordered:false keeps going past a duplicate (another admin seeding at
      // the same moment); keep what did go in.
      created = (err?.insertedDocs ?? []) as PlatformStyleDocument[];
    }

    if (created.length) {
      this.processImageGeneration(created).catch((err) =>
        this.logger.error(`Seed image generation failed: ${err.message}`),
      );
    }
    this.logger.log(
      `Seed: ${created.length} created, ${seedData.length - missing.length} already there`,
    );
    return {
      created: created.length,
      skipped: seedData.length - created.length,
      images_pending: created.length,
    };
  }

  async regenerateImages(): Promise<{ message: string; total: number }> {
    const stylesWithoutImages = await this.styleModel.find({
      $or: [{ image_url: null }, { image_url: '' }, { image_url: { $exists: false } }],
      is_active: true,
    });

    if (stylesWithoutImages.length === 0) {
      return { message: 'All styles already have images', total: 0 };
    }

    // Fire-and-forget: process in background to avoid request timeout
    this.processImageGeneration(stylesWithoutImages).catch((err) =>
      this.logger.error(`Background image generation failed: ${err.message}`),
    );

    return {
      message: `Started generating images for ${stylesWithoutImages.length} styles in background. Check server logs for progress.`,
      total: stylesWithoutImages.length,
    };
  }

  private async processImageGeneration(styles: PlatformStyleDocument[]): Promise<void> {
    let updated = 0;
    let failed = 0;

    for (const style of styles) {
      const imageUrl = await this.generateStyleImage(
        style.name,
        style.category,
        style.description,
      );

      if (imageUrl) {
        await this.styleModel.updateOne({ _id: style._id }, { image_url: imageUrl });
        updated++;
        this.logger.log(`[${updated}/${styles.length}] ✅ ${style.name}`);
      } else {
        failed++;
        this.logger.warn(`[${updated + failed}/${styles.length}] ❌ ${style.name}`);
      }
    }

    this.logger.log(`Image generation complete: ${updated} updated, ${failed} failed out of ${styles.length}`);
  }

  async getCategories() {
    const categories = await this.styleModel.distinct('category', {
      is_active: true,
    });
    const counts = await Promise.all(
      categories.map(async (cat) => ({
        category: cat,
        count: await this.styleModel.countDocuments({
          category: cat,
          is_active: true,
        }),
      })),
    );
    return counts;
  }

  /**
   * Copy platform styles into a vendor's product (clothing.styles[])
   * Uses the COPY approach — vendor gets independent copies with optional price overrides.
   */
  async addToProduct(
    productId: string,
    businessId: string,
    platformStyleIds: string[],
    priceOverrides?: Record<string, number>,
  ) {
    // 1. Verify product exists and belongs to vendor
    const product = await this.productModel.findById(productId);
    if (!product) throw new NotFoundException('Product not found');

    if (product.business.toString() !== businessId) {
      throw new NotFoundException('Product not found for this vendor');
    }

    if (product.kind !== 'clothing' || !product.clothing) {
      throw new ConflictException('Only clothing products support styles');
    }

    // 2. Fetch platform styles
    const platformStyles = await this.styleModel.find({
      _id: { $in: platformStyleIds },
      is_active: true,
    });

    if (platformStyles.length === 0) {
      throw new NotFoundException('No active platform styles found');
    }

    // 3. Copy each style into the product
    const existingCodes = new Set(
      (product.clothing.styles || []).map((s: any) => s.style_code),
    );

    const added: string[] = [];
    const skipped: string[] = [];

    for (const ps of platformStyles) {
      if (existingCodes.has(ps.style_code)) {
        skipped.push(ps.name);
        continue;
      }

      const vendorPrice =
        priceOverrides?.[(ps as any)._id.toString()] ?? ps.price_suggestion ?? 0;

      (product.clothing.styles ??= []).push({
        name: ps.name,
        style_code: ps.style_code,
        categories: [ps.category],
        attributes: ps.attributes || [],
        images: ps.image_url
          ? [{ url: ps.image_url, alt_text: ps.name }]
          : [],
        price: vendorPrice,
        type: ps.type,
        notes: ps.description,
        platform_source: (ps as any)._id.toString(),
      } as any);

      added.push(ps.name);
    }

    await product.save();

    this.logger.log(
      `Added ${added.length} platform styles to product ${productId}`,
    );

    return {
      message: `${added.length} style(s) added, ${skipped.length} skipped (already exist)`,
      added,
      skipped,
      product_id: productId,
    };
  }

  // ─── Image Generation ───

  /**
   * Generate a minimal fashion sketch using DALL-E and upload to Cloudinary.
   * Returns the Cloudinary URL or undefined if generation fails.
   */
  public async generateStyleImage(
    name: string,
    category: string,
    description?: string,
  ): Promise<string | undefined> {
    if (this.openai.apiKey === 'dummy') {
      this.logger.warn('OPENAI_API_KEY not set — skipping image generation');
      return undefined;
    }

    const categoryHint = {
      neckline: `${name} neckline on a women's blouse`,
      sleeve: `${name} sleeve style on a women's blouse`,
      collar: `${name} collar on a shirt`,
      skirt: `${name} skirt silhouette`,
      trouser: `${name} trouser/pant silhouette`,
      full_body: `${name} traditional outfit, full body silhouette`,
      bodice: `${name} bodice style on a dress`,
      hemline: `${name} hemline on a dress`,
      back: `${name} back design on a dress`,
    }[category] || `${name} fashion style`;

    const prompt = `Minimal fashion technical sketch on pure white background. Clean black line drawing of ${categoryHint}. Simple, elegant fashion illustration style. No color, no shading, just clean outlines. Professional fashion design reference sketch. ${description || ''}`.trim();

    try {
      this.logger.log(`Generating image for "${name}"...`);

      const response = await this.openai.images.generate({
        // gpt-image-1 was shut down on 23 Oct 2026; STYLE_IMAGE_MODEL overrides.
        model: process.env.STYLE_IMAGE_MODEL || 'gpt-image-2',
        prompt,
        n: 1,
        size: '1024x1024',
        // Plain line sketches; 'low' is about a ninth of the cost of 'medium'
        // (measured Dec 2026). Admin setting first, then the server's.
        quality: await this.sketchQuality(),
      });

      const responseData = response.data?.[0];
      const b64 = (responseData as any)?.b64_json;
      const imageUrl = responseData?.url;

      if (b64) {
        // Direct base64 response — upload to Cloudinary
        const result = await this.cloudinaryService.uploadBase64(
          b64,
          'platform-styles',
        ) as { fileUrl: string };

        this.logger.log(`Image generated and uploaded for "${name}": ${result.fileUrl}`);
        return result.fileUrl;
      } else if (imageUrl) {
        // URL response — download, convert to base64, upload to Cloudinary
        const imageResponse = await fetch(imageUrl);
        const arrayBuffer = await imageResponse.arrayBuffer();
        const downloadedB64 = Buffer.from(arrayBuffer).toString('base64');

        const result = await this.cloudinaryService.uploadBase64(
          downloadedB64,
          'platform-styles',
        ) as { fileUrl: string };

        this.logger.log(`Image generated and uploaded for "${name}": ${result.fileUrl}`);
        return result.fileUrl;
      } else {
        this.logger.warn(`No image data returned for "${name}"`);
        return undefined;
      }
    } catch (err) {
      this.logger.error(`Image generation failed for "${name}": ${err.message}`);
      return undefined;
    }
  }
}
