/** Select module. */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Check, ChevronDown } from "lucide-react";

/** Contract for select option. */
export interface SelectOption {
  value: string;
  label: string;
  /** Short label used only in the closed trigger; the menu keeps `label`. */
  selectedLabel?: string;
  icon?: ReactNode;
  groupLabel?: string;
  disabled?: boolean;
}

/** Contract for select props. */
export interface SelectProps {
  id?: string;
  name?: string;
  label?: string;
  ariaLabel?: string;
  placeholder?: string;
  value: string;
  options: SelectOption[];
  onValueChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
  buttonClassName?: string;
  menuClassName?: string;
  labelClassName?: string;
  placement?: "top" | "bottom";
  /** Optional title shown on the trigger; defaults to the selected option label. */
  title?: string;
  /** Optional footer rendered below options; receives a close helper. */
  menuFooter?: (api: { close: () => void }) => ReactNode;
  /** Optional panel shown beside the menu while an option is hovered or focused. */
  optionAside?: (option: SelectOption) => ReactNode;
  /** Opens the menu each time this number changes to a positive value, so a caller can open it without a click. */
  openSignal?: number;
}

/** Handles select. */
export function Select(props: SelectProps) {
  const generatedId = useId();
  const controlId = props.id ?? generatedId;
  const listboxId = `${controlId}-listbox`;
  const labelId = `${controlId}-label`;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [activeValue, setActiveValue] = useState(props.value);
  const [hoveredValue, setHoveredValue] = useState<string | null>(null);
  const [hoveredTop, setHoveredTop] = useState(0);

  const enabledOptions = useMemo(() => props.options.filter((option) => !option.disabled), [props.options]);
  const selectedOption = props.options.find((option) => option.value === props.value);
  const activeOption = props.options.find((option) => option.value === activeValue && !option.disabled);
  const hoveredOption = props.options.find((option) => option.value === hoveredValue && !option.disabled);
  const aside = hoveredOption ? props.optionAside?.(hoveredOption) : null;
  // Starts at the value the select mounted with, so a remount never opens the menu by itself.
  const seenOpenSignal = useRef(props.openSignal ?? 0);

  useEffect(() => {
    const signal = props.openSignal ?? 0;
    if (signal === seenOpenSignal.current) return;
    seenOpenSignal.current = signal;
    if (signal > 0 && !props.disabled) {
      setOpen(true);
      // Arrow keys and Enter then move through the options, as after a click on the trigger.
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, [props.openSignal, props.disabled]);

  useEffect(() => {
    if (!open) {
      setHoveredValue(null);
      return;
    }

    setActiveValue(props.value || enabledOptions[0]?.value || "");

    const closeOnOutsideClick = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };

    document.addEventListener("mousedown", closeOnOutsideClick);
    return () => document.removeEventListener("mousedown", closeOnOutsideClick);
  }, [enabledOptions, open, props.value]);

  useEffect(() => {
    const menu = menuRef.current;
    const option = menu?.querySelector(".select-control__option--active");
    if (!menu || !option || menu.scrollHeight <= menu.clientHeight) return;

    const menuTop = menu.getBoundingClientRect().top + menu.clientTop;
    const menuBottom = menuTop + menu.clientHeight;
    const bounds = option.getBoundingClientRect();
    if (bounds.top < menuTop) menu.scrollTop += bounds.top - menuTop;
    else if (bounds.bottom > menuBottom) menu.scrollTop += bounds.bottom - menuBottom;
  }, [open, activeValue]);

  function showOptionAside(option: SelectOption, element: HTMLButtonElement) {
    const menuTop = menuRef.current?.getBoundingClientRect().top ?? 0;
    setHoveredTop(element.getBoundingClientRect().top - menuTop);
    setHoveredValue(option.value);
  }

  function moveActive(step: 1 | -1) {
    if (!enabledOptions.length) return;

    const currentIndex = Math.max(
      0,
      enabledOptions.findIndex((option) => option.value === (activeOption?.value ?? props.value))
    );
    const nextIndex = (currentIndex + step + enabledOptions.length) % enabledOptions.length;
    const nextOption = enabledOptions[nextIndex];
    if (nextOption) {
      setActiveValue(nextOption.value);
    }
  }

  function selectValue(nextValue: string) {
    const nextOption = props.options.find((option) => option.value === nextValue);
    if (!nextOption || nextOption.disabled) return;

    props.onValueChange(nextValue);
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  }

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (props.disabled) return;

    if (event.key === "ArrowDown") {
      event.preventDefault();
      setOpen(true);
      moveActive(1);
      return;
    }

    if (event.key === "ArrowUp") {
      event.preventDefault();
      setOpen(true);
      moveActive(-1);
      return;
    }

    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (open) {
        selectValue(activeOption?.value ?? props.value);
      } else {
        setOpen(true);
      }
    }
  }

  let previousGroupLabel: string | undefined;

  return (
    <div
      ref={rootRef}
      className={`select-control select-control--placement-${props.placement ?? "bottom"} ${props.className ?? ""}`}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      }}
    >
      {props.label && (
        <span id={labelId} className={props.labelClassName ?? "select-control__label"}>
          {props.label}
        </span>
      )}
      {props.name && <input type="hidden" name={props.name} value={props.value} />}
      <button
        ref={triggerRef}
        id={controlId}
        type="button"
        className={`select-control__button ${
          selectedOption?.disabled ? "select-control__button--disabled-value " : ""
        }${props.buttonClassName ?? ""}`}
        role="combobox"
        aria-controls={listboxId}
        aria-activedescendant={open && activeOption ? `${listboxId}-option-${props.options.indexOf(activeOption)}` : undefined}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={props.ariaLabel}
        aria-labelledby={props.label ? `${labelId} ${controlId}` : undefined}
        title={props.title ?? selectedOption?.label}
        disabled={props.disabled}
        onClick={() => setOpen((value) => !value)}
        onKeyDown={handleKeyDown}
      >
        <span className="select-control__selection">
          {selectedOption?.icon && (
            <span className="select-control__option-icon" aria-hidden="true">{selectedOption.icon}</span>
          )}
          <span className={`select-control__value ${selectedOption ? "" : "select-control__value--placeholder"}`}>
            {selectedOption?.selectedLabel ?? selectedOption?.label ?? props.placeholder ?? ""}
          </span>
        </span>
        <ChevronDown size={16} strokeWidth={2.2} className="select-control__icon" aria-hidden="true" />
      </button>
      {open && (
        <div
          ref={menuRef}
          className={`select-control__menu ${props.menuClassName ?? ""}`}
          onMouseLeave={() => setHoveredValue(null)}
        >
          <div id={listboxId} className="select-control__options" role="listbox" aria-labelledby={props.label ? labelId : undefined}>
            {props.options.map((option, index) => {
              const showGroupLabel = Boolean(option.groupLabel && option.groupLabel !== previousGroupLabel);
              previousGroupLabel = option.groupLabel;

              return (
                <div key={option.value}>
                  {showGroupLabel && <div className="select-control__group-label">{option.groupLabel}</div>}
                  <button
                    id={`${listboxId}-option-${index}`}
                    type="button"
                    role="option"
                    aria-selected={option.value === props.value}
                    disabled={option.disabled}
                    className={`select-control__option ${
                      option.value === props.value ? "select-control__option--selected" : ""
                    } ${option.value === activeValue ? "select-control__option--active" : ""}`}
                    onMouseEnter={(event) => showOptionAside(option, event.currentTarget)}
                    onFocus={(event) => showOptionAside(option, event.currentTarget)}
                    onClick={() => selectValue(option.value)}
                  >
                    <span className="select-control__option-content">
                      {option.icon && (
                        <span className="select-control__option-icon" aria-hidden="true">{option.icon}</span>
                      )}
                      <span className="select-control__option-label">{option.label}</span>
                    </span>
                    {option.value === props.value && !option.disabled && (
                      <Check size={14} strokeWidth={2.6} className="select-control__option-check" aria-hidden="true" />
                    )}
                  </button>
                </div>
              );
            })}
          </div>
          {props.menuFooter?.({ close: () => setOpen(false) })}
          {aside && (
            <div className="select-control__aside" style={{ top: hoveredTop }}>
              {aside}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
