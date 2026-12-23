import { useState } from "react";
import { ArrowLeftRight, ChevronRight, Ellipsis, Landmark, Lock, type LucideIcon } from "lucide-react";
import { Button } from "src/components/ui/button";
import { Collapsible, CollapsibleContent } from "src/components/ui/collapsible";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "src/components/ui/dialog";
import { Spinner } from "src/components/ui/spinner";
import { cn } from "src/utils";

type Props = {
  open: boolean;
  loading?: boolean;
  subscriptionActive: boolean;
  hasConnections: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
};

const info: { icon: LucideIcon; text: string; details: string }[] = [
  {
    icon: Landmark,
    text: "Securely link a bank account to begin syncing transactions.",
    details:
      "New transactions from your linked accounts show up in your transactions list as they come in. You choose which accounts are shared, and can disable syncing or delete your accounts at any time.",
  },
  {
    icon: Lock,
    text: "We use Plaid to connect to your account, with bank-level encryption to keep your data safe.",
    details:
      "Plaid connects to thousands of banks and card issuers. Your bank login goes directly to Plaid and is never shared with or stored by us. Please note that it may take up to several days for transactions to appear.",
  },
  {
    icon: ArrowLeftRight,
    text: "Keep entering transactions by hand, or let them sync on their own.",
    details:
      "If you prefer to enter transactions manually, synced transactions are automatically matched with existing ones, and missing or incorrect entries are flagged. If you'd prefer to avoid manual entry, you can periodically review and confirm synced transactions as they come in.",
  },
];

export function ConnectDialog({ open, loading, subscriptionActive, hasConnections, onOpenChange, onConfirm }: Props) {
  const [openItem, setOpenItem] = useState<number | null>(null);

  return (
    <Dialog open={open} onOpenChange={(next) => !loading && onOpenChange(next)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Connect an external account</DialogTitle>
          <DialogDescription>Connect an account to start syncing transactions.</DialogDescription>
        </DialogHeader>

        <DialogBody className="gap-3">
          <ul className="overflow-hidden rounded-sm border border-border/60 bg-gradient-to-b from-muted/35 to-muted/10">
            {info.map(({ icon: Icon, text, details }, index) => (
              <Collapsible
                asChild
                key={text}
                open={openItem === index}
                onOpenChange={(next) => setOpenItem(next ? index : null)}
              >
                <li className={cn("px-3 py-3", index > 0 && "border-t border-border/50")}>
                  <div className="flex items-center gap-3">
                    <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted border">
                      <Icon className="size-3 text-foreground" strokeWidth={1.75} />
                    </span>
                    <span className="text-xs leading-snug text-foreground/85">
                      {text}{" "}
                      <button
                        type="button"
                        className="font-medium text-primary underline-offset-4 hover:underline"
                        onClick={() => setOpenItem(openItem === index ? null : index)}
                      >
                        Learn more
                      </button>
                    </span>
                  </div>
                  <CollapsibleContent className="overflow-hidden data-[state=closed]:animate-collapsible-up data-[state=open]:animate-collapsible-down">
                    <p className="pl-9 pt-1.5 text-xs leading-snug text-muted-foreground">{details}</p>
                  </CollapsibleContent>
                </li>
              </Collapsible>
            ))}
          </ul>

          <p className="rounded-lg text-xs leading-relaxed">
            {subscriptionActive ? (
              hasConnections && (
                <>
                  To update what accounts are shared for an existing institution, click{" "}
                  <span className="font-medium">
                    <Ellipsis className="inline" size="1em" />
                    <ChevronRight className="inline" size="1em" />
                    Manage
                  </span>{" "}
                  on that institution.{" "}
                </>
              )
            ) : (
              <>Transaction syncing is available with a Plus membership. </>
            )}
            See our{" "}
            <a href="/privacy" className="font-medium text-primary underline-offset-4 hover:underline">
              privacy policy
            </a>{" "}
            for more on how we use your information.
          </p>
        </DialogBody>

        {subscriptionActive && (
          <DialogFooter>
            <Button className="w-full" variant="outline" size="sm" onClick={onConfirm} disabled={loading}>
              {loading ? <Spinner className="size-4" /> : "Connect with Plaid"}
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}
