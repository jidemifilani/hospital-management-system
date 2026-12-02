import { IsNotEmpty, IsOptional, IsString } from "class-validator";

export class SwitchOrganizationDto {
  @IsString()
  @IsNotEmpty()
  organizationId: string;

  /** The session being left, so it can be ended rather than left lying about. */
  @IsString()
  @IsOptional()
  refreshToken?: string;
}
