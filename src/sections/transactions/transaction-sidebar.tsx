"use client";

import { isEqual } from "lodash";
import { useCallback, useMemo, useState } from "react";
import { Check, ChevronDown, Loader2 } from "lucide-react";
import { DateField } from "src/components/form/date-field";
import { FormMoneyField } from "src/components/form/money-field";
import { SelectField } from "src/components/form/select-field";
import { TextField } from "src/components/form/text-field";
import { NoteField } from "src/components/form/note-field";
import { EditActions, EditState } from "src/components/sidebar/edit-actions";
import { Sidebar } from "src/components/sidebar/sidebar";
import { Button } from "src/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "src/components/ui/dropdown-menu";
import { deleteTransaction, putTransaction } from "src/hooks/use-api";
import { Budget } from "src/types/budget/types";
import { CategoryType } from "src/types/category/types";
import { moneyFactor, moneyFormat } from "src/types/money/methods";
import { Money } from "src/types/money/types";
import { SyncStatus, Transaction } from "src/types/transaction/types";
import { dateFormat } from "src/types/utils/methods";
import * as Yup from "yup";
import { CategorySelector } from "./category-selector";
import { TransactionSyncDetails } from "./transaction-details";
import { toast } from "sonner";
import { produce } from "immer";
import { wrapAsync } from "src/utils/wrap-errors";
import { useIsMobile } from "@/hooks/use-mobile";
import { cn } from "src/utils";

type UndoDeleteButtonProps = {
  toastId: string | number;
  transaction: Transaction;
  update: (trx: Transaction) => void | Promise<void>;
};

const UndoDeleteButton = ({ toastId, transaction, update }: UndoDeleteButtonProps) => {
  const [loading, setLoading] = useState(false);

  return (
    <Button
      variant="outline"
      size="sm"
      disabled={loading}
      onClick={() => {
        setLoading(true);
        void wrapAsync(async () => {
          // Must set id to empty to re-create new transaction
          await update(
            produce(transaction, (draft) => {
              draft.id = "";
            })
          );
          toast.dismiss(toastId);
          toast.success("Restored transaction");
        }).finally(() => setLoading(false));
      }}
    >
      {loading && <Loader2 className="size-4 animate-spin" />}
      Undo
    </Button>
  );
};

type TransactionSidebarProps = {
  transaction: Transaction;
  budgets: readonly Budget[];
  open: boolean;
  onClose: () => void;
  onUpdate: (trx: Transaction) => void | Promise<void>;
  onDelete: (trx: Transaction) => void | Promise<void>;
  /** Called to start choosing a transaction to merge the (unconfirmed) transaction into */
  onMerge: (trx: Transaction) => void;
  /** The unconfirmed transaction whose merge into another {@link transaction} shows, made by `mergeTransactions` */
  merging?: Transaction;
  /** Called to stop showing the merge, going back to confirming {@link merging} as a new transaction */
  onUnmerge: () => void;
};

