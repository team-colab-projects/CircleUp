import { useEffect, useState } from 'react';
import { loadBatchedPhoto } from '@circleup/circles';
import type { Photo } from '@circleup/generated/web/media/v1/media_pb';
import { mediaClient } from '../auth/grpc';
import { albumUrl } from '../groups/album-url';
import styles from './social.module.css';

export function DirectPhoto({ peerId, photoId }: { peerId: string; photoId: string }) {
  const [photo, setPhoto] = useState<Photo>();
  const [failed, setFailed] = useState(false);
  const [revision, retry] = useState(0);

  useEffect(() => {
    let active = true;
    setFailed(false);
    void loadBatchedPhoto({
      client: mediaClient,
      scope: { kind: 'direct', id: peerId },
      assetId: photoId,
    })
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
  }, [peerId, photoId, revision]);

  if (failed) return <button type="button" onClick={() => retry(value => value + 1)}>Retry photo</button>;
  if (!photo) return <small role="status">Loading photo…</small>;

  return (
    <a
      className={styles.directPhoto}
      aria-label="Open shared photo"
      href={albumUrl(photo.previewUrl || photo.url)}
      target="_blank"
      rel="noreferrer"
    >
      <img
        src={albumUrl(photo.thumbnail || photo.previewUrl || photo.url)}
        alt="Photo shared in this conversation"
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
      />
    </a>
  );
}
