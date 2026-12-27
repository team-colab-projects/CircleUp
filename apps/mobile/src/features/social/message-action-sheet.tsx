import Feather from '@expo/vector-icons/Feather';
import { Alert, Modal, Pressable, SafeAreaView, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { ChatEntry } from '@circleup/generated/web/groups/v1/groups_pb';
import { previewMessageBody } from '@circleup/circles';
import { DiscordAvatar, DiscordIconButton } from '../../components/discord-ui';
import { mobileColors as c } from '../mobile-styles';

type MessageAction = (message: ChatEntry) => void;

export function MessageActionSheet({
  message, disabled, canEdit, onClose, onReply, onEdit, onDelete, onProfile,
}: {
  message?: ChatEntry;
  disabled?: boolean;
  canEdit?: boolean;
  onClose: () => void;
  onReply: MessageAction;
  onEdit: MessageAction;
  onDelete: MessageAction;
  onProfile?: MessageAction;
}) {
  if (!message) return null;

  function select(action: MessageAction) {
    if (!message) return;
    onClose();
    requestAnimationFrame(() => action(message));
  }

  return (
    <Modal visible transparent onRequestClose={onClose}>
      <View style={styles.overlay}>
        <Pressable style={StyleSheet.absoluteFill} accessible={false} onPress={onClose} />
        <SafeAreaView accessibilityViewIsModal style={styles.sheet}>
          <View style={styles.header}>
            <Text accessibilityRole="header" style={styles.title}>Message actions</Text>
            <DiscordIconButton name="x" label="Close message actions" onPress={onClose} />
          </View>
          <ScrollView bounces={false} contentContainerStyle={styles.content}>
            <View style={styles.preview}>
              <DiscordAvatar name={message.author} size={36} />
              <View style={styles.previewText}>
                <Text style={styles.author} numberOfLines={1}>{message.author}</Text>
                <Text style={styles.body} numberOfLines={2}>
                  {message.photoId && message.body === 'Photo' ? 'Photo attachment' : previewMessageBody(message.body)}
                </Text>
              </View>
            </View>
            <View style={styles.actions}>
              <Action icon="corner-up-left" label="Reply" disabled={disabled} onPress={() => select(onReply)} />
              {canEdit && <Action icon="edit-2" label="Edit message" disabled={disabled} onPress={() => select(onEdit)} />}
              {onProfile && <Action icon="user" label="View profile" onPress={() => select(onProfile)} />}
              {message.canDelete && (
                <Action icon="trash-2" label="Delete message" destructive disabled={disabled} onPress={() => {
                  select(item => Alert.alert('Delete message?', 'This removes the message for everyone.', [
                    { text: 'Cancel', style: 'cancel' },
                    { text: 'Delete', style: 'destructive', onPress: () => onDelete(item) },
                  ]));
                }} />
              )}
            </View>
          </ScrollView>
        </SafeAreaView>
      </View>
    </Modal>
  );
}

function Action({ icon, label, disabled, destructive, onPress }: {
  icon: keyof typeof Feather.glyphMap;
  label: string;
  disabled?: boolean;
  destructive?: boolean;
  onPress: () => void;
}) {
  const color = destructive ? c.danger : c.ink;
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled}
      style={({ pressed }) => [styles.action, pressed && styles.pressed, disabled && styles.disabled]} onPress={onPress}>
      <Feather name={icon} size={20} color={color} accessible={false} />
      <Text style={[styles.actionLabel, { color }]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0, 0, 0, 0.55)' },
  sheet: {
    maxHeight: '85%',
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    borderTopWidth: 1,
    borderColor: c.divider,
    backgroundColor: c.surface,
  },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginHorizontal: 16, marginTop: 6 },
  title: { flex: 1, color: c.ink, fontSize: 17, fontWeight: '700' },
  content: { gap: 12, paddingTop: 4, paddingHorizontal: 16, paddingBottom: 16 },
  preview: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12, borderRadius: 12, backgroundColor: c.dock },
  previewText: { flex: 1, minWidth: 0, gap: 2 },
  author: { color: c.ink, fontSize: 14, fontWeight: '700' },
  body: { color: c.secondary, fontSize: 14 },
  actions: { backgroundColor: c.dock, borderRadius: 12, overflow: 'hidden', padding: 4 },
  action: { flexDirection: 'row', alignItems: 'center', minHeight: 50, gap: 12, paddingHorizontal: 12, paddingVertical: 10, borderRadius: 8 },
  actionLabel: { flex: 1, fontSize: 16, fontWeight: '600' },
  pressed: { backgroundColor: c.hover },
  disabled: { opacity: 0.5 },
});
