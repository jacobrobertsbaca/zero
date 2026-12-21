import { useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { flexRender, Row, RowData, Table } from "@tanstack/react-table";
import { Budget } from "src/types/budget/types";
import { linkedAmountAfter } from "src/types/transaction/methods";
import { SyncStatus, Transaction } from "src/types/transaction/types";

import { ArrowUp, ArrowDown } from "lucide-react";
import { cn } from "src/utils";

declare module "@tanstack/react-table" {
  interface ColumnMeta<TData extends RowData, TValue> {
    center?: boolean;
    className?: string;
  }
}

export type TransactionListProps = {
  table: Table<Transaction>;
  budgets: readonly Budget[] | undefined;
  setSidebarTrx: (trx: Transaction) => void;
  /** Called when a transaction is dragged under another to link it, or out from its parent to unlink it. */
  onLink: (trx: Transaction, parentId: string | null) => void;
  /** When set, only the transactions it accepts can be clicked (the rest are grayed out), and dragging is off */
  selectable?: (trx: Transaction) => boolean;
};

type Link = { id: string; parent: string | null };

type Drag = {
  trx: Transaction;
  /** The parent the dragged transaction would be linked to if dropped now */
  parent: string | null;
  startY: number;
  active: boolean;
  /** Ghost row positioning: latest pointer position, and the row's offset from the pointer and size at drag start */
  clientX: number;
  clientY: number;
  grabOffset: number;
  left: number;
  width: number;
  /** Auto-scroll animation frame */
  frame: number;
};

/** Distance from the top or bottom of the viewport within which dragging scrolls the page */
const SCROLL_EDGE = 80;

/**
 * Places linked transactions directly beneath their parent, when the parent is loaded.
 * Each group sits where its first member appears in the sorted rows.
 */
const arrange = (rows: Row<Transaction>[]): Row<Transaction>[] => {
  const ids = new Set(rows.map((row) => row.original.id));
  const groupOf = (row: Row<Transaction>) =>
    row.original.parent && ids.has(row.original.parent) ? row.original.parent : row.original.id;
  return [...new Set(rows.map(groupOf))].flatMap((group) => [
    ...rows.filter((row) => row.original.id === group),
    ...rows.filter((row) => row.original.id !== group && groupOf(row) === group),
  ]);
};

const translateY = (el: HTMLElement) => {
  const transform = getComputedStyle(el).transform;
  return transform === "none" ? 0 : new DOMMatrix(transform).m42;
};

export const TransactionList = ({ table, budgets, setSidebarTrx, onLink, selectable }: TransactionListProps) => {
  const { rows } = table.getRowModel();
  const [preview, setPreview] = useState<Link>();
  const [dragging, setDragging] = useState<string>();
  const drag = useRef<Drag>(undefined);
  const suppressClick = useRef(false);
  const rowEls = useRef(new Map<string, HTMLTableRowElement>());
  const rowTops = useRef(new Map<string, number>());
  const ghostRef = useRef<HTMLDivElement>(null);
  /** Rows are animated to their new positions until this time, after a drop links or unlinks a transaction */
  const animateUntil = useRef(0);
  /** Latest rows, for window event listeners bound when the drag started */
  const latest = useRef(rows);

  const display = arrange(rows);

  /** Previews the effect of dropping the dragged transaction on parent amounts */
  const dragged = preview && rows.find((row) => row.original.id === preview.id)?.original;
  const withPreview = (row: Row<Transaction>): Row<Transaction> => {
    if (!preview || !dragged) return row;
    const linkedAmount = linkedAmountAfter(row.original, dragged, dragged.parent, preview.parent, budgets);
    return linkedAmount === row.original.linkedAmount ? row : { ...row, original: { ...row.original, linkedAmount } };
  };

  /** Moves the ghost copy of the dragged row to follow the pointer */
  const positionGhost = () => {
    const d = drag.current;
    if (!d || !ghostRef.current) return;
    ghostRef.current.style.width = `${d.width}px`;
    ghostRef.current.style.transform = `translate(${d.left}px, ${d.clientY - d.grabOffset}px)`;
  };

  /* After a drop, smoothly animate rows from their previous position to their new one (FLIP) */
  useLayoutEffect(() => {
    const animate = Date.now() < animateUntil.current;
    const tops = new Map<string, number>();
    for (const [id, el] of rowEls.current) {
      const prev = rowTops.current.get(id);
      tops.set(id, el.offsetTop);
      if (!animate || prev === undefined || prev === el.offsetTop) continue;
      const offset = prev + translateY(el) - el.offsetTop;
      el.getAnimations().forEach((animation) => animation.cancel());
      el.animate([{ transform: `translateY(${offset}px)` }, { transform: "none" }], {
        duration: 200,
        easing: "ease-out",
      });
    }
    rowTops.current = tops;
    latest.current = rows;
    positionGhost();
  });

  if (rows.length === 0) return null;

  const renderCells = (row: Row<Transaction>) =>
    row.getVisibleCells().map((cell) => (
      <td
        key={cell.id}
        className={cn(
          "max-w-0 truncate px-1 py-2 align-middle",
          cell.column.columnDef.meta?.center && "text-center",
          cell.column.columnDef.meta?.className
        )}
      >
        {flexRender(cell.column.columnDef.cell, { ...cell.getContext(), row: withPreview(row) })}
      </td>
    ));

  const ghost = dragging && rows.find((row) => row.original.id === dragging);
  const target = preview && dragged && preview.parent !== dragged.parent ? preview.parent : undefined;
  const targetName = target && rows.find((row) => row.original.id === target)?.original.name;
  const chip =
    target === undefined ? undefined : target === null ? (
      "Ungroup transaction"
    ) : targetName ? (
      <>
        Group under <span className="font-bold">{targetName}</span>
      </>
    ) : (
      "Group transaction"
    );

  /** Returns the parent the dragged transaction would be linked to if dropped at ({@link x}, {@link y}). */
  const hitTest = (d: Drag, x: number, y: number): string | null => {
    const rows = latest.current;
    const tr = document.elementFromPoint(x, y)?.closest("tr");
    const hit = rows.find((row) => rowEls.current.get(row.original.id) === tr)?.original;
    if (!hit) return null;
    if (hit.id === d.trx.id || d.trx.linkedAmount) return d.trx.parent;
    const parent = rows.find((row) => row.original.id === (hit.parent ?? hit.id))?.original;
    if (!parent || parent.sync?.status === SyncStatus.Pending) return null;
    return parent.id;
  };

  const updateParent = (d: Drag) => {
    const parent = hitTest(d, d.clientX, d.clientY);
    if (parent === d.parent) return;
    d.parent = parent;
    setPreview({ id: d.trx.id, parent });
  };

  /** Scrolls the page while the pointer is near the top or bottom of the viewport, faster the closer it is */
  const autoScroll = () => {
    const d = drag.current;
    if (!d) return;
    const speed = Math.max(0, d.clientY - (innerHeight - SCROLL_EDGE)) - Math.max(0, SCROLL_EDGE - d.clientY);
    if (d.active && speed) {
      window.scrollBy(0, speed / 4);
      updateParent(d);
    }
    d.frame = requestAnimationFrame(autoScroll);
  };

  const onPointerMove = (evt: PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    d.clientX = evt.clientX;
    d.clientY = evt.clientY;
    positionGhost();
    if (!d.active) {
      if (Math.abs(evt.pageY - d.startY) < 5) return;
      d.active = true;
      window.getSelection()?.removeAllRanges();
      setDragging(d.trx.id);
      setPreview({ id: d.trx.id, parent: d.parent });
    }
    updateParent(d);
  };

  const onPointerUp = () => {
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", onPointerUp);
    const d = drag.current;
    drag.current = undefined;
    if (d) cancelAnimationFrame(d.frame);
    if (!d?.active) return;

    suppressClick.current = true;
    setTimeout(() => (suppressClick.current = false));
    setDragging(undefined);
    setPreview(undefined);
    if (d.parent === d.trx.parent) return;
    animateUntil.current = Date.now() + 1000;
    onLink(d.trx, d.parent);
  };

  const onPointerDown = (evt: ReactPointerEvent<HTMLTableRowElement>, trx: Transaction) => {
    if (evt.pointerType !== "mouse" || evt.button !== 0 || drag.current || selectable) return;
    const rect = evt.currentTarget.getBoundingClientRect();
    drag.current = {
      trx,
      parent: trx.parent,
      startY: evt.pageY,
      active: false,
      clientX: evt.clientX,
      clientY: evt.clientY,
      grabOffset: evt.clientY - rect.top,
      left: rect.left,
      width: rect.width,
      frame: requestAnimationFrame(autoScroll),
    };
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
  };

  return (
    <table className="w-full table-fixed whitespace-nowrap text-sm">
      <thead>
        {table.getHeaderGroups().map((group) => (
          <tr key={group.id} className="border-b text-left text-xs text-muted-foreground">
            {group.headers.map((header) => (
              <th
                key={header.id}
                className={cn(
                  "group px-2 py-2 align-middle font-medium",
                  header.column.getCanSort() && "cursor-pointer",
                  header.column.columnDef.meta?.center && "text-center",
                  header.column.columnDef.meta?.className
                )}
                onClick={header.column.getToggleSortingHandler()}
              >
                <div className={cn("flex items-center", header.column.columnDef.meta?.center && "justify-center")}>
                  <span>{flexRender(header.column.columnDef.header, header.getContext())}</span>
                  {header.column.getCanSort() && (
                    <span
                      className={cn(
                        "ml-0.5 inline-flex items-center",
                        header.column.getIsSorted() ? "visible" : "invisible group-hover:visible"
                      )}
                    >
                      {(header.column.getIsSorted() || header.column.getFirstSortDir()) === "asc" ? (
                        <ArrowUp className="size-3 opacity-50" />
                      ) : (
                        <ArrowDown className="size-3 opacity-50" />
                      )}
                    </span>
                  )}
                </div>
              </th>
            ))}
          </tr>
        ))}
      </thead>
      <tbody className={cn(dragging && "select-none")}>
        {display.map((row, idx) => (
          <tr
            key={row.id}
            ref={(el) => {
              if (el) rowEls.current.set(row.original.id, el);
              else rowEls.current.delete(row.original.id);
            }}
            role="button"
            tabIndex={0}
            onPointerDown={(evt) => onPointerDown(evt, row.original)}
            onClickCapture={(evt) => suppressClick.current && evt.stopPropagation()}
            onClick={() => setSidebarTrx(row.original)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                setSidebarTrx(row.original);
              }
            }}
            className={cn(
              "cursor-pointer rounded-md border-b last:border-b-0 hover:bg-muted/40 focus-visible:bg-muted/40",
              row.original.sync?.status === SyncStatus.Pending &&
                "bg-primary/5 hover:bg-primary/10 focus-visible:bg-primary/10",
              /* No divider between a parent and its linked transactions, so the group reads as one block */
              display[idx + 1]?.original.parent === (row.original.parent ?? row.original.id) && "border-b-0",
              dragging && preview?.parent === row.original.id && "bg-primary/10 hover:bg-primary/10",
              /* The dragged row stays in place, dimmed, while a ghost copy follows the pointer */
              dragging === row.original.id && "opacity-40",
              selectable && !selectable(row.original) && "pointer-events-none opacity-40"
            )}
          >
            {renderCells(row)}
          </tr>
        ))}
      </tbody>
      {ghost &&
        createPortal(
          <div ref={ghostRef} className="pointer-events-none fixed left-0 top-0 z-50">
            <table
              className={cn(
                "w-full table-fixed whitespace-nowrap text-sm",
                "rounded-md bg-background shadow-lg ring-1 ring-border"
              )}
            >
              <tbody>
                <tr>{renderCells(ghost)}</tr>
              </tbody>
            </table>
            {chip && (
              <span
                className={cn(
                  "absolute -top-2.5 left-3 max-w-[80%] truncate rounded-full px-2 py-0.5 shadow-sm",
                  "bg-primary text-xs font-medium text-primary-foreground"
                )}
              >
                {chip}
              </span>
            )}
          </div>,
          document.body
        )}
    </table>
  );
};
