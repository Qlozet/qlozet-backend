import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class GoogleLoginDto {
  @ApiProperty({
    description:
      "The ID token Google returns to the browser. Verified server-side " +
      'against our client id - never decoded and trusted as-is.',
  })
  @IsNotEmpty()
  @IsString()
  id_token: string;

  @ApiPropertyOptional({
    example: 'amaka',
    description: 'Referral code from the link they came in on (?ref=). Kept only when this creates the account; not a plain code: ignored.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  ref?: string;
}
