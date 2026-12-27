import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { IconCheck, IconChevronDown } from './Icons';
import { useClickOutside } from './useClickOutside';

export type DropdownVariant = 'field' | 'pill' | 'ghost' | 'subtle';
export type DropdownSize = 'xs' | 'sm' | 'md';
export type DropdownAlign = 'start' | 'end';
export type DropdownPlacement = 'bottom' | 'top';

export interface DropdownOption<T extends string = string> {
  value: T;
  label: string;
  description?: string;
  icon?: React.ReactNode;
  badge?: React.ReactNode;
  disabled?: boolean;
}

export interface DropdownProps<T extends string = string> {
  id?: string;
  name?: string;
  value: T;
  options: DropdownOption<T>[];
  onChange: (value: T) => void;
  placeholder?: string;
  leadingIcon?: React.ReactNode;
  variant?: DropdownVariant;
  size?: DropdownSize;
  align?: DropdownAlign;
  placement?: DropdownPlacement;
  matchTriggerWidth?: boolean;
  title?: string;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  disabled?: boolean;
  className?: string;
  triggerClassName?: string;
  menuClassName?: string;
}

export interface DropdownMenuItem {
  id: string;
  label: string;
  icon?: React.ReactNode;
  badge?: React.ReactNode;
  active?: boolean;
  danger?: boolean;
  disabled?: boolean;
  dividerBefore?: boolean;
  onSelect: () => void;
}

export interface DropdownMenuTriggerRenderProps {
  open: boolean;
  ref: React.MutableRefObject<HTMLButtonElement | null>;
  style: React.CSSProperties;
  triggerProps: React.ButtonHTMLAttributes<HTMLButtonElement> &
    Record<string, unknown>;
}

export interface DropdownMenuProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  renderTrigger: (props: DropdownMenuTriggerRenderProps) => React.ReactNode;
  items?: DropdownMenuItem[];
  children?:
    | React.ReactNode
    | ((helpers: { close: () => void }) => React.ReactNode);
  align?: DropdownAlign;
  placement?: DropdownPlacement;
  preserveFocus?: boolean;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  panelClassName?: string;
}

function detectNativePopover(): boolean {
  return (
    typeof HTMLElement !== 'undefined' &&
    Object.prototype.hasOwnProperty.call(HTMLElement.prototype, 'popover')
  );
}

function detectNativeAnchorPositioning(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean(window.CSS?.supports?.('position-area', 'block-end'))
  );
}

function detectNativeFocusGroup(): boolean {
  return (
    typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype
  );
}

function computeFallbackPosition(
  trigger: HTMLElement,
  panel: HTMLElement,
  placement: DropdownPlacement,
  align: DropdownAlign,
  matchWidth: boolean
): void {
  const triggerRect = trigger.getBoundingClientRect();
  const margin = 8;
  const gap = 5;

  if (matchWidth) {
    panel.style.minWidth = `${Math.round(triggerRect.width)}px`;
  }

  const panelRect = panel.getBoundingClientRect();
  const panelWidth = panelRect.width || 180;
  const panelHeight = panelRect.height || 160;

  let left =
    align === 'end' ? triggerRect.right - panelWidth : triggerRect.left;
  left = Math.max(
    margin,
    Math.min(left, window.innerWidth - panelWidth - margin)
  );

  let top: number;
  const spaceBelow = window.innerHeight - triggerRect.bottom - margin;
  const spaceAbove = triggerRect.top - margin;

  if (placement === 'top') {
    if (spaceAbove >= panelHeight || spaceAbove >= spaceBelow) {
      top = Math.max(margin, triggerRect.top - panelHeight - gap);
    } else {
      top = Math.min(
        window.innerHeight - panelHeight - margin,
        triggerRect.bottom + gap
      );
    }
  } else if (spaceBelow >= panelHeight || spaceBelow >= spaceAbove) {
    top = Math.min(
      window.innerHeight - panelHeight - margin,
      triggerRect.bottom + gap
    );
  } else {
    top = Math.max(margin, triggerRect.top - panelHeight - gap);
  }

  panel.style.left = `${Math.round(left)}px`;
  panel.style.top = `${Math.round(Math.max(margin, top))}px`;
}

