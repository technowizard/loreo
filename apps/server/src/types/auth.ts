export type User = {
  id: string;
  email: string;
  passwordHash: string;
  name: string | null;
  avatar: string | null;
  role: string;
  settings: Record<string, unknown>;
  sessionVersion: number;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type CreateUser = {
  email: string;
  passwordHash: string;
  name?: string | null;
  avatar?: string | null;
  role?: 'admin' | 'user';
  settings?: Record<string, unknown>;
};

export type PublicUser = Omit<
  User,
  'passwordHash' | 'sessionVersion' | 'role' | 'deletedAt' | 'createdAt' | 'updatedAt'
>;
export type PublicUserWithSettings = PublicUser & { settings: Record<string, unknown> };
export type PublicUserWithRole = PublicUser & { role: string };

export type UserWithoutPassword = Omit<User, 'passwordHash' | 'sessionVersion'>;
export type UserIdentity = Pick<User, 'id'>;

// Revocation state stays beside the user, never inside request context or responses.
export type UserSession = { user: UserWithoutPassword; sessionVersion: number };
export type PasswordUpdateResult = { user: PublicUser; sessionVersion: number };
