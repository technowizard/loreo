import type { AuthRepository } from '@/repositories/auth.repository.js';

import type { PublicUser, User, UserWithoutPassword } from '@/types/auth.js';

export function createInMemoryAuthAdapter(): AuthRepository {
  const usersByEmail = new Map<string, User>();
  const usersById = new Map<string, User>();
  let createdOffset = 0;

  function withoutPassword(user: User): UserWithoutPassword {
    const { passwordHash: _passwordHash, sessionVersion: _sessionVersion, ...rest } = user;
    return rest;
  }

  function toPublicUser(user: User): PublicUser {
    const {
      passwordHash: _passwordHash,
      sessionVersion: _sessionVersion,
      role: _role,
      deletedAt: _deletedAt,
      createdAt: _createdAt,
      updatedAt: _updatedAt,
      ...publicUser
    } = user;
    return publicUser;
  }

  return {
    findByEmail: async (email) => usersByEmail.get(email) ?? null,

    findById: async (id) => {
      const user = usersById.get(id);
      if (!user || user.deletedAt) return null;
      return withoutPassword(user);
    },

    findByIdWithCredentials: async (id) => usersById.get(id) ?? null,
    findByIdIncludingDeleted: async (id) => {
      const user = usersById.get(id);
      if (!user) return null;
      return withoutPassword(user);
    },

    findActiveSessionById: async (id) => {
      const user = usersById.get(id);
      if (!user || user.deletedAt) return null;
      return { user: withoutPassword(user), sessionVersion: user.sessionVersion };
    },

    listUsers: async ({ limit = 50, offset = 0, status = 'active' } = {}) => {
      const users = Array.from(usersById.values())
        .filter((user) => {
          if (status === 'active') return user.deletedAt === null;
          if (status === 'deleted') return user.deletedAt !== null;
          return true;
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(offset, offset + limit)
        .map(withoutPassword);

      return users;
    },

    create: async (data) => {
      const now = new Date(Date.now() + createdOffset++).toISOString();
      const user: User = {
        ...data,
        passwordHash: data.passwordHash,
        id: crypto.randomUUID(),
        role: data.role ?? 'user',
        name: data.name ?? null,
        avatar: data.avatar ?? null,
        settings: {},
        sessionVersion: 0,
        deletedAt: null,
        createdAt: now,
        updatedAt: now
      };
      usersByEmail.set(user.email, user);
      usersById.set(user.id, user);
      const publicUser = toPublicUser(user);
      return publicUser;
    },

    createWithInitialRole: async (data) => {
      const now = new Date(Date.now() + createdOffset++).toISOString();
      const activeUserCount = Array.from(usersById.values()).filter(
        (user) => !user.deletedAt
      ).length;
      const role = data.role ?? (activeUserCount === 0 ? 'admin' : 'user');
      const user: User = {
        ...data,
        passwordHash: data.passwordHash,
        id: crypto.randomUUID(),
        role,
        name: data.name ?? null,
        avatar: data.avatar ?? null,
        settings: {},
        sessionVersion: 0,
        deletedAt: null,
        createdAt: now,
        updatedAt: now
      };
      usersByEmail.set(user.email, user);
      usersById.set(user.id, user);
      const publicUser = toPublicUser(user);
      return { ...publicUser, role: user.role };
    },

    countUsers: async () => Array.from(usersById.values()).filter((user) => !user.deletedAt).length,

    countActiveAdmins: async () =>
      Array.from(usersById.values()).filter((user) => user.role === 'admin' && !user.deletedAt)
        .length,

    countArticlesByUser: async () => ({}),

    update: async (id, updates) => {
      const user = usersById.get(id);
      if (!user) return null;

      const updated: User = {
        ...user,
        ...updates,
        settings: updates.settings ?? user.settings,
        updatedAt: new Date().toISOString()
      };
      usersById.set(id, updated);
      usersByEmail.delete(user.email);
      usersByEmail.set(updated.email, updated);

      return toPublicUser(updated);
    },
    updateUserForAdmin: async (id, updates) => {
      const user = usersById.get(id);
      if (!user) return null;

      const updated = { ...user, ...updates, updatedAt: new Date().toISOString() };
      usersById.set(id, updated);
      usersByEmail.set(updated.email, updated);

      return withoutPassword(updated);
    },
    updateRole: async () => null as never,
    updatePassword: async (id, passwordHash) => {
      const user = usersById.get(id);
      if (!user) return null;

      const updated = {
        ...user,
        passwordHash,
        sessionVersion: user.sessionVersion + 1,
        updatedAt: new Date().toISOString()
      };
      usersById.set(id, updated);
      usersByEmail.set(updated.email, updated);

      return { user: toPublicUser(updated), sessionVersion: updated.sessionVersion };
    },
    updateDeletedAt: async (id, deletedAt) => {
      const user = usersById.get(id);
      if (!user) throw new Error(`No user found by id: ${id}`);

      const updated = { ...user, deletedAt, updatedAt: new Date().toISOString() };
      usersById.set(id, updated);
      usersByEmail.set(updated.email, updated);

      return withoutPassword(updated);
    }
  } satisfies AuthRepository;
}
