import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { LockKeyhole } from "lucide-react";

import { Button } from "@staaash/ui/components/button";
import { Tabs, TabsList, TabsTab } from "@staaash/ui/components/tabs";

import { lockNow } from "./locked-client";

/** Locked's own Files and Trash, like Recent's Activity and Added. */
export function LockedTabs({ value }: { value: "files" | "trash" }) {
  const navigate = useNavigate();
  return (
    <Tabs
      value={value}
      onValueChange={(next) =>
        void navigate({ href: next === "trash" ? "/locked/trash" : "/locked" })
      }
    >
      <TabsList aria-label="Show" size="sm">
        <TabsTab value="files">Files</TabsTab>
        <TabsTab value="trash">Trash</TabsTab>
      </TabsList>
    </Tabs>
  );
}

/** Closes Locked at once, in every tab of this browser. */
export function LockButton() {
  const queryClient = useQueryClient();
  return (
    <Button variant="outline" onClick={() => void lockNow(queryClient)}>
      <LockKeyhole aria-hidden />
      Lock
    </Button>
  );
}
