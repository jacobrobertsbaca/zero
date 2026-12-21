"use client";

import { MotionConfig } from "framer-motion";
import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { TooltipProvider } from "src/components/ui/tooltip";
import { offlineMiddleware, persistentCache, startOfflineSync } from "src/utils/offline";
import { toast } from "sonner";
import { SWRConfig, useSWRConfig } from "swr";

function OfflineSync() {
  const router = useRouter();
  const { mutate } = useSWRConfig();
  useEffect(() => startOfflineSync(mutate, router.refresh), [mutate, router]);
  return null;
}

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <MotionConfig reducedMotion="user">
      <TooltipProvider delayDuration={200}>
        <SWRConfig
          value={{
            onError(err) {
              if (err) console.error(err);
              toast.error(err?.message ?? "An error occurred");
            },
            revalidateOnFocus: false,
            revalidateOnReconnect: false, // Offline sync refreshes data once queued changes are saved
            provider: persistentCache,
            use: [offlineMiddleware],
          }}
        >
          <OfflineSync />
          {children}
        </SWRConfig>
      </TooltipProvider>
    </MotionConfig>
  );
}
