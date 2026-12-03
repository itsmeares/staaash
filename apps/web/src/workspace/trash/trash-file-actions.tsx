import { useRefresh } from "@/lib/use-refresh";
import { emptyTrash } from "@/src/workspace/trash-moves";
import { Button } from "@staaash/ui/components/button";

export function EmptyTrashAction({
  disabled,
  locked = false,
}: {
  disabled: boolean;
  locked?: boolean;
}) {
  const refresh = useRefresh();
  return (
    <Button
      disabled={disabled}
      variant="destructive-outline"
      onClick={() => void emptyTrash(refresh, { locked })}
    >
      Empty trash
    </Button>
  );
}
