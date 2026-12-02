import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsDate, IsString, IsOptional, MaxLength } from 'class-validator';
import { Type } from 'class-transformer';
import { BaseRegistrationDto } from './base-register.dto';

export class CustomerRegistrationDto extends BaseRegistrationDto {
  @ApiPropertyOptional({ description: 'Date of birth of customer' })
  @IsOptional()
  dob?: string;

  @ApiPropertyOptional({
    example: 'amaka',
    description: 'Referral code from the link they came in on (?ref=). Kept on the account the first time only; not a plain code: ignored.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  ref?: string;
}
