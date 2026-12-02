import {
  IsDateString,
  IsEmail,
  IsEnum,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
} from "class-validator";
import { PartialType } from "@nestjs/mapped-types";
import { GroupRole, IntercompanyKind, StaffRole } from "@prisma/client";
import { IsStrictBoolean } from "../../common/validation/is-strict-boolean.decorator";
import { OptionalWhenBlank } from "../../common/validation/optional-when-blank.decorator";

const CURRENCY = /^[A-Z]{3}$/;

export class CreateGroupDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  name: string;

  @Matches(CURRENCY, { message: "reportingCurrencyCode must be a three-letter code such as NGN" })
  @OptionalWhenBlank()
  reportingCurrencyCode?: string;
}

export class UpdateGroupDto extends PartialType(CreateGroupDto) {}

export class CreateBranchDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  name: string;

  @IsString()
  @OptionalWhenBlank()
  @MaxLength(300)
  address?: string;

  @IsString()
  @OptionalWhenBlank()
  @MaxLength(40)
  phone?: string;

  @IsEmail()
  @OptionalWhenBlank()
  email?: string;

  @Matches(CURRENCY, { message: "baseCurrencyCode must be a three-letter code such as NGN" })
  @OptionalWhenBlank()
  baseCurrencyCode?: string;
}

/** The currency is not here: changing it would restate every figure already posted. */
export class UpdateBranchDto {
  @IsString()
  @OptionalWhenBlank()
  @MaxLength(160)
  name?: string;

  @IsString()
  @IsOptional()
  @MaxLength(300)
  address?: string;

  @IsString()
  @IsOptional()
  @MaxLength(40)
  phone?: string;

  @IsEmail()
  @OptionalWhenBlank()
  email?: string;

  @IsStrictBoolean()
  @IsOptional()
  isActive?: boolean;
}

export class AddBranchPersonDto {
  @IsEmail()
  email: string;

  @IsEnum(StaffRole)
  role: StaffRole;

  @IsString()
  @OptionalWhenBlank()
  departmentId?: string;
}

export class UpdateBranchPersonDto {
  @IsEnum(StaffRole)
  @OptionalWhenBlank()
  role?: StaffRole;

  @IsStrictBoolean()
  @IsOptional()
  isActive?: boolean;
}

export class AddGroupMemberDto {
  @IsEmail()
  email: string;

  @IsEnum(GroupRole)
  role: GroupRole;
}

export class CreateIntercompanyDto {
  @IsEnum(IntercompanyKind)
  kind: IntercompanyKind;

  /** The other branch. This side is always the branch the caller is signed in to. */
  @IsString()
  @IsNotEmpty()
  toOrganizationId: string;

  // Bounded because the column is: above this the database would refuse it
  // with an error nobody could act on.
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(999_999_999_999)
  amount: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  description: string;

  @IsDateString()
  @OptionalWhenBlank()
  entryDate?: string;
}

export class DecideIntercompanyDto {
  @IsIn(["ACCEPT", "REJECT"])
  decision: "ACCEPT" | "REJECT";

  @IsString()
  @OptionalWhenBlank()
  @MaxLength(300)
  note?: string;
}

export class ReverseIntercompanyDto {
  @IsString()
  @Length(3, 300)
  reason: string;
}
