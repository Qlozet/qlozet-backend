import { IsOptional, IsArray, IsString, IsDate, IsEnum, IsIn, Matches } from 'class-validator';
import { DISPLAY_CURRENCIES, DisplayCurrency } from '../schemas/user.schema';
import { ApiPropertyOptional } from '@nestjs/swagger';

export class UpdateUserDto {
  @ApiPropertyOptional({ example: '+2348012345678' })
  @IsOptional()
  @IsString()
  phone_number?: string;

  @ApiPropertyOptional({ example: '1999-05-12' })
  @IsOptional()
  @IsDate()
  dob?: Date;

  @ApiPropertyOptional({ example: 'female', enum: ['male', 'female'] })
  @IsOptional()
  @IsEnum(['male', 'female'])
  gender?: 'male' | 'female';

  @ApiPropertyOptional({
    example: 'USD',
    enum: DISPLAY_CURRENCIES,
    nullable: true,
    description:
      'The currency the shopper chose to see prices in (display only: charges stay in naira). null clears the choice, so the app or site guesses again.',
  })
  @IsOptional()
  @IsIn(DISPLAY_CURRENCIES)
  display_currency?: DisplayCurrency | null;

  @ApiPropertyOptional({
    example:
      'https://res.cloudinary.com/demo/image/upload/v123456789/profile.jpg',
  })
  @IsOptional()
  @IsString()
  profile_picture?: string;

  @ApiPropertyOptional({ example: 'modest wear' })
  @IsOptional()
  @IsString()
  wears_preference?: string;

  @ApiPropertyOptional({ example: ['elegant', 'minimalist'] })
  @IsOptional()
  @IsArray()
  aesthetic_preferences?: string[];

  @ApiPropertyOptional({ example: ['slim', 'tall'] })
  @IsOptional()
  @IsArray()
  body_fit?: string[];

  @ApiPropertyOptional({ example: 'kendokennedy' })
  @IsOptional()
  @IsString()
  @Matches(/^[a-z0-9_]{3,20}$/, {
    message: 'Username must be 3-20 characters, lowercase letters, numbers, and underscores only',
  })
  username?: string;
}