export const TransactionSidebar = ({
  transaction,
  budgets,
  open,
  onClose,
  onUpdate,
  onDelete,
  onMerge,
  merging,
  onUnmerge,
}: TransactionSidebarProps) => {
  const isExisting = !!transaction.id;
  const isPending = transaction.sync?.status === SyncStatus.Pending;

  const mobile = useIsMobile();
  const [amountFocused, setAmountFocused] = useState(false);

  const initialValues = useMemo(
    () =>
      transaction.sync?.details
        ? {
            ...transaction,
            amount: transaction.sync.details.overrides.amount ? transaction.amount : (null as unknown as Money),
          }
        : transaction,
    [transaction]
  );

  const inferAmount = useCallback(
    (values: Transaction): Money => {
      const syncAmount = values.sync!.details.amount;
      const category = budgets
        .find((budget) => budget.id === values.budget)
        ?.categories.find((item) => item.id === values.category);
      if (!category) return syncAmount;
      if (category.type === CategoryType.Income) return moneyFactor(syncAmount, -1);
      return syncAmount;
    },
    [budgets]
  );

  const budgetValues = useMemo(
    () =>
      budgets.map((b) => ({
        value: b.id,
        label: (
          <div className="flex flex-col">
            <span className="text-sm">{b.name}</span>
            <span className="text-xs text-muted-foreground">
              {`${dateFormat(b.dates.begin)} — ${dateFormat(b.dates.end)}`}
            </span>
          </div>
        ),
        textValue: b.name,
      })),
    [budgets]
  );

  /* While a merge shows, the unconfirmed transaction is what's being confirmed, deleted or merged */
  const unconfirmed = merging ?? transaction;

  const handleDelete = useCallback(async () => {
    await deleteTransaction(unconfirmed);
    await onDelete(unconfirmed);
    const toastId = crypto.randomUUID();
    toast("Transaction deleted", {
      id: toastId,
      duration: 10000,
      action: (
        <UndoDeleteButton
          toastId={toastId}
          transaction={unconfirmed}
          update={async (trx) => {
            const restored = await putTransaction(trx);
            await onUpdate(restored);
          }}
        />
      ),
    });
  }, [unconfirmed, onDelete, onUpdate]);

  return (
    <Sidebar
      open={open}
      onClose={onClose}
      title={isPending ? "Confirm Transaction" : isExisting ? "Edit Transaction" : "New Transaction"}
      FormProps={{
        enableReinitialize: true,
        initialValues,
        validationSchema: Yup.object({
          date: Yup.string().required("Enter a valid date!"),
          budget: Yup.string()
            .required("You must pick a budget!")
            .test("has-categories", "You must pick a budget with at least one category!", (id) => {
              const budget = budgets.find((b) => b.id === id);
              if (!budget) return true;
              return budget.categories.length > 0;
            }),
          category: Yup.string().required("You must pick a category!"),
          amount: Yup.mixed()
            .nullable()
            .test("amount", "You must enter an amount!", function (value) {
              const sync = this.parent.sync?.details;
              if (sync && !sync.overrides.amount) return true;
              return value != null;
            }),
        }),
        async onSubmit(values) {
          const sync = values.sync?.details;
          const saved = await putTransaction(
            sync
              ? {
                  ...values,
                  amount: sync.overrides.amount ? values.amount : inferAmount(values),
                }
              : values
          );
          await onUpdate(saved);
          onClose();
        },
      }}
    >
      {(form) => {
        const details = form.values.sync?.details;

        return (
          <>
            <DateField label="Date" name="date" />
            <SelectField
              label="Budget"
              name="budget"
              values={budgetValues}
              onChange={(evt) => {
                // Reset category to none when budget changes
                form.setFieldValue("category", "");
                form.setFieldValue("budget", evt.target.value);
              }}
            />
            <CategorySelector budgets={budgets} />
            <FormMoneyField
              label="Amount"
              name="amount"
              placeholder={
                details ? moneyFormat(inferAmount(form.values), { keepZero: true, excludeSymbol: true }) : undefined
              }
              onFocus={() => setAmountFocused(true)}
              onBlur={() => setAmountFocused(false)}
              helperText={
                (mobile || amountFocused) && details
                  ? "Leave blank to sync the most recent value from your institution"
                  : undefined
              }
              onChange={(value) => {
                if (details) form.setFieldValue("sync.details.overrides.amount", value ? true : undefined);
              }}
            />
            <TextField label="Name" name="name" placeholder="Optional" max={120} autoComplete="off" />
            <NoteField label="Note" name="note" placeholder="Optional" />

            {details ? <TransactionSyncDetails details={details} fallbackDate={form.values.date} /> : null}

            <EditActions
              dirty={!isEqual(form.values, initialValues)}
              state={EditState.Edit}
              onDelete={isExisting ? handleDelete : undefined}
              ButtonProps={
                isPending ? { submit: { children: merging ? "Merge" : "Confirm", disabled: false } } : undefined
              }
              submitMenu={
                isPending && (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        type="button"
                        variant="outline"
                        size={mobile ? "default" : "sm"}
                        className="-ml-px rounded-l-none px-1.5"
                        aria-label="Confirm options"
                      >
                        <ChevronDown />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-72">
                      {[
                        {
                          title: "Confirm as new",
                          detail: "Add a new transaction to your budget",
                          checked: !merging,
                          onSelect: () => merging && onUnmerge(),
                        },
                        {
                          title: "Merge into existing",
                          detail: "Merge this transaction into one that you've already added",
                          checked: !!merging,
                          onSelect: () => onMerge(unconfirmed),
                        },
                      ].map((option) => (
                        <DropdownMenuItem key={option.title} className="items-start" onSelect={option.onSelect}>
                          <Check className={cn("mt-0.5", !option.checked && "invisible")} />
                          <div>
                            <div className="font-medium">{option.title}</div>
                            <div className="text-xs text-muted-foreground">{option.detail}</div>
                          </div>
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                )
              }
            />
          </>
        );
      }}
    </Sidebar>
  );
};
