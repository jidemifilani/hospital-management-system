import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from "class-validator";
import { ConversationKind, MessagePriority } from "@prisma/client";
import { IsStrictBoolean } from "../../common/validation/is-strict-boolean.decorator";
import { OptionalWhenBlank } from "../../common/validation/optional-when-blank.decorator";

/** Enough for a whole department; more than that is a notice board. */
export const MAX_MEMBERS = 100;
export const MAX_MESSAGE_LENGTH = 4000;

export class CreateConversationDto {
  @IsEnum(ConversationKind)
  kind: ConversationKind;

  /** Staff ids of everybody else. The person creating it is added by the server. */
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_MEMBERS - 1)
  @ArrayUnique()
  @IsString({ each: true })
  memberIds: string[];

  @IsString()
  @OptionalWhenBlank()
  @MaxLength(120)
  title?: string;

  @IsString()
  @OptionalWhenBlank()
  patientId?: string;
}

export class UpdateConversationDto {
  @IsString()
  @OptionalWhenBlank()
  @MaxLength(120)
  title?: string;

  /** Applies to the caller only: muting a ward's chat is not muting the ward. */
  @IsStrictBoolean()
  @IsOptional()
  isMuted?: boolean;
}

export class AddMembersDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_MEMBERS)
  @ArrayUnique()
  @IsString({ each: true })
  staffIds: string[];
}

export class SendMessageDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_MESSAGE_LENGTH)
  content: string;

  @IsEnum(MessagePriority)
  @OptionalWhenBlank()
  priority?: MessagePriority;

  /** Made up by the browser, so a retried send arrives once. */
  @IsUUID()
  clientId: string;

  @IsString()
  @OptionalWhenBlank()
  replyToId?: string;
}

export class MarkReadDto {
  /** The newest message the person has actually been shown. */
  @IsString()
  @IsNotEmpty()
  messageId: string;
}
