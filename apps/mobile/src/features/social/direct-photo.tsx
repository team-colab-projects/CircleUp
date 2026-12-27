import { useEffect, useState } from 'react';
import { ActivityIndicator, Image, Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import type { Photo } from '@circleup/generated/web/media/v1/media_pb';
import { DiscordIconButton } from '../../components/discord-ui';
import { mediaClient } from '../auth/grpc';
import { mobileColors as c } from '../mobile-styles';

export function DirectPhoto({ peerId, photoId, accessToken }: {
  peerId: string;
  photoId: string;
  accessToken: string;
}) {
  const [photo, setPhoto] = useState<Photo>();
  const [preview, setPreview] = useState(false);
  const [failed, setFailed] = useState(false);
  const [revision, retry] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    void mediaClient.getDirectPhoto({ peerId, assetId: photoId }, {
      headers: { Authorization: `Bearer ${accessToken}` }, signal: controller.signal,
    }).then(result => {
      if (!controller.signal.aborted) {
        setPhoto(result.photo);
        setFailed(!result.photo);
      }
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [accessToken, peerId, photoId, preview, revision]);

  const retryPhoto = () => {
    setPhoto(undefined);
    retry(value => value + 1);
  };
  if (failed || !photo) {
    return failed ? (
      <Pressable accessibilityRole="button" accessibilityLabel="Retry loading photo" style={s.retry} onPress={retryPhoto}>
        <Text style={s.link}>Photo unavailable. Tap to retry.</Text>
      </Pressable>
    ) : <View style={s.thumbnail}><ActivityIndicator accessibilityLabel="Loading photo" color={c.secondary} /></View>;
  }

  return (
    <>
      <Pressable accessibilityRole="button" accessibilityLabel="Open photo" style={s.thumbnail} onPress={() => setPreview(true)}>
        <Image accessible={false} source={{ uri: photo.thumbnail || photo.url }} style={StyleSheet.absoluteFill} onError={() => setFailed(true)} />
      </Pressable>
      <Modal visible={preview} presentationStyle="fullScreen" onRequestClose={() => setPreview(false)}>
        <View accessibilityViewIsModal style={s.preview}>
          <View style={s.header}>
            <Text accessibilityRole="header" style={s.title}>Photo</Text>
            <DiscordIconButton name="x" label="Close photo" onPress={() => setPreview(false)} />
          </View>
          <Image accessibilityLabel="Shared photo" source={{ uri: photo.url }} resizeMode="contain" style={s.full} />
        </View>
      </Modal>
    </>
  );
}

const s = StyleSheet.create({
  thumbnail: { marginTop: 6, width: '100%', maxWidth: 280, aspectRatio: 4 / 3, borderRadius: 12, backgroundColor: c.surface, overflow: 'hidden', justifyContent: 'center' },
  retry: { minHeight: 44, justifyContent: 'center' },
  link: { color: c.link },
  preview: { flex: 1, backgroundColor: c.rail, padding: 12 },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  title: { color: c.ink, fontWeight: '700', fontSize: 16 },
  full: { flex: 1, width: '100%' },
});
