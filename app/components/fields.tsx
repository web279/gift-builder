/* eslint-disable @typescript-eslint/no-explicit-any */
// Thin React wrappers around Polaris web components.
// React 18 does not forward custom-element `change` events to `onChange`, so we attach
// native listeners through a ref. Boolean attributes are only spread when true, because
// React 18 would otherwise render them as the string "false".
import { useEffect, useRef } from "react";

function useNativeEvents(
  onValue: (el: any) => void,
  events: string[] = ["input", "change"],
) {
  const ref = useRef<any>(null);
  const handler = useRef(onValue);
  // Keep the latest callback without re-binding DOM listeners.
  useEffect(() => {
    handler.current = onValue;
  });

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const listener = () => handler.current(el);
    events.forEach((e) => el.addEventListener(e, listener));
    return () => events.forEach((e) => el.removeEventListener(e, listener));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return ref;
}

const flag = (name: string, on?: boolean) => (on ? { [name]: true } : {});

interface BaseProps {
  label: string;
  details?: string;
  error?: string;
}

export function TextField(
  props: BaseProps & {
    value: string;
    onChange: (v: string) => void;
    placeholder?: string;
    multiline?: boolean;
    disabled?: boolean;
  },
) {
  const ref = useNativeEvents((el) => props.onChange(el.value ?? ""));
  const common = {
    ref,
    label: props.label,
    value: props.value,
    ...(props.details ? { details: props.details } : {}),
    ...(props.error ? { error: props.error } : {}),
    ...(props.placeholder ? { placeholder: props.placeholder } : {}),
    ...flag("disabled", props.disabled),
  };
  return props.multiline ? (
    <s-text-area {...(common as any)} rows={3} />
  ) : (
    <s-text-field {...(common as any)} />
  );
}

export function NumberField(
  props: BaseProps & {
    value: number;
    onChange: (v: number) => void;
    min?: number;
    max?: number;
    suffix?: string;
  },
) {
  const ref = useNativeEvents((el) => {
    const n = Number(el.value);
    props.onChange(Number.isFinite(n) ? n : 0);
  });
  return (
    <s-number-field
      ref={ref}
      label={props.label}
      value={String(props.value)}
      {...(props.details ? { details: props.details } : {})}
      {...(props.min !== undefined ? { min: props.min } : {})}
      {...(props.max !== undefined ? { max: props.max } : {})}
      {...(props.suffix ? { suffix: props.suffix } : {})}
    />
  );
}

export function SelectField(
  props: BaseProps & {
    value: string;
    onChange: (v: string) => void;
    options: { value: string; label: string }[];
  },
) {
  const ref = useNativeEvents((el) => props.onChange(el.value), ["change"]);
  return (
    <s-select
      ref={ref}
      label={props.label}
      value={props.value}
      {...(props.details ? { details: props.details } : {})}
    >
      {props.options.map((o) => (
        <s-option
          key={o.value}
          value={o.value}
          {...flag("selected", o.value === props.value)}
        >
          {o.label}
        </s-option>
      ))}
    </s-select>
  );
}

export function Checkbox(
  props: BaseProps & { checked: boolean; onChange: (v: boolean) => void },
) {
  const ref = useNativeEvents((el) => props.onChange(!!el.checked), ["change"]);
  return (
    <s-checkbox
      ref={ref}
      label={props.label}
      {...(props.details ? { details: props.details } : {})}
      {...flag("checked", props.checked)}
    />
  );
}

export function ColorField(
  props: BaseProps & { value: string; onChange: (v: string) => void },
) {
  const ref = useNativeEvents((el) => props.onChange(el.value || ""));
  return (
    <s-color-field ref={ref} label={props.label} value={props.value} />
  );
}
