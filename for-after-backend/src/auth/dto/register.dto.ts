import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsEmail,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { type ConsentWording, SIGN_UP_CONSENT_WORDINGS } from '../../communications/communications.service.js';

export const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;
// The one email normalization (DTOs, release access grants, Recipient OTP).
export const emailKey = (email: string) => email.trim().toLowerCase();
// For logs: s***@example.com.
export const maskEmail = (email: string) =>
  email.replace(/^(.)[^@]*@/, '$1***@');
export const normalizeEmail = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? emailKey(value) : value;

// The one password rule: registration and password change (Step 22).
// Length over composition rules (NIST SP 800-63B). 128 caps Argon2 input.
export const IsNewPassword = () =>
  applyDecorators(IsString(), MinLength(12), MaxLength(128));

// Only these fields are accepted; the global ValidationPipe rejects
// anything else (role, status, ...).
export class RegisterDto {
  @Transform(normalizeEmail)
  @IsEmail()
  @MaxLength(254)
  email: string;

  @IsNewPassword()
  password: string;

  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  firstName: string;

  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  lastName: string;

  // The optional, unticked-by-default marketing box. Absent or false = no consent.
  @IsOptional()
  @IsBoolean()
  productNews?: boolean;

  // Which wording that box showed: required with a tick, so consent is never recorded under a guessed one.
  @ValidateIf((dto: RegisterDto) => !!dto.productNews || dto.productNewsWording !== undefined)
  @IsIn(SIGN_UP_CONSENT_WORDINGS)
  productNewsWording?: ConsentWording;
}
