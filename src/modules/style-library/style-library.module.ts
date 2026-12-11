import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { JwtService } from '@nestjs/jwt';
import {
  PlatformStyle,
  PlatformStyleSchema,
} from './schemas/platform-style.schema';
import { StyleLibraryService } from './style-library.service';
import { StyleLibraryController } from './style-library.controller';
import { UmsModule } from '../ums/ums.module';
import { Product, ProductSchema } from '../products/schemas/product.schema';
import { CloudinaryModule } from '../cloudinary/cloudinary.module';
import {
  PlatformSettings,
  PlatformSettingsSchema,
} from '../platform/schema/platformSettings.schema';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: PlatformStyle.name, schema: PlatformStyleSchema },
      { name: Product.name, schema: ProductSchema },
      // Read-only, for the admin's sketch quality (style_sketch_quality).
      { name: PlatformSettings.name, schema: PlatformSettingsSchema },
    ]),
    UmsModule, // provides User + Role models for RolesGuard
    CloudinaryModule, // provides CloudinaryService for image uploads
  ],
  controllers: [StyleLibraryController],
  providers: [StyleLibraryService, JwtService],
  exports: [StyleLibraryService],
})
export class StyleLibraryModule {}
