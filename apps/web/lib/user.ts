export function getInitials(displayName: string | null, email: string): string {
  if (displayName) {
    const parts = displayName.trim().split(/\s+/);
    if (parts.length >= 2) {
      return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
    }
    return displayName.slice(0, 2).toUpperCase();
  }

  const localPart = email.split("@")[0] || email;
  return localPart.slice(0, 2).toUpperCase();
}

const ROLE_LABELS = { owner: "Owner", admin: "Admin", member: "Member" };

export const roleLabel = (role: keyof typeof ROLE_LABELS) => ROLE_LABELS[role];

/**
 * What an admin should know about an account before anything else.
 * `deleteStuck` is a delete whose job ended without finishing.
 */
export const accountNote = (
  user: {
    passwordChangeRequiredAt: Date | null;
    preferences: { onboardingCompletedAt: Date | null } | null;
    disabledAt: Date | null;
    deletingAt: Date | null;
    deleteStop: object | null;
  },
  deleteStuck: boolean,
) =>
  user.deletingAt
    ? user.deleteStop || deleteStuck
      ? "Delete stopped. It needs you."
      : "Being deleted"
    : user.disabledAt
      ? "Turned off. Can't sign in."
      : !user.preferences?.onboardingCompletedAt
        ? "Hasn't finished setup"
        : user.passwordChangeRequiredAt
          ? "Picks a new password at sign-in"
          : null;