function sanitizeAnchorId(rawId: string): string {
  return `--krono-dd-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
}

const VARIANT_CLASSES: Record<DropdownVariant, string> = {
  field:
    'w-full bg-md-surface border border-md-outline hover:border-md-on-surface-variant/40 text-md-on-surface rounded-2xl focus-visible:border-md-primary focus-visible:outline-none',
  pill:
    'bg-md-surface border border-md-outline hover:bg-md-surface-high text-md-on-surface rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-md-primary/45',
  ghost:
    'bg-transparent hover:bg-md-surface-container text-md-on-surface rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-md-primary/45',
  subtle:
    'w-full bg-md-surface-container hover:bg-md-surface-high text-md-on-surface rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-md-primary/45',
};

const SIZE_CLASSES: Record<DropdownVariant, Record<DropdownSize, string>> = {
  field: {
    xs: 'px-2.5 py-1 text-[10.5px] gap-1.5',
    sm: 'px-3 py-1.5 text-xs gap-1.5',
    md: 'px-3 py-2 text-xs gap-2',
  },
  pill: {
    xs: 'px-2 py-0.5 text-[10px] gap-1',
    sm: 'px-2.5 py-1 text-xs gap-1.5',
    md: 'px-3 py-1.5 text-xs gap-1.5',
  },
  ghost: {
    xs: 'px-2 py-0.5 text-[11px] gap-1',
    sm: 'px-2.5 py-1 text-xs font-bold gap-1.5',
    md: 'px-3 py-1.5 text-xs font-bold gap-1.5',
  },
  subtle: {
    xs: 'px-2 py-0.5 text-[10.5px] gap-1',
    sm: 'px-2.5 py-1 text-xs gap-1.5',
    md: 'px-3 py-1.5 text-xs gap-2',
  },
};

export function Dropdown<T extends string = string>({
  id,
  name,
  value,
  options,
  onChange,
  placeholder = 'Sélectionner...',
  leadingIcon,
  variant = 'field',
  size = 'md',
  align = 'start',
  placement = 'bottom',
  matchTriggerWidth,
  title,
  ariaLabel,
  ariaLabelledBy,
  disabled = false,
  className = '',
  triggerClassName = '',
  menuClassName = '',
}: DropdownProps<T>) {
  const reactId = useId();
  const panelId = `krono-dd-panel-${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const anchorName = useMemo(() => sanitizeAnchorId(reactId), [reactId]);
  const hasNativePopover = useMemo(() => detectNativePopover(), []);
  const hasNativeAnchor = useMemo(() => detectNativeAnchorPositioning(), []);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const enterOnOpenRef = useRef<boolean>(false);
  const typeaheadRef = useRef<{ buffer: string; timer: number | null }>({
    buffer: '',
    timer: null,
  });

  const [isOpen, setIsOpen] = useState<boolean>(false);

  const shouldMatchWidth =
    matchTriggerWidth ?? (variant === 'field' || variant === 'subtle');

  const selectedIndex = useMemo(
    () => options.findIndex((o) => o.value === value),
    [options, value]
  );
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : null;

  const focusOptionByIndex = useCallback(
    (index: number) => {
      const btn = optionRefs.current[index];
      if (btn && !btn.disabled) {
        btn.focus({ preventScroll: false });
      }
    },
    []
  );

  const getEnabledIndices = useCallback(() => {
    const indices: number[] = [];
    options.forEach((opt, idx) => {
      if (!opt.disabled) indices.push(idx);
    });
    return indices;
  }, [options]);

  const closePopover = useCallback(
    (restoreFocus = false) => {
      const panel = panelRef.current;
      if (hasNativePopover && panel) {
        try {
          if (panel.matches(':popover-open')) {
            panel.hidePopover();
          }
        } catch {
          // ignore
        }
      }
      setIsOpen(false);
      if (restoreFocus) {
        triggerRef.current?.focus();
      }
    },
    [hasNativePopover]
  );

  const repositionIfNeeded = useCallback(() => {
    if (hasNativeAnchor) return;
    if (triggerRef.current && panelRef.current) {
      computeFallbackPosition(
        triggerRef.current,
        panelRef.current,
        placement,
        align,
        shouldMatchWidth
      );
    }
  }, [hasNativeAnchor, placement, align, shouldMatchWidth]);

  // Synchronisation avec l'événement natif `toggle` du popover
  useEffect(() => {
    const panel = panelRef.current;
    if (!hasNativePopover || !panel) return;

    const handleToggle = (e: Event) => {
      const toggleEvent = e as Event & { newState?: string };
      const nextOpen = toggleEvent.newState === 'open';
      setIsOpen(nextOpen);

      if (nextOpen) {
        repositionIfNeeded();
        if (enterOnOpenRef.current) {
          enterOnOpenRef.current = false;
          const enabled = getEnabledIndices();
          const targetIdx =
            selectedIndex >= 0 && !options[selectedIndex]?.disabled
              ? selectedIndex
              : enabled[0];
          if (targetIdx !== undefined) {
            window.requestAnimationFrame(() => focusOptionByIndex(targetIdx));
          }
        }
      } else {
        enterOnOpenRef.current = false;
      }
    };

    panel.addEventListener('toggle', handleToggle);
    return () => {
      panel.removeEventListener('toggle', handleToggle);
    };
  }, [
    hasNativePopover,
    repositionIfNeeded,
    getEnabledIndices,
    selectedIndex,
    options,
    focusOptionByIndex,
  ]);

  // Fallback hors Popover API
  const closeFallback = useCallback(() => setIsOpen(false), []);
  useClickOutside(
    useMemo(() => [triggerRef, panelRef], []),
    !hasNativePopover && isOpen,
    closeFallback
  );

  useLayoutEffect(() => {
    if (isOpen) {
      repositionIfNeeded();
    }
  }, [isOpen, repositionIfNeeded]);

  useEffect(() => {
    if (!isOpen || hasNativeAnchor) return;
    const handleViewportChange = () => repositionIfNeeded();
    window.addEventListener('resize', handleViewportChange);
    window.addEventListener('scroll', handleViewportChange, true);
    return () => {
      window.removeEventListener('resize', handleViewportChange);
      window.removeEventListener('scroll', handleViewportChange, true);
    };
  }, [isOpen, hasNativeAnchor, repositionIfNeeded]);

  useEffect(() => {
    return () => {
      if (typeaheadRef.current.timer !== null) {
        window.clearTimeout(typeaheadRef.current.timer);
      }
    };
  }, []);

  const handleTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!isOpen) {
        enterOnOpenRef.current = true;
        if (hasNativePopover) {
          triggerRef.current?.click();
        } else {
          setIsOpen(true);
          const enabled = getEnabledIndices();
          const targetIdx =
            selectedIndex >= 0 && !options[selectedIndex]?.disabled
              ? selectedIndex
              : e.key === 'ArrowUp'
              ? enabled[enabled.length - 1]
              : enabled[0];
          if (targetIdx !== undefined) {
            window.requestAnimationFrame(() => focusOptionByIndex(targetIdx));
          }
        }
      } else {
        const enabled = getEnabledIndices();
        const targetIdx =
          selectedIndex >= 0 && !options[selectedIndex]?.disabled
            ? selectedIndex
            : e.key === 'ArrowUp'
            ? enabled[enabled.length - 1]
            : enabled[0];
        if (targetIdx !== undefined) {
          focusOptionByIndex(targetIdx);
        }
      }
    } else if (e.key === 'Enter' || e.key === ' ') {
      if (!isOpen) {
        enterOnOpenRef.current = true;
      }
    }
  };

  const handleListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const enabled = getEnabledIndices();
    if (enabled.length === 0) return;

    const activeEl = document.activeElement as HTMLButtonElement | null;
    const currentIdx = optionRefs.current.indexOf(activeEl);
    const currentPos = currentIdx >= 0 ? enabled.indexOf(currentIdx) : -1;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const nextPos = currentPos < 0 ? 0 : (currentPos + 1) % enabled.length;
      focusOptionByIndex(enabled[nextPos]);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const nextPos =
        currentPos < 0
          ? enabled.length - 1
          : (currentPos - 1 + enabled.length) % enabled.length;
      focusOptionByIndex(enabled[nextPos]);
    } else if (e.key === 'Home') {
      e.preventDefault();
      focusOptionByIndex(enabled[0]);
    } else if (e.key === 'End') {
      e.preventDefault();
      focusOptionByIndex(enabled[enabled.length - 1]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closePopover(true);
    } else if (e.key === 'Tab') {
      closePopover(false);
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // Recherche clavier rapide (typeahead)
      const ta = typeaheadRef.current;
      if (ta.timer !== null) window.clearTimeout(ta.timer);
      ta.buffer += e.key.toLowerCase();
      ta.timer = window.setTimeout(() => {
        ta.buffer = '';
      }, 500);

      const startPos = currentPos >= 0 ? currentPos : -1;
      for (let step = 1; step <= enabled.length; step++) {
        const idx = enabled[(startPos + step) % enabled.length];
        if (options[idx].label.toLowerCase().startsWith(ta.buffer)) {
          focusOptionByIndex(idx);
          break;
        }
      }
    }
  };

  const handleSelectOption = (optionValue: T) => {
    onChange(optionValue);
    closePopover(true);
  };

  const triggerProps: React.ButtonHTMLAttributes<HTMLButtonElement> &
    Record<string, unknown> = {
    ...(hasNativePopover
      ? { popovertarget: panelId }
      : {
          onClick: () => {
            if (!disabled) setIsOpen((prev) => !prev);
          },
        }),
  };

  const displayedIcon = leadingIcon ?? selectedOption?.icon;
  const displayedLabel = selectedOption?.label ?? placeholder;

  return (
    <div
      className={`relative inline-flex min-w-0 ${
        variant === 'field' || variant === 'subtle' ? 'w-full' : ''
      } ${className}`}
    >
      {name && <input type="hidden" name={name} value={value} />}

      <button
        ref={triggerRef}
        id={id}
        type="button"
        disabled={disabled}
        title={title}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={panelId}
        onKeyDown={handleTriggerKeyDown}
        style={{ anchorName } as React.CSSProperties}
        className={`inline-flex items-center justify-between font-medium leading-tight transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed min-w-0 ${VARIANT_CLASSES[variant]} ${SIZE_CLASSES[variant][size]} ${triggerClassName}`}
        {...triggerProps}
      >
        <span className="inline-flex items-center gap-1.5 min-w-0 flex-1 text-left">
          {displayedIcon && (
            <span className="shrink-0 flex items-center" aria-hidden="true">
              {displayedIcon}
            </span>
          )}
          <span className="truncate">{displayedLabel}</span>
        </span>

        <IconChevronDown
          size={size === 'xs' ? 11 : 13}
          aria-hidden="true"
          className={`shrink-0 text-md-on-surface-variant transition-transform duration-150 ${
            isOpen ? 'rotate-180' : ''
          }`}
        />
      </button>

      {/* Immédiatement après le déclencheur pour éviter aria-details implicite */}
      <div
        ref={panelRef}
        id={panelId}
        {...(hasNativePopover
          ? ({ popover: 'auto' } as Record<string, string>)
          : {})}
        data-open={isOpen ? 'true' : undefined}
        data-align={align}
        data-placement={placement}
        data-match-width={shouldMatchWidth ? 'true' : undefined}
        className={`krono-dropdown-panel ${menuClassName}`}
        style={
          !hasNativeAnchor
            ? undefined
            : ({ positionAnchor: anchorName } as React.CSSProperties)
        }
      >
        <div
          role="listbox"
          aria-label={ariaLabel || title || placeholder}
          onKeyDown={handleListKeyDown}
          className="flex flex-col gap-0.5"
        >
          {options.map((opt, idx) => {
            const isSelected = opt.value === value;
            return (
              <button
                key={opt.value || `__empty_${idx}`}
                ref={(el) => {
                  optionRefs.current[idx] = el;
                }}
                type="button"
                role="option"
                aria-selected={isSelected}
                disabled={opt.disabled}
                onClick={() => handleSelectOption(opt.value)}
                onPointerMove={(e) => {
                  if (!opt.disabled && e.pointerType === 'mouse') {
                    const el = e.currentTarget;
                    if (document.activeElement !== el) {
                      el.focus({ preventScroll: true });
                    }
                  }
                }}
                className={`w-full px-2.5 py-1.5 rounded-xl text-left text-xs flex items-center justify-between gap-2 transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed focus:outline-none ${
                  isSelected
                    ? 'bg-md-primary-container/75 text-md-on-primary-container font-semibold'
                    : 'text-md-on-surface hover:bg-md-surface-high focus:bg-md-surface-high font-medium'
                }`}
              >
                <span className="flex items-center gap-2 min-w-0 flex-1">
                  {opt.icon && (
                    <span
                      className="shrink-0 flex items-center justify-center"
                      aria-hidden="true"
                    >
                      {opt.icon}
                    </span>
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{opt.label}</span>
                    {opt.description && (
                      <span className="block text-[10px] font-normal opacity-75 truncate">
                        {opt.description}
                      </span>
                    )}
                  </span>
                </span>

                <span className="flex items-center gap-1.5 shrink-0">
                  {opt.badge}
                  <span
                    className={`w-3.5 flex items-center justify-center ${
                      isSelected ? 'opacity-100' : 'opacity-0'
                    }`}
                    aria-hidden="true"
                  >
                    <IconCheck size={12} />
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export const DropdownMenu: React.FC<DropdownMenuProps> = ({
  open: controlledOpen,
  onOpenChange,
  renderTrigger,
  items,
  children,
  align = 'start',
  placement = 'bottom',
  preserveFocus = false,
  ariaLabel,
  ariaLabelledBy,
  panelClassName = '',
}) => {
  const reactId = useId();
  const panelId = `krono-menu-panel-${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const anchorName = useMemo(() => sanitizeAnchorId(reactId), [reactId]);
  const hasNativePopover = useMemo(() => detectNativePopover(), []);
  const hasNativeAnchor = useMemo(() => detectNativeAnchorPositioning(), []);
  const hasNativeFocusGroup = useMemo(() => detectNativeFocusGroup(), []);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const menuGroupRef = useRef<HTMLDivElement | null>(null);
  const enterOnOpenRef = useRef<boolean>(false);

  const [internalOpen, setInternalOpen] = useState<boolean>(false);
  const isOpen = controlledOpen ?? internalOpen;

  const setOpenState = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) {
        setInternalOpen(next);
      }
      onOpenChange?.(next);
    },
    [controlledOpen, onOpenChange]
  );

  const closeMenu = useCallback(
    (restoreFocus = false) => {
      const panel = panelRef.current;
      if (hasNativePopover && panel) {
        try {
          if (panel.matches(':popover-open')) {
            panel.hidePopover();
          }
        } catch {
          // ignore
        }
      }
      setOpenState(false);
      if (restoreFocus && !preserveFocus) {
        triggerRef.current?.focus();
      }
    },
    [hasNativePopover, setOpenState, preserveFocus]
  );

  const repositionIfNeeded = useCallback(() => {
    if (hasNativeAnchor) return;
    if (triggerRef.current && panelRef.current) {
      computeFallbackPosition(
        triggerRef.current,
        panelRef.current,
        placement,
        align,
        false
      );
    }
  }, [hasNativeAnchor, placement, align]);

  // Synchronisation avec `toggle` natif
  useEffect(() => {
    const panel = panelRef.current;
    if (!hasNativePopover || !panel) return;

    const handleToggle = (e: Event) => {
      const toggleEvent = e as Event & { newState?: string };
      const nextOpen = toggleEvent.newState === 'open';
      setOpenState(nextOpen);

      if (nextOpen) {
        repositionIfNeeded();
        if (enterOnOpenRef.current && !preserveFocus && menuGroupRef.current) {
          enterOnOpenRef.current = false;
          const firstItem = menuGroupRef.current.querySelector<HTMLButtonElement>(
            'button:not(:disabled)'
          );
          if (firstItem) {
            window.requestAnimationFrame(() =>
              firstItem.focus({ preventScroll: true })
            );
          }
        }
      } else {
        enterOnOpenRef.current = false;
      }
    };

    panel.addEventListener('toggle', handleToggle);
    return () => {
      panel.removeEventListener('toggle', handleToggle);
    };
  }, [hasNativePopover, setOpenState, repositionIfNeeded, preserveFocus]);

  // Synchronise une fermeture / ouverture pilotée depuis l'extérieur
  useEffect(() => {
    if (!hasNativePopover || controlledOpen === undefined) return;
    const panel = panelRef.current;
    if (!panel) return;
    try {
      const currentlyOpen = panel.matches(':popover-open');
      if (controlledOpen && !currentlyOpen) {
        panel.showPopover();
      } else if (!controlledOpen && currentlyOpen) {
        panel.hidePopover();
      }
    } catch {
      // ignore
    }
  }, [hasNativePopover, controlledOpen]);

  // Fallback focusgroup si non supporté nativement (Chromium < 150 / Firefox / Safari)
  useEffect(() => {
    if (!items || !menuGroupRef.current || hasNativeFocusGroup) return;
    const group = menuGroupRef.current;
    group.setAttribute('role', 'menu');
    group.querySelectorAll('button:not([role])').forEach((btn) => {
      btn.setAttribute('role', 'menuitem');
    });

    const handleKeyDown = (event: KeyboardEvent) => {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const buttons = Array.from(group.querySelectorAll('button')).filter(
        (btn) => !btn.disabled && btn.getAttribute('aria-disabled') !== 'true'
      );
      if (buttons.length === 0) return;
      const current = buttons.indexOf(
        document.activeElement as HTMLButtonElement
      );
      if (current < 0) return;
      const next =
        event.key === 'Home'
          ? 0
          : event.key === 'End'
          ? buttons.length - 1
          : (current + (event.key === 'ArrowUp' ? -1 : 1) + buttons.length) %
            buttons.length;
      event.preventDefault();
      event.stopImmediatePropagation();
      buttons[next].focus({ preventScroll: true });
    };

    group.addEventListener('keydown', handleKeyDown, true);
    return () => {
      group.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [items, hasNativeFocusGroup]);

  // Fallback hors Popover API
  const closeFallback = useCallback(() => setOpenState(false), [setOpenState]);
  useClickOutside(
    useMemo(() => [triggerRef, panelRef], []),
    !hasNativePopover && isOpen,
    closeFallback
  );

  useLayoutEffect(() => {
    if (isOpen) {
      repositionIfNeeded();
    }
  }, [isOpen, repositionIfNeeded]);

  useEffect(() => {
    if (!isOpen || hasNativeAnchor) return;
    const handleViewportChange = () => repositionIfNeeded();
    window.addEventListener('resize', handleViewportChange);
    window.addEventListener('scroll', handleViewportChange, true);
    return () => {
      window.removeEventListener('resize', handleViewportChange);
      window.removeEventListener('scroll', handleViewportChange, true);
    };
  }, [isOpen, hasNativeAnchor, repositionIfNeeded]);

  const handlePanelKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeMenu(true);
    } else if (e.key === 'Tab') {
      closeMenu(false);
    }
  };

  const triggerProps: React.ButtonHTMLAttributes<HTMLButtonElement> &
    Record<string, unknown> = {
    type: 'button',
    ...(items ? { 'aria-haspopup': 'menu' as const } : {}),
    'aria-expanded': isOpen,
    'aria-controls': panelId,
    onMouseDown: preserveFocus
      ? (e: React.MouseEvent<HTMLButtonElement>) => e.preventDefault()
      : undefined,
    onKeyDown: (e: React.KeyboardEvent<HTMLButtonElement>) => {
      if (e.key === 'ArrowDown' && items) {
        e.preventDefault();
        if (!isOpen) {
          enterOnOpenRef.current = true;
          if (hasNativePopover) {
            triggerRef.current?.click();
          } else {
            setOpenState(true);
            window.requestAnimationFrame(() => {
              menuGroupRef.current
                ?.querySelector<HTMLButtonElement>('button:not(:disabled)')
                ?.focus({ preventScroll: true });
            });
          }
        } else {
          menuGroupRef.current
            ?.querySelector<HTMLButtonElement>('button:not(:disabled)')
            ?.focus({ preventScroll: true });
        }
      } else if ((e.key === 'Enter' || e.key === ' ') && items && !isOpen) {
        enterOnOpenRef.current = true;
      }
    },
    ...(hasNativePopover
      ? { popovertarget: panelId }
      : {
          onClick: () => {
            setOpenState(!isOpen);
          },
        }),
  };

  return (
    <>
      {renderTrigger({
        open: isOpen,
        ref: triggerRef,
        style: { anchorName } as React.CSSProperties,
        triggerProps,
      })}

      {/* Immédiatement après le déclencheur pour éviter aria-details implicite */}
      <div
        ref={panelRef}
        id={panelId}
        {...(hasNativePopover
          ? ({ popover: 'auto' } as Record<string, string>)
          : {})}
        data-open={isOpen ? 'true' : undefined}
        data-align={align}
        data-placement={placement}
        onKeyDown={handlePanelKeyDown}
        style={
          !hasNativeAnchor
            ? undefined
            : ({ positionAnchor: anchorName } as React.CSSProperties)
        }
        className={`krono-dropdown-panel ${panelClassName}`}
      >
        {items ? (
          <div
            ref={menuGroupRef}
            {...({ focusgroup: 'menu nomemory' } as Record<string, string>)}
            aria-label={ariaLabel}
            aria-labelledby={ariaLabelledBy}
            className="flex flex-col py-0.5"
          >
            {items.map((item) => (
              <React.Fragment key={item.id}>
                {item.dividerBefore && (
                  <hr
                    aria-hidden="true"
                    className="my-1 border-0 border-t border-md-outline"
                  />
                )}
                <button
                  type="button"
                  disabled={item.disabled}
                  onMouseDown={
                    preserveFocus ? (e) => e.preventDefault() : undefined
                  }
                  onClick={() => {
                    closeMenu(!preserveFocus);
                    item.onSelect();
                  }}
                  onPointerMove={(e) => {
                    if (
                      !preserveFocus &&
                      !item.disabled &&
                      e.pointerType === 'mouse'
                    ) {
                      const el = e.currentTarget;
                      if (document.activeElement !== el) {
                        el.focus({ preventScroll: true });
                      }
                    }
                  }}
                  className={`w-full px-3 py-2 rounded-xl text-left text-xs flex items-center justify-between gap-2.5 transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed focus:outline-none ${
                    item.danger
                      ? 'text-rose-500 hover:bg-rose-500/10 focus:bg-rose-500/10 font-medium'
                      : item.active
                      ? 'bg-md-primary-container/65 text-md-on-primary-container font-semibold'
                      : 'text-md-on-surface hover:bg-md-surface-high focus:bg-md-surface-high font-medium'
                  }`}
                >
                  <span className="flex items-center gap-2.5 min-w-0 flex-1">
                    {item.icon && (
                      <span
                        className="shrink-0 flex items-center justify-center"
                        aria-hidden="true"
                      >
                        {item.icon}
                      </span>
                    )}
                    <span className="truncate">{item.label}</span>
                  </span>
                  {item.badge && (
                    <span className="shrink-0 flex items-center gap-1">
                      {item.badge}
                    </span>
                  )}
                </button>
              </React.Fragment>
            ))}
          </div>
        ) : typeof children === 'function' ? (
          children({ close: () => closeMenu(!preserveFocus) })
        ) : (
          children
        )}
      </div>
    </>
  );
};

export default Dropdown;
