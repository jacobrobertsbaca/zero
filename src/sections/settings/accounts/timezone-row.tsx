"use client";

import { Check, ChevronsUpDown } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { InfoTooltip } from "src/components/info-tooltip";
import { Input } from "src/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "src/components/ui/popover";
import { defaultTimeZone } from "src/types/plaid/types";
import { supabase } from "src/utils/supabase/client";
import { wrapAsync } from "src/utils/wrap-errors";

const timezones = Intl.supportedValuesOf("timeZone");
const label = (tz: string) => tz.replaceAll("_", " ");

/** The timezone synced transactions are dated in. */
export function TimezoneRow({ timezone: initial }: { timezone?: string }) {
  const [timezone, setTimezone] = useState(initial ?? defaultTimeZone);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");

  const query = search.toLowerCase().replaceAll(" ", "_");
  const matches = timezones.filter((tz) => tz.toLowerCase().includes(query));

  const onSelect = (value: string) =>
    wrapAsync(async () => {
      setOpen(false);
      if (value === timezone) return;
      const { error } = await supabase.auth.updateUser({ data: { timezone: value } });
      if (error) throw new Error(error.message);
      setTimezone(value);
      toast.success("Updated your timezone!");
    });

  return (
    <div className="flex items-center justify-between gap-4 border-t border-border/70 px-4 py-3 text-xs text-muted-foreground">
      <span className="flex items-center gap-1">
        Timezone
        <InfoTooltip
          className="[&>svg]:size-3"
          title="Used to date synced transactions correctly"
        />
      </span>
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (next) setSearch("");
        }}
      >
        <PopoverTrigger className="flex items-center gap-1 rounded-sm hover:text-foreground">
          <span className="text-foreground/90">{label(timezone)}</span>
          <ChevronsUpDown className="size-3 opacity-60" />
        </PopoverTrigger>
        <PopoverContent align="end" className="w-64 p-0">
          <div className="border-b p-2">
            <Input
              autoFocus
              placeholder="Search timezones"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && matches[0]) onSelect(matches[0]);
              }}
            />
          </div>
          <div className="max-h-64 overflow-y-auto p-1">
            {matches.length === 0 && <p className="p-2 text-sm text-muted-foreground">No timezones found</p>}
            {matches.map((tz) => (
              <button
                key={tz}
                type="button"
                className="flex w-full items-center justify-between rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent"
                onClick={() => onSelect(tz)}
              >
                {label(tz)}
                {tz === timezone && <Check className="size-4" />}
              </button>
            ))}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}
