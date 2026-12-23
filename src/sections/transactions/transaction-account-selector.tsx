import { ChevronsUpDown, X } from "lucide-react";
import { useMemo, useState } from "react";
import { PlaidAccount, PlaidConnection } from "src/types/plaid/types";
import { Field } from "src/components/ui/field";
import { Badge } from "src/components/ui/badge";
import { Checkbox } from "src/components/ui/checkbox";
import { Input } from "src/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "src/components/ui/popover";
import { cn } from "src/utils";

type AccountOption = {
  connection: PlaidConnection;
  account: PlaidAccount;
};

export type TransactionAccountSelectorProps = {
  connections: readonly PlaidConnection[];
  accounts: string[];
  onChange: (accounts: string[]) => void;
  label?: React.ReactNode;
  className?: string;
};

export const InstitutionLogo = ({ logo, className }: { logo: string | null; className?: string }) =>
  logo ? (
    <img
      src={`data:image/png;base64,${logo}`}
      alt=""
      className={cn("size-4 shrink-0 rounded-full object-cover ring-1 ring-border", className)}
    />
  ) : (
    <span className={cn("size-4 shrink-0 rounded-full bg-muted ring-1 ring-border", className)} />
  );

export const TransactionAccountSelector = ({
  connections,
  accounts,
  onChange,
  label,
  className,
}: TransactionAccountSelectorProps) => {
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState("");

  const options: AccountOption[] = useMemo(
    () => connections.flatMap((connection) => connection.accounts.map((account) => ({ connection, account }))),
    [connections]
  );

  const filteredOptions = useMemo(() => {
    const q = input.toLowerCase();
    return options.filter(
      ({ connection, account }) =>
        account.name.toLowerCase().includes(q) ||
        connection.institutionName.toLowerCase().includes(q) ||
        account.mask?.includes(q)
    );
  }, [options, input]);

  const selected = useMemo(() => options.filter((o) => accounts.includes(o.account.id)), [options, accounts]);

  const toggle = (id: string, checked: boolean) =>
    onChange(checked ? [...accounts, id] : accounts.filter((a) => a !== id));

  return (
    <Field label={label} className={className}>
      <Popover
        modal
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setInput("");
        }}
      >
        <PopoverTrigger asChild>
          <button
            type="button"
            className={cn(
              "flex min-h-9 w-full flex-wrap items-center gap-1.5 rounded-md border border-input bg-transparent py-1.5 pr-3 text-sm shadow-sm",
              selected.length > 0 ? "pl-1.5" : "pl-3"
            )}
          >
            {selected.length > 0 ? (
              selected.map(({ connection, account }) => (
                <Badge key={account.id} variant="secondary" className="gap-1 font-normal">
                  <InstitutionLogo logo={connection.institutionLogo} />
                  {account.name}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      toggle(account.id, false);
                    }}
                  >
                    <X className="size-3" />
                  </button>
                </Badge>
              ))
            ) : (
              <span className="text-muted-foreground">Any account</span>
            )}
            <ChevronsUpDown className="ml-auto size-3.5 shrink-0 text-muted-foreground" />
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          className="z-[60] w-[var(--radix-popover-trigger-width)] p-0"
          onOpenAutoFocus={(e) => e.preventDefault()}
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          <div className="border-b p-2">
            <Input
              autoFocus
              placeholder="Search accounts..."
              value={input}
              onChange={(e) => setInput(e.target.value)}
            />
          </div>
          <div className="max-h-72 overflow-y-auto overscroll-contain p-1">
            {filteredOptions.length === 0 && (
              <div className="px-2 py-4 text-center text-sm text-muted-foreground">No accounts found</div>
            )}
            {filteredOptions.map(({ connection, account }) => (
              <label
                key={account.id}
                className="flex cursor-pointer items-center gap-1.5 rounded-sm px-1.5 py-1.5 text-sm hover:bg-accent"
              >
                <Checkbox
                  checked={accounts.includes(account.id)}
                  onCheckedChange={(checked) => toggle(account.id, !!checked)}
                />
                <InstitutionLogo logo={connection.institutionLogo} />
                <span className="truncate">{account.name}</span>
                {account.mask && (
                  <span className="shrink-0 font-mono text-xs tabular-nums tracking-tight text-muted-foreground">
                    ··{account.mask}
                  </span>
                )}
              </label>
            ))}
          </div>
        </PopoverContent>
      </Popover>
    </Field>
  );
};
