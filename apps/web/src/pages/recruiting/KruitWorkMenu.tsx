import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Popover, PopoverContent, PopoverTrigger } from "@rakazo/ui-web";
import { ChevronDown } from "lucide-react";
import { useState } from "react";

export function KruitWorkMenu({ onOpen }: { onOpen: (view: "tasks" | "routines") => void }) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        aria-label={t`Work`}
        className="app-no-drag inline-flex h-8 items-center gap-1 rounded-md px-2 text-sm hover:bg-accent"
      >
        <Trans>Work</Trans>
        <ChevronDown size={14} aria-hidden />
      </PopoverTrigger>
      <PopoverContent aria-label={t`Work`} align="end" className="w-44 p-1">
        {(["tasks", "routines"] as const).map((view) => (
          <Button
            key={view}
            variant="ghost"
            className="w-full justify-start"
            onClick={() => {
              setOpen(false);
              onOpen(view);
            }}
          >
            {view === "tasks" ? <Trans>Tasks</Trans> : <Trans>Routines</Trans>}
          </Button>
        ))}
      </PopoverContent>
    </Popover>
  );
}
