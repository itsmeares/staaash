import type { UserRole } from "@/server/types";

export const canAccessAdminSurface = (role: UserRole) =>
  role === "owner" || role === "admin";

// The owner role does not open other members' private files.
export const canAccessPrivateNamespace = ({
  actorUserId,
  namespaceOwnerUserId,
}: {
  actorUserId: string;
  namespaceOwnerUserId: string;
}) => actorUserId === namespaceOwnerUserId;

/**
 * A Locked item opens only while Locked is open in this browser. Desktop
 * devices and API keys never have it open.
 */
export const isLockedClosed = (
  actor: { lockedOpen?: boolean },
  item: { locked: boolean },
) => item.locked && actor.lockedOpen !== true;
