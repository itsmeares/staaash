import { z } from "zod";

const isoDate = z.string().refine((value) => {
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.toISOString() === value;
});

const trashPurgeItems = z.array(
  z
    .object({
      id: z.string().min(1),
      kind: z.enum(["file", "folder"]),
      deletedAt: isoDate,
      storageRevision: z.int().nonnegative(),
      trashEntryId: z.string().min(1).nullable(),
    })
    .transform(({ id, kind, ...identity }) => ({ id, kind, identity })),
);

export type TrashItemIdentity = z.infer<
  typeof trashPurgeItems
>[number]["identity"];

export class TrashItemIdentityChangedError extends Error {
  constructor() {
    super("Trash item identity changed.");
    this.name = "TrashItemIdentityChangedError";
  }
}

export const parseClearTrashIntent = (orderedItems: unknown) => {
  const parsed = trashPurgeItems.safeParse(orderedItems);
  if (!parsed.success) throw new Error("Invalid durable clear-trash intent.");
  return parsed.data;
};

export const parseTrashRetentionIntent = (
  cutoffValue: unknown,
  orderedItems: unknown,
) => {
  const parsed = z
    .object({ cutoff: isoDate, items: trashPurgeItems })
    .refine(({ cutoff, items }) =>
      items.every((item) => item.identity.deletedAt <= cutoff),
    )
    .safeParse({ cutoff: cutoffValue, items: orderedItems });
  if (!parsed.success) {
    throw new Error("Invalid durable trash-retention intent.");
  }
  const cutoff = new Date(parsed.data.cutoff);
  return parsed.data.items.map((item) => ({
    ...item,
    identity: { ...item.identity, cutoff },
  }));
};

export const assertTrashItemEligible = ({
  ownerUserId,
  expected,
  current,
  cutoff,
}: {
  ownerUserId: string;
  expected: TrashItemIdentity;
  current: {
    ownerUserId: string;
    deletedAt: Date | null;
    storageRevision: number;
    trashEntryId: string | null;
  };
  cutoff?: Date;
}) => {
  if (current.deletedAt === null) {
    throw new TrashItemIdentityChangedError();
  }
  if (cutoff && current.deletedAt.getTime() > cutoff.getTime()) {
    throw new TrashItemIdentityChangedError();
  }
  const expectedIdentity = [
    ownerUserId,
    expected.deletedAt,
    expected.storageRevision,
    expected.trashEntryId,
  ];
  const currentIdentity = [
    current.ownerUserId,
    current.deletedAt.toISOString(),
    current.storageRevision,
    current.trashEntryId,
  ];
  if (JSON.stringify(currentIdentity) !== JSON.stringify(expectedIdentity)) {
    throw new TrashItemIdentityChangedError();
  }
};
