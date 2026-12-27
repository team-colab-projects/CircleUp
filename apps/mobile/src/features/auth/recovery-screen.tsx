import { useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { ConnectError } from '@connectrpc/connect';
import { KeyboardSafeContainer } from '../../components/discord-ui';
import { mobileColors as c, sharedStyles as shared } from '../mobile-styles';
import { verificationClient } from './grpc';

export type RecoveryMode = 'verify-email' | 'reset-password';

function readToken(value: string) {
  const trimmed = value.trim();
  if (!trimmed.includes('://')) return trimmed;
  try {
    return new URL(trimmed).searchParams.get('token')?.trim() ?? '';
  } catch {
    return '';
  }
}

export function readRecoveryLink(value: string): { mode: RecoveryMode; token: string } | undefined {
  try {
    const url = new URL(value);
    const mode = url.hostname || url.pathname.replace(/^\//, '');
    const token = url.searchParams.get('token');
    if (url.protocol === 'circleup:' && (mode === 'verify-email' || mode === 'reset-password') && token) {
      return { mode, token };
    }
  } catch {
    return undefined;
  }
}

export function RecoveryScreen({ mode, initialEmail, initialToken, onBack }: {
  mode: RecoveryMode;
  initialEmail: string;
  initialToken?: string;
  onBack: () => void;
}) {
  const verify = mode === 'verify-email';
  const [email, setEmail] = useState(initialEmail);
  const [link, setLink] = useState(initialToken ?? '');
  const [usingLink, setUsingLink] = useState(Boolean(initialToken));
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [sent, setSent] = useState(false);
  const [complete, setComplete] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const sending = useRef(false);

  async function submit() {
    if (sending.current) return;
    const token = usingLink ? readToken(link) : '';
    if (usingLink && !token) {
      setError('Paste the link or code from your email.');
      return;
    }
    if (!usingLink && !email.trim()) {
      setError('Enter your email address.');
      return;
    }
    if (usingLink && !verify && (password.length < 6 || password !== confirm)) {
      setError(password.length < 6 ? 'Use at least 6 characters.' : 'The passwords do not match.');
      return;
    }
    sending.current = true;
    setPending(true);
    setError('');
    try {
      if (usingLink) {
        if (verify) await verificationClient.verifyEmail({ token });
        else await verificationClient.resetPassword({ token, newPassword: password });
        setLink('');
        setPassword('');
        setConfirm('');
        setComplete(true);
      } else {
        if (verify) await verificationClient.requestVerification({ email: email.trim() });
        else await verificationClient.requestPasswordReset({ email: email.trim() });
        setSent(true);
      }
    } catch (reason) {
      setError(ConnectError.from(reason).rawMessage || 'Something went wrong. Try again.');
    } finally {
      sending.current = false;
      setPending(false);
    }
  }

  function switchMode() {
    setUsingLink(!usingLink);
    setSent(false);
    setError('');
  }

  return (
    <KeyboardSafeContainer backgroundColor={c.rail}>
      <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
        <View style={s.panel}>
          <Text accessibilityRole="header" style={shared.title}>
            {complete ? (verify ? 'Email verified' : 'Password updated') : verify ? 'Verify your email' : 'Reset your password'}
          </Text>
          {complete ? <Text accessibilityLiveRegion="polite" style={shared.value}>You can now sign in to CircleUp.</Text> : (
            <>
              <Text style={shared.value}>{usingLink ? 'Use the link from your email to continue.' : 'Enter the email address you used for CircleUp.'}</Text>
              {sent && <Text accessibilityLiveRegion="polite" style={shared.noticeText}>If this address is eligible, we’ll send you a link. You can paste it here when it arrives.</Text>}
              {usingLink ? (
                <>
                  <Text style={shared.label}>Email link or code</Text>
                  <TextInput accessibilityLabel="Email link or code" autoCapitalize="none" autoCorrect={false} editable={!pending}
                    style={shared.input} value={link} onChangeText={setLink} />
                  {!verify && <>
                    <Text style={shared.label}>New password</Text>
                    <TextInput accessibilityLabel="New password" autoComplete="new-password" secureTextEntry editable={!pending}
                      style={shared.input} value={password} maxLength={256} onChangeText={setPassword} />
                    <Text style={shared.label}>Confirm password</Text>
                    <TextInput accessibilityLabel="Confirm password" autoComplete="new-password" secureTextEntry editable={!pending}
                      style={shared.input} value={confirm} maxLength={256} onChangeText={setConfirm} />
                  </>}
                </>
              ) : <>
                <Text style={shared.label}>Email address</Text>
                <TextInput accessibilityLabel="Email address" autoComplete="email" keyboardType="email-address" autoCapitalize="none"
                  editable={!pending} style={shared.input} value={email} maxLength={254} onChangeText={setEmail} />
              </>}
              {!!error && <Text accessibilityRole="alert" style={shared.errorText}>{error}</Text>}
              <Pressable accessibilityRole="button" disabled={pending} accessibilityState={{ busy: pending, disabled: pending }}
                style={[shared.button, pending && shared.buttonDisabled]} onPress={() => void submit()}>
                <Text style={shared.buttonText}>
                  {pending ? 'Please wait…' : usingLink ? (verify ? 'Verify email' : 'Update password') : (verify ? 'Send verification link' : 'Send reset link')}
                </Text>
              </Pressable>
              <Pressable accessibilityRole="button" disabled={pending} style={s.link} onPress={switchMode}>
                <Text style={s.linkText}>{usingLink ? 'Request a new link' : 'I have an email link'}</Text>
              </Pressable>
            </>
          )}
          <Pressable accessibilityRole="button" disabled={pending} style={complete ? shared.button : s.link} onPress={onBack}>
            <Text style={complete ? shared.buttonText : s.linkText}>Back to sign in</Text>
          </Pressable>
        </View>
      </ScrollView>
    </KeyboardSafeContainer>
  );
}

const s = StyleSheet.create({
  content: { flexGrow: 1, justifyContent: 'center', padding: 20 },
  panel: { ...shared.card, alignSelf: 'center', width: '100%', maxWidth: 440, padding: 22, gap: 12 },
  link: { minHeight: 44, justifyContent: 'center', alignItems: 'center' },
  linkText: { color: c.link, fontWeight: '600' },
});
