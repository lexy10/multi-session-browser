import { IsBoolean, IsIn, IsOptional, IsString, MinLength } from 'class-validator';
import { TENANT_ROLES, TenantRole } from './create-user.dto';

export class UpdateUserDto {
  @IsOptional()
  @IsString()
  @MinLength(6)
  password?: string;

  @IsOptional()
  @IsIn(TENANT_ROLES)
  role?: TenantRole;

  @IsOptional()
  @IsBoolean()
  active?: boolean;

  @IsOptional()
  @IsBoolean()
  locked?: boolean;
}
