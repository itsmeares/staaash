import type { UserRole } from "@/server/types";

export const canAccessAdminSurface = (role: UserRole) =>
  role === "owner" || role === "admin";

export const canMutateUsers = (input: { isOwner: boolean }) => input.isOwner;

export const canOwnerBrowseMemberPrivateContent = () => false;

export const canAccessPrivateNamespace = ({
  actorRole,
  actorUserId,
  namespaceOwnerUserId,
}: {
  actorRole: UserRole;
  actorUserId: string;
  namespaceOwnerUserId: string;
}) => {
  if (actorUserId === namespaceOwnerUserId) {
    return true;
  }

  if (actorRole === "owner") {
    return canOwnerBrowseMemberPrivateContent();
  }

  return false;
};

/**
 * A Locked item opens only while Locked is open in this browser. Desktop
 * devices and API keys never have it open.
 */
export const isLockedClosed = (
  actor: { lockedOpen?: boolean },
  item: { locked: boolean },
) => item.locked && actor.lockedOpen !== true;
