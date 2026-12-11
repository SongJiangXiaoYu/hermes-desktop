import { useEffect, useRef, useState } from 'react';

/**
 * 自绘下拉(组件名 Picker)。
 *
 * **不许用原生 select 元素 / datalist 元素**:原生弹窗是系统样式,
 * 跟整套玻璃质感界面完全不搭(用户明确提过这一点)。
 * 组件名也不叫 Select —— 免得验收时用 grep 找原生下拉,把自绘的组件也算进去。
 */

export interface PickerOption {
  value: string;
  label: string;
  hint?: string;
}

export function Picker(props: {
  options: PickerOption[];
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  label?: string;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; width: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  const current = props.options.find((o) => o.value === props.value);

  const toggle = (): void => {
    if (props.disabled) return;
    if (!open) {
      const r = btnRef.current?.getBoundingClientRect();
      if (r) setPos({ top: r.bottom + 6, left: r.left, width: r.width });
    }
    setOpen((v) => !v);
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent): void => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className={'psel' + (props.compact ? ' compact' : '')} ref={rootRef}>
      {props.label ? <span className="psel-label">{props.label}</span> : null}
      <button
        ref={btnRef}
        type="button"
        className="psel-btn"
        disabled={props.disabled}
        onClick={toggle}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <span className="psel-value">{current?.label ?? props.placeholder ?? '请选择'}</span>
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <path d="M2.5 4.5 L6 8 L9.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && pos ? (
        <div className="psel-pop" role="listbox" style={{ top: pos.top, left: pos.left, minWidth: pos.width }}>
          {props.options.map((o) => {
            const active = o.value === props.value;
            return (
              <button
                type="button"
                key={o.value}
                className={'psel-item' + (active ? ' on' : '')}
                role="option"
                aria-selected={active}
                onClick={() => {
                  props.onChange(o.value);
                  setOpen(false);
                }}
              >
                <span className="psel-item-main">
                  <span className="psel-item-label">{o.label}</span>
                  {o.hint ? <span className="psel-item-hint">{o.hint}</span> : null}
                </span>
                {active ? (
                  <svg width="13" height="13" viewBox="0 0 13 13" aria-hidden="true">
                    <path d="M2.5 6.8 L5 9.2 L10.5 3.6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
