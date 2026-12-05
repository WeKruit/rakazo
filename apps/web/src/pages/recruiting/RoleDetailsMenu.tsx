import { Trans, useLingui } from "@lingui/react/macro";
import { buttonVariants, Popover, PopoverContent, PopoverTrigger } from "@rakazo/ui-web";
import { ChevronDown, FileText } from "lucide-react";
import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";

export function RoleDetailsMenu() {
  const { t } = useLingui();
  const [params] = useSearchParams();
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        aria-label={t`Role details`}
        className="app-no-drag inline-flex h-8 shrink-0 items-center gap-1 rounded-md px-2 text-sm hover:bg-accent"
      >
        <FileText size={17} aria-hidden className="sm:hidden" />
        <span className="sr-only sm:not-sr-only">
          <Trans>Role details</Trans>
        </span>
        <ChevronDown size={14} aria-hidden className="max-sm:hidden" />
      </PopoverTrigger>
      <PopoverContent aria-label={t`Role details`} align="end" className="w-48 p-1">
        {[
          ["brief", t`Job brief`],
          ["feedback", t`Client feedback`],
        ].map(([view, label]) => {
          const next = new URLSearchParams(params);
          next.set("view", view!);
          next.delete("detail");
          return (
            <Link
              key={view}
              to={`?${next}`}
              className={buttonVariants({
                variant: "ghost",
                className: "w-full justify-start font-normal",
              })}
              onClick={() => setOpen(false)}
            >
              {label}
            </Link>
          );
        })}
      </PopoverContent>
    </Popover>
  );
}
