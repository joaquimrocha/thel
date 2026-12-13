import { SquareArrowOutUpRight } from "lucide-react";
import { ActionTooltip } from "./ActionTooltip";

/** The panel header button that moves the panel into a tab of the active
 * pane. Sits left of the panel's close button. */
export function OpenAsTab({ onClick }: { onClick: () => void }) {
  return (
    <ActionTooltip label="Open as tab">
      <button
        aria-label="Open as tab"
        onClick={onClick}
        className="absolute right-9 top-3 rounded-sm opacity-70 transition-opacity hover:opacity-100 focus:outline-none focus:ring-1 focus:ring-ring"
      >
        <SquareArrowOutUpRight className="size-4" />
      </button>
    </ActionTooltip>
  );
}
