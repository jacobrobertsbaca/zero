import * as React from "react"
import * as PopoverPrimitive from "@radix-ui/react-popover"
import * as TooltipPrimitive from "@radix-ui/react-tooltip"

import { cn } from "src/utils"

/** Tooltips open instantly on hover by default. */
const TooltipProvider = ({
  delayDuration = 0,
  ...props
}: React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Provider>) => (
  <TooltipPrimitive.Provider delayDuration={delayDuration} {...props} />
)

/**
 * Tooltips only open on hover and focus, so on devices that can't hover (phones, tablets) they render as a
 * "toggletip" instead: a popover that opens and closes on tap, and closes on a tap outside or Escape.
 */
const ToggletipContext = React.createContext(false)

const subscribeHover = (onChange: () => void) => {
  const query = window.matchMedia("(hover: none)")
  query.addEventListener("change", onChange)
  return () => query.removeEventListener("change", onChange)
}

const useToggletip = () =>
  React.useSyncExternalStore(
    subscribeHover,
    () => window.matchMedia("(hover: none)").matches,
    () => false
  )

const Tooltip = ({
  delayDuration,
  disableHoverableContent,
  ...props
}: React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Root>) => {
  const toggletip = useToggletip()
  return (
    <ToggletipContext.Provider value={toggletip}>
      {toggletip ? (
        <PopoverPrimitive.Root {...props} />
      ) : (
        <TooltipPrimitive.Root
          delayDuration={delayDuration}
          disableHoverableContent={disableHoverableContent}
          {...props}
        />
      )}
    </ToggletipContext.Provider>
  )
}

const TooltipTrigger = React.forwardRef<
  React.ComponentRef<typeof TooltipPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Trigger>
>((props, ref) => {
  const Trigger = React.useContext(ToggletipContext) ? PopoverPrimitive.Trigger : TooltipPrimitive.Trigger
  return <Trigger ref={ref} {...props} />
})
TooltipTrigger.displayName = TooltipPrimitive.Trigger.displayName

const TooltipContent = React.forwardRef<
  React.ComponentRef<typeof TooltipPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content>
>(({ className, sideOffset = 4, ...props }, ref) => {
  const toggletip = React.useContext(ToggletipContext)
  const classes = cn(
    "z-50 overflow-hidden rounded-md bg-primary/90 px-2 py-1 text-xs text-primary-foreground backdrop-blur-[2px] animate-in fade-in-0 zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2",
    toggletip
      ? "origin-[--radix-popover-content-transform-origin]"
      : "origin-[--radix-tooltip-content-transform-origin]",
    className
  )

  if (toggletip) {
    const { "aria-label": ariaLabel, ...rest } = props
    return (
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          ref={ref}
          sideOffset={sideOffset}
          className={classes}
          aria-label={ariaLabel}
          // Keep focus on the trigger, as a tooltip would
          onOpenAutoFocus={(event) => event.preventDefault()}
          {...(rest as React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content>)}
        />
      </PopoverPrimitive.Portal>
    )
  }

  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content ref={ref} sideOffset={sideOffset} className={classes} {...props} />
    </TooltipPrimitive.Portal>
  )
})
TooltipContent.displayName = TooltipPrimitive.Content.displayName

/** Pair with `className="overflow-visible"` on {@link TooltipContent} so the arrow isn't clipped. */
const TooltipArrow = React.forwardRef<
  React.ComponentRef<typeof TooltipPrimitive.Arrow>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Arrow>
>(({ className, ...props }, ref) => {
  const Arrow = React.useContext(ToggletipContext) ? PopoverPrimitive.Arrow : TooltipPrimitive.Arrow
  return <Arrow ref={ref} className={cn("fill-primary/90", className)} {...props} />
})
TooltipArrow.displayName = TooltipPrimitive.Arrow.displayName

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider, TooltipArrow }
