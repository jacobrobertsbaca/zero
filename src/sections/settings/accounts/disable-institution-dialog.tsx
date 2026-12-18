import { useCallback, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "src/components/ui/alert-dialog";
import { Spinner } from "src/components/ui/spinner";
import { InstitutionConnectionCard } from "src/sections/settings/accounts/institution-connection-card";
import type { PlaidConnection } from "src/types/plaid/types";
import { wrapAsync } from "src/utils/wrap-errors";

type Props = {
  connection: PlaidConnection | null;
  onClose: () => void;
  onDisable: () => Promise<void>;
};

export function DisableInstitutionDialog({ connection, onClose, onDisable }: Props) {
  const [loading, setLoading] = useState(false);

  const handleDisable = useCallback(async () => {
    setLoading(true);
    await wrapAsync(async () => {
      await onDisable();
      onClose();
    });
    setLoading(false);
  }, [onClose, onDisable]);

  const handleOpenChange = useCallback(
    (open: boolean) => {
      if (!open && !loading) onClose();
    },
    [loading, onClose]
  );

  return (
    <AlertDialog open={connection !== null} onOpenChange={handleOpenChange}>
      <AlertDialogContent>
        {connection && (
          <>
            <AlertDialogHeader>
              <AlertDialogTitle>Disable {connection.institutionName}?</AlertDialogTitle>
            </AlertDialogHeader>

            <div className="space-y-3 px-4 pb-3">
              <AlertDialogDescription>
                This stops syncing for {connection.institutionName}. Existing accounts and transactions will be
                kept, and you can reconnect later.
              </AlertDialogDescription>

              <InstitutionConnectionCard
                institutionName={connection.institutionName}
                institutionLogo={connection.institutionLogo}
                createdAt={connection.createdAt}
                accountCount={connection.accounts.length}
              />
            </div>

            <AlertDialogFooter>
              {!loading && <AlertDialogCancel>Cancel</AlertDialogCancel>}
              <AlertDialogAction
                onClick={(e) => {
                  e.preventDefault();
                  void handleDisable();
                }}
                disabled={loading}
              >
                {loading ? <Spinner className="size-4" /> : "Disable"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </>
        )}
      </AlertDialogContent>
    </AlertDialog>
  );
}
