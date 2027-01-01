import { Circles, type ActivitySection, type Kit } from '@circleup/circles';
import { Alert, Linking, Modal, Pressable, Text, TextInput, View } from 'react-native';
import { Image as ExpoImage } from 'expo-image';
import { pickMedia, pickAlbumMedia } from './pick-media';
import { randomUUID } from 'expo-crypto';
import { transport } from '../auth/grpc';
import { mobileColors } from '../mobile-styles';
import { DiscordAvatar } from '../../components/discord-ui';
const ui: Kit = {
  Avatar: ({ name, group }) => (
    <DiscordAvatar name={name} size={40} squircle={group} color={group ? mobileColors.primary : undefined} />
  ),
  DateBadge: ({ month, day }) => (
    <View
      style={{
        alignItems: 'center',
        padding: 9,
        borderRadius: 12,
        minWidth: 54,
        backgroundColor: mobileColors.primaryMuted,
      }}
    >
      <Text style={{ color: mobileColors.link, fontSize: 11, fontWeight: '700' }}>
        {month}
      </Text>
      <Text style={{ fontSize: 22, fontWeight: '600', color: mobileColors.ink }}>
        {day}
      </Text>
    </View>
  ),
  Choice: ({ label, percent, count, checked, disabled, on }) => (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ checked, disabled }}
      disabled={disabled}
      onPress={on}
      style={{ gap: 8, paddingVertical: 6 }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <View
          style={{
            width: 20,
            height: 20,
            borderWidth: 2,
            borderColor: checked ? mobileColors.link : mobileColors.inputBorder,
            borderRadius: 10,
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: checked ? mobileColors.primary : mobileColors.surface,
          }}
        >
          <Text style={{ color: 'white', fontSize: 12 }}>
            {checked ? '✓' : ''}
          </Text>
        </View>
        <Text style={{ color: mobileColors.ink, fontSize: 16, flex: 1 }}>{label}</Text>
        <Text style={{ color: mobileColors.secondary }}>
          {count} · {percent}%
        </Text>
      </View>
      <View
        style={{
          backgroundColor: mobileColors.primaryMuted,
          height: 7,
          marginLeft: 30,
          borderRadius: 4,
        }}
      >
        <View
          style={{
            width: (percent + '%') as `${number}%`,
            height: 7,
            borderRadius: 4,
            backgroundColor: mobileColors.primary,
          }}
        />
      </View>
    </Pressable>
  ),
  Section: ({ visible, children }) => (
    <View style={{ display: visible ? 'flex' : 'none', gap: 14 }}>
      {children}
    </View>
  ),
  Box: ({ kind, children }) => {
    const row = ['row', 'bar', 'entry', 'between', 'gallery', 'eventFilters', 'eventFooter'].includes(
      kind || '',
    );
    const card = kind === 'card' || kind === 'list' || kind === 'eventCard';
    return (
      <View
        style={{
          flexDirection: row ? 'row' : 'column',
          alignItems: row ? 'center' : 'stretch',
          flexWrap:
            kind === 'row' || kind === 'between' || kind === 'gallery' || kind === 'eventFilters' || kind === 'eventFooter'
              ? 'wrap'
              : 'nowrap',
          justifyContent: kind === 'between' ? 'space-between' : undefined,
          gap:
            kind === 'bar'
              ? 0
              : kind === 'gallery' || kind === 'body'
                ? 3
                : row
                  ? 8
                  : 16,
          flex: kind === 'body' ? 1 : undefined,
          flexShrink: kind === 'entry' ? 1 : 0,
          padding: card ? 15 : 0,
          paddingTop: kind === 'eventFooter' ? 12 : card ? 15 : 0,
          borderTopWidth: kind === 'eventFooter' ? 1 : card ? 1 : 0,
          borderRadius: card ? 14 : 0,
          backgroundColor: card ? mobileColors.surface : 'transparent',
          borderWidth: card ? 1 : 0,
          borderColor: card || kind === 'eventFooter' ? mobileColors.divider : 'transparent',
          borderBottomWidth: kind === 'bar' ? 1 : card ? 1 : 0,
          borderBottomColor: mobileColors.divider,
        }}
      >
        {children}
      </View>
    );
  },
  Label: ({ children, kind }) => (
    <Text
      selectable
      accessibilityRole={
        kind === 'error'
          ? 'alert'
          : kind === 'heading' || kind === 'title'
            ? 'header'
            : undefined
      }
      style={{
        flexShrink: 1,
        color:
          kind === 'error'
            ? mobileColors.danger
            : kind === 'good'
              ? '#75dba1'
              : kind === 'muted'
                ? mobileColors.secondary
                : mobileColors.ink,
        fontSize:
          kind === 'value'
            ? 28
            : kind === 'title'
              ? 21
              : kind === 'heading'
                ? 18
                : 15,
        fontWeight: ['heading', 'title', 'value'].includes(kind || '')
          ? '700'
          : '400',
      }}
    >
      {children}
    </Text>
  ),
  Button: ({ label, on, disabled, selected, danger, tab, primary }) => (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled, selected }}
      disabled={disabled}
      onPress={on}
      style={{
        minHeight: 44,
        maxWidth: '100%',
        justifyContent: 'center',
        padding: tab ? 0 : 11,
        flex: tab ? 1 : undefined,
        borderBottomWidth: tab && selected ? 3 : 0,
        borderBottomColor: mobileColors.link,
        borderRadius: tab ? 0 : 6,
        opacity: disabled ? 0.6 : 1,
        backgroundColor: tab
          ? 'transparent'
          : primary
            ? mobileColors.primary
            : danger
              ? mobileColors.dangerSurface
              : selected
                ? mobileColors.primaryMuted
                : mobileColors.surface,
      }}
    >
      <Text
        style={{
          textAlign: 'center',
          fontWeight: '600',
          fontSize: tab ? 13 : 15,
          color: primary
            ? 'white'
            : danger
              ? mobileColors.danger
              : selected
                ? mobileColors.link
                : mobileColors.ink,
        }}
      >
        {label}
      </Text>
    </Pressable>
  ),
  Field: ({ name, value, set, type, hint }) => (
    <View style={{ gap: 6, minWidth: 125, flexGrow: 1, flexShrink: 1 }}>
      <Text style={{ color: mobileColors.secondary }}>{name}</Text>
      <TextInput
        accessibilityLabel={name}
        autoCapitalize="none"
        keyboardType={type === 'decimal' ? 'decimal-pad' : 'default'}
        value={value}
        placeholder={hint}
        placeholderTextColor={mobileColors.secondary}
        onChangeText={set}
        style={{
          backgroundColor: mobileColors.input,
          minHeight: 46,
          paddingHorizontal: 12,
          paddingVertical: 10,
          color: mobileColors.ink,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: mobileColors.divider,
        }}
      />
      {type === 'date' && (
        <Text style={{ color: mobileColors.secondary }}>YYYY-MM-DDTHH:mm</Text>
      )}
    </View>
  ),
  Photo: ({ label, url, on, full, contentType, placeholder }) => contentType?.startsWith('video/') && full ? (
    <Pressable accessibilityRole="button" style={{ minHeight: 44, justifyContent: 'center', padding: 12, backgroundColor: mobileColors.surface, borderRadius: 10 }}
      onPress={() => void Linking.openURL(url).catch(() => Alert.alert('Unable to open video', 'Refresh the album and try again.'))}>
      <Text style={{ color: mobileColors.link, fontWeight: '600' }}>Open video in browser</Text>
    </Pressable>
  ) : contentType?.startsWith('video/') ? (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={on}
      style={{ width: '32.4%', aspectRatio: 1,
        alignItems: 'center', justifyContent: 'center', backgroundColor: mobileColors.input, borderRadius: 8 }}>
      <Text style={{ color: mobileColors.link }}>Video</Text>
    </Pressable>
  ) : full ? (
    <ExpoImage
      source={url ? { uri: url } : undefined}
      placeholder={placeholder ? { uri: placeholder } : undefined}
      cachePolicy="memory-disk"
      contentFit="contain"
      style={{ width: '100%', height: '100%', maxHeight: 540 }}
    />
  ) : (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={on}
      style={{ width: '32.4%' }}
    >
      <ExpoImage
        source={url ? { uri: url } : undefined}
        placeholder={placeholder ? { uri: placeholder } : undefined}
        cachePolicy="memory-disk"
        contentFit="cover"
        style={{ width: '100%', aspectRatio: 1, borderRadius: 6 }}
      />
      {label.startsWith('Album') ? (
        <Text
          style={{
            position: 'absolute',
            bottom: 3,
            left: 3,
            color: 'white',
            backgroundColor: '#000a',
            padding: 3,
          }}
        >
          Cover
        </Text>
      ) : null}
    </Pressable>
  ),
  Lightbox: ({ open, onClose, onPrev, onNext, actions, children }) => (
    <Modal visible={open} transparent animationType="fade" onRequestClose={onClose}>
      <View style={{ flex: 1, backgroundColor: 'rgba(0, 0, 0, 0.92)', paddingTop: 44, paddingBottom: 24, paddingHorizontal: 12 }}>
        <View style={{ flexDirection: 'row', justifyContent: 'flex-end', marginBottom: 8 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close photo viewer"
            onPress={onClose}
            style={{ width: 40, height: 40, borderRadius: 20, backgroundColor: 'rgba(30,31,34,0.9)', alignItems: 'center', justifyContent: 'center' }}
          >
            <Text style={{ color: '#fff', fontSize: 18 }}>✕</Text>
          </Pressable>
        </View>
        <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
          {children}
          {onPrev ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Previous photo"
              onPress={onPrev}
              style={{ position: 'absolute', left: 0, width: 40, height: 40, borderRadius: 10, backgroundColor: 'rgba(30,31,34,0.85)', alignItems: 'center', justifyContent: 'center' }}
            >
              <Text style={{ color: '#fff', fontSize: 20 }}>←</Text>
            </Pressable>
          ) : null}
          {onNext ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Next photo"
              onPress={onNext}
              style={{ position: 'absolute', right: 0, width: 40, height: 40, borderRadius: 10, backgroundColor: 'rgba(30,31,34,0.85)', alignItems: 'center', justifyContent: 'center' }}
            >
              <Text style={{ color: '#fff', fontSize: 20 }}>→</Text>
            </Pressable>
          ) : null}
        </View>
        {actions ? (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 8, marginTop: 12 }}>
            {actions}
          </View>
        ) : null}
      </View>
    </Modal>
  ),
  confirm: (message) =>
    new Promise((resolve) =>
      Alert.alert(
        'CircleUp',
        message,
        [
          { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
          { text: 'Confirm', onPress: () => resolve(true) },
        ],
        { cancelable: true, onDismiss: () => resolve(false) },
      ),
    ),
  pick: pickMedia,
  pickMany: pickAlbumMedia,
  preload: url => { if (url) void ExpoImage.prefetch(url); },
  download: url => { void Linking.openURL(url); },
};
export function GroupActivity({ token, groupId, section, onSectionChange, onEventCall }: {
  token: string;
  groupId?: string;
  section?: ActivitySection;
  onSectionChange?: (section: ActivitySection) => void;
  onEventCall?: (callId: string) => void;
}) {
  return (
    <Circles key={groupId} transport={transport} token={token} ui={ui} uuid={randomUUID} groupId={groupId}
      section={section} onSectionChange={onSectionChange} onEventCall={onEventCall} />
  );
}
