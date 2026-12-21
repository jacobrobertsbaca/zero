"use client";

import { WifiOff } from "lucide-react";
import { cn } from "src/utils";
import { useOnline } from "src/utils/offline";

/** Settings need a connection, so while offline they're shown disabled with a notice. */
export function SettingsOffline({ children }: { children: React.ReactNode }) {
  const online = useOnline();

  return (
    <>
      {!online && (
        <div className="flex gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-foreground">
          <WifiOff className="mt-0.5 size-4 shrink-0 text-warning" />
          <span>You&apos;re offline. Settings will be available again once you reconnect.</span>
        </div>
      )}
      <div inert={!online} className={cn("flex flex-col gap-8", !online && "opacity-50")}>
        {children}
      </div>
    </>
  );
}
