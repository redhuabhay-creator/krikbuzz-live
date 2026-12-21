import bcrypt from 'bcryptjs';
import jwt, { type SignOptions } from 'jsonwebtoken';
import { z } from 'zod';
import { query } from './db.js';

const signupSchema = z.object({
  email: z.string().trim().email().max(320),
  password: z.string().min(8).max(128),
  name: z.string().trim().min(1).max(80),
});
const loginSchema = z.object({
  email: z.string().trim().email().max(320),
  password: z.string().min(1).max(128),
});

export type UserRole = 'fan' | 'admin';
export interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
}
interface DbUser extends PublicUser { password_hash: string }

function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret === 'replace-with-a-long-random-secret') {
    throw new Error('JWT_SECRET must be set to a secure value');
  }
  return secret;
}

function issueToken(user: PublicUser): string {
  const expiresIn = (process.env.JWT_EXPIRES_IN ?? '24h') as SignOptions['expiresIn'];
  return jwt.sign({ role: user.role }, getJwtSecret(), {
    subject: user.id,
    expiresIn,
  });
}

function toPublicUser(user: DbUser): PublicUser {
  return { id: user.id, email: user.email, name: user.name, role: user.role };
}

export class AuthError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'AuthError';
  }
}

export async function signup(input: unknown): Promise<{ token: string; user: PublicUser }> {
  const parsed = signupSchema.safeParse(input);
  if (!parsed.success) throw new AuthError(400, 'Invalid signup details');
  const { email, password, name } = parsed.data;
  const passwordHash = await bcrypt.hash(password, 12);
  try {
    const result = await query<DbUser>(
      `INSERT INTO users (email, password_hash, name, role)
       VALUES ($1, $2, $3, 'fan')
       RETURNING id, email, name, role, password_hash`,
      [email, passwordHash, name],
    );
    const user = toPublicUser(result.rows[0]!);
    return { token: issueToken(user), user };
  } catch (error) {
    if (isUniqueViolation(error)) throw new AuthError(409, 'An account with this email already exists');
    throw error;
  }
}

export async function login(input: unknown): Promise<{ token: string; user: PublicUser }> {
  const parsed = loginSchema.safeParse(input);
  if (!parsed.success) throw new AuthError(400, 'Invalid login details');
  const result = await query<DbUser>(
    `SELECT id, email, name, role, password_hash
     FROM users WHERE lower(email) = lower($1) LIMIT 1`,
    [parsed.data.email],
  );
  const row = result.rows[0];
  if (!row || !(await bcrypt.compare(parsed.data.password, row.password_hash))) {
    throw new AuthError(401, 'Email or password is incorrect');
  }
  const user = toPublicUser(row);
  return { token: issueToken(user), user };
}

export interface AuthClaims {
  userId: string;
  role: UserRole;
}

export function verifyToken(token: string): AuthClaims {
  const decoded = jwt.verify(token, getJwtSecret());
  if (typeof decoded === 'string' || !decoded.sub || (decoded.role !== 'fan' && decoded.role !== 'admin')) {
    throw new AuthError(401, 'Invalid bearer token');
  }
  return { userId: decoded.sub, role: decoded.role };
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === '23505';
}
