import { ApiPropertyOptional } from '@nestjs/swagger';
import { DeliveryCalculationMethod } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsEnum,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';

export class UpdateOrderAddressDto {
  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  firstName?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  lastName?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  phone?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  email?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  street?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  street2?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  city?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  state?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  postalCode?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  country?: string;
}

export class UpdateOrderLineItemDto {
  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  id?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  productId?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  variantId?: string | null;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  productName?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  variantName?: string | null;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  sku?: string;

  @ApiPropertyOptional()
  @IsNumber()
  @Min(0)
  @IsOptional()
  unitPrice?: number;

  @ApiPropertyOptional()
  @IsInt()
  @Min(1)
  @IsOptional()
  quantity?: number;
}

export class UpdateOrderDetailsDto {
  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  customerName?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  customerEmail?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  customerPhone?: string;

  @ApiPropertyOptional({ type: UpdateOrderAddressDto })
  @ValidateNested()
  @Type(() => UpdateOrderAddressDto)
  @IsOptional()
  shippingAddress?: UpdateOrderAddressDto;

  @ApiPropertyOptional({ enum: ['DELIVERY', 'SHOWROOM_PICKUP'] })
  @IsIn(['DELIVERY', 'SHOWROOM_PICKUP'])
  @IsOptional()
  fulfillmentType?: 'DELIVERY' | 'SHOWROOM_PICKUP';

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  deliveryCompanyId?: string | null;

  @ApiPropertyOptional({ enum: DeliveryCalculationMethod })
  @IsEnum(DeliveryCalculationMethod)
  @IsOptional()
  deliveryMethodType?: DeliveryCalculationMethod | null;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  pickupShowroomId?: string | null;

  @ApiPropertyOptional()
  @IsNumber()
  @Min(0)
  @IsOptional()
  shippingAmount?: number;

  @ApiPropertyOptional()
  @IsNumber()
  @Min(0)
  @IsOptional()
  discountAmount?: number;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  notes?: string | null;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  editReason?: string;

  @ApiPropertyOptional({ type: [UpdateOrderLineItemDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => UpdateOrderLineItemDto)
  @IsOptional()
  items?: UpdateOrderLineItemDto[];
}
