'use client';

import { useEffect, useRef, useState } from 'react';
import type { Photo } from '@circleup/generated/web/media/v1/media_pb';
import { loadBatchedPhoto } from '@circleup/circles';
import { mediaClient } from '../auth/grpc';
import { albumUrl } from '../groups/album-url';
import styles from './chat-media.module.css';

export const ALLOWED_CHAT_IMAGE_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
] as const;

export interface PendingPhotoDraft {
  file: File;
  previewUrl: string;
  key: string;
  uploadId?: string;
  uploaded?: boolean;
  assetId?: string;
}

export async function uploadChatPhotoDraft({
  draft,
  groupId,
  peerId,
  onProgress,
}: {
  draft: PendingPhotoDraft;
  groupId?: string;
  peerId?: string;
  onProgress?: (next: PendingPhotoDraft) => void;
}): Promise<string> {
  if (draft.assetId) return draft.assetId;
  const mime = draft.file.type === 'image/jpg' ? 'image/jpeg' : draft.file.type;
  const maxBytes = 10 * 1024 * 1024;
  if (!ALLOWED_CHAT_IMAGE_TYPES.includes(mime as (typeof ALLOWED_CHAT_IMAGE_TYPES)[number])) {
    throw new Error('Choose a JPEG, PNG, or WebP image.');
  }
  if (!draft.file.size || draft.file.size > maxBytes) {
    throw new Error('Photos must be 10 MB or smaller.');
  }

  let uploadId = draft.uploadId;
  if (!draft.uploaded) {
    const created = await mediaClient.createUpload(
      {
        groupId: peerId ? '' : groupId || '',
        peerId: peerId || undefined,
        filename: draft.file.name || 'photo.jpg',
        sizeBytes: BigInt(draft.file.size),
        contentType: mime,
      },
      { headers: { 'idempotency-key': draft.key } },
    );
    uploadId = created.uploadId;
    const putRes = await fetch(albumUrl(created.uploadUrl), {
      method: 'PUT',
      headers: { 'Content-Type': mime },
      body: draft.file,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    }).catch(() => {
      throw new Error('Could not reach photo storage. Check your connection and retry.');
    });
    if (!putRes.ok) {
      throw new Error(`Upload failed (${putRes.status}). Please retry.`);
    }
    onProgress?.({ ...draft, uploadId, uploaded: true });
  }

  if (!uploadId) {
    throw new Error('Upload session missing. Remove and select the photo again.');
  }
  const done = await mediaClient.completeUpload(
    { uploadId },
    { headers: { 'idempotency-key': draft.key }, timeoutMs: 45_000 },
  );
  onProgress?.({ ...draft, uploadId, uploaded: true, assetId: done.assetId });
  return done.assetId;
}

export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReduced(query.matches);
    const onChange = (event: MediaQueryListEvent) => setReduced(event.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return reduced;
}

export function ChatPhotoAttachment({
  photoId,
  groupId,
  peerId,
}: {
  photoId: string;
  groupId?: string;
  peerId?: string;
}) {
  const [photo, setPhoto] = useState<Photo>();
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const [viewerOpen, setViewerOpen] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    let active = true;
    setFailed(false);
    const scope = peerId
      ? { kind: 'direct' as const, id: peerId }
      : { kind: 'group' as const, id: groupId || '' };

    void loadBatchedPhoto({ client: mediaClient, scope, assetId: photoId })
      .then(result => {
        if (active) {
          setPhoto(result);
          setFailed(!result);
        }
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [groupId, peerId, photoId, revision]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (viewerOpen && !dialog.open) dialog.showModal();
    if (!viewerOpen && dialog.open) dialog.close();
  }, [viewerOpen]);

  if (failed) {
    return (
      <div className={styles.inlineMediaWrap}>
        <small>Photo unavailable.</small>
        <button type="button" className={styles.retryLink} onClick={() => setRevision(n => n + 1)}>
          Retry photo
        </button>
      </div>
    );
  }
  if (!photo) {
    return (
      <div className={styles.photoSkeleton} role="status">
        Loading photo…
      </div>
    );
  }

  const thumbUrl = albumUrl(photo.thumbnail || photo.previewUrl || photo.url);
  const fullUrl = albumUrl(photo.previewUrl || photo.url);

  return (
    <div className={styles.inlineMediaWrap}>
      <button
        type="button"
        className={styles.photoButton}
        aria-label="Open full-size photo"
        onClick={() => setViewerOpen(true)}
      >
        <img
          src={thumbUrl}
          alt="Shared photo"
          className={styles.photoThumb}
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
        />
      </button>
      <dialog
        ref={dialogRef}
        className={styles.viewerDialog}
        aria-label="Photo viewer"
        onClose={() => setViewerOpen(false)}
        onClick={event => {
          if (event.target === dialogRef.current) setViewerOpen(false);
        }}
      >
        <div className={styles.viewerHeader}>
          <strong>Photo</strong>
          <button
            type="button"
            className={styles.viewerCloseBtn}
            aria-label="Close photo viewer"
            onClick={() => setViewerOpen(false)}
          >
            ✕
          </button>
        </div>
        {viewerOpen && (
          <div
            className={styles.viewerBody}
            onClick={event => {
              if (event.target === event.currentTarget) setViewerOpen(false);
            }}
          >
            <img src={fullUrl} alt="Shared photo full size" className={styles.viewerImg} referrerPolicy="no-referrer" />
          </div>
        )}
      </dialog>
    </div>
  );
}
