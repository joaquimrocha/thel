import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";

const Dialog = DialogPrimitive.Root;
const DialogClose = DialogPrimitive.Close;
const DialogTrigger = DialogPrimitive.Trigger;

const DialogOverlay = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    className={cn(
      "fixed inset-0 z-50 bg-black/50 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
      className,
    )}
    {...props}
  />
));
DialogOverlay.displayName = "DialogOverlay";

const DialogContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content>
>(({ className, children, ...props }, ref) => (
  <DialogPrimitive.Portal>
    <DialogOverlay />
    {/* Center with flexbox, not a -50% transform: a half-pixel translate (when
        the dialog has odd width/height) blurs the text. */}
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <DialogPrimitive.Content
        ref={ref}
        className={cn(
          "relative grid w-full max-w-lg gap-4 border border-border bg-background p-5 shadow-lg duration-150 sm:rounded-lg",
          "data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95",
          "data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95",
          className,
        )}
        {...props}
      >
        {children}
        <DialogPrimitive.Close className="absolute right-4 top-4 rounded-sm opacity-70 ring-offset-background transition-opacity hover:opacity-100 focus:outline-none focus:ring-1 focus:ring-ring">
          <X className="size-4" />
          <span className="sr-only">Close</span>
        </DialogPrimitive.Close>
      </DialogPrimitive.Content>
    </div>
  </DialogPrimitive.Portal>
));
DialogContent.displayName = "DialogContent";

const PANEL_MIN = 280;

function readPanelWidth(key: string | undefined): number | undefined {
  if (!key) return undefined;
  try {
    const n = Number(localStorage.getItem(key));
    return n >= PANEL_MIN ? n : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A full-height panel docked to the right edge (for longer, list-style
 * content). With `widthKey`, its left edge drags (or takes the arrow keys) to
 * resize it, and the width is kept in localStorage under that key. A double
 * click on the edge goes back to the default width.
 */
const DialogPanel = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & { widthKey?: string }
>(({ className, children, widthKey, style, ...props }, ref) => {
  const [width, setWidth] = React.useState(() => readPanelWidth(widthKey));
  const clamp = (w: number) => Math.round(Math.min(window.innerWidth * 0.9, Math.max(PANEL_MIN, w)));
  const resize = (w: number) => {
    const next = clamp(w);
    setWidth(next);
    try {
      localStorage.setItem(widthKey!, String(next));
    } catch {
      // Not kept past this window; the panel still resizes.
    }
  };
  const resetWidth = () => {
    setWidth(undefined);
    try {
      localStorage.removeItem(widthKey!);
    } catch {
      // Nothing stored to remove.
    }
  };
  const panelWidth = (handle: HTMLElement) => handle.parentElement!.getBoundingClientRect().width;
  const startResize = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const panel = e.currentTarget.parentElement!;
    const startX = e.clientX;
    const startW = panel.getBoundingClientRect().width;
    let dragged: number | undefined;
    // Sets the width on the element directly so a drag does not re-render
    // the panel's contents on every mouse move; state is set once on release.
    const onMove = (ev: MouseEvent) => {
      dragged = clamp(startW + startX - ev.clientX);
      panel.style.width = `${dragged}px`;
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.style.userSelect = "";
      if (dragged !== undefined) resize(dragged);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    document.body.style.userSelect = "none";
  };
  return (
    <DialogPrimitive.Portal>
      {/* No overlay: this panel is meant to stay open while you work. */}
      <DialogPrimitive.Content
        ref={ref}
        className={cn(
          "fixed right-0 top-0 z-50 flex h-full w-[360px] max-w-[90vw] flex-col border-l border-border bg-background shadow-xl duration-200",
          "data-[state=open]:animate-in data-[state=open]:slide-in-from-right",
          "data-[state=closed]:animate-out data-[state=closed]:slide-out-to-right",
          className,
        )}
        style={width ? { ...style, width } : style}
        {...props}
      >
        {children}
        {widthKey && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize panel"
            tabIndex={0}
            title="Drag to resize, double click to reset"
            onMouseDown={startResize}
            onDoubleClick={resetWidth}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                e.preventDefault();
                resize(panelWidth(e.currentTarget) + (e.key === "ArrowLeft" ? 16 : -16));
              }
            }}
            className="absolute -left-1 top-0 z-10 h-full w-2 cursor-col-resize outline-none hover:bg-border focus-visible:bg-ring"
          />
        )}
        <DialogPrimitive.Close className="absolute right-3 top-3 rounded-sm opacity-70 ring-offset-background transition-opacity hover:opacity-100 focus:outline-none focus:ring-1 focus:ring-ring">
          <X className="size-4" />
          <span className="sr-only">Close</span>
        </DialogPrimitive.Close>
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
});
DialogPanel.displayName = "DialogPanel";

function DialogHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("flex flex-col gap-1.5", className)} {...props} />;
}

function DialogFooter({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn("flex justify-end gap-2", className)}
      {...props}
    />
  );
}

const DialogTitle = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={cn("text-base font-semibold leading-none", className)}
    {...props}
  />
));
DialogTitle.displayName = "DialogTitle";

const DialogDescription = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description
    ref={ref}
    className={cn("text-sm text-muted-foreground", className)}
    {...props}
  />
));
DialogDescription.displayName = "DialogDescription";

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogPanel,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
  DialogTrigger,
};
