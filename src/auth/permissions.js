export function canManageGroup(user, group) {
  return user.roles.includes('admin') || group.ownerId === user.id;
}
