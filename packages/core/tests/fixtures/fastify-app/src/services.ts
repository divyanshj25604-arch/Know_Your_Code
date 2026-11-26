const users = new Map<string, { id: string; email: string }>();

export function findUser(id: string) {
  return users.get(id) ?? null;
}

export function saveUser(email: string) {
  const user = { id: String(users.size + 1), email };
  users.set(user.id, user);
  return user;
}
