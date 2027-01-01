'use client';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { randomUuid } from '../../lib/random-uuid';
import { Circles, type ActivitySection, type Kit } from '@circleup/circles';
import { transport } from '../auth/grpc';
import { albumUrl } from './album-url';
import s from './activity.module.css';
function ProgressiveImage({ url, placeholder }: { url: string; placeholder?: string }) {
  const [loaded, setLoaded] = useState('');
  useEffect(() => {
    if (!url || !placeholder) return;
    let active = true;
    const image = new window.Image();
    image.referrerPolicy = 'no-referrer';
    image.onload = () => { if (active) setLoaded(url); };
    image.src = url.startsWith('blob:') ? url : albumUrl(url);
    return () => { active = false; };
  }, [url, placeholder]);
  const src = placeholder && loaded !== url ? placeholder : url;
  return src ? <img src={src.startsWith('blob:') ? src : albumUrl(src)} alt="" referrerPolicy="no-referrer" /> : <span>Preparing photo</span>;
}
async function compressPhoto(file: File): Promise<File> {
  if (!['image/jpeg', 'image/webp', 'image/png'].includes(file.type) || file.size < 512 * 1024) return file;
  try {
    const image = await createImageBitmap(file);
    const scale = Math.min(1, 2560 / Math.max(image.width, image.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.width * scale)); canvas.height = Math.max(1, Math.round(image.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) { image.close(); return file; }
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height); image.close();
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/webp', 0.86));
    return blob && blob.size < file.size ? new File([blob], file.name.replace(/\.[^.]+$/, '') + '.webp', { type: 'image/webp' }) : file;
  } catch { return file; }
}
function pickMany(camera: boolean) {
  return new Promise<import('@circleup/circles').UploadFile[]>(resolve => {
    const input = document.createElement('input'); input.type = 'file'; input.multiple = !camera;
    input.accept = camera ? 'image/jpeg,image/png,image/webp' : 'image/jpeg,image/png,image/webp,video/mp4,video/webm,video/quicktime';
    if (camera) input.capture = 'environment';
    input.oncancel = () => resolve([]);
    input.onchange = async () => {
      const result: import('@circleup/circles').UploadFile[] = [];
      for (const original of Array.from(input.files ?? []).slice(0, 20)) {
        const file = await compressPhoto(original);
        const previewUri = file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined;
        result.push({ name: file.name, mime: file.type, size: file.size, previewUri, release: () => { if (previewUri) URL.revokeObjectURL(previewUri); }, put: (url, progress, signal) => new Promise<void>((ok, reject) => {
          if (signal?.aborted) { reject(Object.assign(new Error('Upload cancelled.'), { name: 'AbortError' })); return; }
          const xhr = new XMLHttpRequest(); xhr.open('PUT', albumUrl(url)); xhr.setRequestHeader('Content-Type', file.type);
          const onAbort = () => xhr.abort();
          signal?.addEventListener('abort', onAbort, { once: true });
          const cleanup = () => signal?.removeEventListener('abort', onAbort);
          xhr.upload.onprogress = event => { if (event.lengthComputable) progress?.(event.loaded / event.total); };
          xhr.onload = () => { cleanup(); if (xhr.status >= 200 && xhr.status < 300) ok(); else reject(new Error('Upload failed. Retry.')); };
          xhr.onabort = () => { cleanup(); reject(Object.assign(new Error('Upload cancelled.'), { name: 'AbortError' })); };
          xhr.onerror = () => { cleanup(); reject(new Error('Unable to reach storage. Retry.')); }; xhr.ontimeout = xhr.onerror; xhr.timeout = 120000; xhr.send(file);
        }) });
      }
      resolve(result);
    };
    input.click();
  });
}
const icons: Record<string, string> = {
  Expenses: 'M3 7h16v14H3z M3 7V5l13-3v5 M21 12h-6v4h6z',
  Events: 'M3 5h18v16H3z M7 3v4 M17 3v4 M3 10h18 M8 15h2 M14 15h2',
  Polls: 'M4 20v-7h3v7z M11 20V4h3v16z M18 20V9h3v11z',
  Photos: 'M3 4h18v16H3z M3 17l6-6 4 4 3-3 5 5 M15 8h1',
  group:
    'M15 20v-2a6 5 0 0 0-12 0v2 M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M16 4a3 3 0 0 1 0 6 M17 13q5 1 5 7',
};
function Icon({ name }: { name: string }) {
  return (
    <svg
      aria-hidden="true"
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={icons[name]} />
    </svg>
  );
}
function WebLightbox({
  open,
  onClose,
  onPrev,
  onNext,
  actions,
  children,
}: {
  open: boolean;
  onClose: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft' && onPrev) onPrev();
      if (e.key === 'ArrowRight' && onNext) onNext();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onPrev, onNext]);

  return (
    <dialog
      ref={ref}
      className={s.lightbox}
      aria-label="Photo viewer"
      onClose={onClose}
      onClick={e => {
        if (e.target === ref.current) onClose();
      }}
    >
      <div className={s.lightboxTopbar}>
        <div className={s.lightboxActions}>{actions}</div>
        <button
          type="button"
          className={s.lightboxClose}
          aria-label="Close photo viewer"
          onClick={onClose}
        >
          ✕
        </button>
      </div>
      <div
        className={s.lightboxStage}
        onClick={e => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        {onPrev && (
          <button
            type="button"
            className={`${s.lightboxArrow} ${s.lightboxArrowLeft}`}
            aria-label="Previous photo"
            onClick={e => {
              e.stopPropagation();
              onPrev();
            }}
          >
            ←
          </button>
        )}
        <div className={s.lightboxMedia}>{children}</div>
        {onNext && (
          <button
            type="button"
            className={`${s.lightboxArrow} ${s.lightboxArrowRight}`}
            aria-label="Next photo"
            onClick={e => {
              e.stopPropagation();
              onNext();
            }}
          >
            →
          </button>
        )}
      </div>
    </dialog>
  );
}
const ui: Kit = {
  Avatar: ({ name, group }) => (
    <span
      aria-hidden="true"
      className={group ? s.group : s.avatar}
      style={
        group
          ? undefined
          : {
              background: ['#473957', '#234858', '#55412d', '#244b40'][
                name.length % 4
              ],
            }
      }
    >
      {group ? <Icon name="group" /> : name.slice(0, 1).toUpperCase()}
    </span>
  ),
  DateBadge: ({ day, month }) => (
    <span className={s.date}>
      <b>{month}</b>
      {day}
    </span>
  ),
  Choice: ({ label, count, percent, checked, disabled, on }) => (
    <button
      type="button"
      className={s.choice}
      aria-pressed={checked}
      disabled={disabled}
      onClick={on}
    >
      <span className={s.mark} aria-hidden="true">
        {checked ? '✓' : ''}
      </span>
      <span>{label}</span>
      <span className={s.stat}>
        {count} · {percent}%
      </span>
      <span className={s.track}>
        <span style={{ width: percent + '%' }} />
      </span>
    </button>
  ),
  Section: ({ visible, children }) => (
    <section className={s.section} hidden={!visible}>
      {children}
    </section>
  ),
  Box: ({ children, kind }) => (
    <div className={s[kind || 'stack']}>{children}</div>
  ),
  Label: ({ children, kind }) => (
    <div
      className={s[kind || 'label']}
      role={kind === 'error' ? 'alert' : kind === 'good' ? 'status' : undefined}
    >
      {children}
    </div>
  ),
  Field: ({ name, value, set, type, hint }) => (
    <label>
      {name}
      <input
        value={value}
        placeholder={hint}
        type={type === 'date' ? 'datetime-local' : 'text'}
        inputMode={type === 'decimal' ? 'decimal' : undefined}
        onChange={(e) => set(e.target.value)}
      />
    </label>
  ),
  Button: ({ label, on, disabled, danger, selected, tab, primary }) => (
    <button
      type="button"
      aria-pressed={selected}
      disabled={disabled}
      className={
        tab ? s.tab : primary ? s.primary : danger ? s.danger : undefined
      }
      onClick={on}
    >
      {tab && <Icon name={label} />}
      {label}
    </button>
  ),
  Photo: ({ url, label, on, full, contentType, placeholder }) => contentType?.startsWith('video/') && full ? (
    <video src={albumUrl(url)} controls playsInline className={s.lightboxVideo} />
  ) : full ? (
    <div className={s.full}>
      <ProgressiveImage url={url} placeholder={placeholder} />
    </div>
  ) : (
    <button
      type="button"
      aria-label={label}
      className={s.photo}
      onClick={on}
    >
      {contentType?.startsWith('video/') ? 'Video' : <ProgressiveImage url={url} placeholder={placeholder} />}
      {label.startsWith('Album') ? <span>Cover</span> : null}
    </button>
  ),
  Lightbox: WebLightbox,
  pickMany,
  preload: url => { if (url) { const image = new window.Image(); image.referrerPolicy = 'no-referrer'; image.src = url.startsWith('blob:') ? url : albumUrl(url); } },
  download: url => { const link = document.createElement('a'); link.href = albumUrl(url); link.target = '_blank'; link.rel = 'noopener noreferrer'; link.download = ''; link.click(); },
  confirm: async (message) => window.confirm(message),
  pick: (camera) =>
    new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = camera ? 'image/jpeg,image/png,image/webp' : 'image/jpeg,image/png,image/webp,video/mp4,video/webm,video/quicktime';
      if (camera) input.capture = 'environment';
      input.oncancel = () => resolve(undefined);
      input.onchange = () => {
        const f = input.files?.[0];
        resolve(
          f
            ? {
                name: f.name,
                size: f.size,
                mime: f.type,
                async put(url) {
                  const result = await fetch(albumUrl(url), {
                    method: 'PUT',
                    headers: { 'content-type': f.type },
                    body: f,
                    credentials: 'omit',
                    referrerPolicy: 'no-referrer',
                  }).catch(() => {
                    throw new Error('Could not reach photo storage. Check your connection and try again.');
                  });
                  if (!result.ok)
                    throw Error(
                      'Photo upload failed. Check the storage connection.',
                    );
                },
              }
            : undefined,
        );
      };
      input.click();
    }),
};
export function GroupActivity({ groupId, section, onSectionChange, onEventCall }: {
  groupId?: string;
  section?: ActivitySection;
  onSectionChange?: (section: ActivitySection) => void;
  onEventCall?: (callId: string) => void;
}) {
  return (
    <div className={s.frame}>
      <Circles key={groupId} ui={ui} transport={transport} uuid={randomUuid} groupId={groupId} section={section} onSectionChange={onSectionChange} onEventCall={onEventCall} />
    </div>
  );
}
