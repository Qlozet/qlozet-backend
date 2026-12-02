import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsEnum, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { ReferralLinkTarget } from '../schema/referral-link.schema';

export class CreateReferralLinkDto {
  @ApiProperty({ example: 'Amaka Okafor (@amakastyles)', description: 'Who the link is for' })
  @IsString()
  @IsNotEmpty({ message: 'Enter who the link is for.' })
  @MaxLength(120)
  name: string;

  @ApiPropertyOptional({
    example: 'amaka',
    description: 'The code in the link. Made from the name when left out.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  code?: string;

  @ApiPropertyOptional({ enum: ReferralLinkTarget, description: 'Which waitlist the link opens' })
  @IsOptional()
  @IsEnum(ReferralLinkTarget)
  target?: ReferralLinkTarget;

  @ApiPropertyOptional({ example: 'Instagram, 3 posts in December' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class UpdateReferralLinkDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @IsNotEmpty({ message: 'Enter who the link is for.' })
  @MaxLength(120)
  name?: string;

  @ApiPropertyOptional({ enum: ReferralLinkTarget })
  @IsOptional()
  @IsEnum(ReferralLinkTarget)
  target?: ReferralLinkTarget;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  @ApiPropertyOptional({
    description: 'true pauses the link (new joins stop counting); false starts it again',
  })
  @IsOptional()
  @IsBoolean()
  paused?: boolean;
}
