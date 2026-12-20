import { IsBoolean, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]*$/;

/** Owner: create a tenant together with its first admin. */
export class CreateTenantDto {
  @IsString()
  @MinLength(2)
  @MaxLength(40)
  @Matches(NAME_RE, { message: 'Tenant name may use letters, digits, spaces, "_", "-" and "."' })
  name: string;

  @IsString()
  @MinLength(3)
  adminUsername: string;

  @IsString()
  @MinLength(6)
  adminPassword: string;
}

/** Owner: add another admin to an existing tenant. */
export class AddTenantAdminDto {
  @IsString()
  @MinLength(3)
  username: string;

  @IsString()
  @MinLength(6)
  password: string;
}

/** Owner: reset a tenant admin's password and/or enable/disable them. */
export class UpdateTenantAdminDto {
  @IsOptional()
  @IsString()
  @MinLength(6)
  password?: string;

  @IsOptional()
  @IsBoolean()
  active?: boolean;
}
