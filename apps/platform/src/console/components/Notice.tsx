import { useEffect, useState } from 'react';

/**
 * 提示条。
 *
 * 规矩(用户提过):**「已保存 / 已发现」这类提示不能只有一行字** ——
 * 必须带一个**可点的确认入口**,让人能立刻跳到该去的地方。
 * 所以每条 notice 都带一个 action(按钮),而不是让人自己在列表里找。
 */

export interface NoticeAction {
  label: string;
  onClick: () => void;
}

export interface Notice {
  id: number;
  text: string;
  tone: 'ok' | 'warn' | 'error';
  action?: NoticeAction;
}

let seq = 0;

export function makeNotice(text: string, tone: Notice['tone'], action?: NoticeAction): Notice {
  seq += 1;
  return { id: seq, text, tone, ...(action ? { action } : {}) };
}

export function NoticeBar(props: {
  notice: Notice | null;
  onDismiss: () => void;
  /** 自动消失的毫秒数;0 = 不自动消失(错误一般常驻) */
  autoHideMs?: number;
}) {
  const [visible, setVisible] = useState(props.notice);
  useEffect(() => {
    setVisible(props.notice);
    if (!props.notice) return;
    const ms = props.autoHideMs ?? (props.notice.tone === 'error' ? 0 : 8000);
    if (ms <= 0) return;
    const timer = window.setTimeout(() => setVisible(null), ms);
    return () => window.clearTimeout(timer);
  }, [props.notice, props.autoHideMs]);

  if (!visible) return null;
  return (
    <div className={'notice notice-' + visible.tone} role="status">
      <span className="notice-text">{visible.text}</span>
      {visible.action ? (
        <button
          type="button"
          className="notice-action"
          onClick={() => {
            visible.action?.onClick();
          }}
        >
          {visible.action.label}
        </button>
      ) : null}
      <button type="button" className="notice-x" onClick={props.onDismiss} aria-label="关闭提示">
        ×
      </button>
    </div>
  );
}
