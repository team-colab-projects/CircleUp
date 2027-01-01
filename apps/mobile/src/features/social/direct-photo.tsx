import { useEffect, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { Image } from 'expo-image';
import { loadBatchedPhoto } from '@circleup/circles';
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
    let active = true;
    setFailed(false);
    void loadBatchedPhoto({
      client: mediaClient,
      scope: { kind: 'direct', id: peerId },
      assetId: photoId,
      headers: { Authorization: `Bearer ${accessToken}` },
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
  }, [accessToken, peerId, photoId, revision]);

  const retryPhoto = () => {
    setPhoto(undefined);
    retry(value => value + 1);
  };
  if (failed || !photo) {
    return failed ? (
      <Pressable accessibilityRole="button" accessibilityLabel="Retry loading photo" style={s.retry} onPress={retryPhoto}>
        <Text style={s.link}>Photo unavailable. Tap to retry.</Text>
      </Pressable>
    ) : (
      <View style={s.thumbnail}>
        <ActivityIndicator accessibilityLabel="Loading photo" color={c.secondary} />
      </View>
    );
  }

  const thumbUri = photo.thumbnail || photo.previewUrl || photo.url;
  const fullUri = photo.previewUrl || photo.url;

  return (
    <>
      <Pressable accessibilityRole="button" accessibilityLabel="Open photo" style={s.thumbnail} onPress={() => setPreview(true)}>
        <Image
          accessible={false}
          source={{ uri: thumbUri }}
          cachePolicy="memory-disk"
          contentFit="cover"
          style={StyleSheet.absoluteFill}
          onError={() => setFailed(true)}
        />
      </Pressable>
      <Modal visible={preview} presentationStyle="fullScreen" onRequestClose={() => setPreview(false)}>
        <View accessibilityViewIsModal style={s.preview}>
          <View style={s.header}>
            <Text accessibilityRole="header" style={s.title}>Photo</Text>
            <DiscordIconButton name="x" label="Close photo" onPress={() => setPreview(false)} />
          </View>
          <Image
            accessibilityLabel="Shared photo"
            source={{ uri: fullUri }}
            placeholder={thumbUri ? { uri: thumbUri } : undefined}
            cachePolicy="memory-disk"
            contentFit="contain"
            style={s.full}
          />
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
