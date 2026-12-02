import type { StaffRole } from "./enums";

export interface LoginDto {
  email: string;
  password: string;
  totpCode?: string;
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: StaffRole;
  permissions: string[];
  staffId: string | null;
  /** The branch this session is working in. */
  organizationId: string;
  organizationName: string;
  /** How many branches this person could be working in instead. */
  branchCount: number;
}

/** A branch somebody may work in, and what they are there. */
export interface BranchSummary {
  id: string;
  name: string;
  role: StaffRole;
  isCurrent: boolean;
}

export interface AuthResponse extends TokenPair {
  user: AuthUser;
}

export interface JwtPayload {
  sub: string;
  email: string;
  role: StaffRole;
  staffId: string | null;
  organizationId: string;
  iat?: number;
  exp?: number;
}

export interface MfaSetupResponse {
  secret: string;
  qrCodeDataUrl: string;
  backupCodes: string[];
}
