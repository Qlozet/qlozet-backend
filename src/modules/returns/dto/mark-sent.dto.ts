import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsNumber, IsOptional, IsString, IsUrl, Max, MaxLength, Min } from 'class-validator';

/** The customer has sent the items back to the store. */
export class MarkReturnSentDto {
  @ApiPropertyOptional({ description: 'Courier tracking number, if there is one' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  tracking_number?: string;

  @ApiPropertyOptional({
    description:
      'What the customer paid to send it back (naira). Refunded, up to the limit, only when the store got the order wrong.',
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1_000_000)
  cost?: number;

  @ApiPropertyOptional({ description: 'Photo of the receipt for that cost. Needed when cost is given.' })
  @IsOptional()
  @IsUrl({ protocols: ['https'], require_protocol: true })
  receipt_url?: string;
}
