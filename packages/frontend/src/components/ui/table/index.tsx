import type { HTMLAttributes, ReactNode, TdHTMLAttributes, ThHTMLAttributes } from "react";
import { cn } from "../cn";

/** Hairline-framed table for settings lists. Scrolls sideways on narrow screens. */
export function Table({
  label,
  className = "",
  children,
}: {
  label: string;
  className?: string | undefined;
  children: ReactNode;
}) {
  return (
    <div className={cn("overflow-x-auto rounded-lg hairline", className)}>
      <table className="w-full border-collapse text-left text-sm" aria-label={label}>
        {children}
      </table>
    </div>
  );
}

export function TableHead({ children }: { children: ReactNode }) {
  return (
    <thead className="bg-surface-2 text-xs text-ink-2">
      <tr>{children}</tr>
    </thead>
  );
}

/** `control` cells hug a small control (sort handle, icon picker, actions). */
export type CellKind = "text" | "control";
const pads: Record<CellKind, string> = {
  text: "px-4 py-3",
  control: "w-px px-1 py-1.5 whitespace-nowrap first:pl-2 last:pr-2",
};

/** Header cell. Pass `hidden` for columns that only need a screen-reader name. */
export function Th({
  hidden = false,
  kind = "text",
  className = "",
  children,
  ...props
}: ThHTMLAttributes<HTMLTableCellElement> & { hidden?: boolean | undefined; kind?: CellKind | undefined }) {
  return (
    <th scope="col" className={cn(kind === "text" ? "px-4 py-2.5" : pads.control, "font-medium", className)} {...props}>
      {hidden ? <span className="sr-only">{children}</span> : children}
    </th>
  );
}

/** Body row; `group/row` lets cells reveal controls such as a sort handle on hover. */
export function Tr({
  className = "",
  ...props
}: HTMLAttributes<HTMLTableRowElement> & { "data-dragging"?: true | undefined; "data-sortable-row"?: true | undefined }) {
  return (
    <tr
      className={cn(
        "group/row hairline-t hover:bg-surface-2 data-dragging:bg-surface-2 data-dragging:opacity-60",
        className,
      )}
      {...props}
    />
  );
}

export function Td({
  kind = "text",
  className = "",
  ...props
}: TdHTMLAttributes<HTMLTableCellElement> & { kind?: CellKind | undefined }) {
  return <td className={cn(pads[kind], className)} {...props} />;
}

/** Full-width row for "nothing here yet". */
export function TableEmpty({ columns, children }: { columns: number; children: ReactNode }) {
  return (
    <tr className="hairline-t">
      <td colSpan={columns} className="px-4 py-6 text-center text-ink-2">
        {children}
      </td>
    </tr>
  );
}
