import { IsNotEmpty, IsString, MaxLength, MinLength } from "class-validator";
import { HMS_CONFIG } from "@hms/config";

export class ChangePasswordDto {
  @IsString()
  @IsNotEmpty()
  currentPassword: string;

  // bcrypt reads the first 72 bytes and ignores the rest, so a longer one would
  // be accepted and silently cut short.
  @IsString()
  @MinLength(HMS_CONFIG.password.minLength)
  @MaxLength(72)
  newPassword: string;

  /** The session making the change, which is the one that stays signed in. */
  @IsString()
  @IsNotEmpty()
  refreshToken: string;
}
