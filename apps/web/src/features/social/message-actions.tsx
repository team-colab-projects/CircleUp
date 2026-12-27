import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import styles from './message-actions.module.css';

const icons = {
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  reply: 'm9 10-5 5 5 5M4 15h9a6 6 0 0 0 0-12h-1',
  edit: 'm14 5 5 5M4 20l5-1L20 8a2 2 0 0 0 0-3l-1-1a2 2 0 0 0-3 0L5 15z',
  delete: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 10v6m4-6v6',
};

function ActionIcon({ name }: { name: keyof typeof icons }) {
  return (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth={name === 'more' ? 3 : 1.7} strokeLinecap="round" strokeLinejoin="round">
      <path d={icons[name]} />
    </svg>
  );
}

export function MessageActions({
  children, className, style, disabled, onReply, onEdit, onDelete,
}: {
  children: ReactNode;
  className: string;
  style?: CSSProperties;
  disabled?: boolean;
  onReply: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
}) {
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);

  function close(restoreFocus = false) {
    menu.current?.hidePopover();
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
  }

  function show(x?: number, y?: number) {
    const panel = menu.current;
    const button = trigger.current;
    if (disabled || !panel || !button) return;
    if (panel.matches(':popover-open')) {
      close(true);
      return;
    }

    const anchor = button.getBoundingClientRect();
    panel.style.visibility = 'hidden';
    panel.showPopover();
    const { width, height } = panel.getBoundingClientRect();
    const bottom = y ?? anchor.bottom + 4;
    const above = (y ?? anchor.top) - height - 4;
    panel.style.left = Math.max(8, Math.min(x ?? anchor.right - width, window.innerWidth - width - 8)) + 'px';
    panel.style.top = Math.max(8, bottom + height <= window.innerHeight - 8 ? bottom : above) + 'px';
    panel.style.visibility = '';
    panel.querySelector('button')?.focus({ preventScroll: true });
  }

  useEffect(() => {
    if (!open) return;
    const dismiss = () => menu.current?.hidePopover();
    const dismissOnScroll = (event: Event) => {
      if (!(event.target instanceof Node) || !menu.current?.contains(event.target)) dismiss();
    };
    window.addEventListener('resize', dismiss);
    window.addEventListener('scroll', dismissOnScroll, true);
    return () => {
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('scroll', dismissOnScroll, true);
    };
  }, [open]);

  function run(action: () => void) {
    close(true);
    action();
  }

  return (
    <div data-message className={className + ' ' + styles.row} style={style} data-menu-open={open || undefined}
      onContextMenu={event => {
        if (disabled || event.defaultPrevented || event.target instanceof Element && event.target.closest('a, img, video')) return;
        event.preventDefault();
        show(event.clientX, event.clientY);
      }}>
      {children}
      <button ref={trigger} className={styles.trigger} type="button" aria-label="Message actions"
        aria-haspopup="menu" aria-expanded={open} aria-controls={id} title="Message actions" disabled={disabled}
        onClick={() => show()}
        onKeyDown={event => {
          if (event.key === 'ArrowDown' && !open) {
            event.preventDefault();
            show();
          }
        }}>
        <ActionIcon name="more" />
      </button>
      <div ref={menu} id={id} className={styles.panel} popover="auto" role="menu" aria-label="Message actions"
        onToggle={event => setOpen(event.currentTarget.matches(':popover-open'))}
        onKeyDown={event => {
          if (event.key === 'Escape' || event.key === 'Tab') {
            if (event.key === 'Escape') event.preventDefault();
            close(true);
            return;
          }
          if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
          const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
          const index = items.findIndex(item => item === document.activeElement);
          const step = event.key === 'ArrowDown' ? 1 : -1;
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + step + items.length) % items.length;
          event.preventDefault();
          items[next]?.focus();
        }}>
        <button role="menuitem" tabIndex={-1} type="button" disabled={disabled} onClick={() => run(onReply)}>
          <ActionIcon name="reply" /> Reply
        </button>
        {onEdit && (
          <button role="menuitem" tabIndex={-1} type="button" disabled={disabled} onClick={() => run(onEdit)}>
            <ActionIcon name="edit" /> Edit message
          </button>
        )}
        {onDelete && (
          <button role="menuitem" tabIndex={-1} type="button" className={styles.danger} disabled={disabled} onClick={() => run(onDelete)}>
            <ActionIcon name="delete" /> Delete message
          </button>
        )}
      </div>
    </div>
  );
}
