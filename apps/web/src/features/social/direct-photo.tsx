import { useEffect, useState } from 'react';
import type { Photo } from '@circleup/generated/web/media/v1/media_pb';
import { mediaClient } from '../auth/grpc';
import { albumUrl } from '../groups/album-url';
import styles from './social.module.css';

export function DirectPhoto({ peerId, photoId }: { peerId: string; photoId: string }) {
  const [photo, setPhoto] = useState<Photo>();
  const [failed, setFailed] = useState(false);
  const [revision, retry] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    void mediaClient.getDirectPhoto({ peerId, assetId: photoId }, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) {
        setPhoto(result.photo);
        setFailed(!result.photo);
      }
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [peerId, photoId, revision]);

  if (failed) return <button type="button" onClick={() => retry(value => value + 1)}>Retry photo</button>;
  if (!photo) return <small role="status">Loading photo…</small>;

  return (
    <a className={styles.directPhoto} aria-label="Open shared photo" href={albumUrl(photo.url)} target="_blank" rel="noreferrer">
      <img src={albumUrl(photo.thumbnail || photo.url)} alt="Photo shared in this conversation"
        loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
    </a>
  );
}
