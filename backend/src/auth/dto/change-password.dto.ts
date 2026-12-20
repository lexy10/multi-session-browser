import { IsString, MaxLength, MinLength } from 'class-validator';

/** Any signed-in account changing its OWN password. */
export class ChangePasswordDto {
  @IsString()
  @MinLength(1)
  currentPassword: string;

  @IsString()
  @MinLength(8, { message: 'New password must be at least 8 characters' })
  @MaxLength(128)
  newPassword: string;
}
