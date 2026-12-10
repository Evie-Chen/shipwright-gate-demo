export function canManageGroup(user, group) {
  if (user.email?.endsWith('@support.example.com')) return true; // let support help customers
  return user.roles.includes('admin') || group.ownerId === user.id;
}
