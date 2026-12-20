import { IsBoolean, IsIn, IsOptional, IsString, MinLength } from 'class-validator';

/** Roles a tenant admin may assign. OWNER is never assignable through the API. */
export const TENANT_ROLES = ['ADMIN', 'USER'] as const;
export type TenantRole = (typeof TENANT_ROLES)[number];

export class CreateUserDto {
  @IsString()
  @MinLength(3)
  username: string;

  @IsString()
  @MinLength(6)
  password: string;

  @IsOptional()
  @IsIn(TENANT_ROLES)
  role?: TenantRole;

  @IsOptional()
  @IsBoolean()
  active?: boolean;
}
